import { describe, it, expect, vi } from "vitest";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { PromptGuard, registerPromptGuard, setTwinTools, type SummaryStore } from "./guard.js";
import { ambiguousKeys, applySummaries, chooseSpans, chunksOf, messageKey, PROSE_SUMMARY_TYPE, SPAN_TOKENS, summariesOnBranch, type ProseSummary } from "./prose.js";
import { proseLimitsFor } from "./limits.js";
import { messagesBytes } from "./estimate.js";
import type { PromptcapSettings } from "./limits.js";
import type { AgentMessage } from "./fold.js";

const settings = (over: Partial<PromptcapSettings> = {}): PromptcapSettings => ({ enabled: true, perModel: {}, ...over });

const user = (text: string, timestamp: number): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp });
const reply = (text: string): AgentMessage => ({ role: "assistant", content: [{ type: "text", text }] });

/** A conversation of `turns` exchanges, each `bytes` of prose, with no tool traffic to fold. */
const chat = (turns: number, bytes: number): AgentMessage[] => {
  const messages: AgentMessage[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push(user(`question ${i} ${"q".repeat(200)}`, 1_000 + i));
    messages.push(reply(`answer ${i} ${"a".repeat(bytes)}`));
  }
  return messages;
};

const ctx = (window: number, over: Record<string, unknown> = {}) => ({
  model: { provider: "anthropic", id: "claude-opus-4-8", contextWindow: window },
  getSystemPrompt: () => "system",
  getContextUsage: () => ({ tokens: null, contextWindow: window, percent: null }),
  ...over,
});

const memoryStore = (): SummaryStore & { saved: ProseSummary[] } => {
  const saved: ProseSummary[] = [];
  return { saved, load: () => [...saved], save: (_ctx, summary) => saved.push(summary), recallable: () => true };
};

const harness = (active = ["read"]) => {
  const handlers = new Map<string, Function>();
  const pi = {
    on: (event: string, handler: Function) => handlers.set(event, handler),
    getAllTools: () => ["read", "bash", "edit"].map((name) => ({ name, description: "d", parameters: {} })),
    getActiveTools: () => active,
  } as any;
  return { handlers, pi };
};

const textOf = (message: AgentMessage): string => (Array.isArray(message.content) ? message.content.map((part: any) => part.text ?? "").join("\n") : String(message.content));

