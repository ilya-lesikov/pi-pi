import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildSessionEnv } from "./session.js";

const childEnv = vi.hoisted(() => ({ value: null as ChildSessionEnv | null }));
vi.mock("./session.js", () => ({
  createChildSessionFactory: (env: ChildSessionEnv) => {
    childEnv.value = env;
    return async () => { throw new Error("no real sessions in this test"); };
  },
}));

import { getDefaultConfig } from "../config.js";
import { registerAgentDefinitions } from "../agents/registry.js";
import { configureRouting, setCatalog } from "../routing.js";
import { createWorkers, recoveringWorkers, registerWorkerToolsFor, resumeInPlace, resumeOnNewRouting, type WorkerHooks } from "./index.js";
import { WORKER_MESSAGE_TYPE } from "./delivery.js";
import { attachHost } from "../notices.js";
import type { WorkerRecord, WorkerSession, WorkerSessionHooks, WorkerSpawnSpec } from "./types.js";

const TRACER_KEY = Symbol.for("pi-pi:tracer");

function fakeFactory() {
  const sessions: Array<{ hooks: WorkerSessionHooks; finish(): void; fail(error: Error): void; error?: string; setModel: ReturnType<typeof vi.fn> }> = [];
  const factory = vi.fn(async (_spec: WorkerSpawnSpec, hooks: WorkerSessionHooks): Promise<WorkerSession> => {
    let resolve: () => void = () => {};
    let reject: (error: Error) => void = () => {};
    const entry = {
      hooks,
      finish: () => resolve(),
      fail: (error: Error) => reject(error),
      error: undefined as string | undefined,
      setModel: vi.fn(async () => true),
    };
    sessions.push(entry);
    return {
      run: () => new Promise<void>((done, failed) => { resolve = done; reject = failed; }),
      steer() {},
      interruptTool: () => false,
      abort() { resolve(); },
      dispose() {},
      setModel: entry.setModel,
      lastAssistantText: () => "all done",
      lastError: () => entry.error,
      contextPercent: () => undefined,
      transcript: () => [],
    };
  });
  return { factory, sessions };
}

function workerHooks(overrides: Partial<WorkerHooks> = {}): WorkerHooks {
  return {
    preloadSkills: vi.fn(() => []),
    refreshDefinitions: vi.fn(),
    childExtension: vi.fn(),
    onSettled: vi.fn(),
    onProviderFailure: vi.fn(async () => false),
    onChange: vi.fn(),
    ...overrides,
  };
}

function orchestrator(overrides: Record<string, unknown> = {}) {
  const sent: Array<{ message: any; options: any }> = [];
  const tools = new Map<string, any>();
  const ctx = { isIdle: () => true, hasPendingMessages: () => false, ui: { getEditorText: () => "" }, modelRegistry: { registry: true } };
  const value: any = {
    cwd: "/repo",
    config: getDefaultConfig(),
    lastCtx: ctx,
    mainTurnInFlight: false,
    modelSwitchInFlight: false,
    interactivePromptOpen: false,
    workers: null,
    workerDelivery: null,
    pi: {
      sendMessage: (message: any, options: any) => sent.push({ message, options }),
      registerTool: (tool: any) => tools.set(tool.name, tool),
    },
    ...overrides,
  };
  return { orchestrator: value, sent, tools, ctx };
}

function spec(overrides: Partial<WorkerSpawnSpec> = {}): WorkerSpawnSpec {
  return { type: "explore", description: "look", prompt: "find it", model: "p/m", thinking: "high", notify: "wake", ...overrides };
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function definition(type: string, frontmatter: Partial<{ model: string; ref: string; tools: string; thinking: string }> = {}) {
  return { type, variant: null, frontmatter: { description: type, tools: "read, grep", model: "p/m", thinking: "medium", ...frontmatter }, prompt: `You are ${type}.` };
}

beforeEach(() => {
  vi.useFakeTimers();
  configureRouting(getDefaultConfig());
  setCatalog(["p/m", "p/n"]);
  registerAgentDefinitions([definition("explore"), definition("task", { model: "p/n" })]);
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any)[TRACER_KEY];
});

