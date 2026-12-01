import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLogger } from "../log.js";
import { ACTIVE_STATUSES, type WorkerRecord, type WorkerResult, type WorkerStatus } from "./types.js";

const SUFFIX = ".worker.json";
/** This process, told apart from a later one that reuses its pid. */
const SELF = { pid: process.pid, start: Math.round(Date.now() - process.uptime() * 1000) };
// `ps` reports a start to the second, and a process's own reckoning lags its real start by its boot time.
const START_TOLERANCE_MS = 5_000;

export interface LedgerEntry {
  /** First, so a delivered entry is skipped without parsing its result. */
  delivered: boolean;
  version: 1;
  id: string;
  type: string;
  description: string;
  model: string;
  status: WorkerStatus;
  /** Which settlement of the worker `delivered` is about. */
  settlement?: number;
  createdAt: number;
  startedAt?: number;
  settledAt?: number;
  toolUses: number;
  result?: WorkerResult;
  error?: string;
  progress?: string;
  transcript?: string;
  /** The pi process the worker ran in, and when that process started. */
  pid: number;
  start: number;
  /** That process left the session: it will never finish or report this worker, alive or not. */
  released?: boolean;
}

/** The parent took in this settlement of the worker. */
export interface Ack {
  record: WorkerRecord;
  settlement: number | undefined;
}

interface Tracked {
  record: WorkerRecord;
  file: string;
  settlement?: number;
  delivered: boolean;
  written?: string;
  result?: WorkerResult;
}

/**
 * Keeps each worker's state on disk beside its transcript, so a pi process
 * that replaces this one for the same session can still report what its
 * workers finished, or that they never did. Writes are whole-file replacements;
 * a failure turns nothing else off.
 */
export class WorkerLedger {
  // Keyed by the record itself: a later worker may reuse a display id, never a record.
  private readonly tracked = new Map<WorkerRecord, Tracked>();
  /** Every file this ledger has written, so a rescan never takes this process's own workers for another's. */
  private readonly own = new Set<string>();
  /** Let go of by the manager, kept until an acknowledgement still on its way has been written. */
  private readonly pruned = new Set<WorkerRecord>();
  private released = false;

  /**
   * Starts keeping a worker's entry. A new worker claims its file exclusively,
   * so two processes never write one record; an adopted one takes over the file
   * it was found in.
   */
  track(record: WorkerRecord, file: string | undefined, adopted = false): void {
    const claimed = file && (adopted ? file : claim(file));
    if (!claimed) return;
    this.own.add(claimed);
    this.tracked.set(record, { record, file: claimed, settlement: record.settlement, delivered: false });
    this.sync(record);
  }

  owns(file: string): boolean {
    return this.own.has(file);
  }

  /** Writes the worker's entry when anything a later process would report has changed. */
  sync(record: WorkerRecord): void {
    const entry = this.tracked.get(record);
    if (!entry || this.released) return;
    if (ACTIVE_STATUSES.has(record.status) || record.settlement !== entry.settlement) {
      entry.delivered = false;
      entry.settlement = record.settlement;
    }
    this.write(entry);
  }

  private write(entry: Tracked, released = false): void {
    const { record } = entry;
    const written = [record.status, record.settlement, record.progress, record.transcript, entry.delivered, released].join("\0");
    if (written === entry.written && record.result === entry.result) return;
    entry.written = written;
    entry.result = record.result;
    const data: LedgerEntry = {
      delivered: entry.delivered,
      version: 1,
      id: record.id,
      type: record.spec.type,
      description: record.spec.description,
      model: record.modelId,
      status: record.status,
      ...(record.settlement !== undefined ? { settlement: record.settlement } : {}),
      createdAt: record.createdAt,
      ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
      ...(record.settledAt !== undefined && !ACTIVE_STATUSES.has(record.status) ? { settledAt: record.settledAt } : {}),
      toolUses: record.toolUses,
      // Kept from the moment it is submitted: a process that dies before the worker settles still has it.
      ...(record.result ? { result: record.result } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.progress ? { progress: record.progress } : {}),
      ...(record.transcript ? { transcript: record.transcript } : {}),
      pid: SELF.pid,
      start: SELF.start,
      ...(released ? { released } : {}),
    };
    writeAtomically(entry.file, JSON.stringify(data, null, 2));
  }

  /** Marks settlements delivered, unless the worker has settled again since. */
  delivered(acks: Ack[]): void {
    for (const { record, settlement } of acks) {
      const entry = this.tracked.get(record);
      if (!entry || entry.delivered || ACTIVE_STATUSES.has(record.status) || entry.settlement !== settlement) continue;
      entry.delivered = true;
      this.sync(record);
    }
    for (const record of this.pruned) this.forget(record);
  }

  /** Drops a worker the manager let go of, once nothing on its way still needs its entry. */
  forget(record: WorkerRecord): void {
    const entry = this.tracked.get(record);
    if (entry && !entry.delivered && !ACTIVE_STATUSES.has(record.status)) {
      this.pruned.add(record);
      return;
    }
    this.pruned.delete(record);
    this.tracked.delete(record);
  }

  /**
   * Hands every unreported worker to whichever process takes up this session
   * next, this one included: the manager is going away and will neither finish
   * nor report them. Nothing is written after this.
   */
  release(): void {
    if (this.released) return;
    for (const entry of this.tracked.values()) this.write(entry, true);
    this.released = true;
  }
}

/** Where a worker's entry goes: beside its first transcript file. */
export function ledgerFileFor(transcript: string | undefined): string | undefined {
  return transcript ? `${transcript.replace(/\.jsonl$/, "")}${SUFFIX}` : undefined;
}

