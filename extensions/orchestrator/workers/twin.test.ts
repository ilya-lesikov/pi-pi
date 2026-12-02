import { describe, it, expect } from "vitest";
import { forkRefusal, frozenPrefix, shapeTwinTools, twinInstruction, twinSeed, withMainCacheKey, TWIN_MARKER, type ForkSnapshot } from "./twin.js";

const snapshot = (over: Partial<ForkSnapshot> = {}): ForkSnapshot => ({
  systemPrompt: "system",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  model: "anthropic/claude-opus-4-8",
  thinking: "high",
  ...over,
});

describe("forkRefusal", () => {
  it("allows task and explore twins of a conversation that leaves room", () => {
    expect(forkRefusal(snapshot({ tokens: 400_000, window: 1_000_000 }), "task")).toBeUndefined();
    expect(forkRefusal(snapshot(), "explore")).toBeUndefined();
  });

  it("refuses other roles, a missing request, and a conversation over half the window", () => {
    expect(forkRefusal(snapshot(), "reviewer_gpt-astra-pro_high")).toMatch(/only for task and explore/);
    expect(forkRefusal(null, "task")).toMatch(/none yet/);
    expect(forkRefusal(snapshot({ messages: [] }), "task")).toMatch(/none yet/);
    expect(forkRefusal(snapshot({ tokens: 600_000, window: 1_000_000 }), "task")).toMatch(/600K tokens, over half the window/);
  });
});

describe("shapeTwinTools", () => {
  const shapes = [
    { name: "Agent", description: "spawn", parameters: { type: "object", a: 1 } },
    { name: "read", description: "root read", parameters: { type: "object", r: 1 } },
    { name: "bash", description: "root bash", parameters: { type: "object", b: 1 } },
  ];

  it("sends the main agent's tools in its order and schemas, and runs the twin's own", async () => {
    const own = [
      { name: "bash", label: "bash", description: "child bash", parameters: {}, execute: async () => "ran bash" },
      { name: "read", label: "read", description: "child read", parameters: {}, execute: async () => "ran read" },
      { name: "submit_result", label: "s", description: "s", parameters: {}, execute: async () => "s" },
    ];
    const tools = shapeTwinTools(own, shapes);
    expect(tools.map((tool) => [tool.name, tool.description, tool.parameters])).toEqual(shapes.map((shape) => [shape.name, shape.description, shape.parameters]));
    expect(await tools[1].execute()).toBe("ran read");
    expect(await tools[2].execute()).toBe("ran bash");
  });

  it("refuses a tool the twin does not have", async () => {
    const [agent] = shapeTwinTools([], shapes);
    await expect(agent.execute()).rejects.toThrow(/Agent is not available to a twin/);
  });
});

describe("frozenPrefix", () => {
  it("covers everything before the message that hands the twin its task", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "start" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: twinInstruction("fix it", "task") }] },
      { role: "assistant", content: [{ type: "text", text: "doing" }] },
    ];
    expect(frozenPrefix(messages)).toBe(2);
    expect(frozenPrefix(messages.slice(0, 2))).toBe(0);
    expect(twinInstruction("look", "explore")).toMatch(/^\[PI-PI\] You are a twin[\s\S]*look[\s\S]*You only read/);
    expect(TWIN_MARKER).toBe("[PI-PI] You are a twin");
  });
});

describe("twinSeed", () => {
  it("leaves off reminders meant only for the main agent at the end, and nothing else", () => {
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
    const messages = [user("[PI-PI] Scheduler: a"), user("work"), { role: "assistant", content: [] }, user("[PI-PI] Scheduler: 4/7 free")];
    const mainOnly = (text: string) => text.startsWith("[PI-PI] Scheduler:");
    expect(twinSeed(messages, mainOnly)).toEqual(messages.slice(0, 3));
    expect(twinSeed(messages.slice(0, 3), mainOnly)).toEqual(messages.slice(0, 3));
  });
});

describe("shapeTwinTools with strict sampling", () => {
  it("keeps the main agent's sampling setting on every tool", () => {
    const shapes = [{ name: "Agent", description: "a", parameters: {}, constrainedSampling: { strict: true } }];
    expect(shapeTwinTools([], shapes)[0].constrainedSampling).toEqual({ strict: true });
  });
});

describe("withMainCacheKey", () => {
  it("sends the main session's prompt cache key on a request that carries one, and touches nothing else", () => {
    const payload = { model: "gpt", prompt_cache_key: "twin-session", input: [1] };
    expect(withMainCacheKey(payload, "main-session")).toEqual({ model: "gpt", prompt_cache_key: "main-session", input: [1] });
    expect(payload.prompt_cache_key).toBe("twin-session");
    expect((withMainCacheKey(payload, "x".repeat(80)) as any).prompt_cache_key).toHaveLength(64);
  });

  it("leaves a request without a cache key alone: Anthropic caches by content, and caching may be off", () => {
    expect(withMainCacheKey({ model: "claude", system: [] }, "main-session")).toBeUndefined();
    expect(withMainCacheKey({ prompt_cache_key: "twin" }, undefined)).toBeUndefined();
  });
});
