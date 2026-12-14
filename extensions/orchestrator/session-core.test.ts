import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfig, normalizeConfigDurations } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import { clearPauses, forgetLastGood, isPaused, listPauses, pause, setCatalog, unpause } from "./routing.js";
import { classifyContinuation, isMainTurnStalled, preloadSkillsForSpawn, registerEventHandlers, registerLoadSkill, registerSubagentPromptcap, renderGenericPrompt, startWorkers } from "./event-handlers.js";
import { createUsageTracker } from "./usage-tracker.js";
import initExtension from "./index.js";
import { listAgentDefinitions } from "./agents/registry.js";
import { takenOverByFallback } from "./rate-limit-fallback.js";
import { setModelRegistry } from "./flant-infra.js";
import { attachHost } from "./notices.js";

const ORCHESTRATOR_KEY = Symbol.for("pi-pi:orchestrator-initialized");

function makePi(): any {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busHandlers = new Map<string, Array<(data: any) => any>>();
  return {
    handlers,
    busHandlers,
    events: {
      emit: vi.fn((channel: string, data: any) => {
        for (const handler of busHandlers.get(channel) ?? []) void handler(data);
      }),
      on: vi.fn((channel: string, handler: (data: any) => any) => {
        busHandlers.set(channel, [...(busHandlers.get(channel) ?? []), handler]);
        return () => busHandlers.set(channel, (busHandlers.get(channel) ?? []).filter((h) => h !== handler));
      }),
    },
    on: vi.fn((name: string, handler: (...args: any[]) => any) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    }),
    getAllTools: vi.fn(() => []),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerFlag: vi.fn(),
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
    sendUserMessage: vi.fn(),
    sendMessage: vi.fn(),
    registerMessageRenderer: vi.fn(),
    appendEntry: vi.fn(),
  };
}

async function emit(pi: any, name: string, event: any, ctx: any): Promise<void> {
  for (const handler of pi.handlers.get(name) ?? []) await handler(event, ctx);
}

/** Runs the registered Agent tool against a manager that records spawns instead of running them. */
async function spawnThroughTool(pi: any, orchestrator: Orchestrator, params: Record<string, unknown>, ctx: any = {}): Promise<{ result: any; spawned: any[] }> {
  const spawned: any[] = [];
  orchestrator.workers = { spawn: (spec: any) => { spawned.push(spec); return { id: `w-${spawned.length}`, status: "running" }; }, slots: () => ({ running: spawned.length, max: 7, queued: 0 }), hasSpawned: () => spawned.length > 0, list: () => [] } as any;
  const tool = pi.registerTool.mock.calls.map((call: any[]) => call[0]).find((entry: any) => entry.name === "Agent");
  const result = await tool.execute("call-1", params, undefined, undefined, ctx);
  return { result, spawned };
}

/** A root session with event handlers registered and workers backed by scripted sessions. */
function workerHarness(session: { setModel?: (spec: string) => Promise<boolean>; lastError?: () => string | undefined } = {}) {
  const pi = makePi();
  const orchestrator = new Orchestrator(pi);
  orchestrator.config = normalizeConfigDurations(getDefaultConfig());
  const sessions: Array<{ hooks: any; finish(text: string): void; disposed: boolean; runs: string[] }> = [];
  orchestrator.workerSessionFactory = async (_spec, hooks) => {
    let resolve: () => void = () => {};
    let text = "";
    const entry = { hooks, disposed: false, runs: [] as string[], finish(next: string) { text = next; resolve(); } };
    sessions.push(entry);
    return {
      run: (prompt: string) => { entry.runs.push(prompt); return new Promise<void>((done) => { resolve = done; }); },
      steer() {},
      interruptTool: () => false,
      abort() {},
      dispose() { entry.disposed = true; },
      setModel: session.setModel ?? (async () => true),
      lastAssistantText: () => text,
      lastError: session.lastError ?? (() => undefined),
      contextPercent: () => undefined,
      transcript: () => [],
    };
  };
  registerEventHandlers(orchestrator);
  const ctx: any = { isIdle: () => true, hasPendingMessages: () => false, ui: { getEditorText: () => "", notify: vi.fn() } };
  orchestrator.lastCtx = ctx;
  startWorkers(orchestrator, ctx);
  return { pi, orchestrator, sessions, ctx };
}

function workerSpec(overrides: Record<string, unknown> = {}): any {
  return { type: "explore", description: "Worker", prompt: "p", model: "test/model", thinking: "high", notify: "wake", ...overrides };
}

const flushWorkers = () => new Promise((resolve) => setTimeout(resolve, 0));

/** First handler result for an event; several handlers may listen, only one answers. */
async function emitForResult(pi: any, name: string, event: any, ctx: any): Promise<any> {
  for (const handler of pi.handlers.get(name) ?? []) {
    const result = await handler(event, ctx);
    if (result !== undefined) return result;
  }
  return undefined;
}

/** The main prompt as a session renders it, with context injection off. */
function genericPrompt(toolNames: string[]): string {
  const orchestrator = new Orchestrator(makePi());
  orchestrator.cwd = "/tmp/project";
  orchestrator.config = normalizeConfigDurations(getDefaultConfig());
  orchestrator.config.contextInjection = {
    globalAgents: false,
    globalClaude: false,
    ancestorAgents: false,
    ancestorClaude: false,
    projectAgents: false,
    projectClaude: false,
  };
  return renderGenericPrompt(orchestrator, { model: { provider: "test", id: "model" }, ui: { notify: vi.fn() } }, toolNames);
}

/** Leave the process-global routing state as a fresh process has it. */
function resetRouting(): void {
  setCatalog([]);
  clearPauses();
  forgetLastGood();
}