function claim(file: string): string | undefined {
  const candidates = [file, file.replace(new RegExp(`${SUFFIX.replace(/\./g, "\\.")}$`), `.${SELF.pid}-${SELF.start}${SUFFIX}`)];
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  } catch {}
  for (const candidate of candidates) {
    try {
      closeSync(openSync(candidate, "wx", 0o600));
      return candidate;
    } catch (error: any) {
      if (error?.code === "EEXIST") continue;
      getLogger().warn({ s: "workers", file: candidate, err: error?.message }, "creating a worker's state file failed");
      return undefined;
    }
  }
  return undefined;
}

function writeAtomically(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error: any) {
    getLogger().warn({ s: "workers", file, err: error?.message }, "writing a worker's state failed");
  }
}

function readUndelivered(file: string): LedgerEntry | undefined {
  try {
    const text = readFileSync(file, "utf8");
    if (/^\{\s*"delivered":\s*true/.test(text)) return undefined;
    const entry = JSON.parse(text) as LedgerEntry;
    return entry?.version === 1 && !entry.delivered && typeof entry.id === "string" ? entry : undefined;
  } catch {
    return undefined;
  }
}

function ledgerFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(SUFFIX)).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Whether a session folder still holds something its parent was never told. */
export function hasUndelivered(dir: string): boolean {
  return ledgerFiles(dir).some((file) => !!readUndelivered(file));
}

/** Read without parsing the result a delivered entry may carry. */
function ownerOf(file: string): Pick<LedgerEntry, "pid" | "start" | "released"> | undefined {
  try {
    const text = readFileSync(file, "utf8");
    const pid = /"pid":\s*(\d+)/.exec(text)?.[1];
    const start = /"start":\s*(\d+)/.exec(text)?.[1];
    return pid && start ? { pid: Number(pid), start: Number(start), released: /"released":\s*true/.test(text) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Entries another pi process of this session left for its parent: a
 * settlement it never took in, or a worker that was still going when that
 * process ended. An entry whose process is alive and still in the session is
 * that process's to report and write: it only counts as `waiting`, and so
 * does every other file of that process, since it may yet add workers.
 */
export function unreportedEntries(dirs: string[], skip: (file: string) => boolean = () => false, alive: (owner: Pick<LedgerEntry, "pid" | "start">) => boolean = ownerAlive): { found: Array<{ file: string; entry: LedgerEntry }>; waiting: number } {
  const found: Array<{ file: string; entry: LedgerEntry }> = [];
  let waiting = 0;
  const owners = new Map<string, boolean>();
  const live = (owner: Pick<LedgerEntry, "pid" | "start" | "released">): boolean => {
    if (owner.released) return false;
    const key = `${owner.pid}-${owner.start}`;
    if (!owners.has(key)) owners.set(key, alive(owner));
    return owners.get(key)!;
  };
  for (const dir of dirs) {
    for (const file of ledgerFiles(dir)) {
      if (skip(file)) continue;
      const owner = ownerOf(file);
      if (owner && live(owner)) {
        waiting++;
        continue;
      }
      const entry = readUndelivered(file);
      if (entry) found.push({ file, entry });
    }
  }
  found.sort((a, b) => (a.entry.settledAt ?? a.entry.createdAt) - (b.entry.settledAt ?? b.entry.createdAt));
  return { found, waiting };
}

function ownerAlive(entry: Pick<LedgerEntry, "pid" | "start">): boolean {
  // This process runs one worker manager at a time: an entry of its own that the live one does not own is from a session it left.
  if (entry.pid === SELF.pid) return false;
  if (!Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  try {
    process.kill(entry.pid, 0);
  } catch (error: any) {
    if (error?.code !== "EPERM") return false;
  }
  const started = processStart(entry.pid);
  return started === undefined || Math.abs(started - entry.start) < START_TOLERANCE_MS;
}

function processStart(pid: number): number | undefined {
  try {
    const text = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } });
    const started = Date.parse(text.trim());
    return Number.isFinite(started) ? started : undefined;
  } catch {
    return undefined;
  }
}

/** The record a recovered entry stands for: settled, with no session behind it. */
export function recoveredRecord(entry: LedgerEntry, now: number): WorkerRecord {
  const unfinished = ACTIVE_STATUSES.has(entry.status);
  const interrupted = unfinished && !entry.result;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  return {
    id: entry.id,
    spec: { type: entry.type, description: entry.description, prompt: "", model: entry.model, thinking: "", notify: "wake" },
    status: interrupted ? "failed" : unfinished ? "completed" : entry.status,
    createdAt: entry.createdAt,
    startedAt: entry.startedAt,
    settledAt: unfinished ? now : entry.settledAt ?? now,
    lastEventAt: now,
    turns: 0,
    toolUses: entry.toolUses ?? 0,
    lastText: "",
    outputTail: "",
    ...(entry.progress ? { progress: entry.progress } : {}),
    ...(entry.result ? { result: entry.result } : {}),
    error: interrupted
      ? `Interrupted: the pi process running this worker ended, or left this session, before it finished${entry.progress ? ` (last progress: ${entry.progress})` : ""}.`
      : entry.error,
    usage,
    runUsage: { ...usage },
    modelId: entry.model,
    runs: 1,
    settlement: entry.settlement ?? 1,
    undelivered: true,
    waitHolds: 0,
    stallWarned: false,
    ...(entry.transcript && existsSync(entry.transcript) ? { transcript: entry.transcript } : {}),
    recovered: interrupted ? "interrupted" : "result",
  };
}
