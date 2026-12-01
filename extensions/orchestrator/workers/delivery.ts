import type { Ack } from "./ledger.js";
import type { WorkerSlots } from "./manager.js";
import type { WorkerRecord } from "./types.js";

export const WORKER_MESSAGE_TYPE = "pi-pi-worker";

export type DeliveryKind = "settled" | "question" | "stall";

export interface DeliveryItem {
  kind: DeliveryKind;
  record: WorkerRecord;
  /** For a settlement: which one, taken when it was queued. */
  settlement?: number;
  /** For a question: which one, taken when it was sent. */
  questionId?: string;
}

export interface WorkerMessageDetails {
  deliveryId?: string;
  items: Array<{
    kind: DeliveryKind;
    id: string;
    type: string;
    description: string;
    status: string;
    summary: string;
    error?: string;
    question?: string;
    findings?: number;
    /** Critical and major findings. */
    seriousFindings?: number;
    durationMs?: number;
    toolUses: number;
    silentMs?: number;
  }>;
}

export interface DeliveryHost {
  /** Whether the root agent is mid-run, so a message can ride its next tool-batch boundary. */
  isStreaming(): boolean;
  /** Whether waking an idle root agent now would collide with the user (dialog open, typing, model switch). */
  canWake(): boolean;
  /** Whether the session can neither take a steer nor start a turn (between turns, compacting): hold and retry. */
  isBusy?(): boolean;
  /** Whether the run is being held open for workers: then even a silent result goes into it, since nothing else will take it. */
  isHolding?(): boolean;
  send(message: { customType: string; content: string; display: boolean; details: WorkerMessageDetails }, options: { deliverAs?: "steer" | "nextTurn"; triggerTurn?: boolean }): void;
  /** Settlements the root session has on disk. */
  onDelivered?(acks: Ack[]): void;
  slots?(): WorkerSlots;
  now(): number;
}

// A burst of results (a recovery after a restart) goes out over several turns rather than as one huge message.
const MAX_SETTLED_PER_MESSAGE = 10;

/**
 * Hands worker outcomes to the root agent without ever making it wait for
 * them. A busy agent gets them at its next tool-batch boundary; an idle one is
 * woken, but only when nobody is mid-dialog or mid-sentence; everything ready
 * at that moment goes out as one message.
 */
export class WorkerDelivery {
  private readonly outbox: DeliveryItem[] = [];
  /** Steered items not yet seen in the transcript; a cleared queue drops them silently. */
  private readonly inFlight = new Map<string, DeliveryItem[]>();
  /** Every update sent and not yet seen in the transcript, however it was sent. */
  private readonly unconfirmed = new Map<string, DeliveryItem[]>();
  /** Settlements the parent has seen, not yet persisted on its side. */
  private acks: Ack[] = [];
  private readonly closers = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private sequence = 0;

  constructor(private readonly host: DeliveryHost, private readonly options: { pollMs?: number; coalesceMs?: number } = {}) {}

  enqueue(item: DeliveryItem): void {
    if (this.closed) return;
    if (item.kind === "settled" && item.settlement === undefined) item = { ...item, settlement: item.record.settlement };
    const existing = this.outbox.findIndex((entry) => entry.record.id === item.record.id && entry.kind === item.kind);
    if (existing >= 0) this.outbox.splice(existing, 1);
    this.outbox.push(item);
    this.schedule(this.options.coalesceMs ?? 250);
  }

  /** Drops queued items of one kind a tool call already showed the agent. */
  forget(ids: string[], kind: DeliveryKind): void {
    const set = new Set(ids);
    for (let i = this.outbox.length - 1; i >= 0; i--) {
      const item = this.outbox[i]!;
      if (item.kind === kind && set.has(item.record.id)) this.outbox.splice(i, 1);
    }
  }

  pending(): number {
    return this.outbox.length;
  }

  /** Updates steered into the run that it has not taken in yet. */
  inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Delivers what is ready now instead of after the coalescing delay; whether anything went into the run. */
  flushNow(): "queued" | "none" {
    if (!this.outbox.length) return "none";
    const before = this.inFlight.size;
    this.flush();
    return this.inFlight.size > before ? "queued" : "none";
  }