describe("session-first core", () => {
  it("renders one generic prompt without workflow state or coding-only policy", () => {
    const orchestrator = new Orchestrator(makePi());
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.contextInjection = {
      globalAgents: false,
      globalClaude: false,
      ancestorAgents: false,
      ancestorClaude: false,
      projectAgents: false,
      projectClaude: false,
    };
    const prompt = renderGenericPrompt(orchestrator, {
      model: { provider: "test", id: "model" },
      ui: { notify: vi.fn() },
    }, ["read", "vcc_recall", "recall_tool_output", "load_skill"]);
    expect(prompt).toContain("Own the request end to end");
    expect(prompt).toContain("After two failed attempts driven by the same hypothesis");
    expect(prompt).toContain("vcc_recall: retrieve full detail");
    // The [omitted: …] notice means nothing without the sentence that explains it.
    expect(prompt).toContain("recall_tool_output");
    expect(prompt).toContain("[omitted: <size>B]");
    expect(prompt).toContain("load_skill");
    expect(prompt).toContain("When reporting finished work");
    expect(prompt).not.toContain("ACTIVE PHASE");
    expect(prompt).not.toContain("There are no task modes");
    expect(prompt).not.toContain("USER_REQUEST.md");
    expect(prompt).not.toContain("pp_phase_complete");
    expect(prompt).not.toContain("Implement only the approved plan");
  });

  it("front-loads clarification and gates implementation behind one approval", () => {
    const orchestrator = new Orchestrator(makePi());
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.contextInjection = {
      globalAgents: false,
      globalClaude: false,
      ancestorAgents: false,
      ancestorClaude: false,
      projectAgents: false,
      projectClaude: false,
    };
    const prompt = renderGenericPrompt(orchestrator, {
      model: { provider: "test", id: "model" },
      ui: { notify: vi.fn() },
    }, ["read", "ask_user"]);
    expect(prompt).toContain("<request_phases>");
    // Questions in the request are answered before any implementation starts,
    // and the answer is a stop: the user reacts to it before the work begins.
    expect(prompt).toContain("answer every question the request contains");
    expect(prompt).toContain("not a step on the way to the work");
    // The observed failure: the answer was given and the same turn carried on
    // into the work, so the user never got to react to it.
    expect(prompt).toContain("The turn in which you answer it ENDS on that answer");
    expect(prompt).toContain("do not answer and announce that you are starting");
    expect(prompt).toContain("never act on your own answer to theirs");
    // A courtesy check-in ends the turn for nothing, so phase 3 forbids it
    // rather than relying on the continuation handler to nudge past it.
    expect(prompt).toContain("Never end a turn with a question you would proceed without an answer to");
    // The proposal blocks, and it blocks via ask_user — a prose-only stop is
    // nudged back into work by the continuation handler, so it cannot gate.
    expect(prompt).toContain("you continue only once the answer arrives");
    // ...but the call alone cannot gate either: with no message, the
    // de-emphasized question field is left carrying the whole proposal and
    // the user sees a bare demand for approval. Both, always — and the message
    // comes after the call, as the turn's final text, the only text sure to
    // reach the user verbatim.
    expect(prompt).toContain("Put the decision in ONE ask_user call, then write both out as your final message and end the turn");
    expect(prompt).toContain("a proposal in prose alone just ends the turn");
    expect(prompt).toContain("an ask_user with no message reaches the user as a bare demand for approval");
    expect(prompt).toContain("Never move the substance into the question field");
    // A question can also arrive as the freeform answer to your own ask_user;
    // the observed failure was answering it with another ask_user, four times
    // running, instead of writing the answer out and stopping.
    expect(prompt).toContain("including as the freeform answer to your own ask_user");
    expect(prompt).toContain("is not a vote on your options");
    expect(prompt).toContain("never put the answer in the next question field");
    // A coordinator woken by worker updates and other threads re-asked the
    // same open decisions on every turn, up to eight times.
    expect(prompt).toContain("do not ask it again on each turn");
    expect(prompt).toContain('one short "Open decisions" line');
    // A port grew into custom fork logic that passed review before the user
    // ever saw the design; the user then dropped it.
    expect(prompt).toContain("a second change of design is such a discovery");
    expect(prompt).toContain("Passing tests and a clean review do not turn an unapproved design into an approved one");
    // An article was planned by four rounds of questions and rewritten after
    // the user said they would write it themselves.
    expect(prompt).toContain("drafted rather than designed by questionnaire");
    expect(prompt).toContain("supply outlines, facts and checks, not rewritten prose");
    // Phase 3 must not need the user again.
    expect(prompt).toContain("without further check-ins");
    // The old blanket instruction contradicted the gate and must be gone.
    expect(prompt).not.toContain("wait for plan approval unless asked");
    // One turn, not one question: batching into a single turn must not be read
    // as forbidding the sequential `questions` array, which is how the design
    // skill's one-at-a-time rule is honored without extra round trips.
    expect(prompt).toContain("questions array");
    // An answer that reshapes the approach needs a second call, since the
    // proposal cannot be written inside an already-issued question.
    expect(prompt).toContain("changes the shape of the solution");
    // Self-approval is the specific failure to name: an agent that asks in
    // prose, gets nudged, and answers its own question has not asked at all.
    expect(prompt).toContain("Never answer your own question");
  });

  // The phases described every request as work to be proposed and validated,
  // so a question that needed no tool collected a research pass and an
  // approval round on its way to an answer that was known at the start.
  it("routes a question that depends on nothing in front of it straight to an answer", () => {
    const prompt = genericPrompt(["read", "ask_user"]);
    expect(prompt).toContain("A question is not a request");
    expect(prompt).toContain("answer it from what you know and stop");
    expect(prompt).toContain("No tools, no phases");
  });

  // Whether to look is decided per sentence, not per request: the cost of a
  // guess lands on the name, version or path inside it.
  it("attaches probes to the facts that need them, with a budget", () => {
    const prompt = genericPrompt(["read", "ask_user"]);
    expect(prompt).toContain("Evidence attaches to sentences, not to requests");
    expect(prompt).toContain("one probe per fact you would otherwise be guessing");
    expect(prompt).toContain("none at all to confirm what you already know");
  });

  // Whether to ask is a separate axis from whether to look, and it was the one
  // with no upper bound: nothing named the cost of an approval round that the
  // request had already settled.
  it("owes a proposal to the size of the decision, not to the request", () => {
    const prompt = genericPrompt(["read", "ask_user"]);
    expect(prompt).toContain("A proposal is owed when");
    expect(prompt).toContain("that report is the proposal");
    expect(prompt).toContain("never the count");
    expect(prompt).toContain("Blocking on a decision you could have taken");
  });

  it("forbids interim prose so only the final message is written", () => {
    const orchestrator = new Orchestrator(makePi());
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.contextInjection = {
      globalAgents: false,
      globalClaude: false,
      ancestorAgents: false,
      ancestorClaude: false,
      projectAgents: false,
      projectClaude: false,
    };
    const prompt = renderGenericPrompt(orchestrator, {
      model: { provider: "test", id: "model" },
      ui: { notify: vi.fn() },
    }, ["read"]);
    expect(prompt).toContain("Do not write prose while using tools");
    expect(prompt).toContain("one message, at the end");
  });

  it("honors a pool name the roster has since renamed, and blocks one nothing serves", async () => {
    setCatalog(["pp-flant-anthropic-sub/sub/claude-fable-5-1"]);
    try {
      const pi = makePi();
      const orchestrator = new Orchestrator(pi);
      orchestrator.cwd = "/tmp/project";
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      orchestrator.config.agents.subagents.pools.reviewers = [
        { enabled: true, model: "claude/fable", thinking: "high" },
      ];
      orchestrator.registerAgents(true);
      registerEventHandlers(orchestrator);
      const ctx = { cwd: orchestrator.cwd, model: { provider: "test", id: "model" }, ui: { notify: vi.fn() }, sessionManager: {} };

      // An older build named pool members by provider and version; the slot
      // under that name is what the live roster is keyed by now.
      const stale = await spawnThroughTool(pi, orchestrator, { subagent_type: "reviewer_github-copilot-claude-fable-5.1_high", description: "d", prompt: "p" }, ctx);
      expect(stale.result.isError).toBeUndefined();
      expect(stale.spawned[0]).toMatchObject({ type: "reviewer_claude-fable_high", model: "pp-flant-anthropic-sub/sub/claude-fable-5-1", resultSchema: "findings" });

      const unknown = await spawnThroughTool(pi, orchestrator, { subagent_type: "reviewer_gemini-3-pro_high", description: "d", prompt: "p" }, ctx);
      expect(unknown.result.isError).toBe(true);
      expect(unknown.spawned).toEqual([]);
    } finally {
      resetRouting();
    }
  });

  describe("twins", () => {
    const setup = () => {
      const pi = makePi();
      pi.getAllTools = vi.fn(() => [{ name: "read", description: "r", parameters: {} }, { name: "Agent", description: "a", parameters: {} }]);
      pi.getActiveTools = vi.fn(() => ["Agent", "read"]);
      pi.getThinkingLevel = vi.fn(() => "xhigh");
      const orchestrator = new Orchestrator(pi);
      orchestrator.cwd = "/tmp/project";
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      orchestrator.registerAgents(true);
      registerEventHandlers(orchestrator);
      const ctx: any = {
        cwd: orchestrator.cwd,
        model: { provider: "anthropic", id: "claude-opus-4-8", contextWindow: 1_000_000 },
        getSystemPrompt: () => "MAIN",
        getContextUsage: () => ({ contextWindow: 1_000_000, tokens: 1_234 }),
        ui: { notify: vi.fn() },
        sessionManager: { getSessionId: () => "main-session" },
      };
      return { pi, orchestrator, ctx };
    };
    // As pi runs them: every handler in order, each on what the one before returned.
    const sendRequest = async (pi: any, messages: any[], ctx: any, after?: (messages: any[]) => void) => {
      let current = structuredClone(messages);
      for (const handler of pi.handlers.get("context") ?? []) {
        const out = await handler({ type: "context", messages: current }, ctx);
        if (out?.messages) current = out.messages;
      }
      after?.(current);
      return current;
    };

    it("keeps the request as it finally went out, and starts a twin from it on the main model", async () => {
      const { pi, orchestrator, ctx } = setup();
      // An extension after pi-pi that edits the request in place edits what goes out.
      const sent = await sendRequest(pi, [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }], ctx, (messages) => {
        messages.splice(0, 1, { role: "user", content: [{ type: "text", text: "sanitized" }], timestamp: 1 });
      });
      expect(orchestrator.lastRequest).toMatchObject({ systemPrompt: "MAIN", model: "anthropic/claude-opus-4-8", thinking: "xhigh", window: 1_000_000, sessionId: "main-session" });
      expect(orchestrator.lastRequest!.messages).toEqual(sent);
      expect(JSON.stringify(orchestrator.lastRequest!.messages)).toContain("sanitized");
      expect(orchestrator.lastRequest!.tools.map((tool) => tool.name)).toEqual(["Agent", "read"]);

      const { result, spawned } = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "fix review", prompt: "fix the two findings", fork: true }, ctx);
      expect(result.isError).toBeUndefined();
      expect(spawned[0]).toMatchObject({ type: "task", model: "anthropic/claude-opus-4-8", thinking: "xhigh" });
      expect(spawned[0].fork).toBe(orchestrator.lastRequest);
      expect(spawned[0].prompt).toMatch(/^\[PI-PI\] You are a twin[\s\S]*fix the two findings/);
      // The copy does not hold the code rules, so the task twin is given them.
      expect(spawned[0].prompt).toContain('<skill name="pp-code-rules"');
    });

    it("does not give a twin the code rules its copied conversation already holds", async () => {
      const { pi, orchestrator, ctx } = setup();
      await sendRequest(pi, [{ role: "user", content: [{ type: "text", text: '<skill name="pp-code-rules" source="bundled">rules</skill>' }], timestamp: 1 }], ctx);
      const { spawned } = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "d", prompt: "p", fork: true }, ctx);
      expect(spawned[0].prompt).not.toContain('<skill name="pp-code-rules"');
    });

    it("refuses a twin of a reviewer, and one before any request", async () => {
      const { pi, orchestrator, ctx } = setup();
      const early = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "d", prompt: "p", fork: true }, ctx);
      expect(early.result.isError).toBe(true);
      expect(early.result.content[0].text).toMatch(/none yet/);
      await sendRequest(pi, [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }], ctx);
      const explore = await spawnThroughTool(pi, orchestrator, { subagent_type: "explore", description: "d", prompt: "p", fork: true }, ctx);
      expect(explore.result.isError).toBeUndefined();
      const advisor = await spawnThroughTool(pi, orchestrator, { subagent_type: "advisor_claude-fable_high", description: "d", prompt: "p", fork: true }, ctx);
      expect(advisor.result.isError).toBe(true);
      expect(advisor.result.content[0].text).toMatch(/only for task and explore/);
    });

    it("sizes the main agent's prompt from pi when prompt folding is off", async () => {
      const { pi, orchestrator, ctx } = setup();
      orchestrator.promptGuard = null;
      await sendRequest(pi, [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }], ctx);
      expect(orchestrator.lastRequest!.tokens).toBe(1_234);
    });
  });

  // The subagent host runs a definition whose model it cannot find on the
  // parent's model, silently: a second opinion meant to come from another
  // vendor would just be this session again.
  it("blocks a registered pool agent whose model left the catalog, explaining the routing", async () => {
    setCatalog(["openai-codex/gpt-6-astra-pro", "pp-flant-anthropic-sub/sub/claude-fable-5-1"]);
    try {
      const pi = makePi();
      const orchestrator = new Orchestrator(pi);
      orchestrator.cwd = "/tmp/project";
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      orchestrator.registerAgents(true);
      registerEventHandlers(orchestrator);
      const ctx = { cwd: orchestrator.cwd, model: { provider: "test", id: "model" }, ui: { notify: vi.fn() }, sessionManager: {} };

      const served = await spawnThroughTool(pi, orchestrator, { subagent_type: "advisor_claude-fable_high", description: "d", prompt: "p" }, ctx);
      expect(served.spawned).toHaveLength(1);

      // The Claude credential goes away; the definition still names the model
      // it was registered with.
      setCatalog(["openai-codex/gpt-6-astra-pro"]);
      const orphaned = await spawnThroughTool(pi, orchestrator, { subagent_type: "advisor_claude-fable_high", description: "d", prompt: "p" }, ctx);
      expect(orphaned.result.isError).toBe(true);
      const reason = orphaned.result.content[0].text;
      expect(reason).toContain("advisor_claude-fable_high has no model to run on right now (claude/fable)");
      expect(reason).toContain("✗ Claude subscription: no credentials");
      expect(reason).toContain("✗ ChatGPT subscription: does not serve Claude");
      expect(reason).toContain("/pp › Settings › Providers");
      expect(orphaned.spawned).toEqual([]);

      // The other-vendor member is untouched.
      const other = await spawnThroughTool(pi, orchestrator, { subagent_type: "advisor_gpt-astra-pro_high", description: "d", prompt: "p" }, ctx);
      expect(other.spawned).toHaveLength(1);
    } finally {
      resetRouting();
    }
  });

  it("keeps root hooks live after a subagent session has loaded the extension in-process", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { cwd: orchestrator.cwd, model: { provider: "test", id: "model" }, ui: { notify: vi.fn() }, sessionManager: {} };
    expect((await emitForResult(pi, "before_agent_start", { prompt: "first" }, ctx))?.systemPrompt).toContain("<identity>");
    expect((await emitForResult(pi, "before_agent_start", { prompt: "after spawn" }, ctx))?.systemPrompt).toContain("<identity>");
    orchestrator.mainTurnTimer = setInterval(() => {}, 60_000);
    await emit(pi, "session_shutdown", {}, ctx);
    expect(orchestrator.mainTurnTimer).toBeNull();
  });

  // The host re-instantiates every extension on /new, /resume and fork; each
  // instantiation must register the root session's handlers again.
  it("registers root handlers again each time the host re-instantiates the extension", () => {
    (globalThis as any)[ORCHESTRATOR_KEY] = true;
    try {
      const second = makePi();
      initExtension(second);
      expect(second.handlers.get("session_start")?.length).toBeGreaterThan(0);
      expect(second.handlers.get("before_agent_start")?.length).toBeGreaterThan(0);
      expect(second.registerCommand).toHaveBeenCalledWith("pp", expect.anything());
    } finally {
      delete (globalThis as any)[ORCHESTRATOR_KEY];
    }
  });

  it("applies the configured main agent model and thinking to the root session", async () => {
    const pi = makePi();
    pi.setModel = vi.fn(async () => true);
    pi.setThinkingLevel = vi.fn();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.agents.main = { model: "test/main-model", thinking: "low" };
    const model = { provider: "test", id: "main-model" };
    const ctx: any = { modelRegistry: { find: vi.fn((p: string, id: string) => (p === "test" && id === "main-model" ? model : undefined)) } };
    setCatalog(["test/main-model"]);
    try {
      expect(await orchestrator.applyMainAgent(ctx)).toBe(true);
      expect(pi.setModel).toHaveBeenCalledWith(model);
      expect(pi.setThinkingLevel).toHaveBeenCalledWith("low");
      expect(orchestrator.routedMainSpec).toBe("test/main-model");

      orchestrator.config.agents.main = { model: "test/missing", thinking: "high" };
      expect(await orchestrator.applyMainAgent(ctx)).toBe(false);
      expect(pi.setModel).toHaveBeenCalledTimes(1);
    } finally {
      resetRouting();
    }
  });

  // A session that STARTS while its preferred provider is unusable resolves
  // main onto the next one, and nothing else ever moves it back: the pause's
  // own expiry only restores a session that pause moved.
  it("restores the main model once its preferred provider is usable again", async () => {
    const specs = ["pp-flant-anthropic-sub/sub/claude-opus-4-8", "github-copilot/claude-opus-4.5"];
    setCatalog(specs);
    pause("claude-sub", 60_000, "test");
    try {
      const pi = makePi();
      pi.setModel = vi.fn(async () => true);
      pi.setThinkingLevel = vi.fn();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      expect(orchestrator.config.agents.main.model).toBe("claude/opus");
      const registry = {
        find: vi.fn((provider: string, id: string) => (specs.includes(`${provider}/${id}`) ? { provider, id } : undefined)),
      };

      const ctx: any = { modelRegistry: registry, ui: { notify: vi.fn() } };
      expect(await orchestrator.applyMainAgent(ctx)).toBe(true);
      expect(orchestrator.routedMainSpec).toBe("github-copilot/claude-opus-4.5");

      ctx.model = { provider: "github-copilot", id: "claude-opus-4.5" };
      await orchestrator.restoreMainRouting(ctx);
      expect(pi.setModel).toHaveBeenCalledTimes(1);

      unpause("claude-sub");
      await orchestrator.restoreMainRouting(ctx);
      expect(pi.setModel).toHaveBeenLastCalledWith({ provider: "pp-flant-anthropic-sub", id: "sub/claude-opus-4-8" });
      expect(orchestrator.routedMainSpec).toBe("pp-flant-anthropic-sub/sub/claude-opus-4-8");
    } finally {
      resetRouting();
    }
  });

  it("leaves a model the user picked alone, and holds off while the preferred provider is paused", async () => {
    const specs = ["pp-flant-anthropic-sub/sub/claude-opus-4-8", "github-copilot/claude-opus-4.5"];
    setCatalog(specs);
    pause("claude-sub", 60_000, "test");
    try {
      const pi = makePi();
      pi.setModel = vi.fn(async () => true);
      pi.setThinkingLevel = vi.fn();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      const ctx: any = {
        modelRegistry: { find: vi.fn((provider: string, id: string) => (specs.includes(`${provider}/${id}`) ? { provider, id } : undefined)) },
        ui: { notify: vi.fn() },
      };
      await orchestrator.applyMainAgent(ctx);
      expect(orchestrator.routedMainSpec).toBe("github-copilot/claude-opus-4.5");
      pi.setModel.mockClear();

      // Still paused: the resolver keeps skipping the subscription.
      ctx.model = { provider: "github-copilot", id: "claude-opus-4.5" };
      await orchestrator.restoreMainRouting(ctx);
      expect(pi.setModel).not.toHaveBeenCalled();

      // Usable again, but the live model is the user's own /model pick.
      unpause("claude-sub");
      ctx.model = { provider: "github-copilot", id: "gpt-5.6-sol" };
      await orchestrator.restoreMainRouting(ctx);
      expect(pi.setModel).not.toHaveBeenCalled();
      expect(orchestrator.routedMainSpec).toBe("github-copilot/claude-opus-4.5");
    } finally {
      resetRouting();
    }
  });

  // A pause's expiry restores whatever model was live when the limit hit —
  // possibly one the user picked by hand. Recording that as pi-pi's own routing
  // choice would let the next turn overwrite it with the config main.
  it("does not claim a model the rate-limit switch-back restored", async () => {
    const specs = ["pp-flant-anthropic-sub/sub/claude-opus-4-8", "github-copilot/claude-opus-4.5"];
    setCatalog(specs);
    try {
      const pi = makePi();
      pi.setModel = vi.fn(async () => true);
      pi.setThinkingLevel = vi.fn();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      const ctx: any = {
        modelRegistry: { find: vi.fn((provider: string, id: string) => (specs.includes(`${provider}/${id}`) ? { provider, id } : undefined)) },
        ui: { notify: vi.fn() },
      };

      // The switch-back path: switchModel with the spec that was live before.
      await orchestrator.switchModel(ctx, "github-copilot/claude-opus-4.5", "high");
      expect(orchestrator.routedMainSpec).toBeNull();

      ctx.model = { provider: "github-copilot", id: "claude-opus-4.5" };
      pi.setModel.mockClear();
      await orchestrator.restoreMainRouting(ctx);
      expect(pi.setModel).not.toHaveBeenCalled();
    } finally {
      resetRouting();
    }
  });

  // The gateway's subscription ids carry their own slash (`sub/claude-…`); read
  // alone they look provider-qualified and the limit lands on nothing.
  it("pauses the subscription on a rate limit reported with a gateway sub/ id", async () => {
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT = "github-copilot/claude-opus-4.5";
    setCatalog([SUB, COPILOT]);
    try {
      const pi = makePi();
      pi.setModel = vi.fn(async () => true);
      pi.setThinkingLevel = vi.fn();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      registerEventHandlers(orchestrator);
      const registry = { find: vi.fn((provider: string, id: string) => ({ provider, id })) };
      const ctx: any = { model: { provider: "pp-flant-anthropic-sub", id: "sub/claude-opus-4-8" }, modelRegistry: registry, ui: { notify: vi.fn() }, isIdle: () => true, abort: vi.fn() };
      orchestrator.lastCtx = ctx;
      orchestrator.routedMainSpec = SUB;
      await emit(pi, "turn_end", {
        message: { stopReason: "error", errorMessage: "429 rate_limit_error", provider: "pp-flant-anthropic-sub", model: "sub/claude-opus-4-8", content: [] },
      }, ctx);
      expect(isPaused("claude-sub")).toBe(true);
      expect(pi.setModel).toHaveBeenCalledWith({ provider: "github-copilot", id: "claude-opus-4.5" });
      if (orchestrator.subSwitchBackTimer) clearTimeout(orchestrator.subSwitchBackTimer);
    } finally {
      resetRouting();
    }
  });

  // Restoring before the failure is handled could put the session back on the
  // very model that just failed, and the request would stop there.
  it("handles a provider failure before re-routing to the configured model", async () => {
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT = "github-copilot/claude-opus-4.5";
    setCatalog([SUB, COPILOT]);
    try {
      const pi = makePi();
      pi.setModel = vi.fn(async () => true);
      pi.setThinkingLevel = vi.fn();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      registerEventHandlers(orchestrator);
      const restore = vi.spyOn(orchestrator, "restoreMainRouting");
      const ctx: any = { model: { provider: "github-copilot", id: "claude-opus-4.5" }, modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) }, ui: { notify: vi.fn() }, isIdle: () => true, abort: vi.fn() };
      orchestrator.lastCtx = ctx;
      orchestrator.routedMainSpec = COPILOT;
      await emit(pi, "turn_end", {
        message: { stopReason: "error", errorMessage: "429 Too Many Requests", provider: "github-copilot", model: "claude-opus-4.5", content: [] },
      }, ctx);
      expect(restore).not.toHaveBeenCalled();
      expect(isPaused("copilot:claude/opus")).toBe(true);
    } finally {
      resetRouting();
    }
  });

  // A model the user picked stays theirs through a pause and its expiry: the
  // restore puts it back, and the next routing pass must leave it alone.
  it("does not claim a hand-picked model once a pause's expiry put it back", async () => {
    vi.useFakeTimers();
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT_GPT = "github-copilot/gpt-6-sol";
    const CODEX_GPT = "openai-codex/gpt-6-sol";
    setCatalog([SUB, COPILOT_GPT, CODEX_GPT]);
    try {
      const { handleMainRateLimit } = await import("./rate-limit-fallback.js");
      const pi = makePi();
      pi.setModel = vi.fn(async () => true);
      pi.setThinkingLevel = vi.fn();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      orchestrator.routedMainSpec = SUB;
      const ctx: any = { model: { provider: "openai-codex", id: "gpt-6-sol" }, modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) }, ui: { notify: vi.fn() }, isIdle: () => true, abort: vi.fn() };
      orchestrator.lastCtx = ctx;
      await handleMainRateLimit(orchestrator, ctx, CODEX_GPT, "retry-after: 60");
      expect(pi.setModel).toHaveBeenLastCalledWith({ provider: "github-copilot", id: "gpt-6-sol" });
      ctx.model = { provider: "github-copilot", id: "gpt-6-sol" };
      await vi.advanceTimersByTimeAsync(61_000);
      expect(pi.setModel).toHaveBeenLastCalledWith({ provider: "openai-codex", id: "gpt-6-sol" });
      ctx.model = { provider: "openai-codex", id: "gpt-6-sol" };
      expect(orchestrator.routedMainSpec).toBe(SUB);
      pi.setModel.mockClear();
      await orchestrator.restoreMainRouting(ctx);
      expect(pi.setModel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      resetRouting();
    }
  });

  it("classifies only objective stops and substantial action-backed prose stops for continuation", () => {
    const idle = { hadTools: false, toolCallCount: 0, hadFileMutation: false, hadEdit: false };
    const trivial = { hadTools: true, toolCallCount: 2, hadFileMutation: false, hadEdit: false };
    const manyTools = { hadTools: true, toolCallCount: 4, hadFileMutation: false, hadEdit: false };
    const mutated = { hadTools: true, toolCallCount: 1, hadFileMutation: true, hadEdit: true };
    expect(classifyContinuation({ stopReason: "length", content: [{ type: "text", text: "cut" }] }, idle)).toBe("objective");
    expect(classifyContinuation({ stopReason: "stop", content: [] }, idle)).toBe("objective");
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "answer" }] }, idle)).toBe("none");
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "it is 5pm" }] }, trivial)).toBe("none");
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "done" }] }, manyTools)).toBe("adjudicate");
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "done" }] }, mutated)).toBe("adjudicate");
    expect(classifyContinuation({ stopReason: "error", content: [] }, mutated)).toBe("none");
  });

  it("routes a turn that handed control back with a question to the check-in adjudicator", () => {
    const mutated = { hadTools: true, toolCallCount: 8, hadFileMutation: true, hadEdit: true };
    // A closing question after real work is as often a check-in the user
    // already approved past as a decision they own, so it is adjudicated
    // rather than nudged or accepted on sight.
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "Found two options. Want me to close that gap?" }] }, mutated)).toBe("check-in");
    // Trailing whitespace and closing blank lines must not defeat the check.
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "Which one?  \n\n" }] }, mutated)).toBe("check-in");
    // A question mid-report followed by a conclusion is NOT a handoff.
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "Why did it fail? The cache was stale. Fixed and committed." }] }, mutated)).toBe("adjudicate");
    // Multi-part content: the last text part decides.
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "Did the work." }, { type: "text", text: "Proceed with the rename?" }] }, mutated)).toBe("check-in");
    // Research and delegation are what clarification is made of, so a question
    // that follows them is a genuine hand-back, however many calls it took.
    expect(classifyContinuation({ stopReason: "stop", content: [{ type: "text", text: "Which one?" }] }, { hadTools: true, toolCallCount: 12, hadFileMutation: true, hadEdit: false })).toBe("none");
  });

  it("leaves a finished-looking turn alone when its own model says nothing is left", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const queued: string[] = [];
    orchestrator.queueContinuation = (text: string) => { queued.push(text); };
    orchestrator.requestHadTools = true;
    orchestrator.requestToolCallCount = 6;
    const complete = vi.fn(async () => ({ content: [{ type: "text", text: "NO" }] }));
    await emit(pi, "turn_end", {
      message: { stopReason: "stop", content: [{ type: "text", text: "Here is the approach. Let me know." }] },
    }, { model: { provider: "test", id: "m" }, modelRegistry: { complete }, ui: { notify: vi.fn() } });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(queued).toEqual([]);
  });

  it("recognizes a stalled main turn only when recovery is safe", () => {
    const orchestrator = new Orchestrator(makePi());
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.performance.internals.mainTurnStale = 1000;
    orchestrator.mainTurnInFlight = true;
    orchestrator.mainTurnLastActivity = 1000;
    expect(isMainTurnStalled(orchestrator, 2000)).toBe(true);
    orchestrator.interactivePromptOpen = true;
    expect(isMainTurnStalled(orchestrator, 3000)).toBe(false);
    orchestrator.interactivePromptOpen = false;
    // Workers run beside the main turn; one in flight says nothing about whether
    // the main request itself is still being answered.
    orchestrator.workers = { active: () => [{ id: "worker" }] } as any;
    expect(isMainTurnStalled(orchestrator, 3000)).toBe(true);
    orchestrator.workers = null;
    orchestrator.mainTurnToolInFlight = 1;
    expect(isMainTurnStalled(orchestrator, 3000)).toBe(false);
  });

  // The host reports idle throughout a parked model switch, so a continuation
  // queued by the rate-limit fallback would otherwise run on the model the
  // switch is about to leave behind.
  it("holds a queued continuation until an in-flight model switch settles", () => {
    vi.useFakeTimers();
    try {
      const pi = makePi();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      orchestrator.lastCtx = { isIdle: () => true } as any;
      orchestrator.modelSwitchInFlight = true;

      orchestrator.queueContinuation("[PI-PI] continue");
      expect(pi.sendUserMessage).not.toHaveBeenCalled();

      vi.advanceTimersByTime(2000);
      expect(pi.sendUserMessage).not.toHaveBeenCalled();

      orchestrator.modelSwitchInFlight = false;
      vi.advanceTimersByTime(1000);
      expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Polling gives up after two minutes, so a switch that outlasts it has to hand
  // the continuation back instead of dropping it.
  it("redelivers a continuation stranded by a long model switch", async () => {
    vi.useFakeTimers();
    try {
      const pi = makePi();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      registerEventHandlers(orchestrator);
      const ctx = { isIdle: () => true } as any;
      orchestrator.lastCtx = ctx;
      orchestrator.modelSwitchInFlight = true;

      orchestrator.queueContinuation("[PI-PI] continue");
      vi.advanceTimersByTime(200_000);
      expect(pi.sendUserMessage).not.toHaveBeenCalled();

      orchestrator.modelSwitchInFlight = false;
      orchestrator.redeliverPendingContinuations();
      expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // A redelivery does not cancel the poll chain it overlaps, so the queue entry
  // is the claim that keeps one continuation from being sent twice.
  it("delivers a continuation once even when redelivery overlaps a live poll", async () => {
    vi.useFakeTimers();
    try {
      const pi = makePi();
      const orchestrator = new Orchestrator(pi);
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      registerEventHandlers(orchestrator);
      const ctx = { isIdle: () => true } as any;
      orchestrator.lastCtx = ctx;
      orchestrator.modelSwitchInFlight = true;

      orchestrator.queueContinuation("[PI-PI] continue");
      vi.advanceTimersByTime(3000);
      orchestrator.modelSwitchInFlight = false;
      orchestrator.redeliverPendingContinuations();
      vi.advanceTimersByTime(5000);

      expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Claiming the queue entry before sending must not lose the message when the
  // host refuses it — a later redelivery is the only thing that can recover it.
  it("re-queues a continuation the host refused", async () => {
    const pi = makePi();
    pi.sendUserMessage = vi.fn(() => { throw new Error("host busy"); });
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { isIdle: () => true } as any;
    orchestrator.lastCtx = ctx;

    orchestrator.queueContinuation("[PI-PI] continue");
    expect(orchestrator.pendingContinuations.size).toBe(1);

    pi.sendUserMessage = vi.fn();
    orchestrator.redeliverPendingContinuations();
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(orchestrator.pendingContinuations.size).toBe(0);
  });

  // The tracing toggle and the report bundle both promise recorded traces, but
  // nothing called into the tracer, so enabled traces held only the finalizer.
  it("records main and worker events into the session trace", async () => {
    const { initTracer, finalizeTracer } = await import("./tracer.js");
    const dir = mkdtempSync(join(tmpdir(), "pp-trace-"));
    try {
      const { pi, orchestrator, sessions } = workerHarness();
      orchestrator.cwd = dir;
      initTracer(join(dir, ".pp"), "trace-session");

      await emit(pi, "tool_execution_start", { toolCallId: "c1", toolName: "read", args: { path: "a.ts" } }, {});
      const record = orchestrator.workers!.spawn(workerSpec({ parentToolCallId: "call-7" }));
      await flushWorkers();
      sessions[0]!.finish("done");
      await flushWorkers();
      finalizeTracer();

      const main = readFileSync(join(dir, ".pp", "logs", "traces", "trace-session", "main.jsonl"), "utf-8");
      expect(main).toContain('"kind":"tool_execution_start"');
      expect(main).toContain('"kind":"subagent_spawned"');
      // The spawning tool call is what ties a worker trace back to the turn that started it.
      expect(main).toContain('"parentToolCallId":"call-7"');
      const worker = readFileSync(join(dir, ".pp", "logs", "traces", "trace-session", `${record.id}.jsonl`), "utf-8");
      expect(worker).toContain('"kind":"subagent_settled"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records a finished worker's usage and stops counting it as active", async () => {
    const { orchestrator, sessions } = workerHarness();
    const usage = createUsageTracker();
    (globalThis as any)[Symbol.for("pi-pi:usage-tracker")] = usage;
    try {
      orchestrator.workers!.spawn(workerSpec());
      await flushWorkers();
      expect(orchestrator.hasActiveWorkers()).toBe(true);
      sessions[0]!.hooks.onUsage({ input: 10, output: 4 });
      sessions[0]!.finish("done");
      await flushWorkers();
    } finally {
      delete (globalThis as any)[Symbol.for("pi-pi:usage-tracker")];
    }

    expect(orchestrator.hasActiveWorkers()).toBe(false);
    expect(usage.getSubagentTotals()).toMatchObject({ inputTokens: 10, outputTokens: 4 });
    expect(usage.getSubagentList()[0]).toMatchObject({ agentType: "explore", modelId: "test/model" });
  });

  it("reminds the main agent of free worker slots while checklist items are unstarted", async () => {
    const { pi, orchestrator, ctx } = workerHarness();
    const taskCreate = pi.registerTool.mock.calls.map((call: any[]) => call[0]).find((entry: any) => entry.name === "TaskCreate");
    await taskCreate.execute("t1", { subject: "split parser", description: "d" });
    const fold = async () => {
      let messages: any[] = [{ role: "user", content: "go" }];
      for (const handler of pi.handlers.get("context") ?? []) messages = (await handler({ messages }, ctx))?.messages ?? messages;
      return messages;
    };
    expect(await fold()).toHaveLength(1);
    orchestrator.workers!.spawn(workerSpec());
    expect((await fold()).at(-1).content[0].text).toMatch(/^\[PI-PI\] Scheduler: 6\/7 worker slots free; running: explore-1 \(Worker\)\. Unstarted checklist items: #1 split parser\./);
  });

  it("wakes an idle parent with a finished worker's result, and steers a busy one", async () => {
    const { pi, orchestrator, sessions, ctx } = workerHarness();
    orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    sessions[0]!.hooks.submitResult({ status: "done", summary: "found it", body: "a.ts:1" });
    sessions[0]!.finish("x");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: "pi-pi-worker", content: expect.stringContaining("found it") }), { triggerTurn: true });

    orchestrator.mainTurnInFlight = true;
    ctx.isIdle = () => false;
    orchestrator.workers!.spawn(workerSpec());
    // New workers send their first prompts spaced apart.
    await vi.waitFor(() => expect(sessions[1]?.runs).toHaveLength(1), { timeout: 3_000 });
    sessions[1]!.finish("second");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ customType: "pi-pi-worker" }), { deliverAs: "steer" });
  });

  it("outside the terminal, keeps a run that stopped open for a busy worker and hands its result into that run", async () => {
    const { pi, orchestrator, sessions, ctx } = workerHarness();
    ctx.mode = "rpc";
    ctx.signal = new AbortController().signal;
    orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    await emit(pi, "turn_start", {}, ctx);
    const ended = emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Waiting on the worker." }] } }, ctx);
    let done = false;
    void ended.then(() => { done = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).toBe(false);
    expect(orchestrator.holdingRun).toBe(true);
    sessions[0]!.hooks.submitResult({ status: "done", summary: "found it", body: "a.ts:1" });
    sessions[0]!.finish("x");
    await ended;
    expect(orchestrator.holdingRun).toBe(false);
    expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: "pi-pi-worker", content: expect.stringContaining("found it") }), { deliverAs: "steer" });
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // bb ends a pi process with no turn open after a while, and every in-process worker with it.
  it.each([
    ["under bb, holds a silent worker's run past the idle limit until it finishes", true],
    ["elsewhere, gives up on a silent worker after the idle limit", false],
  ])("%s", async (_case, bb) => {
    if (bb) process.env.BB_THREAD_ID = "thr_1";
    attachHost({ mode: "rpc" });
    vi.useFakeTimers();
    try {
      const { pi, orchestrator, sessions, ctx } = workerHarness();
      ctx.mode = "rpc";
      ctx.signal = new AbortController().signal;
      // A stall warning would end the hold into a turn of its own, and the hung-request
      // watchdog would kill the worker; the silence alone is what is tested.
      orchestrator.config!.performance.internals.workerStallWarn = 0;
      orchestrator.config!.performance.internals.workerModelStale = 0;
      orchestrator.workers!.spawn(workerSpec());
      await vi.advanceTimersByTimeAsync(0);
      sessions[0]!.hooks.onEvent();
      await emit(pi, "turn_start", {}, ctx);
      let done = false;
      const ended = emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Waiting." }] } }, ctx).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(done).toBe(!bb);
      expect(orchestrator.holdingRun).toBe(bb);
      sessions[0]!.finish("x");
      await vi.advanceTimersByTimeAsync(1_000);
      await ended;
      expect(orchestrator.holdingRun).toBe(false);
      await emit(pi, "session_shutdown", {}, ctx);
    } finally {
      vi.useRealTimers();
      delete process.env.BB_THREAD_ID;
      attachHost({ mode: "tui" });
    }
  });

  // pi writes a message to the session file only after its message_end handlers return.
  it("records what the parent was shown as delivered only once the turn or run has ended", async () => {
    const { pi, orchestrator, ctx } = workerHarness();
    const commit = vi.spyOn(orchestrator.workerDelivery!, "commitAcks");
    await emit(pi, "message_end", { message: { role: "custom", customType: "pi-pi-worker", details: { deliveryId: "d1" } } }, ctx);
    expect(commit).not.toHaveBeenCalled();
    await emit(pi, "turn_end", { message: { stopReason: "stop", content: [] } }, ctx);
    expect(commit).toHaveBeenCalledTimes(1);
    await emit(pi, "agent_settled", {}, ctx);
    expect(commit).toHaveBeenCalledTimes(2);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  it("never holds in the terminal, and outside it never wakes an idle session with a result", async () => {
    const terminal = workerHarness();
    terminal.orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    await emit(terminal.pi, "turn_start", {}, terminal.ctx);
    await emit(terminal.pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "ok" }] } }, terminal.ctx);
    expect(terminal.orchestrator.holdingRun).toBe(false);
    await emit(terminal.pi, "session_shutdown", {}, terminal.ctx);

    const rpc = workerHarness();
    rpc.ctx.mode = "rpc";
    rpc.orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    rpc.sessions[0]!.finish("x");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(rpc.pi.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ customType: "pi-pi-worker" }), { triggerTurn: true });
    await emit(rpc.pi, "session_shutdown", {}, rpc.ctx);
  });

  // A worker's limit is taken from pi's retry on the strength of a move that
  // has not happened yet; when that move fails, the worker must still get the
  // retry it gave up rather than be reported failed.
  it.each([
    ["throws", async () => { throw new Error("No API key for github-copilot/claude-opus-4.5"); }],
    ["finds no model", async () => false],
  ])("retries a rate-limited worker in place when the move it was taken over for %s", async (_case, refuse) => {
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT = "github-copilot/claude-opus-4.5";
    setCatalog([SUB, COPILOT]);
    vi.useFakeTimers();
    try {
      let error: string | undefined = "429 rate_limit_error retry-after: 3";
      const setModel = vi.fn(refuse);
      const { pi, orchestrator, sessions } = workerHarness({ setModel, lastError: () => error });
      orchestrator.registerAgents();
      const record = orchestrator.workers!.spawn(workerSpec({ type: "task", model: SUB }));
      await vi.advanceTimersByTimeAsync(0);
      const limited = { role: "assistant", stopReason: "error", errorMessage: error, content: [] };
      sessions[0]!.hooks.onMessage(limited);
      expect(takenOverByFallback(limited)).toBe(true);
      sessions[0]!.finish("");
      await vi.advanceTimersByTimeAsync(0);
      expect(setModel).toHaveBeenCalledWith(COPILOT);
      expect(sessions[0]!.runs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sessions[0]!.runs).toHaveLength(2);
      expect(record.modelId).toBe(SUB);
      expect(record.status).toBe("running");
      error = undefined;
      sessions[0]!.finish("done");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(record.status).toBe("completed");
      expect(pi.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("429") }), expect.anything());
    } finally {
      vi.useRealTimers();
      resetRouting();
    }
  });

  describe("a ChatGPT login the server rejected before its stored expiry", () => {
    const CODEX = "openai-codex/gpt-6-luna";
    let agentDir = "";
    const saved = process.env.PI_CODING_AGENT_DIR;
    // Renewal is held off for a while after one, process-wide: each case runs
    // further along the clock than the one before.
    let shift = 0;
    function setUp(mint: string | null) {
      shift += 30 * 60_000;
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
      agentDir = mkdtempSync(join(tmpdir(), "pi-pi-codex-"));
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const path = join(agentDir, "auth.json");
      writeFileSync(path, JSON.stringify({ "openai-codex": { type: "oauth", access: "old", refresh: "rt", accountId: "a", expires: Date.now() + 9 * 86_400_000 } }));
      setModelRegistry({
        getApiKeyForProvider: async (provider: string) => {
          const data = JSON.parse(readFileSync(path, "utf-8"));
          if (data[provider].expires > Date.now()) return data[provider].access;
          if (!mint) throw new Error("OAuth refresh failed for openai-codex");
          data[provider] = { ...data[provider], access: mint, expires: Date.now() + 10 * 86_400_000 };
          writeFileSync(path, JSON.stringify(data));
          return mint;
        },
      });
    }
    const stored = () => JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"))["openai-codex"].access;
    const cleanUp = () => {
      vi.mocked(Date.now).mockRestore();
      setModelRegistry(null);
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
      rmSync(agentDir, { recursive: true, force: true });
    };

    it("renews it and continues the main turn", async () => {
      setUp("renewed");
      try {
        const pi = makePi();
        const orchestrator = new Orchestrator(pi);
        orchestrator.config = normalizeConfigDurations(getDefaultConfig());
        registerEventHandlers(orchestrator);
        const continuation = vi.spyOn(orchestrator, "queueContinuation").mockImplementation(() => {});
        const ctx: any = { model: { provider: "openai-codex", id: "gpt-6-luna" }, ui: { notify: vi.fn() }, isIdle: () => true, abort: vi.fn() };
        orchestrator.lastCtx = ctx;
        await emit(pi, "turn_end", {
          message: { stopReason: "error", errorMessage: "Your authentication token has expired. Please try refreshing it.", provider: "openai-codex", model: "gpt-6-luna", timestamp: Date.now(), content: [] },
        }, ctx);
        expect(stored()).toBe("renewed");
        expect(continuation).toHaveBeenCalledWith(expect.stringContaining("ChatGPT login was renewed"));
      } finally {
        cleanUp();
      }
    });

    it("tells the user to log in again when it cannot be renewed", async () => {
      setUp(null);
      try {
        const pi = makePi();
        const orchestrator = new Orchestrator(pi);
        orchestrator.config = normalizeConfigDurations(getDefaultConfig());
        registerEventHandlers(orchestrator);
        const continuation = vi.spyOn(orchestrator, "queueContinuation").mockImplementation(() => {});
        const notify = vi.fn();
        const ctx: any = { model: { provider: "openai-codex", id: "gpt-6-luna" }, ui: { notify }, isIdle: () => true, abort: vi.fn() };
        orchestrator.lastCtx = ctx;
        await emit(pi, "turn_end", {
          message: { stopReason: "error", errorMessage: "Encountered invalidated oauth token for user, failing request", provider: "openai-codex", model: "gpt-6-luna", timestamp: Date.now(), content: [] },
        }, ctx);
        expect(continuation).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledWith(expect.stringContaining("/login"), "error");
      } finally {
        cleanUp();
      }
    });

    it("renews it and resumes a worker in place", async () => {
      setUp("renewed");
      try {
        const { orchestrator, sessions } = workerHarness({ lastError: () => "Your authentication token has expired. Please try refreshing it." });
        orchestrator.registerAgents();
        const record = orchestrator.workers!.spawn(workerSpec({ type: "task", model: CODEX }));
        await flushWorkers();
        sessions[0]!.finish("");
        for (let i = 0; i < 20 && sessions[0]!.runs.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        expect(stored()).toBe("renewed");
        expect(sessions[0]!.runs).toHaveLength(2);
        expect(sessions[0]!.runs[1]).toContain("login had expired");
        expect(record.status).toBe("running");
      } finally {
        cleanUp();
      }
    });
  });

  it("reports a rate-limited worker failed when it kept pi's retries and still could not move", async () => {
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT = "github-copilot/claude-opus-4.5";
    setCatalog([SUB, COPILOT]);
    vi.useFakeTimers();
    try {
      const setModel = vi.fn(async () => false);
      const { orchestrator, sessions } = workerHarness({ setModel, lastError: () => "429 rate_limit_error" });
      orchestrator.registerAgents();
      const record = orchestrator.workers!.spawn(workerSpec({ type: "task", model: SUB }));
      await vi.advanceTimersByTimeAsync(0);
      sessions[0]!.finish("");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions[0]!.runs).toHaveLength(1);
      expect(record.status).toBe("failed");
    } finally {
      vi.useRealTimers();
      resetRouting();
    }
  });

  // The failure is delivered once the recovery decision times out; nothing the
  // recovery does after that may bring the worker back.
  it.each([
    ["a slow failed switch and the retry wait", async () => { await new Promise((resolve) => setTimeout(resolve, 25_000)); return false; }, "429 rate_limit_error retry-after: 10"],
    ["a switch that lands only after it", async () => { await new Promise((resolve) => setTimeout(resolve, 35_000)); return true; }, "429 rate_limit_error"],
  ])("does not resume a rate-limited worker whose failure the deadline delivered, after %s", async (_case, slow, error) => {
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT = "github-copilot/claude-opus-4.5";
    setCatalog([SUB, COPILOT]);
    vi.useFakeTimers();
    try {
      const { pi, orchestrator, sessions } = workerHarness({ setModel: vi.fn(slow), lastError: () => error });
      orchestrator.registerAgents();
      const record = orchestrator.workers!.spawn(workerSpec({ type: "task", model: SUB }));
      await vi.advanceTimersByTimeAsync(0);
      sessions[0]!.hooks.onMessage({ role: "assistant", stopReason: "error", errorMessage: error, content: [] });
      sessions[0]!.finish("");
      await vi.advanceTimersByTimeAsync(31_000);
      expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("429") }), expect.anything());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessions[0]!.runs).toHaveLength(1);
      expect(record.status).toBe("failed");
    } finally {
      vi.useRealTimers();
      resetRouting();
    }
  });

  it.each([
    ["stopped", (orchestrator: Orchestrator, id: string) => orchestrator.workers!.stop(id)],
    ["killed", (orchestrator: Orchestrator, id: string) => orchestrator.workers!.kill(id)],
    ["killed with the rest", (orchestrator: Orchestrator) => { orchestrator.abortAllSubagents(); return true; }],
  ])("does not resume a rate-limited worker %s while it waited for its retry", async (_case, stop) => {
    const SUB = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    const COPILOT = "github-copilot/claude-opus-4.5";
    setCatalog([SUB, COPILOT]);
    vi.useFakeTimers();
    try {
      const error = "429 rate_limit_error retry-after: 10";
      const { orchestrator, sessions } = workerHarness({ setModel: vi.fn(async () => false), lastError: () => error });
      orchestrator.registerAgents();
      const record = orchestrator.workers!.spawn(workerSpec({ type: "task", model: SUB }));
      await vi.advanceTimersByTimeAsync(0);
      sessions[0]!.hooks.onMessage({ role: "assistant", stopReason: "error", errorMessage: error, content: [] });
      sessions[0]!.finish("");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stop(orchestrator, record.id)).toBe(true);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sessions[0]!.runs).toHaveLength(1);
      expect(record.status).toBe("failed");
    } finally {
      vi.useRealTimers();
      resetRouting();
    }
  });

  it("does not hold a turn that ended in an error or with tool calls", async () => {
    const { pi, orchestrator, ctx } = workerHarness();
    ctx.mode = "rpc";
    ctx.signal = new AbortController().signal;
    orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "error", errorMessage: "boom", content: [] } }, ctx);
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "toolUse", content: [{ type: "toolCall", name: "read" }] } }, ctx);
    expect(orchestrator.holdingRun).toBe(false);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  it("without a UI, stops silent workers after the idle limit and asks for a final answer that says so", async () => {
    vi.useFakeTimers();
    try {
      const { pi, orchestrator, ctx } = workerHarness();
      // A worker that started and then went silent, not one that never started.
      orchestrator.config.performance.internals.workerStartTimeout = 0;
      orchestrator.config.performance.internals.workerModelStale = 0;
      orchestrator.config.performance.internals.workerStallWarn = 0;
      ctx.mode = "print";
      ctx.signal = new AbortController().signal;
      const record = orchestrator.workers!.spawn(workerSpec());
      await vi.advanceTimersByTimeAsync(0);
      await emit(pi, "turn_start", {}, ctx);
      const ended = emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Waiting." }] } }, ctx);
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 + 1000);
      await ended;
      expect(record.status).toBe("killed");
      const summary = pi.sendMessage.mock.calls.find((call: any[]) => call[0].customType === "pp-continuation");
      expect(summary![0].content).toContain("did not finish");
      expect(summary![1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
      expect(pi.sendMessage.mock.calls.some((call: any[]) => call[0].customType === "pi-pi-worker")).toBe(false);
      await emit(pi, "session_shutdown", {}, ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without a UI, acknowledges the workers it stopped only once their summary is in the session", async () => {
    vi.useFakeTimers();
    try {
      const { pi, orchestrator, ctx } = workerHarness();
      orchestrator.config.performance.internals.workerStartTimeout = 0;
      orchestrator.config.performance.internals.workerModelStale = 0;
      orchestrator.config.performance.internals.workerStallWarn = 0;
      ctx.mode = "print";
      ctx.signal = new AbortController().signal;
      const commit = vi.spyOn(orchestrator.workerDelivery!, "commitAcks");
      const onDelivered = vi.fn();
      (orchestrator.workerDelivery as any).host.onDelivered = onDelivered;
      orchestrator.workers!.spawn(workerSpec());
      await vi.advanceTimersByTimeAsync(0);
      await emit(pi, "turn_start", {}, ctx);
      const ended = emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Waiting." }] } }, ctx);
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 + 1000);
      await ended;
      // Queued is not received: nothing is acknowledged until the summary shows up in the session.
      orchestrator.workerDelivery!.commitAcks();
      expect(onDelivered).not.toHaveBeenCalled();
      const summary = pi.sendMessage.mock.calls.find((call: any[]) => call[0].customType === "pp-continuation")![0];
      await emit(pi, "message_end", { message: { role: "custom", ...summary } }, ctx);
      await emit(pi, "turn_end", { message: { stopReason: "stop", content: [] } }, ctx);
      expect(commit).toHaveBeenCalled();
      expect(onDelivered).toHaveBeenCalledWith([expect.objectContaining({ settlement: 1 })]);
      await emit(pi, "session_shutdown", {}, ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the wake while a dialog is open", async () => {
    const { pi, orchestrator, sessions } = workerHarness();
    orchestrator.interactivePromptOpen = true;
    orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    sessions[0]!.finish("x");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pi.sendMessage).not.toHaveBeenCalled();
    orchestrator.interactivePromptOpen = false;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("kills the previous session's workers when the session is replaced, and reports nothing to it", async () => {
    const { pi, orchestrator, sessions, ctx } = workerHarness();
    const record = orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    await emit(pi, "session_shutdown", {}, ctx);
    expect(record.status).toBe("killed");
    expect(sessions[0]!.disposed).toBe(true);
    expect(orchestrator.workers).toBeNull();
    // The host invalidates the old session's API right after shutdown; a send
    // from a timer armed by the kill would throw outside any handler.
    pi.sendMessage.mockImplementation(() => { throw new Error("stale"); });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("re-sends a steered result the root run dropped with its queue", async () => {
    const { pi, orchestrator, sessions } = workerHarness();
    orchestrator.mainTurnInFlight = true;
    orchestrator.workers!.spawn(workerSpec());
    await flushWorkers();
    sessions[0]!.finish("result");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pi.sendMessage).toHaveBeenLastCalledWith(expect.anything(), { deliverAs: "steer" });
    orchestrator.mainTurnInFlight = false;
    await emit(pi, "agent_settled", {}, {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pi.sendMessage).toHaveBeenCalledTimes(2);
    expect(pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ customType: "pi-pi-worker" }), { triggerTurn: true });
  });

  it("marks an open question as waiting, suppresses recovery, and clears abnormal terminal state", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { ui: { notify: vi.fn() } };
    let answer!: () => void;
    const question = { tool: "ask_user" as const, title: "Pick", form: "ask" as const, present: () => new Promise<any>((resolve) => { answer = () => resolve({ text: "A", details: {}, wake: true }); }) };
    await emit(pi, "turn_start", {}, ctx);
    orchestrator.questions.register(question);
    const ended = emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Here is why." }] } }, ctx);
    await vi.waitFor(() => expect(orchestrator.interactivePromptOpen).toBe(true));
    expect(isMainTurnStalled(orchestrator, Date.now() + orchestrator.config.performance.internals.mainTurnStale)).toBe(false);
    answer();
    await ended;
    expect(orchestrator.interactivePromptOpen).toBe(false);
    orchestrator.questions.register(question);
    void emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Here is why." }] } }, ctx);
    await vi.waitFor(() => expect(orchestrator.interactivePromptOpen).toBe(true));
    await emit(pi, "session_shutdown", {}, ctx);
    expect(orchestrator.interactivePromptOpen).toBe(false);
  });

  it("ends a turn on its registered question: the answer goes into the run, and nothing continues or holds it", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    // Without the question, this turn's model would be asked whether the work is unfinished, and say it is.
    const complete = vi.fn(async (_model: any, _context: any) => ({ content: [{ type: "text", text: "YES" }] }));
    const ctx = {
      cwd: orchestrator.cwd,
      mode: "rpc",
      signal: new AbortController().signal,
      model: { provider: "test", id: "model" },
      modelRegistry: { complete },
      isIdle: () => true,
      getContextUsage: () => null,
      getSystemPrompt: () => "system",
      ui: { notify: vi.fn() },
    };
    await emit(pi, "before_agent_start", { prompt: "Implement the change" }, ctx);
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "tool_execution_start", { toolName: "edit" }, ctx);
    await emit(pi, "tool_execution_end", { toolName: "edit" }, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "toolUse", content: [{ type: "toolCall", name: "edit" }] } }, ctx);
    await emit(pi, "turn_start", {}, ctx);
    orchestrator.questions.register({ tool: "confirm", title: "Drop the table?", form: "confirm", present: async () => ({ text: "User confirmed: yes.", details: { decision: "yes" }, wake: true }) });
    await emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "I changed the schema; next I will drop the old table." }] } }, ctx);
    expect(complete).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: "pp-answer", content: "User confirmed: yes.", display: true }), { deliverAs: "followUp", triggerTurn: true });
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("resumes an unfinished turn through a hidden message and resets on genuine user input", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const complete = vi.fn(async () => ({ content: [{ type: "text", text: "YES" }] }));
    const ctx = {
      cwd: orchestrator.cwd,
      model: { provider: "test", id: "model" },
      modelRegistry: { complete },
      isIdle: () => true,
      getContextUsage: () => null,
      getSystemPrompt: () => "system",
      ui: { notify: vi.fn() },
    };
    await emit(pi, "before_agent_start", { prompt: "Implement the change" }, ctx);
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "tool_execution_start", { toolName: "edit" }, ctx);
    await emit(pi, "tool_execution_end", { toolName: "edit" }, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "toolUse", content: [{ type: "toolCall", name: "edit" }] } }, ctx);
    expect(complete).not.toHaveBeenCalled();
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "I changed it." }] } }, ctx);

    // The nudge reaches the model but never the transcript.
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const [nudge, options] = pi.sendMessage.mock.calls[0];
    expect(nudge).toMatchObject({ customType: "pp-continuation", display: false });
    expect(options).toMatchObject({ deliverAs: "followUp", triggerTurn: true });
    expect(orchestrator.continuationCount).toBe(1);

    await emit(pi, "before_agent_start", { prompt: "New user request" }, ctx);
    expect(orchestrator.continuationCount).toBe(0);
    expect(orchestrator.continuationHalted).toBe(false);

    // A visible continuation still carries its generation, so a stale redelivery
    // is recognized as superseded.
    orchestrator.queueContinuation("[PI-PI] older");
    const stale = await emitForResult(pi, "before_agent_start", { prompt: "[PI-PI] older\n[continuation:0]" }, ctx);
    expect(stale.systemPrompt).toContain("obsolete automatic continuation");
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // Since pi 1.2 the host starts a run from a custom message through the same
  // before_agent_start as a prompt, which must not read as the user stepping in.
  it("keeps the continuation state when a custom message, not the user, starts the run", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { cwd: orchestrator.cwd, model: { provider: "test", id: "model" }, ui: { notify: vi.fn() } };
    orchestrator.continuationCount = 2;
    orchestrator.objectiveContinuationCount = 1;
    orchestrator.continuationHalted = true;
    const generation = orchestrator.continuationGeneration;
    orchestrator.queueContinuation("[PI-PI] queued");

    const result = await emitForResult(pi, "before_agent_start", { messageType: "custom", message: { customType: "pp-continuation", content: "continue" } }, ctx);

    expect(result?.systemPrompt).toContain("<identity>");
    expect(orchestrator.continuationCount).toBe(2);
    expect(orchestrator.objectiveContinuationCount).toBe(1);
    expect(orchestrator.continuationHalted).toBe(true);
    expect(orchestrator.continuationGeneration).toBe(generation);
    expect(orchestrator.pendingContinuations.size).toBe(1);

    await emit(pi, "before_agent_start", { messageType: "user", prompt: "New user request" }, ctx);
    expect(orchestrator.continuationCount).toBe(0);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  it("nudges past a check-in its own model calls optional and leaves a blocking one standing", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const complete = vi.fn(async (_model: any, _context: any) => ({ content: [{ type: "text", text: "OPTIONAL" }] }));
    const ctx = {
      model: { provider: "test", id: "model" },
      modelRegistry: { complete },
      isIdle: () => true,
      getContextUsage: () => null,
      getSystemPrompt: () => "system",
      ui: { notify: vi.fn() },
    };
    const checkIn = async () => {
      await emit(pi, "turn_start", {}, ctx);
      orchestrator.requestHadTools = true;
      orchestrator.requestToolCallCount = 6;
      orchestrator.requestHadEdit = true;
      await emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Landed the first fix. Anything in that ordering you want changed?" }] } }, ctx);
    };

    await checkIn();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][1].messages.at(-1).content[0].text).toContain("BLOCKING or OPTIONAL");
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage.mock.calls[0][0].content).toContain("you did not need answered");

    // A decision the user owns keeps the turn ended, however much work is left.
    complete.mockResolvedValue({ content: [{ type: "text", text: "BLOCKING" }] });
    await checkIn();
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // A resumed turn that stops in prose again is checked again, so the cap is the
  // only thing standing between a wrong verdict and an endless loop.
  it("stops resuming after repeated unfinished verdicts", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const notify = vi.fn();
    const ctx = {
      model: { provider: "test", id: "model" },
      modelRegistry: { complete: vi.fn(async () => ({ content: [{ type: "text", text: "YES" }] })) },
      isIdle: () => true,
      getContextUsage: () => null,
      getSystemPrompt: () => "system",
      ui: { notify },
    };
    const proseStop = async () => {
      await emit(pi, "turn_start", {}, ctx);
      orchestrator.requestHadTools = true;
      orchestrator.requestToolCallCount = 6;
      await emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "Made progress." }] } }, ctx);
    };

    for (let i = 0; i < 4; i += 1) await proseStop();

    expect(pi.sendMessage).toHaveBeenCalledTimes(3);
    expect(orchestrator.continuationHalted).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Automatic continuation paused"), "warning");

    // A genuine user message lifts the pause.
    await emit(pi, "before_agent_start", { prompt: "do something else" }, { ...ctx, cwd: "/tmp/project" });
    expect(orchestrator.continuationHalted).toBe(false);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  it("recovers a stalled turn once and suppresses repeated watchdog ticks", async () => {
    vi.useFakeTimers();
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.performance.internals.mainTurnStale = 1000;
    registerEventHandlers(orchestrator);
    const ctx = { abort: vi.fn(), isIdle: () => true, getContextUsage: () => null, ui: { notify: vi.fn() } };
    await emit(pi, "turn_start", {}, ctx);
    await vi.advanceTimersByTimeAsync(30000);
    expect(ctx.abort).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(ctx.abort).toHaveBeenCalledTimes(1);
    await emit(pi, "session_shutdown", {}, ctx);
    vi.useRealTimers();
  });

  it("resets process-global provider pauses during shutdown", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    pause("claude-sub", null, "test");
    pause("copilot:claude/opus", 60_000, "test");
    const expiry = vi.fn();
    orchestrator.pauseTimers.set("copilot:claude/opus", setTimeout(expiry, 60_000));
    orchestrator.subProbeSpec = "pp-flant-anthropic-sub/sub/claude-opus-4-8";
    orchestrator.pausedMainRoutes.set("claude-sub", { from: "pp-flant-anthropic-sub/sub/claude-opus-4-8", to: "github-copilot/claude-opus-4.5", owned: true, resume: false, generation: 0 });
    orchestrator.routedMainSpec = "github-copilot/claude-opus-4.5";
    registerEventHandlers(orchestrator);
    await emit(pi, "session_shutdown", {}, { sessionManager: {}, ui: {} });
    expect(listPauses()).toEqual([]);
    expect(isPaused("claude-sub")).toBe(false);
    expect(orchestrator.pauseTimers.size).toBe(0);
    expect(orchestrator.subProbeSpec).toBeNull();
    expect(orchestrator.pausedMainRoutes.size).toBe(0);
    expect(orchestrator.routedMainSpec).toBeNull();
  });

  it("outside the terminal, continues inside the ending run instead of after it", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const live = new AbortController();
    const ctx: any = { mode: "rpc", signal: live.signal, isIdle: () => false, getContextUsage: () => null, ui: { notify: vi.fn() } };
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "length", content: [{ type: "text", text: "cut" }] } }, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage.mock.calls[0][1]).toEqual({ deliverAs: "followUp" });
    expect(orchestrator.pendingContinuations.size).toBe(0);
    // Aborted: nothing is pushed into a run that is going away; it waits for idle as before.
    live.abort();
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "length", content: [{ type: "text", text: "cut" }] } }, ctx);
    expect(orchestrator.pendingContinuations.size).toBe(1);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  it("does not nudge a pure prose answer", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { getContextUsage: () => null, ui: { notify: vi.fn() } };
    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", { message: { stopReason: "stop", content: [{ type: "text", text: "The answer is 42." }] } }, ctx);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // The observed failure: a provider refusal ends the turn with stopReason
  // "error", which every other recovery path ignores, so the session simply
  // stopped mid-task with nothing said and nothing queued.
  it("nudges past a provider policy block instead of stalling", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const notify = vi.fn();
    const ctx = { isIdle: () => true, ui: { notify } };
    orchestrator.lastCtx = ctx as any;
    const blocked = {
      message: {
        stopReason: "error",
        content: [],
        errorMessage: "This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.",
      },
    };

    await emit(pi, "turn_start", {}, ctx);
    await emit(pi, "turn_end", blocked, ctx);

    expect(notify).toHaveBeenCalledWith(expect.stringContaining("usage policy"), "warning");
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const nudge = pi.sendMessage.mock.calls[0][0].content;
    expect(nudge).toContain("do not reproduce");
    expect(nudge).toContain("say so and stop");
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // A refusal that keeps coming back has no route around it, and nudging into it
  // forever is worse than stopping — but stopping silently is the bug this
  // whole branch exists to fix, so the last word has to be an explanation.
  it("stops nudging past repeated policy blocks and says why", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const notify = vi.fn();
    const ctx = { isIdle: () => true, ui: { notify } };
    orchestrator.lastCtx = ctx as any;
    const blocked = { message: { stopReason: "error", content: [], errorMessage: "blocked under Anthropic's Usage Policy" } };

    for (let i = 0; i < 8; i++) await emit(pi, "turn_end", blocked, ctx);

    expect(pi.sendMessage.mock.calls.length).toBeLessThanOrEqual(5);
    const last = notify.mock.calls[notify.mock.calls.length - 1];
    expect(last[0]).toContain("Stopping");
    expect(last[1]).toBe("error");
    // Nothing may claim to be continuing on a turn that queued nothing.
    expect(notify.mock.calls.filter((call: any[]) => call[0].includes("Continuing")).length)
      .toBe(pi.sendMessage.mock.calls.length);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // A refusal reaches the turn as stopReason "error" carrying a raw stop reason
  // no error-text predicate matches, so before this branch existed the session
  // stopped dead on one. It is probabilistic, so the first answer is to send the
  // same request again rather than to pay for a cold cache on another provider.
  it("resends a refused request once, then leaves the vendor", async () => {
    setCatalog([
      "pp-flant-openai/gpt-5.6-sol",
      "pp-flant-openai/gpt-5.6-sol-pro",
      "pp-flant-anthropic-sub/sub/claude-opus-5",
    ]);
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const notify = vi.fn();
    const ctx = { isIdle: () => true, model: { provider: "pp-flant-anthropic-sub", id: "sub/claude-opus-5" }, ui: { notify } };
    orchestrator.lastCtx = ctx as any;
    orchestrator.switchModel = vi.fn(async () => true);
    const refused = { message: { stopReason: "error", rawStopReason: "refusal", content: [] } };

    await emit(pi, "turn_end", refused, ctx);
    expect(orchestrator.switchModel).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage.mock.calls[0][0].content).toContain("do not start over");

    await emit(pi, "turn_end", refused, ctx);
    expect(orchestrator.switchModel).toHaveBeenCalledWith(ctx, "pp-flant-openai/gpt-5.6-sol-pro", expect.any(String));
    expect(pi.sendMessage).toHaveBeenCalledTimes(2);

    resetRouting();
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // Nothing else reports that a refusal cleared, so without this a session that
  // recovered would spend its next one on a provider switch it did not need.
  it("forgets a refusal once a turn answers", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { isIdle: () => true, ui: { notify: vi.fn() } };
    orchestrator.lastCtx = ctx as any;

    await emit(pi, "turn_end", { message: { stopReason: "error", rawStopReason: "refusal", content: [] } }, ctx);
    expect(orchestrator.refusalCount).toBe(1);
    await emit(pi, "turn_end", { message: { stopReason: "toolUse", content: [] } }, ctx);
    expect(orchestrator.refusalCount).toBe(0);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // Stopping is right when there is nowhere to go, but stopping without saying
  // so is the failure this whole branch exists to prevent.
  it("stops and explains when a repeated refusal has nowhere to move", async () => {
    // Only Claude is served: GPT Sol Pro, the cross-vendor escape, resolves to nothing.
    setCatalog(["pp-flant-anthropic-sub/sub/claude-opus-5"]);
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.cwd = "/tmp/project";
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const notify = vi.fn();
    const ctx = { isIdle: () => true, ui: { notify } };
    orchestrator.lastCtx = ctx as any;
    orchestrator.switchModel = vi.fn(async () => true);
    const refused = { message: { stopReason: "error", rawStopReason: "refusal", content: [] } };

    for (let i = 0; i < 4; i++) await emit(pi, "turn_end", refused, ctx);

    expect(orchestrator.switchModel).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const last = notify.mock.calls[notify.mock.calls.length - 1];
    expect(last[0]).toContain("Stopping");
    expect(last[1]).toBe("error");
    await emit(pi, "session_shutdown", {}, ctx);
    resetRouting();
  });

  // The observed failure: the switch-back probe fired mid-request and switched
  // the model under a live tool loop, which resends the whole conversation on a
  // cold prompt cache from inside the chain.
  it("carries out a parked model switch at the next turn boundary", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { model: { provider: "test", id: "main-model" }, isIdle: () => true, ui: { notify: vi.fn() } };
    orchestrator.lastCtx = ctx as any;
    const switched = vi.fn(async () => {});
    orchestrator.pendingModelSwitches = [switched];

    await emit(pi, "turn_end", { message: { stopReason: "toolUse", content: [{ type: "toolCall", name: "edit" }] } }, ctx);

    expect(switched).toHaveBeenCalledTimes(1);
    expect(orchestrator.pendingModelSwitches).toEqual([]);
    expect(orchestrator.modelSwitchInFlight).toBe(false);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // Both restore paths park through the same queue: the subscription probe's
  // restore is the only code that lifts the fallback latch, so a tier restore
  // landing on top of it used to pin the session to the fallback tier for good.
  it("carries out every switch parked during one request, in order", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { model: { provider: "test", id: "main-model" }, isIdle: () => false, ui: { notify: vi.fn() } };
    orchestrator.lastCtx = ctx as any;
    const order: string[] = [];
    await orchestrator.runModelSwitchBetweenTurns(async () => { order.push("first"); });
    await orchestrator.runModelSwitchBetweenTurns(async () => { throw new Error("boom"); });
    await orchestrator.runModelSwitchBetweenTurns(async () => { order.push("third"); });
    expect(order).toEqual([]);

    ctx.isIdle = () => true;
    await emit(pi, "turn_end", { message: { stopReason: "toolUse", content: [{ type: "toolCall", name: "edit" }] } }, ctx);

    // A failure in one parked switch must not strand the ones behind it.
    expect(order).toEqual(["first", "third"]);
    expect(orchestrator.pendingModelSwitches).toEqual([]);
    await emit(pi, "session_shutdown", {}, ctx);
  });

  // A truncated or empty turn has recovery of its own, which the drain does not
  // stand in for; an error turn may reroute the session entirely.
  it("keeps a switch parked on a turn that did not run to completion", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    registerEventHandlers(orchestrator);
    const ctx = { model: { provider: "test", id: "main-model" }, isIdle: () => true, ui: { notify: vi.fn() } };
    orchestrator.lastCtx = ctx as any;
    const switched = vi.fn(async () => {});

    for (const stopReason of ["length", "error", "aborted"]) {
      orchestrator.pendingModelSwitches = [switched];
      await emit(pi, "turn_end", { message: { stopReason, content: [], errorMessage: "boom" } }, ctx);
      expect(switched).not.toHaveBeenCalled();
      expect(orchestrator.pendingModelSwitches).toEqual([switched]);
    }

    await emit(pi, "session_shutdown", {}, ctx);
  });

  // Folding runs on the copy the host hands the context event, so the reply the
  // handler returns is what reaches the provider and the store keeps every byte.
  it("folds an oversized prompt on its way to the model, leaving the session whole", async () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.config.promptcap.maxPromptTokens = 5_000;
    registerEventHandlers(orchestrator);
    const ctx = { model: { provider: "test", id: "main-model" }, getSystemPrompt: () => "system", ui: { notify: vi.fn() } };

    const messages: any[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
    for (let i = 0; i < 40; i++) {
      messages.push({ role: "assistant", content: [{ type: "toolCall", id: `t${i}`, name: "read", arguments: { path: `/f${i}` } }] });
      messages.push({ role: "toolResult", toolCallId: `t${i}`, toolName: "read", content: [{ type: "text", text: "o".repeat(8000) }], isError: false });
    }

    const handler = pi.handlers.get("context")!.find((fn: any) => fn.length >= 2)!;
    let folded: any;
    for (const fn of pi.handlers.get("context")!) {
      const out = await fn({ messages }, ctx);
      if (out?.messages) folded = out.messages;
    }
    expect(handler).toBeTruthy();

    expect(folded[2].content[0].text).toBe("[omitted: 8000B]");
    // A 5K ceiling leaves less room than one of these results occupies, so the
    // fold reaches the newest call too. The user's own prose is never folded.
    expect(folded[80].content[0].text).toBe("[omitted: 8000B]");
    expect(folded[0].content[0].text).toBe("go");
    await emit(pi, "session_shutdown", {}, ctx);
  });

  it("applies a per-model prompt ceiling in worker sessions", async () => {
    const pi = makePi();
    const config = normalizeConfigDurations(getDefaultConfig());
    config.promptcap.perModel["worker-model"] = { maxPromptTokens: 2_000 };
    registerSubagentPromptcap(pi, config);
    const ctx = { model: { provider: "test", id: "worker-model" }, getSystemPrompt: () => "system" };

    const messages: any[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
    for (let i = 0; i < 10; i++) {
      messages.push({ role: "assistant", content: [{ type: "toolCall", id: `w${i}`, name: "read", arguments: { path: `/f${i}` } }] });
      messages.push({ role: "toolResult", toolCallId: `w${i}`, toolName: "read", content: [{ type: "text", text: "o".repeat(4000) }], isError: false });
    }

    let folded: any;
    for (const fn of pi.handlers.get("context")!) {
      const out = await fn({ messages }, ctx);
      if (out?.messages) folded = out.messages;
    }
    expect(folded[2].content[0].text).toBe("[omitted: 4000B]");
  });

  it("makes layered skills loadable in worker processes, old names included", async () => {
    const pi = makePi();
    registerLoadSkill(pi, { cwd: "/tmp/project", config: normalizeConfigDurations(getDefaultConfig()), lastCtx: null });
    const registration = pi.registerTool.mock.calls.find((call: any[]) => call[0].name === "load_skill")[0];
    const result = await registration.execute("id", { name: "pp-code-rules" });
    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toContain('<skill name="pp-code-rules" source="bundled" dir=');
    const old = await registration.execute("id", { name: "code-rules" });
    expect(old.content[0].text).toBe(result.content[0].text);
    expect(old.details.alias).toBe("code-rules");
  });

  it("refuses a worker guidance written for the main agent, and still loads shared skills", async () => {
    const pi = makePi();
    registerLoadSkill(pi, { cwd: "/tmp/project", config: normalizeConfigDurations(getDefaultConfig()), lastCtx: null }, true);
    const registration = pi.registerTool.mock.calls.find((call: any[]) => call[0].name === "load_skill")[0];
    const shared = await registration.execute("id", { name: "pp-code-rules" });
    expect(shared.isError).not.toBe(true);
    const main = await registration.execute("id", { name: "pp-bug-work" });
    expect(main.isError).toBe(true);
    expect(main.content[0].text).toContain("written for the main agent");
  });

  describe("skills preloaded into a spawn", () => {
    const setup = () => {
      const project = mkdtempSync(join(tmpdir(), "pp-spawn-skills-"));
      const write = (name: string, audience: string | undefined, body: string) => {
        mkdirSync(join(project, ".pi", "skills", name), { recursive: true });
        writeFileSync(join(project, ".pi", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} guidance\n${audience ? `audience: ${audience}\n` : ""}---\n\n${body}\n`);
      };
      write("shared-rules", "any", "Rule for everyone.");
      write("main-flow", undefined, "Spawn three reviewers.");
      const pi = makePi();
      const orchestrator = new Orchestrator(pi);
      orchestrator.cwd = project;
      orchestrator.config = normalizeConfigDurations(getDefaultConfig());
      return { project, pi, orchestrator };
    };

    it("prepends a shareable skill to the spawned prompt and refuses a main-only one", async () => {
      const { project, pi, orchestrator } = setup();
      setCatalog(["openai-codex/gpt-6-astra-pro", "pp-flant-anthropic-sub/sub/claude-fable-5-1"]);
      try {
        orchestrator.registerAgents(true);
        registerEventHandlers(orchestrator);
        const ctx = { cwd: project, model: { provider: "test", id: "model" }, ui: { notify: vi.fn() }, sessionManager: {} };
        const { spawned } = await spawnThroughTool(pi, orchestrator, { subagent_type: "advisor_gpt-astra-pro_high", description: "d", prompt: "Do the slice.", skills: ["shared-rules"] }, ctx);
        expect(String(spawned[0].prompt)).toMatch(/^<skill name="shared-rules" source="project" dir="[^"]+">\nRule for everyone\.\n<\/skill>\n\nDo the slice\.$/);
        const refused = await spawnThroughTool(pi, orchestrator, { subagent_type: "advisor_gpt-astra-pro_high", description: "d", prompt: "p", skills: ["main-flow"] }, ctx);
        expect(refused.result.isError).toBe(true);
        expect(refused.spawned).toEqual([]);
      } finally {
        resetRouting();
        rmSync(project, { recursive: true, force: true });
      }
    });

    it("blocks a spawn naming an unknown or main-only skill", () => {
      const { project, orchestrator } = setup();
      try {
        expect(preloadSkillsForSpawn(orchestrator, ["nope"])).toContain('Unknown skill "nope"');
        const mainOnly = preloadSkillsForSpawn(orchestrator, ["main-flow"]);
        expect(mainOnly).toContain("written for the main agent");
        expect(mainOnly).toContain("shared-rules");
        expect(preloadSkillsForSpawn(orchestrator, "shared-rules")).toContain("must be an array");
        expect(preloadSkillsForSpawn(orchestrator, undefined)).toEqual([]);
        expect(preloadSkillsForSpawn(orchestrator, [])).toEqual([]);
        expect(preloadSkillsForSpawn(orchestrator, ["shared-rules", "shared-rules"])).toHaveLength(1);
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    // A replacement keeps pi-pi's skill's audience: the code rules still reach
    // workers, under the name the agent sees in its catalog.
    it("hands the code rules' replacement to workers under its own name, once", () => {
      const { project, orchestrator } = setup();
      try {
        mkdirSync(join(project, ".pi", "skills", "house-rules"), { recursive: true });
        writeFileSync(join(project, ".pi", "skills", "house-rules", "SKILL.md"), "---\nname: house-rules\ndescription: local rules\n---\n\nLocal.\n");
        mkdirSync(join(project, ".pp"), { recursive: true });
        writeFileSync(join(project, ".pp", "config.json"), JSON.stringify({ skills: { entries: { "house-rules": { replaces: "pp-code-rules" } } } }));
        const documents = preloadSkillsForSpawn(orchestrator, ["house-rules", "pp-code-rules", "code-rules"]);
        expect(documents).toHaveLength(1);
        expect((documents as string[])[0]).toContain('<skill name="house-rules" replaces="pp-code-rules" source="project"');
        const prompt = renderGenericPrompt(orchestrator, { cwd: project, model: { provider: "test", id: "model" } } as any, ["Agent", "load_skill"]);
        expect(prompt).toContain('Task workers get skills: ["house-rules"] on their own;');
        expect(prompt).toContain("- house-rules: local rules (project, replaces pp-code-rules, subagents)");
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    it("tells the main agent to pass the code rules only while they are shareable", () => {
      const { project, orchestrator } = setup();
      try {
        const prompt = renderGenericPrompt(orchestrator, { cwd: project, model: { provider: "test", id: "model" } } as any, ["Agent", "load_skill"]);
        expect(prompt).toContain('Task workers get skills: ["pp-code-rules"] on their own;');
        orchestrator.config.skills.loadBundled = false;
        const without = renderGenericPrompt(orchestrator, { cwd: project, model: { provider: "test", id: "model" } } as any, ["Agent", "load_skill"]);
        expect(without).not.toContain("Task workers get skills:");
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    it("keeps a project's skills from an untrusted project out of spawns and the catalog", () => {
      const { project, orchestrator } = setup();
      try {
        orchestrator.lastCtx = { isProjectTrusted: () => false } as any;
        expect(preloadSkillsForSpawn(orchestrator, ["shared-rules"])).toContain('Unknown skill "shared-rules"');
        const prompt = renderGenericPrompt(orchestrator, { cwd: project, model: { provider: "test", id: "model" } } as any, ["Agent", "load_skill"]);
        expect(prompt).not.toContain("shared-rules");
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    it("respects disabled skill layers", () => {
      const { project, orchestrator } = setup();
      try {
        orchestrator.config.skills.loadProject = false;
        expect(preloadSkillsForSpawn(orchestrator, ["shared-rules"])).toContain('Unknown skill "shared-rules"');
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    it("always preloads the code rules into a task worker, once, and goes without them only where they are not in use", async () => {
      const { project, pi, orchestrator } = setup();
      setCatalog(["openai-codex/gpt-6-astra-pro"]);
      try {
        orchestrator.config.agents.subagents.simple.task.model = "gpt/astra:pro";
        orchestrator.config.agents.subagents.simple.explore.model = "gpt/astra:pro";
        orchestrator.registerAgents(true);
        registerEventHandlers(orchestrator);
        const ctx = { cwd: project, model: { provider: "test", id: "model" }, ui: { notify: vi.fn() }, sessionManager: {} };
        const rules = (prompt: string) => prompt.split('<skill name="pp-code-rules"').length - 1;
        const plain = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "d", prompt: "Do it." }, ctx);
        expect(rules(plain.spawned[0].prompt)).toBe(1);
        const named = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "d", prompt: "Do it.", skills: ["code-rules", "shared-rules"] }, ctx);
        expect(rules(named.spawned[0].prompt)).toBe(1);
        expect(named.spawned[0].prompt).toContain("Rule for everyone.");
        const explore = await spawnThroughTool(pi, orchestrator, { subagent_type: "explore", description: "d", prompt: "Look." }, ctx);
        expect(explore.spawned[0].prompt).toBe("Look.");
        const refused = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "d", prompt: "p", skills: ["main-flow"] }, ctx);
        expect(refused.result.content[0].text).toContain('Skill "main-flow" is written for the main agent');
        orchestrator.config.skills.loadBundled = false;
        const without = await spawnThroughTool(pi, orchestrator, { subagent_type: "task", description: "d", prompt: "Do it." }, ctx);
        expect(without.spawned[0].prompt).toBe("Do it.");
      } finally {
        resetRouting();
        rmSync(project, { recursive: true, force: true });
      }
    });

    it("marks shareable skills in the catalog", () => {
      const { project, orchestrator } = setup();
      try {
        const prompt = renderGenericPrompt(orchestrator, { cwd: project, model: { provider: "test", id: "model" } } as any, ["Agent", "load_skill"]);
        expect(prompt).toContain("- shared-rules: shared-rules guidance (project, subagents)");
        expect(prompt).toContain("- main-flow: main-flow guidance (project)");
        expect(prompt).toContain("Agent call's skills parameter");
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });
  });

  // Registered once, while the skills change under it: names here would go
  // stale, and the <skills> catalog carries them all.
  it("names no skills in load_skill's description", () => {
    const pi = makePi();
    registerLoadSkill(pi, { cwd: "/tmp/project", config: normalizeConfigDurations(getDefaultConfig()), lastCtx: null });
    const registration = pi.registerTool.mock.calls.find((call: any[]) => call[0].name === "load_skill")[0];
    expect(registration.description).not.toMatch(/pp-|Available:/);
  });

  it("registers every worker role with recall into the main session", () => {
    const pi = makePi();
    const orchestrator = new Orchestrator(pi);
    orchestrator.config = normalizeConfigDurations(getDefaultConfig());
    orchestrator.registerAgents();
    const definitions = listAgentDefinitions();
    expect(definitions.length).toBeGreaterThanOrEqual(6);
    for (const definition of definitions) expect(definition.tools).toContain("vcc_recall");
  });
});