describe("createWorkers", () => {
  it("builds child sessions from the root session's registry, the role's tools and the configured bash timeout", () => {
    const hooks = workerHooks();
    const { orchestrator: orch, ctx } = orchestrator();
    orch.config.performance.internals.workerBashTimeout = 90_400;
    createWorkers(orch, hooks);
    const env = childEnv.value!;
    expect(env.cwd).toBe("/repo");
    expect(env.modelRegistry()).toBe(ctx.modelRegistry);
    expect(env.toolNames(spec())).toEqual(["read", "grep"]);
    expect(env.toolNames(spec({ type: "nobody" }))).toEqual([]);
    expect(env.bashTimeoutSec()).toBe(90.4);
    // Under half a second is still a timeout, not none.
    orch.config.performance.internals.workerBashTimeout = 300;
    expect(env.bashTimeoutSec()).toBe(0.3);
    orch.config = null;
    expect(env.bashTimeoutSec()).toBe(0);
    const prompt = env.systemPrompt(spec());
    expect(prompt).toContain('<active_agent name="explore"/>');
    expect(prompt).toContain("Working directory: /repo");
    expect(prompt).toContain("You are explore.");
    expect(prompt).toContain("<worker_channel>");
    expect(prompt).toMatch(/Calls that do not depend on each other go in the same step/);
    env.childExtension("child-pi" as any);
    expect(hooks.childExtension).toHaveBeenCalledWith("child-pi");
  });

  it("gives a worker the project's context files once, under the root's toggles", () => {
    const root = mkdtempSync(join(tmpdir(), "pp-worker-context-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    try {
      const project = join(root, "project");
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "AGENTS.md"), "Use tabs.");
      writeFileSync(join(project, "CLAUDE.md"), "Run make test.");
      const { orchestrator: orch } = orchestrator({ cwd: project });
      createWorkers(orch, workerHooks());
      const prompt = childEnv.value!.systemPrompt(spec());
      expect(prompt).toContain(`<project_context>\n<context_file scope="project" type="agents" source="${join(project, "AGENTS.md")}">\nUse tabs.\n</context_file>`);
      expect(prompt.split("Use tabs.")).toHaveLength(2);
      expect(prompt).toContain("Run make test.");
      orch.config.contextInjection.projectClaude = false;
      expect(childEnv.value!.systemPrompt(spec())).not.toContain("Run make test.");
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("puts each worker reply's usage on the root session's bill", async () => {
    const { factory, sessions } = fakeFactory();
    const appendUsage = vi.fn();
    const base = orchestrator();
    const { orchestrator: orch } = orchestrator({ pi: { ...base.orchestrator.pi, appendUsage } });
    const { manager } = createWorkers(orch, workerHooks(), factory);
    manager.spawn(spec());
    await flush();
    const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };
    sessions[0]!.hooks.onUsage({ input: 10, cost: 0.5 }, { provider: "p", model: "m", usage });
    expect(appendUsage).toHaveBeenCalledWith({ kind: "subagent", provider: "p", model: "m", usage, note: "explore" });
    expect(manager.list()[0]!.usage.cost).toBe(0.5);
  });

  it("limits concurrency to the configured maximum", async () => {
    const { factory } = fakeFactory();
    const { orchestrator: orch } = orchestrator();
    orch.config.agents.maxConcurrentSubagents = 1;
    const { manager } = createWorkers(orch, workerHooks(), factory);
    manager.spawn(spec());
    const second = manager.spawn(spec());
    expect(second.status).toBe("queued");
  });

  it("wakes an idle parent with a settled worker's result and tells the host about the change", async () => {
    const { factory, sessions } = fakeFactory();
    const hooks = workerHooks();
    const { orchestrator: orch, sent } = orchestrator();
    const { manager } = createWorkers(orch, hooks, factory);
    const record = manager.spawn(spec());
    await flush();
    sessions[0]!.finish();
    await flush();
    expect(record.status).toBe("completed");
    expect(hooks.onSettled).toHaveBeenCalledWith(record);
    expect(hooks.onChange).toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message.customType).toBe(WORKER_MESSAGE_TYPE);
    expect(sent[0]!.options).toEqual({ triggerTurn: true });
    expect(sent[0]!.message.content.split("\n").at(-1)).toBe("Slots: 0/7 running, 0 queued.");
  });

  it("hides the update from bb, which would show its raw text, while still sending it to the model", async () => {
    process.env.BB_THREAD_ID = "thr_1";
    attachHost({ mode: "rpc" });
    try {
      const { factory, sessions } = fakeFactory();
      const { orchestrator: orch, sent } = orchestrator();
      const { manager } = createWorkers(orch, workerHooks(), factory);
      manager.spawn(spec());
      await flush();
      sessions[0]!.finish();
      await flush();
      vi.advanceTimersByTime(300);
      expect(sent[0]!.message).toMatchObject({ customType: WORKER_MESSAGE_TYPE, display: false });
    } finally {
      delete process.env.BB_THREAD_ID;
      attachHost({ mode: "tui" });
    }
  });

  it("steers a result into a running main turn", async () => {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch, sent } = orchestrator({ mainTurnInFlight: true });
    const { manager } = createWorkers(orch, workerHooks(), factory);
    manager.spawn(spec());
    await flush();
    sessions[0]!.finish();
    await flush();
    vi.advanceTimersByTime(300);
    expect(sent[0]!.options).toEqual({ deliverAs: "steer" });
  });

  it.each([
    ["a dialog is open", (o: any) => { o.interactivePromptOpen = true; }],
    ["the model is switching", (o: any) => { o.modelSwitchInFlight = true; }],
    ["messages are pending", (o: any) => { o.lastCtx.hasPendingMessages = () => true; }],
    ["the user is typing", (o: any) => { o.lastCtx.ui.getEditorText = () => "half a sentence"; }],
    ["there is no session context", (o: any) => { o.lastCtx = null; }],
  ])("holds the wake while %s", async (_name, block) => {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch, sent } = orchestrator();
    const { manager } = createWorkers(orch, workerHooks(), factory);
    manager.spawn(spec());
    await flush();
    sessions[0]!.finish();
    await flush();
    const saved = orch.lastCtx;
    block(orch);
    vi.advanceTimersByTime(300);
    expect(sent).toHaveLength(0);
    orch.lastCtx = { ...saved, hasPendingMessages: () => false, ui: { getEditorText: () => "  " } };
    orch.interactivePromptOpen = false;
    orch.modelSwitchInFlight = false;
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
  });

  it("holds delivery while the host is between turns, then delivers", async () => {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch, sent } = orchestrator();
    let idle = false;
    orch.lastCtx.isIdle = () => idle;
    const { manager } = createWorkers(orch, workerHooks(), factory);
    manager.spawn(spec());
    await flush();
    sessions[0]!.finish();
    await flush();
    vi.advanceTimersByTime(300);
    expect(sent).toHaveLength(0);
    idle = true;
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
  });

  it("delivers a question and a stall warning, but not a start phase", async () => {
    const { factory, sessions } = fakeFactory();
    const hooks = workerHooks();
    const { orchestrator: orch, sent } = orchestrator();
    orch.config.performance.internals.workerStallWarn = 1000;
    const { manager } = createWorkers(orch, hooks, factory);
    manager.spawn(spec());
    await flush();
    sessions[0]!.hooks.onEvent();
    vi.mocked(hooks.onChange).mockClear();
    manager.tick();
    expect(hooks.onChange).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 2000);
    manager.tick();
    expect(hooks.onChange).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    expect(sent.at(-1)!.message.details.items.map((item: any) => item.kind)).toEqual(["stall"]);
    void sessions[0]!.hooks.askParent("which db?", undefined);
    vi.advanceTimersByTime(300);
    expect(sent.at(-1)!.message.details.items.map((item: any) => item.kind)).toEqual(["question"]);
  });

  it("traces the worker's life when a tracer is installed", async () => {
    const tracer = { openSubagent: vi.fn(), traceSubagent: vi.fn() };
    (globalThis as any)[TRACER_KEY] = tracer;
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch } = orchestrator();
    const { manager } = createWorkers(orch, workerHooks(), factory);
    const record = manager.spawn(spec({ parentToolCallId: "call-1" }));
    expect(tracer.openSubagent).toHaveBeenCalledWith({ subagentId: record.id, type: "explore", description: "look", parentToolCallId: "call-1", depth: 1 });
    await flush();
    sessions[0]!.finish();
    await flush();
    const kinds = tracer.traceSubagent.mock.calls.map(([, kind]) => kind);
    expect(kinds).toContain("subagent_phase");
    expect(tracer.traceSubagent).toHaveBeenCalledWith(record.id, "subagent_settled", expect.objectContaining({ status: "completed", toolUses: 0, modelId: "p/m" }));
  });

  describe("a worker that failed with an error", () => {
    async function failed(onProviderFailure: WorkerHooks["onProviderFailure"]) {
      const { factory, sessions } = fakeFactory();
      const { orchestrator: orch, sent } = orchestrator();
      const hooks = workerHooks({ onProviderFailure: vi.fn(onProviderFailure) });
      const { manager } = createWorkers(orch, hooks, factory);
      const record = manager.spawn(spec());
      await flush();
      sessions[0]!.fail(new Error("429 rate limited"));
      await flush();
      expect(hooks.onProviderFailure).toHaveBeenCalledWith(record);
      return { record, sent, manager };
    }

    it("is not reported when it was resumed on another provider", async () => {
      const { sent, record } = await failed(async (r) => { r.status = "running"; return true; });
      vi.advanceTimersByTime(60_000);
      expect(sent).toHaveLength(0);
      expect(record.status).toBe("running");
    });

    it("is reported when the routing could not move", async () => {
      const { sent, record } = await failed(async () => false);
      expect(record.status).toBe("failed");
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.message.content).toContain("429 rate limited");
    });

    it("is reported when handling the failure throws", async () => {
      const { sent } = await failed(async () => { throw new Error("boom"); });
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(1);
    });

    // A stop or a kill takes the pending retry back: the failure goes out now,
    // and nothing holds the parent for it any more.
    it.each(["stop", "kill"] as const)("is reported at once when a %s cancels its recovery", async (how) => {
      const { sent, record, manager } = await failed(() => new Promise<boolean>(() => {}));
      expect(recoveringWorkers()).toBe(1);
      manager[how](record.id);
      expect(recoveringWorkers()).toBe(0);
      await vi.advanceTimersByTimeAsync(300);
      expect(sent).toHaveLength(1);
    });

    it("leaves nothing recovering once its manager shuts down", async () => {
      const { manager } = await failed(() => new Promise<boolean>(() => {}));
      manager.shutdown();
      expect(recoveringWorkers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("is reported once the routing decision takes too long", async () => {
      const { sent } = await failed(() => new Promise<boolean>(() => {}));
      vi.advanceTimersByTime(29_000);
      expect(sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_300);
      expect(sent).toHaveLength(1);
    });
  });
});

