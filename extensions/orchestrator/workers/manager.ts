import { ACTIVE_STATUSES, type WorkerUsage, type WorkerUsageSource, type WorkerEvent, type WorkerRecord, type WorkerResult, type WorkerSession, type WorkerSessionFactory, type WorkerSessionHooks, type WorkerSpawnSpec, type WorkerStatus } from "./types.js";

export interface WorkerManagerOptions {
  createSession: WorkerSessionFactory;
  maxConcurrent: () => number;
  /** Silence before the worker is flagged in the UI and the parent is told once. 0 disables. */
  stallWarnMs: () => number;
  /** How long a run may go without its session's first event before the worker fails. 0 disables. */
  startTimeoutMs?: () => number;
  /** Silence from the model, with no tool or question in flight, before the request is abandoned and retried. 0 disables. */
  modelStaleMs?: () => number;
  /** How long a graceful stop waits for the worker to finish before killing it. */
  stopGraceMs?: number;
  /** How long an ask_parent question waits for an answer. */
  questionTimeoutMs?: () => number;
  tickMs?: number;
  /** The least time between two new workers' first prompts, so a burst of spawns does not reach the provider at once. A resumed run is not held. */
  startSpacingMs?: number;
  /** Every message a worker's session finishes, including after a stop was asked for. */
  onMessage?: (record: WorkerRecord, message: unknown) => void;
  /** Each assistant reply's usage, with the model that produced it, for the host's own accounting. */
  onUsage?: (record: WorkerRecord, source: WorkerUsageSource) => void;
  /** Finished records kept for inspection and resume. */
  retainMs?: number;
  retainMax?: number;
  /** Whether a model call that ended on this error is worth continuing the worker after; nothing is retried when unset. */
  isTransientError?: (error: string) => boolean;
  /** The wait before each continuation after a transient error; how many there are is the attempt budget. */
  errorRetryDelaysMs?: number[];
  /** A settled record let go of. */
  onPruned?: (record: WorkerRecord) => void;
  /** The manager is going away; its records are still as they were. */
  onShutdown?: () => void;
  now?: () => number;
}

export interface WorkerSlots {
  running: number;
  max: number;
  queued: number;
}

export type WaitOutcome =
  /** `waiting`: set when the records are other workers' news, and holds the listed workers still active. */
  | { kind: "settled"; records: WorkerRecord[]; waiting?: WorkerRecord[] }
  | { kind: "question"; records: WorkerRecord[]; waiting?: WorkerRecord[] }
  | { kind: "timeout"; records: WorkerRecord[] }
  | { kind: "interrupted"; records: WorkerRecord[] };

const WRAP_UP = "[PI-PI] Your parent asked you to stop. Finish now: call submit_result with what you have (status \"partial\" if the work is incomplete) and end your turn.";
const SUBMIT_REMINDER = "[PI-PI] You ended without calling submit_result. Call it now with your final summary and body; do not redo any work.";
// A twin has the main agent's tools, so no submit_result: its final message is its result.
const TWIN_WRAP_UP = "[PI-PI] Your parent asked you to stop. Finish now: end your turn with your result as your final message, saying what is incomplete.";
const TWIN_REMINDER = "[PI-PI] You ended without a result. Reply now with your result as your final message; do not redo any work.";
const CONTINUE_STALLED = "[PI-PI] Your last model request hung without a response and was abandoned. Continue exactly where you left off; do not redo finished work.";
// A provider that hangs every request is not going to answer the third one either.
const MAX_STALE_RETRIES = 2;
const ERROR_RETRY_DELAYS_MS = [15_000, 60_000, 180_000];