describe("applySummaries", () => {
  it("puts a summary in place of everything before its boundary", () => {
    const messages = chat(5, 100);
    const chain = applySummaries(messages, [{ boundary: messageKey(messages[6]!), summary: "first three turns" }], true);

    expect(chain).toHaveLength(1);
    expect(messages).toHaveLength(4);
    expect(messages[1]!.role).toBe("assistant");
    expect(textOf(messages[0]!)).toContain("first three turns");
    expect(textOf(messages[0]!)).toContain("question 3");
    expect(textOf(messages[0]!)).toContain("vcc_recall");
  });

  it("leaves the prompt alone when no boundary is in it, or a summary's chain is broken", () => {
    const messages = chat(5, 100);
    const before = structuredClone(messages);

    expect(applySummaries(messages, [{ boundary: "elsewhere", summary: "x" }], true)).toEqual([]);
    expect(applySummaries(messages, [{ boundary: messageKey(messages[6]!), after: "lost", summary: "x" }], true)).toEqual([]);
    expect(messages).toEqual(before);
  });

  it("follows the chain, and a rewrite of it replaces the parts it merged", () => {
    const messages = chat(6, 100);
    const first = messageKey(messages[4]!);
    const second = messageKey(messages[8]!);
    const parts: ProseSummary[] = [{ boundary: first, summary: "PART-ONE" }, { boundary: second, after: first, summary: "PART-TWO" }];

    const chained = structuredClone(messages);
    applySummaries(chained, parts, false);
    expect(textOf(chained[0]!)).toMatch(/PART-ONE[\s\S]*PART-TWO/);

    const merged = structuredClone(messages);
    applySummaries(merged, [...parts, { boundary: second, summary: "MERGED" }], false);
    expect(textOf(merged[0]!)).toContain("MERGED");
    expect(textOf(merged[0]!)).not.toContain("PART-ONE");
  });

  it("knows a boundary again after a summary was put in front of it", () => {
    const messages = chat(5, 100);
    const key = messageKey(messages[4]!);
    applySummaries(messages, [{ boundary: key, summary: "s" }], false);
    expect(textOf(messages[0]!)).toContain("<summary>");
    expect(messageKey(messages[0]!)).toBe(key);
  });

  it("keeps a user's own text that happens to begin like a summary", () => {
    const messages = chat(5, 100);
    messages[6] = user("[PI-PI] Summary of the earlier conversation. my real question", 1_006);
    const key = messageKey(messages[6]!);
    applySummaries(messages, [{ boundary: key, summary: "s" }], false);
    expect(textOf(messages[0]!)).toContain("my real question");
    expect(messageKey(messages[0]!)).toBe(key);
  });

  it("does not apply a summary whose boundary more than one message could be", () => {
    const messages = [user("same", 5), reply("a"), user("same", 5), reply("b"), user("next", 6)];
    expect(applySummaries(messages, [{ boundary: messageKey(messages[2]!), summary: "s" }], false)).toEqual([]);
    expect(messages).toHaveLength(5);
  });

  it("ignores summaries written before the branch's last compaction", () => {
    const entry = (summary: string) => ({ type: "custom", customType: PROSE_SUMMARY_TYPE, data: { boundary: "b", summary } });
    const sessionManager = { getBranch: () => [entry("old"), { type: "compaction" }, entry("new")] };
    expect(summariesOnBranch(sessionManager).map((summary) => summary.summary)).toEqual(["new"]);
  });

  it("knows a user message again after its image was folded", () => {
    const attached = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "b".repeat(100), mimeType: "image/png" }], timestamp: 7 };
    const folded = { ...attached, content: [{ type: "text", text: "look" }, { type: "text", text: "[omitted: 100B; recall_tool_output call_id attached-7]" }] };
    expect(messageKey(folded)).toBe(messageKey(attached));
    expect(messageKey({ ...attached, timestamp: 8 })).not.toBe(messageKey(attached));
  });
});

describe("chooseSpans", () => {
  it("cuts only before user messages and never into the newest turns", () => {
    const messages = chat(20, 40_000);
    const spans = chooseSpans(messages, Number.MAX_SAFE_INTEGER);

    expect(spans.length).toBeGreaterThan(1);
    for (const span of spans) {
      expect(messages[span.to]!.role).toBe("user");
      expect(span.tokens).toBeLessThanOrEqual(SPAN_TOKENS + 11_000);
    }
    expect(spans.at(-1)!.to).toBeLessThanOrEqual(messages.length - 6);
  });

  it("may end a stretch at the oldest turn it keeps", () => {
    const messages = [user("huge", 1), reply("a".repeat(400_000)), user("two", 2), reply("b"), user("three", 3), reply("c"), user("four", 4), reply("d")];
    expect(chooseSpans(messages, 50_000)).toEqual([{ from: 0, to: 2, tokens: expect.any(Number) }]);
  });

  it("weighs a stretch by its prose, not by tool traffic folding removes anyway", () => {
    const messages: AgentMessage[] = [];
    for (let i = 0; i < 10; i++) {
      messages.push(user(`q${i}`, i));
      messages.push({ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "read", arguments: {} }] });
      messages.push({ role: "toolResult", toolCallId: `c${i}`, toolName: "read", content: [{ type: "text", text: "t".repeat(160_000) }], isError: false });
      messages.push(reply("p".repeat(20_000)));
    }
    // Each turn holds 5K tokens of prose and 40K of tool output: freeing 20K
    // of prose takes several turns, where counting the output would take one.
    const spans = chooseSpans(messages, 20_000);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.to).toBeGreaterThanOrEqual(4 * 4);
  });

  it("never ends a stretch at a message the whole conversation has twice", () => {
    const messages = [user("dup", 1), reply("a".repeat(40_000)), user("old", 0), reply("b".repeat(40_000)), user("dup", 1), reply("c".repeat(40_000)), user("x", 2), reply("c"), user("y", 3), reply("d"), user("z", 4), reply("e")];
    const tail = messages.slice(2);
    const dup = messageKey(messages[0]!);
    // Once the first copy is summarized away the second looks unique; the
    // next request starts from the whole conversation and would not find it.
    expect(chooseSpans(tail, 1_000).map((span) => messageKey(tail[span.to]!))).toContain(dup);
    expect(chooseSpans(tail, 1_000, 1, ambiguousKeys(messages)).map((span) => messageKey(tail[span.to]!))).not.toContain(dup);
  });

  it("stops once it covers what is needed", () => {
    const messages = chat(20, 40_000);
    const spans = chooseSpans(messages, 25_000);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.tokens).toBeGreaterThanOrEqual(25_000);
  });
});

