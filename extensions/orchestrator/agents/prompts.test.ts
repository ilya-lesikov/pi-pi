import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "../config.js";
import { delegationBlock, toolsBlock, parseToolNames, principlesBlock } from "./tool-routing.js";
import { createAdvisorAgent } from "./advisor.js";
import { createDeepDebuggerAgent } from "./deep-debugger.js";
import { createReviewerAgent } from "./reviewer.js";
import { createTaskAgent } from "./task.js";
import { createExploreAgent } from "./explore.js";
import { createLibrarianAgent } from "./librarian.js";
import type { ModelDescription } from "../routing.js";

const config = getDefaultConfig();

const poolEntry = { model: "claude/fable", thinking: "high" };
const gptEntry = { model: "gpt/astra:pro", thinking: "high" };

const describe_ = (label: string, vendor: string, tier: ModelDescription["tier"], spec: string | null): ModelDescription => ({
  label, family: vendor === "anthropic" ? "claude" : "gpt", slot: null, tier, vendor, spec, overridden: false,
});
const OPUS = describe_("Claude Opus", "anthropic", "smart", "pp-claude-sub/claude-opus-5-5");
const entry = (name: string, ref: string, d: ModelDescription) => ({ name, ref, model: d.spec, via: "test", description: d, proFallback: false, thinking: "high" });
const POOLS = {
  advisors: [entry("advisor_x_high", "claude/fable", describe_("Claude Fable", "anthropic", "xsmart", "pp-claude-sub/claude-fable-5-1"))],
  reviewers: [entry("reviewer_y_high", "gpt/sol", describe_("GPT Sol", "openai", "smart", "openai-codex/gpt-6-sol"))],
  deepDebuggers: [entry("deep-debugger_z_high", "gpt/sol", describe_("GPT Sol", "openai", "smart", "openai-codex/gpt-6-sol"))],
};

const workerFactories = (): [string, { frontmatter: { tools: string; description: string }; prompt: string }][] => [
  ["explore", createExploreAgent(config)],
  ["librarian", createLibrarianAgent(config)],
  ["task", createTaskAgent(config)],
  ["advisor", createAdvisorAgent(poolEntry)],
  ["deep-debugger", createDeepDebuggerAgent(gptEntry)],
  ["reviewer", createReviewerAgent(gptEntry)],
];