interface Live {
  session?: WorkerSession;
  /**
   * Bumped on kill so callbacks from the killed session are ignored. A resume
   * keeps it: the same session (and the hooks bound to it) carries on.
   */
  epoch: number;
  questionResolve?: (answer: string | undefined) => void;
  questionTimer?: ReturnType<typeof setTimeout>;
  stopTimer?: ReturnType<typeof setTimeout>;
  startTimer?: ReturnType<typeof setTimeout>;
  pendingPrompt?: string;
  settledStatus?: WorkerStatus;
  /** Set when a hung request was aborted, so the run that ends because of it is continued rather than settled. */
  staleRetry?: boolean;
  staleRetries?: number;
  /** Tools run in parallel, so one finishing says nothing about the others. */
  toolsRunning?: number;
  /** Ends the wait before a continuation after a provider error early. */
  retryWait?: () => void;
}

/**
 * Owns every worker the root session spawned. Nothing here awaits a child
 * session's own shutdown: a worker wedged in a tool or a provider stream is
 * settled by the manager itself, so no caller can be held by it.
 */
export class WorkerManager {
  private readonly records = new Map<string, WorkerRecord>();
  private readonly live = new Map<string, Live>();
  private readonly queue: string[] = [];
  private readonly listeners = new Set<(event: WorkerEvent) => void>();
  private readonly waiters = new Set<() => void>();
  /** Failed workers a provider recovery may still resume, with what ends it early; a stop, a kill or a resume takes that back. */
  private readonly recoveries = new Map<string, () => void>();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private nextPromptAt = -Infinity;
  private counter = 0;
  private spawnedAny = false;
  private readonly now: () => number;

  constructor(private readonly options: WorkerManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: WorkerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): WorkerRecord[] {
    return [...this.records.values()];
  }