  /** Stops delivering for good: the session it delivers to is going away. */
  close(): void {
    this.closed = true;
    this.outbox.length = 0;
    this.inFlight.clear();
    this.unconfirmed.clear();
    this.acks = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const closer of this.closers) closer();
    this.closers.clear();
  }

  onClose(closer: () => void): void {
    if (this.closed) closer();
    else this.closers.add(closer);
  }

  /** A receipt id for a message of the caller's that reports these settlements; seeing it confirmed acknowledges them. */
  receipt(records: WorkerRecord[]): string {
    const deliveryId = `d${++this.sequence}`;
    if (!this.closed) this.unconfirmed.set(deliveryId, records.map((record) => ({ kind: "settled" as const, record, settlement: record.settlement })));
    return deliveryId;
  }

  /** The parent was shown these settlements some other way (a tool result). */
  acknowledge(records: WorkerRecord[]): void {
    if (this.closed) return;
    for (const record of records) this.acks.push({ record, settlement: record.settlement });
  }

  /**
   * Reports what the parent has seen once its session has written it down:
   * called after a turn ends, never from the event that shows it, which
   * comes before the write.
   */
  commitAcks(): void {
    if (!this.acks.length) return;
    const acks = this.acks;
    this.acks = [];
    this.host.onDelivered?.(acks);
  }

  /** The root transcript took in a steered update. */
  confirm(deliveryId: string | undefined): void {
    if (!deliveryId) return;
    this.inFlight.delete(deliveryId);
    const items = this.unconfirmed.get(deliveryId);
    if (!items) return;
    this.unconfirmed.delete(deliveryId);
    for (const item of items) {
      if (item.kind === "settled") {
        this.acks.push({ record: item.record, settlement: item.settlement });
        if (item.settlement !== undefined && (item.record.seenSettlement ?? 0) < item.settlement) item.record.seenSettlement = item.settlement;
      } else if (item.kind === "question" && item.record.question && item.record.question.id === item.questionId) {
        item.record.question.seen = true;
      }
    }
  }

  /** The root run ended; steered updates it never took in were dropped with its queue. */
  requeueUnseen(): void {
    if (this.closed || this.inFlight.size === 0) return;
    const lost = [...this.inFlight.values()].flat();
    for (const id of this.inFlight.keys()) this.unconfirmed.delete(id);
    this.inFlight.clear();
    for (const item of lost) {
      if (item.kind === "settled") item.record.undelivered = true;
      this.enqueue(item);
    }
  }

  private schedule(delayMs: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delayMs);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed) return;
    if (this.host.isBusy?.()) {
      if (this.outbox.length) this.schedule(this.options.pollMs ?? 1000);
      return;
    }
    const held = this.outbox.filter((item) => item.record.waitHolds > 0 && stillRelevant(item));
    const relevant = this.outbox.filter((item) => item.record.waitHolds === 0 && stillRelevant(item));
    let settled = 0;
    const ready = relevant.filter((item) => item.kind !== "settled" || ++settled <= MAX_SETTLED_PER_MESSAGE);
    this.outbox.length = 0;
    this.outbox.push(...held, ...relevant.filter((item) => !ready.includes(item)));
    if (ready.length === 0) {
      if (held.length) this.schedule(this.options.pollMs ?? 1000);
      return;
    }
    const silent = !this.host.isHolding?.() && ready.every((item) => item.kind === "settled" && item.record.spec.notify === "silent");
    const deliveryId = `d${++this.sequence}`;
    const message = { customType: WORKER_MESSAGE_TYPE, content: renderForModel(ready, this.host.now(), this.host.slots?.()), display: true, details: { ...describe(ready, this.host.now()), deliveryId } };
    const streaming = this.host.isStreaming();
    if (!silent && !streaming && !this.host.canWake()) {
      this.outbox.unshift(...ready);
      this.schedule(this.options.pollMs ?? 1000);
      return;
    }
    try {
      if (silent) this.host.send(message, { deliverAs: "nextTurn" });
      else if (streaming) this.host.send(message, { deliverAs: "steer" });
      else this.host.send(message, { triggerTurn: true });
    } catch {
      // The session went away under us; nothing left to deliver to.
      this.close();
      return;
    }
    if (streaming && !silent) this.inFlight.set(deliveryId, ready);
    this.unconfirmed.set(deliveryId, ready.map((item) => item.kind === "question" ? { ...item, questionId: item.record.question?.id } : item));
    for (const item of ready) if (item.kind === "settled") item.record.undelivered = false;
    if (this.outbox.length) this.schedule(this.options.pollMs ?? 1000);
  }
}