describe("delegationBlock", () => {
  const pools = POOLS;

  it("covers the free-form roles and the vendor-keyed pool rules", () => {
    const block = delegationBlock(OPUS, pools);
    for (const name of ["explore", "librarian", "task", "advisor", "deep-debugger", "reviewer"]) {
      expect(block).toContain(name);
    }
    expect(block).toContain("NEVER spawn a same-vendor model at your tier or weaker");
    expect(block).toContain("DIFFERENT vendor");
    expect(block).toContain("dissenting view");
  });

  // The tools never block, but a model that believes they do waits anyway.
  it("tells the caller workers report back on their own and how to control them", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toContain("Workers never block you");
    for (const tool of ["agent_wait", "agent_send", "agent_status", "agent_stop"]) expect(block).toContain(tool);
  });

  // A coordinator recorded follow-ups in its checklist and idled with nothing
  // running, treating the note as if the work had started.
  it("keeps explore to locating, and sends analysis elsewhere", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toMatch(/explore \u2192 locate[\s\S]*Locating only: analysis,\s+aggregation or a verdict goes to an advisor, or to a task worker/);
    const explore = createExploreAgent(config).prompt;
    expect(explore).toContain("You locate; you do not analyse.");
  });

  it("tells the caller to start unblocked independent work instead of queueing it", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toMatch(/On every worker update and before ending any turn/);
    expect(block).toMatch(/Writing a follow-up into the checklist is not starting it/);
    expect(block).toMatch(/Never end a turn\s+idle while such work exists/);
  });

  // An override can put a non-Anthropic model in every Claude slot; a rule
  // about "the other family" would then send the caller to itself.
  it("softens the independence rule when no member is confirmed to be another vendor", () => {
    const same = { ...pools, reviewers: [], deepDebuggers: [] };
    const block = delegationBlock(OPUS, same);
    expect(block).not.toContain("NEVER spawn");
    expect(block).toMatch(/second opinion, not an independent check/);
    const unknown = { advisors: [entry("advisor_q_high", "zai/glm", { ...describe_("glm-5.3", "unknown", "unknown", "pp-flant-openai/glm-5.3"), family: null })], reviewers: [], deepDebuggers: [] };
    expect(delegationBlock(OPUS, unknown)).not.toContain("NEVER spawn");
  });

  it("marks a member nothing serves and a pro request served by its base model", () => {
    const block = delegationBlock(OPUS, {
      advisors: [{ ...entry("advisor_a_high", "gpt/astra:pro", describe_("GPT Astra Pro", "openai", "xsmart", "openai-codex/gpt-6-astra")), proFallback: true }],
      reviewers: [{ ...entry("reviewer_b_high", "claude/haiku", describe_("Claude Haiku", "anthropic", "stupid", null)) }],
      deepDebuggers: [],
    });
    expect(block).toContain("pro unavailable here; base model");
    expect(block).toContain("reviewer_b_high  —  Claude Haiku · unavailable");
  });

  it("keeps specialists selective without imposing workflow gates", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toContain("diagnoses ONLY");
    expect(block).toContain("ONE cheap localizing probe");
    expect(block).not.toContain("OPEN with");
  });

  // The role lines alone stated no condition a caller could test, so reviewers
  // and advisors only ever ran when a user asked for one by name.
  it("gives reviewers and advisors observable triggers, with an escape hatch", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toMatch(/tests cannot exercise \(UI, vendored/);
    expect(block).toMatch(/before reporting a\s*\n?multi-commit batch as done/);
    expect(block).toMatch(/Skip it when a test you wrote already proves the change, unless a\nskill you loaded requires the review/);
    expect(block).toMatch(/advisors BEFORE committing to something you would have to unwind/);
  });

  it("renders the configured pool roster with model metadata", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toContain("advisor_x_high");
    expect(block).toContain("Claude Fable · vendor anthropic · tier xsmart");
    expect(block).toContain("via test");
  });

  it("routes on domain-neutral fit rather than coding-only triggers", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).not.toMatch(/Locating code/);
    expect(block).not.toMatch(/implementation slice/);
    expect(block).not.toMatch(/A code review of your changes/);
    expect(block).toMatch(/outside this repo \(docs, APIs, the web, standards\)/);
  });

  it("names the worker rule skills to pass by slice, only those a subagent can be given", () => {
    const all = delegationBlock(OPUS, pools, { codeRules: "pp-code-rules", bugFix: "pp-bug-fix-rules", feature: "pp-feature-rules" });
    expect(all).toContain("pp-bug-fix-rules to a worker handed a fix, pp-feature-rules to one handed a feature.");
    const some = delegationBlock(OPUS, pools, { codeRules: "pp-code-rules", feature: "pp-feature-rules" });
    expect(some).not.toContain("pp-bug-fix-rules");
    expect(some).toContain("a slice needs: pp-feature-rules to one handed a feature.");
    expect(delegationBlock(OPUS, pools, { codeRules: "pp-code-rules" })).toContain("a slice needs.");
  });

  it("tells the caller that subagents start with empty context and what a brief carries", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toContain("EMPTY context");
    expect(block).toMatch(/one behaviour that can be tested on its own/);
    expect(block).toMatch(/the command that proves it done/);
    expect(block).toMatch(/Review findings on a worker's change go back to that worker with\s+agent_send/);
  });

  it("says when to start a twin and when not to", () => {
    const block = delegationBlock(OPUS, pools);
    expect(block).toMatch(/fork: true starts a twin/);
    expect(block).toMatch(/not for advisors or reviewers/);
  });
});

describe("toolsBlock only advertises granted tools", () => {
  it("omits recall_tool_output and lsp/cbm guidance for a minimal agent", () => {
    const block = toolsBlock(parseToolNames("read, bash, grep, find, web_search, web_fetch"));
    expect(block).not.toContain("recall_tool_output");
    expect(block).not.toContain("lsp goToDefinition");
    expect(block).not.toContain("cbm_search");
    expect(block).toContain("web_search");
  });

  it("includes recall_tool_output and the lsp/grep guidance for the main tool set", () => {
    const block = toolsBlock(["read", "bash", "edit", "write", "grep", "find", "ls", "lsp", "cbm_search", "recall_tool_output"]);
    expect(block).toContain("recall_tool_output");
    expect(block).toContain("Prefer lsp goToDefinition over grep");
    expect(block).toContain("cbm_search");
  });

  it("describes both root and current-session recall only when granted", () => {
    const block = toolsBlock(["read", "vcc_recall"]);
    expect(block).toContain("vcc_recall: retrieve full detail");
    expect(block).toContain('source:"current"');
    expect(block).toContain('source:"root"');
    expect(toolsBlock(["read", "grep"])).not.toContain("vcc_recall");
  });

  it("describes the generic read/run capabilities, not just code navigation", () => {
    const block = toolsBlock(["read", "ls", "find", "bash"]);
    expect(block).toMatch(/source, config, docs, logs, data/);
    expect(block).toMatch(/builds, tests, queries, data processing/);
  });
});