  /** Looks a worker up by id, or by a prefix that names exactly one. */
  get(id: string): WorkerRecord | undefined {
    const exact = this.records.get(id);
    if (exact || !id) return exact;
    const matches = [...this.records.values()].filter((record) => record.id.startsWith(id));
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** The live session of a worker, for callers that must act on it directly (model moves, the viewer). */
  sessionOf(id: string): WorkerSession | undefined {
    const record = this.get(id);
    return record ? this.live.get(record.id)?.session : undefined;
  }

  active(): WorkerRecord[] {
    return this.list().filter((record) => ACTIVE_STATUSES.has(record.status));
  }

  slots(): WorkerSlots {
    const records = this.list();
    return {
      running: records.filter((record) => record.status === "running").length,
      max: Math.max(1, this.options.maxConcurrent()),
      queued: records.filter((record) => record.status === "queued").length,
    };
  }

  pendingQuestions(): WorkerRecord[] {
    return this.list().filter((record) => record.question).sort((a, b) => a.question!.askedAt - b.question!.askedAt);
  }

  /** Whether this manager has started a worker of its own; adopted ones from another process do not count. */
  hasSpawned(): boolean {
    return this.spawnedAny;
  }

  spawn(spec: WorkerSpawnSpec): WorkerRecord {
    this.prune();
    this.spawnedAny = true;
    const id = this.nextId(spec.type);
    const now = this.now();
    const record: WorkerRecord = {
      id,
      spec,
      status: "queued",
      createdAt: now,
      lastEventAt: now,
      turns: 0,
      toolUses: 0,
      lastText: "",
      outputTail: "",
      usage: emptyUsage(),
      runUsage: emptyUsage(),
      modelId: spec.model,
      runs: 0,
      undelivered: false,
      waitHolds: 0,
      stallWarned: false,
    };
    this.records.set(id, record);
    this.live.set(id, { epoch: 0, pendingPrompt: spec.prompt });
    this.queue.push(id);
    this.emit({ type: "created", record });
    this.drain();
    return record;
  }

  /**
   * Sends a message to a worker: a steer while it runs, a new run (with its
   * context intact) once it has settled. Returns what happened, for the tool result.
   */
  send(id: string, message: string): "steered" | "resumed" | "queued" | "answered" | "gone" {
    const record = this.get(id);
    if (!record) return "gone";
    const live = this.live.get(record.id);
    if (record.question) {
      this.answer(record.id, message);
      return "answered";
    }
    if (record.status === "running" && live?.session) {
      live.session.steer(message);
      this.touch(record);
      return "steered";
    }
    if (record.status === "queued" && live) {
      live.pendingPrompt = `${live.pendingPrompt ?? ""}\n\n${message}`;
      return "queued";
    }
    if (!live?.session) return "gone";
    return this.resume(record.id, message) ? "resumed" : "gone";
  }

  /**
   * Marks a failed worker as one a provider recovery may resume, until it ends.
   * A stop, a kill or a resume from elsewhere ends it early and calls `cancelled`.
   */
  beginRecovery(id: string, cancelled: () => void): void {
    this.recoveries.set(id, cancelled);
  }

  endRecovery(id: string): void {
    this.recoveries.delete(id);
    // Deferred: a recovery that resumes the worker does so right after ending, and a wait must not take the failure it replaced.
    queueMicrotask(() => this.notifyWaiters());
  }

  private cancelRecovery(id: string): boolean {
    const cancelled = this.recoveries.get(id);
    if (!cancelled) return false;
    this.recoveries.delete(id);
    cancelled();
    return true;
  }

  /** Whether a recovery begun for the worker may still resume it. */
  recovering(id: string): boolean {
    return this.recoveries.has(id);
  }

  /** Re-runs a settled worker in its existing session. */
  resume(id: string, prompt: string): boolean {
    this.cancelRecovery(id);
    const record = this.records.get(id);
    const live = this.live.get(id);
    if (!record || !live?.session || ACTIVE_STATUSES.has(record.status)) return false;
    live.pendingPrompt = prompt;
    live.settledStatus = undefined;
    record.status = "queued";
    record.result = undefined;
    record.error = undefined;
    record.lastText = "";
    record.outputTail = "";
    record.lastOutputAt = undefined;
    record.progress = undefined;
    record.turns = 0;
    record.undelivered = false;
    record.stallWarned = false;
    record.lastEventAt = this.now();
    this.queue.push(id);
    this.emit({ type: "changed", record });
    this.drain();
    return true;
  }

  answer(id: string, answer: string): boolean {
    const record = this.get(id);
    const live = record && this.live.get(record.id);
    if (!record?.question || !live?.questionResolve) return false;
    const resolve = live.questionResolve;
    this.clearQuestion(record, live);
    resolve(answer);
    this.emit({ type: "changed", record });
    return true;
  }

  /** Interrupts only the tool call the worker is executing. */
  interruptTool(id: string): boolean {
    const record = this.get(id);
    const live = record && this.live.get(record.id);
    if (!record || record.status !== "running" || !live?.session) return false;
    return live.session.interruptTool();
  }

  /**
   * Graceful: asks the worker to wrap up and kills it if it has not settled
   * within the grace period. Returns immediately either way.
   */
  stop(id: string, reason: WorkerStatus = "stopped"): boolean {
    const record = this.get(id);
    if (record && !ACTIVE_STATUSES.has(record.status) && this.cancelRecovery(record.id)) return true;
    if (!record || !ACTIVE_STATUSES.has(record.status)) return false;
    const live = this.live.get(record.id)!;
    if (record.status === "queued") {
      this.settle(record, reason, "stopped before it started");
      return true;
    }
    if (live.stopTimer) return true;
    live.settledStatus = reason;
    // Between model calls there is no run to steer: the wait ends and the worker settles as it is.
    if (live.retryWait) {
      live.retryWait();
      return true;
    }
    if (record.question && live.questionResolve) {
      const resolve = live.questionResolve;
      this.clearQuestion(record, live);
      resolve(undefined);
    }
    live.session?.steer(record.spec.fork ? TWIN_WRAP_UP : WRAP_UP);
    live.stopTimer = setTimeout(() => {
      live.stopTimer = undefined;
      if (ACTIVE_STATUSES.has(record.status)) this.kill(record.id, reason);
    }, this.options.stopGraceMs ?? 60_000);
    live.stopTimer.unref?.();
    return true;
  }

  /** Hard stop: settles the record now and tears the session down without waiting on it. */
  kill(id: string, reason: WorkerStatus = "killed", detail?: string): boolean {
    const record = this.get(id);
    if (record && !ACTIVE_STATUSES.has(record.status) && this.cancelRecovery(record.id)) return true;
    if (!record || !ACTIVE_STATUSES.has(record.status)) return false;
    const live = this.live.get(record.id)!;
    live.epoch++;
    const session = live.session;
    live.session = undefined;
    try { session?.abort(); } catch {}
    try { session?.dispose(); } catch {}
    this.settle(record, reason, detail ?? (reason === "killed" ? "killed by the parent" : undefined));
    return true;
  }

  killAll(): void {
    for (const id of [...this.recoveries.keys()]) this.cancelRecovery(id);
    for (const record of this.list()) {
      if (ACTIVE_STATUSES.has(record.status)) this.kill(record.id, "killed", "the parent session ended");
    }
  }

  /** Disposes every retained session; for a parent session that is going away. */
  shutdown(): void {
    this.options.onShutdown?.();
    // Nobody is left to tell: the kills below must not reach a delivery or a
    // UI bound to the session being torn down.
    this.listeners.clear();
    this.queue.length = 0;
    this.killAll();
    for (const [id, live] of this.live) {
      try { live.session?.dispose(); } catch {}
      live.session = undefined;
      this.clearTimers(live);
      this.live.delete(id);
    }
    this.records.clear();
    this.queue.length = 0;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /**
   * Waits until any listed worker settles or asks a question, the timeout
   * passes, or the signal fires — whichever comes first. Never longer.
   * Another worker's news the parent has not seen yet ends the wait too, so
   * a wait on one worker never sits on another's result. Each wait that
   * returns news claims it as seen, so parallel waits never return the same news.
   */
  async wait(ids: string[], timeoutMs: number, signal?: AbortSignal): Promise<WaitOutcome> {
    const records = ids.map((id) => this.get(id)).filter((record): record is WorkerRecord => !!record);
    const claim = (outcome: WaitOutcome): WaitOutcome => {
      for (const record of outcome.records) {
        if (outcome.kind === "question" && record.question) record.question.seen = true;
        else record.seenSettlement = record.settlement;
      }
      return outcome;
    };
    const check = (): WaitOutcome | null => {
      const asking = records.filter((record) => record.question);
      if (asking.length) return claim({ kind: "question", records: asking });
      const settled = records.filter((record) => !ACTIVE_STATUSES.has(record.status));
      if (settled.length) return claim({ kind: "settled", records: settled });
      const others = this.list().filter((record) => !records.includes(record));
      const waiting = records.filter((record) => this.records.has(record.id));
      const otherAsking = others.filter((record) => record.question && !record.question.seen);
      if (otherAsking.length) return claim({ kind: "question", records: otherAsking, waiting });
      // A failure a provider recovery may still resume has nothing to report yet.
      const otherSettled = others.filter((record) => !ACTIVE_STATUSES.has(record.status) && record.seenSettlement !== record.settlement && !this.recoveries.has(record.id));
      if (otherSettled.length) return claim({ kind: "settled", records: otherSettled, waiting });
      return null;
    };
    const immediate = check();
    if (immediate || records.length === 0) return immediate ?? { kind: "settled", records: [] };
    if (signal?.aborted) return { kind: "interrupted", records };
    for (const record of records) record.waitHolds++;
    try {
      return await new Promise<WaitOutcome>((resolve) => {
        const finish = (outcome: WaitOutcome) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.waiters.delete(onChange);
          resolve(outcome);
        };
        const onChange = () => {
          const outcome = check();
          if (outcome) finish(outcome);
          else if (records.every((record) => !this.records.has(record.id))) finish({ kind: "interrupted", records });
        };
        const onAbort = () => finish({ kind: "interrupted", records });
        const timer = setTimeout(() => finish({ kind: "timeout", records }), Math.max(0, timeoutMs));
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.add(onChange);
      });
    } finally {
      for (const record of records) record.waitHolds = Math.max(0, record.waitHolds - 1);
    }
  }

  /** Starts queued workers a raised concurrency limit now has room for. */
  poke(): void {
    this.drain();
  }

  /** Marks settlements as seen by the parent so they are not pushed again. */
  markDelivered(records: WorkerRecord[]): void {
    for (const record of records) {
      record.undelivered = false;
      record.seenSettlement = record.settlement;
    }
  }

  /** Takes in a settled worker read back from an earlier process, under a free id. It has no session to resume. */
  adopt(record: WorkerRecord): WorkerRecord {
    let id = record.id;
    for (let n = 2; this.records.has(id); n++) id = `${record.id}~${n}`;
    record.id = id;
    // A new worker must never take a recovered one's id, even after that one is let go of.
    const n = Number(/-(\d+)(?:~\d+)?$/.exec(id)?.[1]);
    if (Number.isFinite(n)) this.counter = Math.max(this.counter, n);
    this.records.set(id, record);
    this.emit({ type: "changed", record });
    this.notifyWaiters();
    return record;
  }

  private nextId(type: string): string {
    this.counter++;
    const base = type.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "worker";
    let id = `${base}-${this.counter}`;
    while (this.records.has(id)) id = `${base}-${++this.counter}`;
    return id;
  }

  private drain(): void {
    while (this.queue.length) {
      const record = this.records.get(this.queue[0]!);
      if (!record || record.status !== "queued") {
        this.queue.shift();
        continue;
      }
      const running = this.list().filter((entry) => entry.status === "running").length;
      if (running >= Math.max(1, this.options.maxConcurrent())) return;
      this.queue.shift();
      void this.start(record);
    }
  }

  private async start(record: WorkerRecord): Promise<void> {
    const live = this.live.get(record.id)!;
    const epoch = live.epoch;
    const now = this.now();
    record.status = "running";
    record.startedAt = now;
    record.lastEventAt = now;
    record.runs++;
    record.runUsage = emptyUsage();
    live.staleRetries = 0;
    live.staleRetry = false;
    live.toolsRunning = 0;
    this.ensureTicker();
    this.emit({ type: "started", record });
    this.setPhase(record, live.session ? "sending the prompt" : "building the session");
    const startMs = this.options.startTimeoutMs?.() ?? 0;
    if (startMs > 0) {
      if (live.startTimer) clearTimeout(live.startTimer);
      live.startTimer = setTimeout(() => {
        live.startTimer = undefined;
        if (live.epoch !== epoch || record.status !== "running" || record.startPhase === undefined || live.stopTimer) return;
        this.kill(record.id, "failed", `The worker did not start within ${Math.round(startMs / 1000)}s: it was stuck ${record.startPhase} and never reached the model.`);
      }, startMs);
      live.startTimer.unref?.();
    }
    const prompt = live.pendingPrompt ?? record.spec.prompt;
    live.pendingPrompt = undefined;
    try {
      let session = live.session;
      if (!session) {
        session = await this.options.createSession(record.spec, this.hooks(record, epoch));
        record.lastEventAt = this.now();
        // Killed while the session was being built: nobody else holds it.
        if (live.epoch !== epoch) {
          try { session.dispose(); } catch {}
          return;
        }
        live.session = session;
        if (record.startPhase !== undefined) this.setPhase(record, "sending the prompt");
      }
      // Spaced at the first prompt rather than at the start: building a session takes as long as it takes.
      if (record.runs === 1) {
        const at = Math.max(this.now(), this.nextPromptAt);
        this.nextPromptAt = at + (this.options.startSpacingMs ?? 0);
        if (at > this.now()) {
          if (record.startPhase !== undefined) this.setPhase(record, "waiting its turn to send the prompt");
          await new Promise<void>((resolve) => setTimeout(resolve, at - this.now()).unref?.());
          if (live.epoch !== epoch || record.status !== "running") return;
          if (record.startPhase !== undefined) this.setPhase(record, "sending the prompt");
        }
      }
      const run = async (text: string): Promise<boolean> => {
        await session.run(text);
        while (live.epoch === epoch && record.status === "running" && live.staleRetry) {
          live.staleRetry = false;
          record.lastEventAt = this.now();
          await session.run(CONTINUE_STALLED);
        }
        return live.epoch === epoch && record.status === "running";
      };
      // The attempt budget spans the whole run, the reminder turn included.
      const delays = this.options.errorRetryDelaysMs ?? ERROR_RETRY_DELAYS_MS;
      let attempt = 0;
      /** Continues the worker past transient provider errors; false once the run has been settled. */
      const ranThrough = async (): Promise<boolean> => {
        let error = session.lastError();
        while (error && !live.settledStatus && !record.result && attempt < delays.length && this.options.isTransientError?.(error) && session.leftUnretried?.(error) !== false) {
          attempt++;
          await this.waitToRetry(record, live, error, attempt, delays.length, delays[attempt - 1]!);
          if (live.epoch !== epoch || record.status !== "running") return false;
          if (live.settledStatus) {
            this.settle(record, live.settledStatus, error);
            return false;
          }
          if (!await run(continueAfterError(error))) return false;
          error = session.lastError();
        }
        if (error && !live.settledStatus) {
          this.settle(record, "failed", error);
          return false;
        }
        return true;
      };
      if (!await run(prompt) || !await ranThrough()) return;
      // Only a schema the parent consumes, or an answer with no text at all, is
      // worth another turn; otherwise the final text stands in for the result.
      if (!record.result && !live.settledStatus && (record.spec.resultSchema || !session.lastAssistantText().trim())) {
        if (!await run(record.spec.fork ? TWIN_REMINDER : SUBMIT_REMINDER) || !await ranThrough()) return;
      }
      if (!record.result) {
        const text = session.lastAssistantText().trim() || record.lastText.trim();
        record.result = { status: "unstructured", summary: firstLine(text), body: text };
      }
      this.settle(record, live.settledStatus ?? "completed");
    } catch (error: any) {
      if (live.epoch !== epoch || record.status !== "running") return;
      this.settle(record, live.settledStatus ?? "failed", error?.message ?? String(error));
    }
  }

  /** Counts as activity throughout, so neither the stall warning nor a held run gives up on the worker meanwhile. */
  private waitToRetry(record: WorkerRecord, live: Live, error: string, attempt: number, attempts: number, delayMs: number): Promise<void> {
    this.setStep(record, `retrying after provider error (${attempt}/${attempts}): ${oneLine(error, 120)}`);
    this.touch(record);
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (live.retryWait === done) live.retryWait = undefined;
        record.lastEventAt = this.now();
        resolve();
      };
      const timer = setTimeout(done, delayMs);
      timer.unref?.();
      live.retryWait = done;
    });
  }

  private hooks(record: WorkerRecord, epoch: number): WorkerSessionHooks {
    const current = () => this.live.get(record.id)?.epoch === epoch && record.status === "running";
    const live = () => this.live.get(record.id)!;
    return {
      onPhase: (phase) => { if (current() && record.startPhase !== undefined) this.setPhase(record, phase); },
      onEvent: () => {
        if (!current()) return;
        record.lastEventAt = this.now();
        if (record.startPhase === undefined) return;
        record.startPhase = undefined;
        const live = this.live.get(record.id);
        if (live?.startTimer) clearTimeout(live.startTimer);
        if (live) live.startTimer = undefined;
        this.emit({ type: "phase", record, phase: "first event" });
      },
      onStep: (label) => {
        if (!current()) return;
        if (label === "thinking" || label === "writing its reply") record.outputTail = "";
        this.setStep(record, label);
      },
      onOutput: (tail) => {
        if (!current()) return;
        record.lastOutputAt = record.lastEventAt = this.now();
        record.stallWarned = false;
        if (tail !== undefined) record.outputTail = tail;
      },
      onToolStart: (toolName, summary) => {
        if (!current()) return;
        record.toolUses++;
        live().toolsRunning = (live().toolsRunning ?? 0) + 1;
        record.activity = { toolName, summary, startedAt: this.now() };
        this.setStep(record, `running ${toolName}${summary ? ` ${summary}` : ""}`);
        this.touch(record);
      },
      onToolEnd: () => {
        if (!current()) return;
        live().toolsRunning = Math.max(0, (live().toolsRunning ?? 0) - 1);
        record.activity = undefined;
        this.setStep(record, "finishing its tool calls");
        this.touch(record);
      },
      onTurnEnd: () => {
        if (!current()) return;
        record.turns++;
        this.touch(record);
      },
      onUsage: (usage, source) => {
        if (!current()) return;
        for (const total of [record.usage, record.runUsage]) {
          total.input += usage.input ?? 0;
          total.output += usage.output ?? 0;
          total.cacheRead += usage.cacheRead ?? 0;
          total.cacheWrite += usage.cacheWrite ?? 0;
          total.cost += usage.cost ?? 0;
        }
        if (source) this.options.onUsage?.(record, source);
      },
      onText: (text) => {
        if (!current()) return;
        record.lastText = text;
        record.lastEventAt = this.now();
      },
      submitResult: (result: WorkerResult) => {
        if (!current()) return;
        record.result = result;
        this.touch(record);
      },
      reportProgress: (text) => {
        if (!current()) return;
        record.progress = text;
        this.touch(record);
      },
      askParent: (text, signal) => this.ask(record, epoch, text, signal),
      onMessage: (message) => {
        if (this.live.get(record.id)?.epoch === epoch) this.options.onMessage?.(record, message);
      },
    };
  }

  private ask(record: WorkerRecord, epoch: number, text: string, signal: AbortSignal | undefined): Promise<string | undefined> {
    const live = this.live.get(record.id);
    if (!live || live.epoch !== epoch || record.status !== "running" || live.stopTimer) return Promise.resolve(undefined);
    if (live.questionResolve) {
      const previous = live.questionResolve;
      this.clearQuestion(record, live);
      previous(undefined);
    }
    return new Promise((resolve) => {
      const done = (answer: string | undefined) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const onAbort = () => {
        if (live.questionResolve !== done) return;
        this.clearQuestion(record, live);
        this.emit({ type: "changed", record });
        done(undefined);
      };
      live.questionResolve = done;
      record.question = { id: `${record.id}/q${record.turns}`, text, askedAt: this.now() };
      this.setStep(record, "waiting for the parent's answer");
      record.undelivered = true;
      const timeoutMs = this.options.questionTimeoutMs?.() ?? 10 * 60_000;
      // 0 means the question waits until it is answered or the worker is stopped.
      if (timeoutMs > 0) {
        live.questionTimer = setTimeout(() => {
          if (live.questionResolve !== done) return;
          this.clearQuestion(record, live);
          this.emit({ type: "changed", record });
          done(undefined);
        }, timeoutMs);
        live.questionTimer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.touch(record);
      this.emit({ type: "question", record });
      this.notifyWaiters();
    });
  }

  private setPhase(record: WorkerRecord, phase: string): void {
    record.startPhase = phase;
    this.setStep(record, `starting: ${phase}`);
    this.emit({ type: "phase", record, phase });
  }

  private setStep(record: WorkerRecord, label: string): void {
    if (record.step?.label === label) return;
    record.step = { label, since: this.now() };
  }

  private clearQuestion(record: WorkerRecord, live: Live): void {
    if (live.questionTimer) clearTimeout(live.questionTimer);
    live.questionTimer = undefined;
    live.questionResolve = undefined;
    record.question = undefined;
    record.lastEventAt = this.now();
  }

  private settle(record: WorkerRecord, status: WorkerStatus, error?: string): void {
    const live = this.live.get(record.id);
    if (live) {
      if (live.questionResolve) {
        const resolve = live.questionResolve;
        this.clearQuestion(record, live);
        resolve(undefined);
      }
      this.clearTimers(live);
      live.settledStatus = undefined;
    }
    const now = this.now();
    record.status = status;
    record.settledAt = now;
    record.settlement = (record.settlement ?? 0) + 1;
    record.lastEventAt = now;
    record.activity = undefined;
    record.startPhase = undefined;
    record.step = undefined;
    if (error) record.error = error;
    if (!record.result && record.lastText.trim()) {
      record.result = { status: status === "completed" ? "unstructured" : "partial", summary: firstLine(record.lastText), body: record.lastText.trim() };
    }
    record.undelivered = true;
    this.emit({ type: "settled", record });
    this.notifyWaiters();
    this.drain();
    this.prune();
  }

  private clearTimers(live: Live): void {
    if (live.stopTimer) clearTimeout(live.stopTimer);
    if (live.questionTimer) clearTimeout(live.questionTimer);
    if (live.startTimer) clearTimeout(live.startTimer);
    live.stopTimer = live.questionTimer = live.startTimer = undefined;
    live.retryWait?.();
  }

  private ensureTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick(), this.options.tickMs ?? 15_000);
    this.ticker.unref?.();
  }

  /**
   * Liveness: flags workers that have produced nothing for too long, and the
   * parent decides what to do. The one exception is a model request that has
   * gone silent: a connection that hangs without failing is retried by
   * nothing, and the parent may be waiting on the same provider.
   */
  tick(): void {
    const now = this.now();
    const warnMs = this.options.stallWarnMs();
    const staleMs = this.options.modelStaleMs?.() ?? 0;
    for (const record of this.list()) {
      if (record.status !== "running" || record.question || this.live.get(record.id)?.retryWait) continue;
      const silent = now - record.lastEventAt;
      if (staleMs > 0 && silent >= staleMs && !this.live.get(record.id)?.toolsRunning && record.startPhase === undefined) {
        this.abandonStaleRequest(record, silent);
        continue;
      }
      if (warnMs > 0 && silent >= warnMs && !record.stallWarned) {
        record.stallWarned = true;
        this.emit({ type: "stall_warning", record });
      }
    }
    if (!this.list().some((record) => ACTIVE_STATUSES.has(record.status)) && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private abandonStaleRequest(record: WorkerRecord, silentMs: number): void {
    const live = this.live.get(record.id);
    if (!live?.session || live.stopTimer) return;
    const minutes = Math.round(silentMs / 60_000);
    if ((live.staleRetries ?? 0) >= MAX_STALE_RETRIES) {
      this.kill(record.id, "failed", `The model stopped responding: ${MAX_STALE_RETRIES + 1} requests in a row went ${minutes}m without a response.`);
      return;
    }
    live.staleRetries = (live.staleRetries ?? 0) + 1;
    live.staleRetry = true;
    record.lastEventAt = this.now();
    this.setStep(record, `retrying a model request that hung for ${minutes}m`);
    live.session.abort();
    this.emit({ type: "changed", record });
  }

  private touch(record: WorkerRecord): void {
    record.lastEventAt = this.now();
    record.stallWarned = false;
    this.emit({ type: "changed", record });
  }

  private prune(): void {
    const retainMs = this.options.retainMs ?? 60 * 60_000;
    const retainMax = this.options.retainMax ?? 20;
    const now = this.now();
    const finished = this.list()
      .filter((record) => !ACTIVE_STATUSES.has(record.status) && !record.undelivered && !record.waitHolds)
      .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
    let excess = finished.length - retainMax;
    for (const record of finished) {
      if (excess <= 0 && now - (record.settledAt ?? now) < retainMs) continue;
      excess--;
      const live = this.live.get(record.id);
      try { live?.session?.dispose(); } catch {}
      if (live) this.clearTimers(live);
      this.live.delete(record.id);
      this.records.delete(record.id);
      this.options.onPruned?.(record);
    }
  }

  private notifyWaiters(): void {
    for (const wake of [...this.waiters]) wake();
  }

  private emit(event: WorkerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }
}

function emptyUsage(): WorkerUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function continueAfterError(error: string): string {
  return `[PI-PI] Your last model call failed with a provider error (${oneLine(error, 200)}). Continue exactly where you left off; do not redo finished work.`;
}

function firstLine(text: string): string {
  const line = text.trim().split("\n").find((entry) => entry.trim()) ?? "";
  return line.length > 200 ? `${line.slice(0, 197)}…` : line;
}
