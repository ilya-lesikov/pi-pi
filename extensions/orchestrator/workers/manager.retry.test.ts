import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerManager, type WorkerManagerOptions } from "./manager.js";
import type { WorkerSession, WorkerSessionHooks, WorkerSpawnSpec } from "./types.js";

/** A session whose every run ends on the error `errors` holds at that moment, or cleanly once it is empty. */
function fakeFactory() {
  const sessions: Array<{ hooks: WorkerSessionHooks; runs: string[]; errors: Array<string | undefined>; end(text?: string): void; aborted: number }> = [];
  const factory = vi.fn(async (_spec: WorkerSpawnSpec, hooks: WorkerSessionHooks): Promise<WorkerSession> => {
    let resolve: () => void = () => {};
    let error: string | undefined;
    let text = "";
    const entry = {
      hooks,
      runs: [] as string[],
      errors: [] as Array<string | undefined>,
      aborted: 0,
      end(next = "") {
        error = entry.errors.shift();
        text = next;
        resolve();
      },
    };
    sessions.push(entry);
    return {
      run: (prompt) => { entry.runs.push(prompt); return new Promise<void>((done) => { resolve = done; }); },
      steer() {},
      interruptTool: () => false,
      abort() { entry.aborted++; },
      dispose() {},
      setModel: async () => true,
      lastAssistantText: () => text,
      lastError: () => error,
      leftUnretried: (failure) => !/handled by pi/.test(failure),
      contextPercent: () => undefined,
      transcript: () => [],
    };
  });
  return { factory, sessions };
}

const spec = (): WorkerSpawnSpec => ({ type: "task", description: "do it", prompt: "go", model: "p/m", thinking: "high", notify: "wake" });

function manager(factory: WorkerManagerOptions["createSession"], overrides: Partial<WorkerManagerOptions> = {}) {
  return new WorkerManager({
    createSession: factory,
    maxConcurrent: () => 2,
    stallWarnMs: () => 1_000,
    stopGraceMs: 50,
    tickMs: 500,
    isTransientError: (error) => /403|503/.test(error),
    errorRetryDelaysMs: [15_000, 60_000, 180_000],
    ...overrides,
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("WorkerManager — a model call that failed on a transient provider error", () => {
  async function failing(errors: string[], overrides: Partial<WorkerManagerOptions> = {}) {
    const { factory, sessions } = fakeFactory();
    const workers = manager(factory, overrides);
    const events: string[] = [];
    workers.subscribe((event) => events.push(event.type));
    const record = workers.spawn(spec());
    await vi.advanceTimersByTimeAsync(0);
    const session = sessions[0]!;
    session.errors.push(...errors);
    session.end();
    await vi.advanceTimersByTimeAsync(0);
    return { workers, record, session, events };
  }

  it("continues the same session after a backoff, staying active meanwhile, and completes", async () => {
    const { record, session, workers, events } = await failing(["403 forbidden\n"]);
    expect(record.status).toBe("running");
    expect(workers.active()).toEqual([record]);
    expect(record.step?.label).toBe("retrying after provider error (1/3): 403 forbidden");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(session.runs).toHaveLength(1);
    // Waiting out a backoff is not silence: no stall warning.
    expect(events).not.toContain("stall_warning");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.runs).toEqual(["go", expect.stringContaining("failed with a provider error (403 forbidden)")]);
    session.hooks.submitResult({ status: "done", summary: "did it", body: "b" });
    session.end("did it");
    await vi.advanceTimersByTimeAsync(0);
    expect(record.status).toBe("completed");
    expect(record.error).toBeUndefined();
  });

  it("fails with the last error once the attempts run out, about five minutes in", async () => {
    const { record, session } = await failing(["503 overloaded", "503 overloaded", "503 overloaded", "503 overloaded"]);
    for (const wait of [15_000, 60_000, 180_000]) {
      await vi.advanceTimersByTimeAsync(wait);
      expect(record.status).toBe("running");
      session.end();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(session.runs).toHaveLength(4);
    expect(record.status).toBe("failed");
    expect(record.error).toBe("503 overloaded");
  });

  it("fails at once on an error the session's own retry already gave up on", async () => {
    const { record, session } = await failing(["503 handled by pi"]);
    expect(record.status).toBe("failed");
    expect(session.runs).toHaveLength(1);
  });

  it("fails at once on an error that is not transient", async () => {
    const { record, session } = await failing(["400 invalid request"]);
    expect(record.status).toBe("failed");
    expect(session.runs).toHaveLength(1);
    // The same worker on a transient error would still be running here.
    const transient = await failing(["403 forbidden"]);
    expect(transient.record.status).toBe("running");
  });

  it.each([
    ["stop", "stopped"],
    ["kill", "killed"],
  ] as const)("settles at once when a %s comes during the backoff, and never continues", async (how, status) => {
    const { record, session, workers } = await failing(["403 forbidden"]);
    workers[how](record.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(record.status).toBe(status);
    expect(record.error).toBeTruthy();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(session.runs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives each run its own attempts", async () => {
    const { record, session, workers } = await failing(["403 forbidden", "400 nope"]);
    await vi.advanceTimersByTimeAsync(15_000);
    session.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(record.status).toBe("failed");
    expect(workers.resume(record.id, "again")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    session.errors.push("403 forbidden");
    session.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(record.step?.label).toContain("(1/3)");
  });
});