describe("pre-1.0 principles", () => {
  it("preserves the universal principles from the pre-1.0 prompt", () => {
    for (const phrase of [
      "Verify, don't assume",
      "Never guess paths, types, or APIs",
      "Evidence over claims",
      "Show fresh tool output",
      "Match existing patterns",
      "Reading one neighboring file is not enough",
      "Be concise and plain",
      "Think critically",
    ]) {
      expect(principlesBlock()).toContain(phrase);
    }
  });

  it("asks for plain words over density, and proper fixes over workarounds", () => {
    const block = principlesBlock();
    expect(block).not.toContain("concise and dense");
    expect(block).toContain("Short is not dense");
    expect(block).toContain("every term or label defined where it first appears");
    expect(block).toContain("Fix things properly");
    expect(block).toContain("over a workaround, a special case, or a patch at the symptom that keeps the diff small");
    expect(block).toContain("propose it first with the narrow fix as the alternative");
  });

  it("the shared block is embedded in every worker prompt", () => {
    for (const [, f] of workerFactories()) {
      expect(f.prompt).toContain("Evidence over claims");
      expect(f.prompt).toContain("Verify, don't assume");
    }
  });

  it("bans interim prose for every agent, main and worker", () => {
    expect(principlesBlock()).toContain("Do not write prose while using tools");
    expect(principlesBlock()).toContain("one message, at the end");
    for (const [, f] of workerFactories()) {
      expect(f.prompt).toContain("Do not write prose while using tools");
    }
  });

  // The ban targets narration between tool calls. Read as a ban on writing at
  // all, it turns a question that needs no tool into a research task and then
  // a report — so the answer, and the refusal to reach for a tool instead of
  // giving it, are named where the ban is.
  it("leaves answering outside the prose ban", () => {
    expect(principlesBlock()).toContain("never reach for a tool to avoid answering");
    expect(principlesBlock()).toContain("answering is not narration");
  });

  it("attaches the evidence rule to the claim rather than the request", () => {
    expect(principlesBlock()).toContain("Evidence attaches to the claim, not to the request");
    expect(principlesBlock()).toContain("smallest check that settles");
  });

  it("exempts the write points the phase gate requires, so the rules do not conflict", () => {
    // Phases 1-2 (answers, proposal) and a question to the user must still be
    // able to produce text; the ban targets narration during execution.
    expect(principlesBlock()).toContain("the message that goes with a question you put to the user");
    // The reasoning belongs in that text, not stuffed into the question field:
    // the earlier "(with the answers and reasoning...)" phrasing read as a
    // licence to bundle both into the ask and write nothing at all.
    expect(principlesBlock()).toContain("never the question field itself");
    // A worker with no ask_user cannot both stay silent and "state concerns
    // before implementing" — the concern has to route somewhere reachable.
    expect(principlesBlock()).toContain("cannot ask");
  });

  it("read-only workers do NOT carry code-editing rules", () => {
    const readOnly = workerFactories().filter(([name]) => name !== "task");
    for (const [, f] of readOnly) {
      expect(f.prompt).not.toContain("Keep everything as private as possible");
      expect(f.prompt).not.toContain("NEVER comment a private (non-exported) symbol");
    }
  });

  it("the edit-capable task factory leaves code-editing rules to skills", () => {
    const t = createTaskAgent(config);
    expect(t.prompt).not.toContain("Keep everything as private as possible");
    expect(t.prompt).not.toContain("NEVER comment a private (non-exported) symbol");
  });
});