describe("summarizing old prose", () => {
  // A 200K window leaves 150K usable: prose folding starts above 90K and aims
  // at 52.5K. Sixty exchanges of 8KB weigh about 120K tokens of prose alone.
  const WINDOW = 200_000;

  it("summarizes the oldest prose with the cached prompt and keeps the result stable", async () => {
    const { handlers, pi } = harness();
    const store = memoryStore();
    const complete = vi.fn(async () => "SUMMARY");
    const guard = new PromptGuard({ settings: () => settings(), summaries: store, complete, notify: vi.fn() });
    registerPromptGuard(pi, guard);

    const raw = chat(60, 8_000);
    const first = structuredClone(raw);
    const out = await handlers.get("context")!({ messages: first }, ctx(WINDOW));

    expect(complete).toHaveBeenCalled();
    // Each request is the prompt the session was about to send, with the
    // question appended: the provider can serve all of it but the question
    // from the cache.
    const request = (complete.mock.calls[0] as any[])[1];
    expect(request.messages.slice(0, -1)).toEqual(convertToLlm(structuredClone(raw) as any));
    expect(textOf(request.messages.at(-1))).toMatch(/Summarize the conversation above from its beginning, up to but not including the user message that begins «question \d+/);
    expect(request.systemPrompt).toBe("system");
    expect(request.tools).toEqual([{ name: "read", description: "d", parameters: {} }]);

    expect(store.saved.length).toBe(complete.mock.calls.length);
    store.saved.slice(1).forEach((entry, i) => expect(entry.after).toBe(store.saved[i]!.boundary));
    expect(textOf(out.messages[0])).toContain("SUMMARY");
    expect(messagesBytes(out.messages) / 4).toBeLessThan(90_000);
    expect(guard.lastTokens!).toBeLessThan(90_000);

    // The next request carries the same summary in the same place without
    // asking for it again, so the cached prefix holds.
    const next = [...structuredClone(raw), user("one more", 9_999), reply("ok")];
    const again = await handlers.get("context")!({ messages: next }, ctx(WINDOW));
    expect(complete).toHaveBeenCalledTimes(store.saved.length);
    expect(textOf(again.messages[0])).toBe(textOf(out.messages[0]));
  });

  it("sends the same prefix after a summary when tool traffic and reasoning were folded around it", async () => {
    const { handlers, pi } = harness();
    const store = memoryStore();
    const complete = vi.fn(async () => "SUMMARY");
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: store, complete, notify: vi.fn() }));

    const raw: AgentMessage[] = [];
    for (let i = 0; i < 60; i++) {
      raw.push(user(`question ${i}`, 1_000 + i));
      raw.push({ role: "assistant", content: [{ type: "thinking", thinking: "t".repeat(400), thinkingSignature: "s".repeat(400) }, { type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `/f${i}` } }] });
      raw.push({ role: "toolResult", toolCallId: `c${i}`, toolName: "read", content: [{ type: "text", text: "o".repeat(4_000) }], isError: false });
      raw.push({ role: "assistant", content: [{ type: "thinking", thinking: "r".repeat(400), thinkingSignature: "g".repeat(400) }, { type: "text", text: `answer ${i} ${"a".repeat(8_000)}` }] });
    }

    const first = await handlers.get("context")!({ messages: structuredClone(raw) }, ctx(WINDOW));
    expect(store.saved.length).toBeGreaterThan(0);
    const second = await handlers.get("context")!({ messages: [...structuredClone(raw), user("next", 9_999)] }, ctx(WINDOW));

    // Everything but the newest turn went out byte for byte the same.
    const shared = first.messages.length - 4;
    expect(second.messages.slice(0, shared)).toEqual(first.messages.slice(0, shared));
  });

  it("sends the tools in the order the session does, and images only as the notice pi sends for blocked ones", async () => {
    const { handlers, pi } = harness(["edit", "read"]);
    const complete = vi.fn(async () => "SUMMARY");
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: memoryStore(), complete, notify: vi.fn() }));

    const raw = chat(60, 8_000);
    raw[raw.length - 2] = { role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: "i".repeat(100), mimeType: "image/png" }], timestamp: 99_999 };
    await handlers.get("context")!({ messages: raw }, ctx(WINDOW));

    const request = (complete.mock.calls[0] as any[])[1];
    expect(request.tools.map((tool: any) => tool.name)).toEqual(["edit", "read"]);
    expect(JSON.stringify(request.messages)).not.toContain('"type":"image"');
    expect(JSON.stringify(request.messages)).toContain("Image reading is disabled.");
  });

  it("stops putting summaries in place once prose folding is switched off", async () => {
    const { handlers, pi } = harness();
    const store = memoryStore();
    const raw = chat(10, 100);
    store.saved.push({ boundary: messageKey(raw[6]!), summary: "S" });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings({ proseFolding: false }), summaries: store, complete: vi.fn() }));

    const out = await handlers.get("context")!({ messages: structuredClone(raw) }, ctx(WINDOW));
    expect(out.messages).toEqual(raw);
  });

  it("does nothing while the prose fits", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "SUMMARY");
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: memoryStore(), complete }));

    await handlers.get("context")!({ messages: chat(20, 8_000) }, ctx(WINDOW));
    expect(complete).not.toHaveBeenCalled();
  });

  it("does nothing when prose folding is switched off", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "SUMMARY");
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings({ proseFolding: false }), summaries: memoryStore(), complete }));

    await handlers.get("context")!({ messages: chat(60, 8_000) }, ctx(WINDOW));
    expect(complete).not.toHaveBeenCalled();
  });

  it("summarizes a stretch from its text alone when the cached prompt cannot be used", async () => {
    const { handlers, pi } = harness();
    const store = memoryStore();
    const complete = vi.fn(async (_ctx: any, request: any) => {
      if (request.systemPrompt === "system") throw new Error("prompt is too long");
      return "ALONE";
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: store, complete, notify: vi.fn() }));

    const out = await handlers.get("context")!({ messages: chat(60, 8_000) }, ctx(WINDOW));
    expect(store.saved.length).toBeGreaterThan(0);
    expect(store.saved.every((entry) => entry.summary === "ALONE")).toBe(true);
    const alone = complete.mock.calls.map((call: any[]) => call[1]).filter((request: any) => request.systemPrompt !== "system");
    expect(textOf(alone[0].messages[0])).toMatch(/^<conversation>\n\[User\]: question 0/);
    expect(textOf(out.messages[0])).toContain("ALONE");
  });

  it("rewrites summaries that outgrew the window from their text alone when the prompt cannot carry the request", async () => {
    const { handlers, pi } = harness();
    const raw = chat(4, 100);
    const store = memoryStore();
    // Three large summaries, and nothing left old enough to summarize.
    store.saved.push({ boundary: messageKey(raw[2]!), summary: "A".repeat(220_000) });
    store.saved.push({ boundary: messageKey(raw[4]!), after: messageKey(raw[2]!), summary: "B".repeat(220_000) });
    const complete = vi.fn(async (_ctx: any, request: any) => {
      if (request.systemPrompt === "system") throw new Error("prompt is too long");
      return "MERGED";
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: store, complete, notify: vi.fn() }));

    const out = await handlers.get("context")!({ messages: structuredClone(raw) }, ctx(WINDOW));
    expect(store.saved.at(-1)).toEqual({ boundary: messageKey(raw[4]!), summary: "MERGED" });
    expect(textOf(out.messages[0])).toContain("MERGED");
    expect(textOf(out.messages[0])).not.toContain("AAAA");
  });

  it("keeps the prompt whole when summarizing fails, and does not retry on every request", async () => {
    const { handlers, pi } = harness();
    const store = memoryStore();
    const notify = vi.fn();
    const complete = vi.fn(async () => {
      throw new Error("503");
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: store, complete, notify }));

    const messages = chat(60, 8_000);
    const out = await handlers.get("context")!({ messages: structuredClone(messages) }, ctx(WINDOW));
    expect(out.messages).toEqual(messages);
    expect(store.saved).toEqual([]);
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/failed/), "warning");

    const calls = complete.mock.calls.length;
    await handlers.get("context")!({ messages: structuredClone(messages) }, ctx(WINDOW));
    expect(complete.mock.calls.length).toBe(calls);
  });

  it("keeps only the stretches behind which every earlier one succeeded", async () => {
    const { handlers, pi } = harness();
    const store = memoryStore();
    let n = 0;
    const complete = vi.fn(async (_ctx: any, request: any) => {
      // The second stretch fails over the cached prompt, and every stretch
      // fails alone, so it cannot be recovered.
      if (request.systemPrompt !== "system") throw new Error("boom");
      const which = n++;
      if (which === 1) throw new Error("boom");
      return `S${which}`;
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings({ proseLowWaterFraction: 0.05, proseCeilingFraction: 0.5 }), summaries: store, complete, notify: vi.fn() }));

    await handlers.get("context")!({ messages: chat(60, 8_000) }, ctx(WINDOW));
    expect(store.saved).toHaveLength(1);
    expect(store.saved[0]!.after).toBeUndefined();
  });
});