describe("resumeOnNewRouting", () => {
  async function failedWorker() {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch } = orchestrator();
    const { manager } = createWorkers(orch, workerHooks(), factory);
    const record = manager.spawn(spec());
    await flush();
    sessions[0]!.fail(new Error("refused"));
    await flush();
    // As the recovery that calls it would: the stub hook already decided.
    manager.beginRecovery(record.id, () => {});
    return { manager, record };
  }

  it("moves a refused worker onto its role's current model and resumes it in place, once", async () => {
    const { manager, record } = await failedWorker();
    registerAgentDefinitions([definition("explore", { model: "p/n" })]);
    const retried = new Set<string>();
    const setModel = vi.fn(async () => true);
    expect(await resumeOnNewRouting(manager, record, retried, setModel)).toBe(true);
    expect(setModel).toHaveBeenCalledWith(record, "p/n");
    expect(record.modelId).toBe("p/n");
    expect(record.spec.model).toBe("p/n");
    expect(record.status).not.toBe("failed");
    expect(retried.has(record.id)).toBe(true);
    record.status = "failed";
    expect(await resumeOnNewRouting(manager, record, retried, setModel)).toBe(false);
  });

  it("leaves the worker failed when there is nowhere else to go", async () => {
    const { manager, record } = await failedWorker();
    const setModel = vi.fn(async () => true);
    expect(await resumeOnNewRouting(manager, record, new Set(), setModel)).toBe(false);
    registerAgentDefinitions([]);
    expect(await resumeOnNewRouting(manager, record, new Set(), setModel)).toBe(false);
    expect(setModel).not.toHaveBeenCalled();
    registerAgentDefinitions([definition("explore", { model: "p/n" })]);
    expect(await resumeOnNewRouting(manager, record, new Set(), async () => false)).toBe(false);
    expect(record.modelId).toBe("p/m");
    expect(record.status).toBe("failed");
  });

  it("does not touch a worker that is not failed", async () => {
    const { manager, record } = await failedWorker();
    record.status = "completed";
    registerAgentDefinitions([definition("explore", { model: "p/n" })]);
    const setModel = vi.fn(async () => true);
    expect(await resumeOnNewRouting(manager, record, new Set(), setModel)).toBe(false);
    expect(setModel).not.toHaveBeenCalled();
  });

  it("does not resume a worker whose recovery was cancelled while its model was being set", async () => {
    const { manager, record } = await failedWorker();
    registerAgentDefinitions([definition("explore", { model: "p/n" })]);
    const setModel = vi.fn(async () => { manager.kill(record.id); return true; });
    const retried = new Set<string>();
    expect(await resumeOnNewRouting(manager, record, retried, setModel)).toBe(false);
    expect(record.status).toBe("failed");
    // Nothing moved it: it is not counted as moved, nor recorded on the new model.
    expect(retried.has(record.id)).toBe(false);
    expect(record.modelId).toBe("p/m");
    expect(record.spec.model).toBe("p/m");
  });
});