describe("every worker can recall root and current-session history", () => {
  it("grants vcc_recall", () => {
    for (const [, f] of workerFactories()) {
      expect(parseToolNames(f.frontmatter.tools)).toContain("vcc_recall");
    }
  });

  it("instructs the worker how to select root and current history", () => {
    for (const [, f] of workerFactories()) {
      expect(f.prompt).toMatch(/recall the main session's history|recall the main-session|main session's history/i);
      expect(f.prompt).toContain('source:"current"');
      expect(f.prompt).toContain('source:"root"');
    }
  });
});

describe("workers are functional roles, not coding-only roles", () => {
  it("descriptions and prompts admit non-code material", () => {
    const descs = Object.fromEntries(workerFactories().map(([n, f]) => [n, f.frontmatter.description]));
    expect(descs.explore).toMatch(/config, data, logs, or code/);
    expect(descs.librarian).toMatch(/standards|vendors|prior art/);
    expect(descs.task).toMatch(/data or operational steps|documents/);
    expect(descs.reviewer).toMatch(/document, a config or data change/);
    expect(descs["deep-debugger"]).toMatch(/pipeline or command|bad output or data/);
  });

  it("no worker is described as exclusively about code", () => {
    for (const [, f] of workerFactories()) {
      expect(f.frontmatter.description).not.toMatch(/\bcodebase\b/);
    }
  });
});


describe("free-form agent factories", () => {
  it("advisor is read-only (no write/edit) and reasons in Diagnosis/Options/Recommendation", () => {
    const a = createAdvisorAgent(poolEntry);
    expect(a.frontmatter.tools).not.toContain("write");
    expect(a.frontmatter.tools).not.toContain("edit");
    expect(a.prompt).toContain("READ-ONLY");
    expect(a.prompt).toContain("Diagnosis");
    expect(a.prompt).toContain("Recommendation");
    expect(a.prompt).toContain("<identity>");
  });

  it("advisor resolves the configured pool-entry model + thinking", () => {
    const a = createAdvisorAgent({ model: "openai/gpt-latest", thinking: "xhigh" });
    expect(a.frontmatter.model).toContain("gpt");
    expect(a.frontmatter.thinking).toBe("xhigh");
  });

  it("deep-debugger has write/edit but restricts writes to diagnosis only", () => {
    const d = createDeepDebuggerAgent(gptEntry);
    expect(d.frontmatter.tools).toContain("write");
    expect(d.frontmatter.tools).toContain("edit");
    expect(d.prompt).toContain("DIAGNOSIS ONLY");
    expect(d.prompt).toContain("MUST NOT apply the actual fix");
  });

  it("reviewer is read-only, retains bash for git diff, and is verdict-first", () => {
    const r = createReviewerAgent(gptEntry);
    expect(r.frontmatter.tools).toContain("bash");
    expect(r.frontmatter.tools).not.toContain("write");
    expect(r.frontmatter.tools).not.toContain("edit");
    expect(r.prompt).toContain("git diff");
    expect(r.prompt).toContain("VERY FIRST LINE");
    expect(r.frontmatter.description).toContain("materially reduces risk");
  });
});

describe("task stays a bounded, self-contained worker", () => {
  it("takes only config (no baked artifact arg) and does not inline artifacts", () => {
    expect(createTaskAgent.length).toBe(1);
    const t = createTaskAgent(config);
    expect(t.prompt).not.toContain("=== USER REQUEST ===");
    expect(t.prompt).not.toContain("=== SYNTHESIZED PLAN ===");
    expect(t.prompt).toContain("You have no subagents");
    expect(t.prompt).not.toContain("Agent(subagent_type");
  });

  it("is explicitly never the whole-task owner", () => {
    const t = createTaskAgent(config);
    expect(t.prompt).toContain("You own YOUR SLICE ONLY, never the whole task");
    expect(t.prompt).toMatch(/STOP and report that back/);
    expect(t.frontmatter.description).toMatch(/not for open-ended design, whole-task ownership/);
  });

  it("keeps domain-specific software policy out of the generic worker", () => {
    const prompt = createTaskAgent(config).prompt;
    for (const phrase of ["SOURCE CODE", "Test-first policy", "Keep everything as private", "NEVER comment a private"]) {
      expect(prompt).not.toContain(phrase);
    }
    expect(prompt).toContain("fresh evidence");
    expect(prompt).toContain("vcc_recall");
  });
});