describe("compaction", () => {
  const huge = (): AgentMessage[] => {
    const messages: AgentMessage[] = [user("start", 1)];
    for (let i = 0; i < 400; i++) {
      messages.push({ role: "assistant", content: [{ type: "text", text: `step ${i} ${"p".repeat(1_000)}` }, { type: "toolCall", id: `t${i}`, name: "write", arguments: { path: `/f${i}`, content: "w".repeat(20_000) } }] });
      messages.push({ role: "toolResult", toolCallId: `t${i}`, toolName: "write", content: [{ type: "text", text: "r".repeat(20_000) }], isError: false });
    }
    return messages;
  };

  it("writes the summary in chunks the window holds, each folding in the one before", async () => {
    const { handlers, pi } = harness();
    const sizes: number[] = [];
    const complete = vi.fn(async (_ctx: any, request: any) => {
      sizes.push(JSON.stringify(request).length / 4);
      return `summary ${sizes.length}`;
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), complete }));
    const window = 32_000;
    const messages = huge();
    // Some four million tokens of history against a window of 32K.
    expect(messagesBytes(messages) / 4).toBeGreaterThan(window * 50);

    const result = await handlers.get("session_before_compact")!(
      { preparation: { messagesToSummarize: messages, turnPrefixMessages: [], firstKeptEntryId: "keep", tokensBefore: 123, previousSummary: "OLD" } },
      ctx(window),
    );

    expect(complete.mock.calls.length).toBeGreaterThan(1);
    for (const size of sizes) expect(size).toBeLessThan(window - 16_000);
    expect(textOf((complete.mock.calls[0] as any[])[1].messages[0])).toContain("<previous-summary>\nOLD");
    expect(textOf((complete.mock.calls[1] as any[])[1].messages[0])).toContain("<previous-summary>\nsummary 1");
    expect(result).toEqual({ compaction: { summary: `summary ${sizes.length}`, firstKeptEntryId: "keep", tokensBefore: 123, details: { chunks: sizes.length } } });
  });

  it("reads every byte of a message bigger than a chunk, and fits each request with the summary it carries", async () => {
    const { handlers, pi } = harness();
    const requests: string[] = [];
    // Long answers: what each request carries grows with them.
    const complete = vi.fn(async (_ctx: any, request: any) => {
      requests.push(textOf(request.messages[0]));
      return "s".repeat(12_000);
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), complete }));
    const window = 32_000;
    const giant = `${"x".repeat(100_000)} MIDDLE-SENTINEL ${"y".repeat(100_000)}`;

    await handlers.get("session_before_compact")!(
      { preparation: { messagesToSummarize: [user(giant, 1)], turnPrefixMessages: [], firstKeptEntryId: "keep", tokensBefore: 1 }, customInstructions: "keep the sentinel" },
      ctx(window),
    );

    expect(requests.some((text) => text.includes("MIDDLE-SENTINEL"))).toBe(true);
    for (const text of requests) {
      expect(text.length / 4 + 8_000).toBeLessThan(window);
      expect(text).toContain("Additional focus: keep the sentinel");
    }
  });

  it("does not hand the previous compaction's summary in again when summaries already carry it", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "new");
    const store = memoryStore();
    const messages = chat(6, 100);
    store.saved.push({ boundary: messageKey(messages[4]!), summary: "PROSE" });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), summaries: store, complete }));

    await handlers.get("session_before_compact")!(
      { preparation: { messagesToSummarize: messages, turnPrefixMessages: [], firstKeptEntryId: "keep", tokensBefore: 1, previousSummary: "OLD-CHECKPOINT" } },
      ctx(200_000),
    );
    const text = textOf((complete.mock.calls[0] as any[])[1].messages[0]);
    expect(text).toContain("PROSE");
    expect(text).not.toContain("OLD-CHECKPOINT");
  });

  it("reads a summary in chunks even from a small window", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "short");
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), complete }));

    const result = await handlers.get("session_before_compact")!({ preparation: { messagesToSummarize: chat(30, 2_000), turnPrefixMessages: [], firstKeptEntryId: "k", tokensBefore: 1 } }, ctx(4_096));
    expect(result).toMatchObject({ compaction: { summary: "short" } });
    for (const call of complete.mock.calls as any[]) expect(JSON.stringify(call[1]).length / 4 + call[2].maxTokens).toBeLessThan(4_096);
  });

  it("leaves prose summaries out of a compaction once prose folding is off", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "new");
    const store = memoryStore();
    const messages = chat(6, 100);
    store.saved.push({ boundary: messageKey(messages[4]!), summary: "PROSE" });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings({ proseFolding: false }), summaries: store, complete }));

    await handlers.get("session_before_compact")!({ preparation: { messagesToSummarize: messages, turnPrefixMessages: [], firstKeptEntryId: "k", tokensBefore: 1, previousSummary: "OLD" } }, ctx(200_000));
    const text = textOf((complete.mock.calls[0] as any[])[1].messages[0]);
    expect(text).not.toContain("PROSE");
    expect(text).toContain("OLD");
    expect(text).toContain("question 0");
  });

  it("does not let pi send a history the window cannot hold after a failure", async () => {
    const { handlers, pi } = harness();
    const notify = vi.fn();
    const complete = vi.fn(async () => {
      throw new Error("overloaded");
    });
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings(), complete, notify }));

    const result = await handlers.get("session_before_compact")!(
      { preparation: { messagesToSummarize: huge(), turnPrefixMessages: [], firstKeptEntryId: "keep", tokensBefore: 1 } },
      ctx(32_000),
    );
    expect(result).toEqual({ cancel: true });
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/Compaction failed: overloaded/), "error");
  });

  it("leaves compaction to pi when folding is off", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "x");
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings({ enabled: false }), complete }));

    const result = await handlers.get("session_before_compact")!({ preparation: { messagesToSummarize: huge(), turnPrefixMessages: [] } }, ctx(32_000));
    expect(result).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });
});