// An answered question, a worker that came back to life, or a settlement a
// wait already handed over is not news by the time the outbox drains.
function stillRelevant(item: DeliveryItem): boolean {
  if (item.kind === "settled") return item.record.undelivered;
  if (item.kind === "question") return !!item.record.question;
  return item.record.status === "running" && item.record.stallWarned;
}

const MODEL_BODY_LIMIT = 6000;

/**
 * The update as the model reads it, and as hosts that show custom messages
 * verbatim (bb) show it to the user: plain lines, no markup.
 */
export function renderForModel(items: DeliveryItem[], now: number, slots?: WorkerSlots): string {
  const blocks = items.map(({ kind, record }) => {
    const name = `${record.id} · ${record.spec.type} · ${record.spec.description}`;
    if (kind === "question") {
      return `? ${name} asks:\n${record.question?.text ?? ""}\nAnswer with agent_send(id: "${record.id}", message: ...). If only the user can answer, ask them, then send their answer. It waits for you, up to its question timeout.`;
    }
    if (kind === "stall") {
      return `⚠ ${name} · silent for ${formatDuration(now - record.lastEventAt)}\nNo activity from this worker${record.activity ? ` (in ${record.activity.toolName}: ${record.activity.summary})` : ""}. Inspect it with agent_status, interrupt the tool with agent_stop(mode: "tool"), or stop it. Nothing stops it automatically; deciding is yours.`;
    }
    const result = record.result;
    const mark = record.status === "completed" ? "✓" : "✗";
    const lines = [`${mark} ${name} · ${statusLabel(record)} · ${formatDuration((record.settledAt ?? now) - (record.startedAt ?? record.createdAt))} · ${record.toolUses} tools`];
    if (record.recovered) lines.push("Recovered: an earlier pi process of this session ran this worker and never reported it to you.");
    if (record.error) lines.push(`Error: ${record.error}`);
    if (record.status === "failed" || record.recovered) {
      lines.push(`Model: ${record.modelId}`);
      if (record.transcript) lines.push(`Transcript: ${record.transcript}`);
    }
    if (result) {
      lines.push(`Result (${result.status}): ${result.summary}`);
      if (result.findings?.length) {
        lines.push("Findings:");
        for (const finding of result.findings) lines.push(`- [${finding.severity}] ${finding.location}: ${finding.issue}`);
      }
      if (result.body && result.body !== result.summary) {
        lines.push(result.body.length > MODEL_BODY_LIMIT ? `${result.body.slice(0, MODEL_BODY_LIMIT)}\n… truncated; agent_status(id: "${record.id}") returns the full result.` : result.body);
      }
      if (result.openQuestions?.length) lines.push(`Open questions:\n${result.openQuestions.map((question) => `- ${question}`).join("\n")}`);
    } else if (!record.error) {
      lines.push("No output.");
    }
    return lines.join("\n");
  });
  return `[PI-PI] Worker update. Results describe what the worker intended; verify edits before relying on them.\n\n${blocks.join("\n\n")}${slots ? `\n\n${slotsLine(slots)}` : ""}`;
}

export function slotsLine(slots: WorkerSlots): string {
  return `Slots: ${slots.running}/${slots.max} running, ${slots.queued} queued.`;
}

/** A worker's status as the parent reads it, saying when it was read back from an earlier process. */
export function statusLabel(record: WorkerRecord): string {
  if (!record.recovered) return record.status;
  return `${record.recovered === "interrupted" ? "interrupted" : record.status} (recovered)`;
}

function describe(items: DeliveryItem[], now: number): WorkerMessageDetails {
  return {
    items: items.map(({ kind, record }) => ({
      kind,
      id: record.id,
      type: record.spec.type,
      description: record.spec.description,
      status: record.status,
      summary: record.result?.summary ?? "",
      ...(record.error ? { error: record.error } : {}),
      ...(record.question ? { question: record.question.text } : {}),
      ...(record.result?.findings ? { findings: record.result.findings.length, seriousFindings: record.result.findings.filter((finding) => finding.severity !== "minor").length } : {}),
      ...(kind === "settled" ? { durationMs: (record.settledAt ?? now) - (record.startedAt ?? record.createdAt) } : {}),
      toolUses: record.toolUses,
      ...(kind === "stall" ? { silentMs: now - record.lastEventAt } : {}),
    })),
  };
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ""}`;
  return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
}