describe("resumeInPlace", () => {
  it("resumes a failed worker on the model it failed on, once", async () => {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch } = orchestrator();
    const { manager } = createWorkers(orch, workerHooks(), factory);
    const record = manager.spawn(spec());
    await flush();
    sessions[0]!.fail(new Error("429 rate limited"));
    await flush();
    const retried = new Set<string>();
    expect(resumeInPlace(manager, record, new Set())).toBe(false);
    manager.beginRecovery(record.id, () => {});
    expect(resumeInPlace(manager, record, retried)).toBe(true);
    expect(record.modelId).toBe("p/m");
    expect(record.status).not.toBe("failed");
    expect(sessions[0]!.setModel).not.toHaveBeenCalled();
    record.status = "failed";
    expect(resumeInPlace(manager, record, retried)).toBe(false);
  });
});

describe("registerWorkerToolsFor", () => {
  function setup(hookOverrides: Partial<WorkerHooks> = {}, orchOverrides: Record<string, unknown> = {}) {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch, tools, sent } = orchestrator(orchOverrides);
    const hooks = workerHooks(hookOverrides);
    const { manager, delivery } = createWorkers(orch, hooks, factory);
    orch.workers = manager;
    orch.workerDelivery = delivery;
    registerWorkerToolsFor(orch, hooks);
    const spawn = (params: Record<string, unknown>, ctx?: any) => tools.get("Agent").execute("call-7", params, undefined, undefined, ctx);
    return { orch, tools, hooks, manager, sessions, spawn, sent };
  }

  it("spawns a worker with the role's model, the preloaded skills ahead of the prompt, and the caller's tool call id", async () => {
    const { spawn, manager, hooks } = setup({ preloadSkills: vi.fn(() => ["<skill>a</skill>"]) });
    const result = await spawn({ subagent_type: "Explore", description: "d".repeat(200), prompt: "find it", skills: ["a"], notify: "silent" });
    expect(result.isError).toBeUndefined();
    expect(hooks.preloadSkills).toHaveBeenCalledWith(["a"]);
    const record = manager.list()[0]!;
    expect(record.spec).toEqual({
      type: "explore",
      description: "d".repeat(120),
      prompt: "<skill>a</skill>\n\nfind it",
      model: "p/m",
      thinking: "medium",
      notify: "silent",
      parentToolCallId: "call-7",
    });
  });

  it("asks a reviewer for findings and defaults to waking the parent", async () => {
    const { spawn, manager, orch } = setup();
    const reviewer = `reviewer_${orch.config.agents.subagents.pools.reviewers[0].model.replace(/[/:]/g, "-")}_high`;
    registerAgentDefinitions([definition(reviewer)]);
    await spawn({ subagent_type: reviewer, description: "review", prompt: "p" });
    expect(manager.list()[0]!.spec).toMatchObject({ type: reviewer, resultSchema: "findings", notify: "wake" });
  });

  it("refuses an unknown type, listing the valid ones", async () => {
    const { spawn, manager } = setup();
    const result = await spawn({ subagent_type: "wizard", description: "d", prompt: "p" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^subagent_type must be one of: explore, librarian, task/);
    expect(manager.list()).toHaveLength(0);
  });

  it("refuses when the configuration did not load", async () => {
    const { spawn } = setup({}, { config: null });
    const result = await spawn({ subagent_type: "explore", description: "d", prompt: "p" });
    expect(result.content[0].text).toBe("Workers are unavailable: the configuration did not load.");
  });

  it("refuses a valid type whose definition is not registered yet", async () => {
    const { spawn } = setup();
    const result = await spawn({ subagent_type: "librarian", description: "d", prompt: "p" });
    expect(result.content[0].text).toBe("librarian is not registered yet; try again in a moment.");
  });

  it("passes on the skill preload's refusal", async () => {
    const { spawn } = setup({ preloadSkills: () => "Skill x is not usable by subagents." });
    const result = await spawn({ subagent_type: "explore", description: "d", prompt: "p" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Skill x is not usable by subagents.");
  });

  it("refreshes definitions once for a role whose model has gone, and spawns on the refreshed one", async () => {
    registerAgentDefinitions([definition("explore", { model: "p/gone", ref: "claude/opus" })]);
    const refreshDefinitions = vi.fn(() => registerAgentDefinitions([definition("explore", { model: "p/n", ref: "claude/opus" })]));
    const { spawn, manager } = setup({ refreshDefinitions });
    const ctx = { ctx: true };
    await spawn({ subagent_type: "explore", description: "d", prompt: "p" }, ctx);
    expect(refreshDefinitions).toHaveBeenCalledWith(ctx);
    expect(manager.list()[0]!.spec.model).toBe("p/n");
  });

  it("explains the routing when a role still has no model after a refresh", async () => {
    registerAgentDefinitions([definition("explore", { model: "p/gone", ref: "p/gone" })]);
    const { spawn, hooks, orch } = setup();
    const result = await spawn({ subagent_type: "explore", description: "d", prompt: "p" });
    expect(hooks.refreshDefinitions).toHaveBeenCalledWith(orch.lastCtx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("explore has no model to run on right now (p/gone):");
    expect(result.content[0].text).toContain("pinned p/gone");
  });

  it("marks a settlement a tool showed as delivered and drops it from the push queue", async () => {
    const { spawn, tools, sessions, manager, sent } = setup();
    await spawn({ subagent_type: "explore", description: "d", prompt: "p" });
    await flush();
    sessions[0]!.finish();
    await flush();
    const record = manager.list()[0]!;
    expect(record.undelivered).toBe(true);
    await tools.get("agent_status").execute("s", { id: record.id });
    expect(record.undelivered).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(sent).toHaveLength(0);
  });

  it("drops a question a wait already showed from the push queue without touching settlements", async () => {
    const { spawn, tools, sessions, manager, sent } = setup();
    await spawn({ subagent_type: "explore", description: "d", prompt: "p" });
    await flush();
    void sessions[0]!.hooks.askParent("which?", undefined);
    const outcome = await tools.get("agent_wait").execute("w", { ids: [manager.list()[0]!.id], timeout_sec: 1 });
    expect(outcome.details.kind).toBe("question");
    vi.advanceTimersByTime(2000);
    expect(sent).toHaveLength(0);
  });

  it("has nothing to consume once the session's workers are gone", async () => {
    const { spawn, orch } = setup();
    orch.workers = null;
    orch.workerDelivery = null;
    const result = await spawn({ subagent_type: "explore", description: "d", prompt: "p" });
    expect(result.content[0].text).toBe("Workers are unavailable: the session is not ready.");
  });
});

describe("Paseo sub-agent cards", () => {
  afterEach(() => { delete process.env.PASEO_AGENT_ID; });

  it("sends a hidden lifecycle message per settlement under Paseo, and nothing elsewhere", async () => {
    for (const paseo of [false, true]) {
      if (paseo) process.env.PASEO_AGENT_ID = "a";
      const { factory, sessions } = fakeFactory();
      const sendMessage = vi.fn();
      const hooks = workerHooks({ sendMessage });
      const { orchestrator: orch } = orchestrator();
      const { manager } = createWorkers(orch, hooks, factory);
      manager.spawn(spec());
      await flush();
      sessions[0]!.finish();
      await flush();
      expect(sendMessage.mock.calls.length).toBe(paseo ? 1 : 0);
      if (paseo) expect(sendMessage.mock.calls[0]![0]).toEqual({ customType: "subagent-notification", content: "", display: false, details: { id: "explore-1", status: "completed", description: "look" } });
    }
  });

  it("sends a run's final status with its own file before a resumed run's update", async () => {
    process.env.PASEO_AGENT_ID = "a";
    const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const cwd = mkdtempSync(join(tmpdir(), "pp-paseo-"));
    mkdirSync(join(cwd, ".pp"));
    try {
      const { factory, sessions } = fakeFactory();
      const sendMessage = vi.fn();
      const { orchestrator: orch } = orchestrator();
      orch.cwd = cwd;
      orch.lastCtx.sessionManager = { getSessionId: () => "s" };
      const { manager } = createWorkers(orch, workerHooks({ sendMessage }), factory);
      const record = manager.spawn(spec());
      await flush();
      sessions[0]!.hooks.onMessage?.({ role: "assistant", content: [{ type: "text", text: "first run" }] });
      sessions[0]!.finish();
      await flush();
      // Resumed before the first run's transcript has necessarily drained.
      manager.send(record.id, "more");
      // Real fs writes underneath: wait on real time, not the file's fake timers.
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const details = sendMessage.mock.calls.map((call) => call[0].details);
      expect(details[0]).toMatchObject({ status: "completed", outputFile: join(cwd, ".pp", "workers", "s", "explore-1.jsonl") });
      expect(details[1]).toMatchObject({ status: "running", outputFile: join(cwd, ".pp", "workers", "s", "explore-1-2.jsonl") });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// A pi process that replaced this one for the same session (bb restarts it)
// must still hear what the previous one's workers did.
describe("workers across pi processes of one session", () => {
  let cwd: string;
  const ledgerFile = (name: string) => join(cwd, ".pp", "workers", "s", `${name}.worker.json`);
  const read = (name: string) => JSON.parse(readFileSync(ledgerFile(name), "utf8"));

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pp-ledger-"));
    mkdirSync(join(cwd, ".pp"));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function processOf() {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch, sent } = orchestrator();
    orch.cwd = cwd;
    orch.lastCtx.sessionManager = { getSessionId: () => "s" };
    const workers = createWorkers(orch, workerHooks(), factory);
    return { ...workers, sessions, sent };
  }

  /** What a process leaves behind once its workers' transcripts are on disk. */
  async function settled(process: ReturnType<typeof processOf>) {
    await process.transcripts!.drainAll();
  }

  it("keeps a worker's state beside its transcript and marks it delivered once the parent took it in", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    expect(read("explore-1")).toMatchObject({ id: "explore-1", type: "explore", description: "look", status: "running", delivered: false, transcript: join(cwd, ".pp", "workers", "s", "explore-1.jsonl") });
    await flush();
    first.sessions[0]!.hooks.reportProgress("half way");
    expect(read("explore-1").progress).toBe("half way");
    first.sessions[0]!.hooks.submitResult({ status: "done", summary: "found it", body: "a.ts:1" });
    first.sessions[0]!.finish();
    await flush();
    expect(read("explore-1")).toMatchObject({ status: "completed", result: { summary: "found it" }, delivered: false });
    vi.advanceTimersByTime(300);
    expect(first.sent).toHaveLength(1);
    expect(read("explore-1").delivered).toBe(false);
    // Seen in the run, but pi writes the message to the session only after this event.
    first.delivery.confirm(first.sent[0]!.message.details.deliveryId);
    expect(read("explore-1").delivered).toBe(false);
    first.delivery.commitAcks();
    expect(read("explore-1").delivered).toBe(true);
    // Nothing left for a later process to report.
    const second = processOf();
    expect(second.manager.list()).toEqual([]);
    vi.advanceTimersByTime(2000);
    expect(second.sent).toHaveLength(0);
  });

  it("hands a result the earlier process never delivered to the new one, labelled recovered, once", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.hooks.submitResult({ status: "done", summary: "found it", body: "a.ts:1" });
    first.sessions[0]!.finish();
    await flush();
    await settled(first);
    // The process is replaced before the update goes out.
    first.delivery.close();
    const second = processOf();
    const recovered = second.manager.list();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ id: "explore-1", status: "completed", recovered: "result", result: { summary: "found it" } });
    vi.advanceTimersByTime(300);
    expect(second.sent).toHaveLength(1);
    const content = second.sent[0]!.message.content as string;
    expect(content).toContain("completed (recovered)");
    expect(content).toContain("found it");
    expect(content).toContain(join(cwd, ".pp", "workers", "s", "explore-1.jsonl"));
    second.delivery.confirm(second.sent[0]!.message.details.deliveryId);
    second.delivery.commitAcks();
    expect(read("explore-1").delivered).toBe(true);
    const third = processOf();
    expect(third.manager.list()).toEqual([]);
  });

  it("marks a recovered result delivered when agent_status shows it, and lists it as recovered", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.finish();
    await flush();
    first.delivery.close();
    const { orchestrator: orch, tools } = orchestrator();
    orch.cwd = cwd;
    orch.lastCtx.sessionManager = { getSessionId: () => "s" };
    const { manager, delivery } = createWorkers(orch, workerHooks(), fakeFactory().factory);
    orch.workers = manager;
    orch.workerDelivery = delivery;
    registerWorkerToolsFor(orch, workerHooks());
    const list = await tools.get("agent_status").execute("s", {});
    expect(list.content[0].text).toContain("explore-1 [completed (recovered)]");
    const shown = await tools.get("agent_status").execute("s", { id: "explore-1" });
    expect(shown.content[0].text).toContain("Model: p/m");
    // Not before the tool result is on record.
    expect(read("explore-1").delivered).toBe(false);
    delivery.commitAcks();
    expect(read("explore-1").delivered).toBe(true);
  });

  it("reports a worker the earlier process left running as interrupted, with its transcript and last progress", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.hooks.reportProgress("read the logs");
    await settled(first);
    // The process dies mid-run: nothing settles it.
    first.delivery.close();
    const dead = read("explore-1");
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...dead, pid: 2 ** 22 + 1 }));
    const second = processOf();
    const [record] = second.manager.list();
    expect(record).toMatchObject({ status: "failed", recovered: "interrupted" });
    vi.advanceTimersByTime(300);
    const content = second.sent[0]!.message.content as string;
    expect(content).toContain("interrupted (recovered)");
    expect(content).toContain("last progress: read the logs");
    expect(content).toContain(`Transcript: ${join(cwd, ".pp", "workers", "s", "explore-1.jsonl")}`);
    second.delivery.confirm(second.sent[0]!.message.details.deliveryId);
    second.delivery.commitAcks();
    expect(processOf().manager.list()).toEqual([]);
  });

  const parentStart = () => Date.parse(execFileSync("ps", ["-o", "lstart=", "-p", String(process.ppid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim());

  it("leaves a worker running in another live process to it, and reports it once that process is gone", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    const running = { ...read("explore-1"), pid: process.ppid, start: parentStart() };
    writeFileSync(ledgerFile("explore-1"), JSON.stringify(running));
    const second = processOf();
    expect(second.manager.list()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.manager.list()).toEqual([]);
    // Its owner dies.
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...running, pid: 2 ** 22 + 1 }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.manager.list().map((record) => record.recovered)).toEqual(["interrupted"]);
    // Nothing more to watch: no timer is left behind.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.manager.list()).toHaveLength(1);
  });

  it("leaves what another live process finished to it, and recovers it once that process is gone", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    const running = { ...read("explore-1"), pid: process.ppid, start: parentStart() };
    writeFileSync(ledgerFile("explore-1"), JSON.stringify(running));
    const second = processOf();
    expect(second.manager.list()).toEqual([]);
    const finished = { ...running, status: "completed", settlement: 1, result: { status: "done", summary: "late", body: "late" } };
    writeFileSync(ledgerFile("explore-1"), JSON.stringify(finished));
    await vi.advanceTimersByTimeAsync(30_000);
    // Still that process's to report: neither taken in nor written here.
    expect(second.manager.list()).toEqual([]);
    second.delivery.acknowledge([]);
    second.delivery.commitAcks();
    expect(read("explore-1")).toEqual(finished);
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...finished, pid: 2 ** 22 + 1 }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.manager.list()).toMatchObject([{ status: "completed", recovered: "result", result: { summary: "late" } }]);
  });

  it("keeps watching while another live process is in the session, for workers it starts later", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.finish();
    await flush();
    first.delivery.acknowledge(first.manager.list());
    first.delivery.commitAcks();
    const owner = { pid: process.ppid, start: parentStart() };
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...read("explore-1"), ...owner }));
    const second = processOf();
    await vi.advanceTimersByTimeAsync(30_000);
    // The other process starts a worker and dies with it unfinished.
    writeFileSync(ledgerFile("explore-9"), JSON.stringify({ ...read("explore-1"), id: "explore-9", status: "running", result: undefined, delivered: false, pid: 2 ** 22 + 1, start: 0 }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.manager.list().map((record) => [record.id, record.recovered])).toEqual([["explore-9", "interrupted"]]);
  });

  it("hands workers a session switch left behind to the next process, which reports them as interrupted", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.manager.shutdown();
    first.delivery.close();
    expect(read("explore-1")).toMatchObject({ status: "running", released: true, delivered: false });
    // Another process at the same pid, still alive in another session, does not hold it.
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...read("explore-1"), pid: process.ppid, start: parentStart() }));
    expect(processOf().manager.list().map((record) => record.recovered)).toEqual(["interrupted"]);
  });

  it("does not take a reused pid for the worker's owner", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...read("explore-1"), pid: process.ppid, start: parentStart() - 3_600_000 }));
    expect(processOf().manager.list().map((record) => record.recovered)).toEqual(["interrupted"]);
  });

  it("recovers a result submitted before its process died, as completed", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.hooks.submitResult({ status: "done", summary: "found it", body: "a.ts:1" });
    first.delivery.close();
    writeFileSync(ledgerFile("explore-1"), JSON.stringify({ ...read("explore-1"), pid: 2 ** 22 + 1 }));
    expect(processOf().manager.list()).toMatchObject([{ status: "completed", recovered: "result", result: { summary: "found it" } }]);
  });

  it("does not mark a newer settlement delivered on an older one's acknowledgement", async () => {
    const first = processOf();
    const record = first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.finish();
    await flush();
    // Seen by the parent, not yet on record when the worker is resumed and settles again.
    first.delivery.acknowledge([record]);
    expect(first.manager.resume(record.id, "again")).toBe(true);
    await flush();
    first.sessions[0]!.finish();
    await flush();
    first.delivery.commitAcks();
    expect(read("explore-1")).toMatchObject({ settlement: 2, delivered: false });
  });

  it("writes a resumed worker's new run at once, as not yet reported", async () => {
    const first = processOf();
    const record = first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.finish();
    await flush();
    first.delivery.acknowledge([record]);
    first.delivery.commitAcks();
    expect(read("explore-1")).toMatchObject({ status: "completed", delivered: true });
    expect(first.manager.resume(record.id, "again")).toBe(true);
    expect(read("explore-1")).toMatchObject({ status: "running", delivered: false });
  });

  it("recovers every unreported worker, in messages of a bounded size", async () => {
    const first = processOf();
    for (let i = 0; i < 60; i++) first.manager.spawn(spec());
    first.delivery.close();
    for (const name of readdirSync(join(cwd, ".pp", "workers", "s")).filter((file) => file.endsWith(".worker.json"))) {
      const file = join(cwd, ".pp", "workers", "s", name);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: 2 ** 22 + 1 }));
    }
    const second = processOf();
    expect(second.manager.list()).toHaveLength(60);
    second.delivery.flush();
    expect(second.sent[0]!.message.details.items).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.sent.flatMap((entry) => entry.message.details.items)).toHaveLength(60);
  });

  it("only reads an entry kept outside where this session now writes, and offers it again later", async () => {
    const home = process.env.HOME;
    process.env.HOME = cwd;
    try {
      const cached = join(cwd, ".cache", "pi-pi", "workers");
      const { factory } = fakeFactory();
      const { orchestrator: orch } = orchestrator();
      orch.cwd = cwd;
      orch.lastCtx.sessionManager = { getSessionId: () => "s" };
      const { transcriptRoots } = await import("./transcripts.js");
      const dir = join(transcriptRoots(cwd, cached)[1]!, "s");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "explore-1.worker.json");
      const text = JSON.stringify({ delivered: false, version: 1, id: "explore-1", type: "explore", description: "look", model: "p/m", status: "completed", settlement: 1, createdAt: 0, toolUses: 0, pid: 2 ** 22 + 1, start: 0 });
      writeFileSync(file, text);
      const { manager, delivery } = createWorkers(orch, workerHooks(), factory);
      expect(manager.list()).toMatchObject([{ id: "explore-1", recovered: "result" }]);
      delivery.acknowledge(manager.list());
      delivery.commitAcks();
      expect(readFileSync(file, "utf8")).toBe(text);
      expect(createWorkers(orch, workerHooks(), factory).manager.list()).toHaveLength(1);
    } finally {
      process.env.HOME = home;
    }
  });

  it("never gives a new worker the id of a recovered one, even after that one is let go of", async () => {
    const first = processOf();
    for (let i = 0; i < 3; i++) first.manager.spawn(spec());
    first.delivery.close();
    for (const name of readdirSync(join(cwd, ".pp", "workers", "s")).filter((file) => file.endsWith(".worker.json"))) {
      const file = join(cwd, ".pp", "workers", "s", name);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: 2 ** 22 + 1 }));
    }
    const second = processOf();
    expect(second.manager.list().map((record) => record.id).sort()).toEqual(["explore-1", "explore-2", "explore-3"]);
    // Reported, then let go of once the retention window has passed.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(second.sent.length).toBeGreaterThan(0);
    const fresh = second.manager.spawn(spec());
    expect(second.manager.list().map((record) => record.id)).toEqual([fresh.id]);
    expect(fresh.id).toBe("explore-4");
  });

  it("never lets two processes write one worker's file", async () => {
    const first = processOf();
    const second = processOf();
    first.manager.spawn(spec());
    second.manager.spawn(spec({ description: "other" }));
    const files = readdirSync(join(cwd, ".pp", "workers", "s")).filter((file) => file.endsWith(".worker.json"));
    expect(files).toHaveLength(2);
    expect(files.map((file) => JSON.parse(readFileSync(join(cwd, ".pp", "workers", "s", file), "utf8")).description).sort()).toEqual(["look", "other"]);
  });

  it("gives a new worker a fresh id and file beside a recovered one", async () => {
    const first = processOf();
    first.manager.spawn(spec());
    await flush();
    first.sessions[0]!.finish();
    await flush();
    await settled(first);
    first.delivery.close();
    const second = processOf();
    const fresh = second.manager.spawn(spec());
    expect(fresh.id).toBe("explore-2");
    expect(read("explore-1").status).toBe("completed");
    expect(read("explore-2").status).toBe("running");
  });
});