describe("proseLimitsFor", () => {
  it("honours a low-water mark the configuration accepted", () => {
    const limits = proseLimitsFor(settings({ proseCeilingFraction: 0.6, proseLowWaterFraction: 0.5 }), "m", 1_000_000)!;
    expect(limits.lowWater / limits.ceiling).toBeCloseTo(0.5 / 0.6, 3);
  });
});

describe("chunksOf", () => {
  it("keeps every byte, splits what is bigger than a chunk, and asks the budget again for each chunk", () => {
    const budgets = [10, 20, 30, 40, 50, 60, 70, 80];
    let asked = 0;
    const texts = ["aaaa", "b".repeat(45), "cc", "dddddd"];
    const chunks = [...chunksOf(texts, () => budgets[Math.min(asked++, budgets.length - 1)]!)];
    expect(chunks.join("").replace(/\n\n/g, "")).toBe(texts.join(""));
    expect(asked).toBeGreaterThan(2);
  });
});

describe("chunksOf with characters outside the BMP", () => {
  it("never splits a character between two chunks", () => {
    const text = "\u{1F600}".repeat(2_000);
    for (const budget of [1_021, 1_022, 1_023, 1_024]) {
      const chunks = [...chunksOf([text], () => budget)];
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) expect(Buffer.from(chunk, "utf8").toString("utf8")).toBe(chunk);
      expect(chunks.join("")).toBe(text);
    }
  });
});

