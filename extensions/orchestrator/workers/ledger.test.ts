import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkerLedger } from "./ledger.js";
import type { WorkerRecord } from "./types.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pp-ledger-unit-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const record = (): WorkerRecord => ({
  id: "w-1",
  spec: { type: "explore", description: "d", prompt: "p", model: "p/m", thinking: "high", notify: "wake" },
  status: "completed",
  settlement: 1,
  createdAt: 0,
  lastEventAt: 0,
  turns: 0,
  toolUses: 0,
  lastText: "",
  outputTail: "",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  runUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  modelId: "p/m",
  runs: 1,
  undelivered: false,
  waitHolds: 0,
  stallWarned: false,
});

describe("WorkerLedger", () => {
  it("still records an acknowledgement that lands after the manager let the worker go", () => {
    const ledger = new WorkerLedger();
    const file = join(dir, "w-1.worker.json");
    const worker = record();
    ledger.track(worker, file);
    ledger.forget(worker);
    ledger.delivered([{ record: worker, settlement: 1 }]);
    expect(JSON.parse(readFileSync(file, "utf8")).delivered).toBe(true);
  });

  it("binds an acknowledgement to the worker it was for, not to a display id a later worker reuses", () => {
    const ledger = new WorkerLedger();
    const old = record();
    ledger.track(old, join(dir, "old.worker.json"));
    ledger.forget(old);
    const fresh = record();
    ledger.track(fresh, join(dir, "fresh.worker.json"));
    ledger.delivered([{ record: old, settlement: 1 }]);
    expect(JSON.parse(readFileSync(join(dir, "fresh.worker.json"), "utf8")).delivered).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "old.worker.json"), "utf8")).delivered).toBe(true);
  });
});