describe("routing-contract descriptions (what / when / exclusion)", () => {
  it("every worker description states a fit and an exclusion and carries the (pi-pi) suffix", () => {
    for (const [, f] of workerFactories()) {
      const d = f.frontmatter.description;
      expect(d).toMatch(/not for|not when|not every|not as|never/i);
      expect(d.endsWith("(pi-pi)")).toBe(true);
    }
  });

  it("keeps the role-specific fits and protected exclusions", () => {
    const descs = Object.fromEntries(workerFactories().map(([n, f]) => [n, f.frontmatter.description]));
    expect(descs.explore).toMatch(/locat|find|map/i);
    expect(descs.librarian).toMatch(/outside|docs|research/i);
    expect(descs.task).toMatch(/slice/i);
    expect(descs.advisor).toMatch(/judgment|tradeoff|why is this broken/i);
    expect(descs["deep-debugger"]).toContain("not every error");
    expect(descs.reviewer).toContain("not as a routine step");
  });

  it("delegationBlock remains the sole owner of numeric routing thresholds", () => {
    const pools = POOLS;
    expect(delegationBlock(OPUS, pools)).toContain("2–3 parallel");
    expect(delegationBlock(OPUS, pools)).toContain("4+ only");
    for (const [, f] of workerFactories()) {
      expect(f.frontmatter.description).not.toMatch(/2–3|4\+/);
    }
  });
});

describe("affordance-aligned evidence gates", () => {
  it("the edit-capable task delegate carries the evidence gate + N/A path", () => {
    const t = createTaskAgent(config);
    expect(t.prompt).toContain("Verification gate");
    expect(t.prompt).toContain("what remains unverified and why");
    expect(t.prompt).toMatch(/fresh evidence/i);
  });

  it("the read-only reviewer restricts evidence to what its tools can produce", () => {
    const r = createReviewerAgent(gptEntry);
    expect(r.prompt).toMatch(/MUST NOT run tests|Do NOT run test suites/i);
    expect(r.prompt).toContain("OPEN QUESTIONS");
  });

  // A caller fanning several reviewers across one change needs each to cover
  // its own slice exhaustively and stay out of the others': overlapping reviews
  // cost the fan-out its point, and a silently narrowed one leaves a hole the
  // caller cannot see. Both halves have to be in the prompt.
  it("honours an assigned scope and reports what it covered", () => {
    const r = createReviewerAgent(gptEntry).prompt;
    expect(r).toContain("SCOPE");
    expect(r).toMatch(/review it exhaustively and review nothing else/i);
    expect(r).toContain("OUT OF SCOPE");
    // Re-deriving a briefed intent is how a merged review ends up judging a
    // goal nobody pursued.
    expect(r).toMatch(/do not re-derive/i);
    // Findings travel without the review that carried them.
    expect(r).toMatch(/self-contained/i);
  });

  // A diff-shaped review structurally cannot reach the case where correct code
  // fixes the wrong thing: every line is sound and the work is still wasted.
  // The premise has to be its own output slot, or it is never examined.
  it("requires the reviewer to examine the premise, not only the change", () => {
    const r = createReviewerAgent(gptEntry).prompt;
    expect(r).toContain("PREMISE:");
    expect(r).toMatch(/flawless against a false premise/i);
    expect(r).toMatch(/verify the premise independently/i);
    // Absent evidence must be reportable, not silently treated as support.
    expect(r).toMatch(/absent, weak, or merely asserted/i);
  });

  // A read-only reviewer called a test "deterministically pinned" that caught
  // the regression 0 times in 20: endorsing a test is a claim only a run makes.
  it("makes the reviewer disclose that test discrimination was not executed", () => {
    const r = createReviewerAgent(gptEntry).prompt;
    expect(r).toContain("- TESTS:");
    expect(r).toMatch(/discrimination was NOT verified by execution/);
    expect(r).toMatch(/mutation-check \(break the behaviour, watch the test fail\)/);
    expect(r).toMatch(/Never phrase an unexecuted judgement about a test as verified/);
  });
});

describe("advisor anti-sycophancy", () => {
  it("requires taking a position + naming what would change it, behavior-framed with any quoted phrase marked as an example", () => {
    const a = createAdvisorAgent(poolEntry).prompt;
    expect(a).toContain("Take a position");
    expect(a).toMatch(/what evidence would change|what would change/i);
    expect(a).toMatch(/in any language|targets the behavior/i);
    expect(a).toMatch(/illustrative anti-patterns[^\n]{0,40}'that could work'/);
  });
});