describe("a twin's copied conversation", () => {
  const reads = (prefix: string, n: number): AgentMessage[] => {
    const out: AgentMessage[] = [];
    for (let i = 0; i < n; i++) {
      out.push({ role: "assistant", content: [{ type: "toolCall", id: `${prefix}${i}`, name: "read", arguments: { path: `/${prefix}${i}` } }] });
      out.push({ role: "toolResult", toolCallId: `${prefix}${i}`, toolName: "read", content: [{ type: "text", text: "o".repeat(8_000) }], isError: false });
    }
    return out;
  };

  it("is sized with the main agent's tools, and never summarized", async () => {
    const { handlers, pi } = harness();
    const complete = vi.fn(async () => "summary");
    const guard = new PromptGuard({ settings: () => settings(), complete });
    registerPromptGuard(pi, guard);
    const copied: AgentMessage[] = chat(12, 30_000);
    const twin: AgentMessage[] = [...structuredClone(copied), user("[PI-PI] You are a twin: task", 99), reply("x")];
    const twinCtx = { model: { provider: "anthropic", id: "claude-opus-4-8" }, getSystemPrompt: () => "system", getContextUsage: () => ({ contextWindow: 200_000 }) };

    await handlers.get("context")!({ messages: twin }, twinCtx);
    const without = guard.lastTokens!;
    setTwinTools(pi, [{ name: "Agent", description: "d".repeat(40_000), parameters: {} }]);
    await handlers.get("context")!({ messages: twin }, twinCtx);
    expect(guard.lastTokens! - without).toBeGreaterThan(9_000);
    expect(complete).not.toHaveBeenCalled();
  });

  it("goes out exactly as the main agent sent it, while what the twin adds is folded", async () => {
    const { handlers, pi } = harness();
    registerPromptGuard(pi, new PromptGuard({ settings: () => settings({ maxPromptTokens: 5_000 }), complete: vi.fn() }));
    const copied: AgentMessage[] = [user("start", 1), ...reads("old", 20)];
    const twin: AgentMessage[] = [...structuredClone(copied), user("[PI-PI] You are a twin: task", 2), ...reads("mine", 20)];

    const out = await handlers.get("context")!({ messages: twin }, { model: { provider: "anthropic", id: "claude-opus-4-8" }, getSystemPrompt: () => "system" });
    expect(out.messages.slice(0, copied.length)).toEqual(copied);
    expect(JSON.stringify(out.messages.slice(copied.length))).toContain("[omitted:");
  });
});