describe("a worker whose model call failed", () => {
  it("is always reported to the parent with the error, its model and its transcript", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pp-failed-"));
    mkdirSync(join(cwd, ".pp"));
    try {
      const { factory, sessions } = fakeFactory();
      const { orchestrator: orch, sent } = orchestrator();
      orch.cwd = cwd;
      orch.lastCtx.sessionManager = { getSessionId: () => "s" };
      const { manager } = createWorkers(orch, workerHooks({ onSettled: () => { throw new Error("usage tracker broke"); } }), factory);
      const record = manager.spawn(spec());
      await flush();
      sessions[0]!.error = "400 invalid request";
      sessions[0]!.finish();
      await flush();
      expect(record.status).toBe("failed");
      await vi.advanceTimersByTimeAsync(300);
      expect(sent).toHaveLength(1);
      const content = sent[0]!.message.content as string;
      expect(content).toContain("Error: 400 invalid request");
      expect(content).toContain("Model: p/m");
      expect(content).toContain(`Transcript: ${join(cwd, ".pp", "workers", "s", "explore-1.jsonl")}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("still points at a transcript that was cut off at its size cap", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pp-capped-"));
    mkdirSync(join(cwd, ".pp"));
    try {
      const { factory, sessions } = fakeFactory();
      const { orchestrator: orch, sent } = orchestrator();
      orch.cwd = cwd;
      orch.lastCtx.sessionManager = { getSessionId: () => "s" };
      const { manager, transcripts } = createWorkers(orch, workerHooks(), factory);
      const record = manager.spawn(spec());
      await flush();
      transcripts!.append(record.id, { role: "user", content: "x".repeat(21 * 1024 * 1024) });
      await transcripts!.drainAll();
      sessions[0]!.error = "400 invalid request";
      sessions[0]!.finish();
      await flush();
      await vi.advanceTimersByTimeAsync(300);
      expect(sent[0]!.message.content).toContain(`Transcript: ${join(cwd, ".pp", "workers", "s", "explore-1.jsonl")}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("is continued in place after a transient provider error instead of failing", async () => {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch, sent } = orchestrator();
    const hooks = workerHooks();
    const { manager } = createWorkers(orch, hooks, factory);
    const record = manager.spawn(spec());
    await flush();
    sessions[0]!.error = "403 forbidden\n";
    sessions[0]!.finish();
    await flush();
    expect(record.status).toBe("running");
    expect(record.step?.label).toContain("retrying after provider error (1/3)");
    sessions[0]!.error = undefined;
    await vi.advanceTimersByTimeAsync(15_000);
    sessions[0]!.finish();
    await flush();
    expect(record.status).toBe("completed");
    expect(hooks.onProviderFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(sent[0]!.message.content).not.toContain("403");
  });

  it("leaves a rate limit to the fallback's recovery", async () => {
    const { factory, sessions } = fakeFactory();
    const { orchestrator: orch } = orchestrator();
    const hooks = workerHooks();
    const { manager } = createWorkers(orch, hooks, factory);
    const record = manager.spawn(spec());
    await flush();
    sessions[0]!.error = "429 rate limited";
    sessions[0]!.finish();
    await flush();
    expect(record.status).toBe("failed");
    expect(hooks.onProviderFailure).toHaveBeenCalledWith(record);
  });
});
