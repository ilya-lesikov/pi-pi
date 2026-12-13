import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDefaultConfig } from "./config.js";
import {
  clearPauses,
  configureRouting,
  describeRef,
  describeSpec,
  displayName,
  forgetLastGood,
  isPaused,
  nextPauseMs,
  parseRef,
  pause,
  pauseKeyForSpec,
  poolToken,
  refusalFallbackSpec,
  resolveRef,
  resolveSpec,
  routePauseKey,
  setCatalog,
  setOpenAiSubscriptionEligible,
  slotOfPoolToken,
  vendorOf,
} from "./routing.js";

const CATALOG = [
  "pp-flant-anthropic-sub/sub/claude-opus-5",
  "pp-flant-anthropic-sub/sub/claude-opus-5-5",
  "pp-flant-anthropic-sub/sub/claude-fable-5-1",
  "pp-claude-sub/claude-opus-5-5",
  "pp-claude-sub/claude-fable-5-1",
  "github-copilot/claude-opus-5",
  "github-copilot/claude-fable-5.1",
  "github-copilot/gpt-6-astra",
  "openai-codex/gpt-6-astra",
  "openai-codex/gpt-6-sol",
  "openai-codex/gpt-5.6-luna",
  "pp-flant-openai/gpt-6-astra",
  "pp-flant-openai/gpt-6-astra-pro",
  "pp-flant-openai/gpt-6-sol-pro",
  "pp-flant-openai/gpt-6-sol",
  "pp-flant-openai/z-ai/glm-5.3",
  "pp-flant-openai/z-ai/glm-5.4-official",
  "pp-flant-openai/z-ai/glm-5.3-flash-official",
  "pp-flant-openai/kimi-k3",
  "pp-flant-openai/kimi-k3.1-pro",
  "pp-flant-openai/minimax-m3",
  "pp-flant-openai/minimax-m4",
  "zai/glm-5.3",
  "zai/glm-5.3-flash",
  "kimi-coding/k3",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1",
  "moonshotai-cn/kimi-k3",
  "minimax/MiniMax-M3",
];

function configure(mutate: (config: ReturnType<typeof getDefaultConfig>) => void = () => {}): void {
  const config = getDefaultConfig();
  mutate(config);
  configureRouting(config);
}

beforeEach(() => {
  clearPauses();
  forgetLastGood();
  setCatalog(CATALOG);
  setOpenAiSubscriptionEligible(false);
  configure();
});

afterEach(() => {
  clearPauses();
});

describe("references", () => {
  it("parses slots, pro variants and raw pins", () => {
    expect(parseRef("claude/opus")).toEqual({ kind: "slot", family: "claude", slot: "opus", pro: false });
    expect(parseRef("gpt/astra:pro")).toEqual({ kind: "slot", family: "gpt", slot: "astra", pro: true });
    expect(parseRef("glm/flagship")).toEqual({ kind: "slot", family: "glm", slot: "flagship", pro: false });
    expect(parseRef("glm/flash")).toEqual({ kind: "slot", family: "glm", slot: "flash", pro: false });
    expect(parseRef("kimi/flagship")).toEqual({ kind: "slot", family: "kimi", slot: "flagship", pro: false });
    expect(parseRef("minimax/flagship")).toEqual({ kind: "slot", family: "minimax", slot: "flagship", pro: false });
    expect(parseRef("minimax/MiniMax-M3")).toEqual({ kind: "pin", spec: "minimax/MiniMax-M3" });
    expect(parseRef("zai/glm-5.3")).toEqual({ kind: "pin", spec: "zai/glm-5.3" });
    // Pro is a property of GPT slots, not a suffix every family treats as an effort mode.
    expect(parseRef("claude/opus:pro")).toBeNull();
    expect(parseRef("kimi/flagship:pro")).toBeNull();
    expect(parseRef("claude/astra")).toBeNull();
    expect(parseRef("nonsense")).toBeNull();
  });
});

describe("slot resolution", () => {
  it("serves a slot from the first enabled provider in priority order that has it", () => {
    expect(resolveSpec("claude/opus")).toBe("pp-flant-anthropic-sub/sub/claude-opus-5-5");
    expect(resolveSpec("gpt/astra")).toBe("openai-codex/gpt-6-astra");
  });

  it("prefers pi's official Sign in with ChatGPT route when its OAuth catalog is present", () => {
    setCatalog(["openai/gpt-6.2-astra", "openai-codex/gpt-6-astra"]);
    setOpenAiSubscriptionEligible(true);
    expect(resolveSpec("gpt/astra")).toBe("openai/gpt-6.2-astra");
    expect(pauseKeyForSpec("openai/gpt-6.2-astra")).toBe("codex");
  });

  it("keeps explicit OpenAI API-key pins without adding them to the ChatGPT subscription route", () => {
    setCatalog(["openai/gpt-6.2-astra", "openai-codex/gpt-6-astra"]);
    setOpenAiSubscriptionEligible(false);
    expect(resolveSpec("gpt/astra")).toBe("openai-codex/gpt-6-astra");
    expect(resolveSpec("openai/gpt-6.2-astra")).toBe("openai/gpt-6.2-astra");
    expect(pauseKeyForSpec("openai/gpt-6.2-astra")).toBe("codex:openai/gpt-6.2-astra");
    expect(pauseKeyForSpec("openai-codex/gpt-6-astra")).toBe("codex");
  });

  it("allows exact pins from catalog providers whose name matches a family", () => {
    setCatalog(["kimi/k3-custom", "glm/local:pro"]);
    expect(parseRef("kimi/k3-custom")).toEqual({ kind: "pin", spec: "kimi/k3-custom" });
    expect(resolveSpec("kimi/k3-custom")).toBe("kimi/k3-custom");
    expect(parseRef("glm/local:pro")).toEqual({ kind: "pin", spec: "glm/local:pro" });
    expect(resolveSpec("glm/local:pro")).toBe("glm/local:pro");
  });

  it("follows a reordered priority list", () => {
    configure((c) => { c.providers.order = ["copilot", "claude-sub", "codex", "llm-api"]; });
    expect(resolveSpec("claude/opus")).toBe("github-copilot/claude-opus-5");
    expect(resolveSpec("gpt/astra")).toBe("github-copilot/gpt-6-astra");
  });

  it("takes the subscription's routes in their configured order", () => {
    configure((c) => { c.providers["claude-sub"].route = ["direct", "llm-api"]; });
    expect(resolveSpec("claude/opus")).toBe("pp-claude-sub/claude-opus-5-5");
  });

  it("skips a disabled provider", () => {
    configure((c) => { c.providers.codex.enabled = false; });
    expect(resolveSpec("gpt/astra")).toBe("github-copilot/gpt-6-astra");
  });

  it("uses the -pro variant only where one exists, and says when it fell back to base", () => {
    const viaApi = resolveRef("gpt/astra:pro");
    expect(viaApi.spec).toBe("openai-codex/gpt-6-astra");
    expect(viaApi.proFallback).toBe(true);
    configure((c) => { c.providers.order = ["llm-api", "claude-sub", "codex", "copilot"]; });
    expect(resolveRef("gpt/astra:pro")).toMatchObject({ spec: "pp-flant-openai/gpt-6-astra-pro", proFallback: false });
  });

  it("never picks a -pro model for a base slot", () => {
    configure((c) => { c.providers.order = ["llm-api", "claude-sub", "codex", "copilot"]; });
    expect(resolveSpec("gpt/sol")).toBe("pp-flant-openai/gpt-6-sol");
  });

  it("honors a version pin across catalogs that spell versions differently", () => {
    configure((c) => {
      c.providers.order = ["copilot", "claude-sub", "codex", "llm-api"];
      c.models.claude.pins = { fable: "claude-fable-5-1" };
    });
    expect(resolveSpec("claude/fable")).toBe("github-copilot/claude-fable-5.1");
  });

  it("never falls back to a weaker slot, and explains why nothing served it", () => {
    configure((c) => { c.models.claude.pins = { opus: "claude-opus-9" }; });
    const resolution = resolveRef("claude/opus");
    expect(resolution.spec).toBeNull();
    expect(resolution.steps.join("\n")).toMatch(/no claude-opus-9 model for Claude Opus/);
  });

  it("routes the Chinese slots through native providers first and the gateway as fallback", () => {
    expect(resolveSpec("glm/flagship")).toBe("zai/glm-5.3");
    expect(resolveSpec("glm/flash")).toBe("zai/glm-5.3-flash");
    expect(resolveSpec("kimi/flagship")).toBe("kimi-coding/k3");
    expect(resolveSpec("minimax/flagship")).toBe("minimax/MiniMax-M3");
    configure((c) => {
      c.providers.zai.enabled = false;
      c.providers["kimi-code"].enabled = false;
      c.providers.moonshot.enabled = false;
      c.providers.minimax.enabled = false;
    });
    expect(resolveSpec("glm/flagship")).toBe("pp-flant-openai/z-ai/glm-5.4-official");
    expect(resolveSpec("kimi/flagship")).toBe("pp-flant-openai/kimi-k3.1-pro");
    expect(resolveSpec("minimax/flagship")).toBe("pp-flant-openai/minimax-m4");
  });

  it("selects the configured Moonshot region instead of trying one key against both endpoints", () => {
    configure((c) => {
      c.providers["kimi-code"].enabled = false;
      c.providers.moonshot.region = "global";
    });
    expect(resolveSpec("kimi/flagship")).toBe("moonshotai/kimi-k3.1");
    configure((c) => {
      c.providers["kimi-code"].enabled = false;
      c.providers.moonshot.region = "cn";
    });
    expect(resolveSpec("kimi/flagship")).toBe("moonshotai-cn/kimi-k3");
  });

  it("treats Kimi Pro as the model identity and prefers the newest compatible version", () => {
    configure((c) => { c.providers.order = ["llm-api"]; });
    expect(resolveSpec("kimi/flagship")).toBe("pp-flant-openai/kimi-k3.1-pro");
  });

  it("round-trips menu-style family pins across native and namespaced gateway ids", () => {
    configure((c) => {
      c.models.glm.pins.flagship = "glm-5-3";
      c.models.gpt.pins.sol = "gpt-6-sol";
      c.providers.order = ["zai", "codex", "llm-api"];
    });
    expect(resolveSpec("glm/flagship")).toBe("zai/glm-5.3");
    expect(resolveSpec("gpt/sol")).toBe("openai-codex/gpt-6-sol");
  });

  it("keeps Kimi Pro as part of a pinned model identity", () => {
    configure((c) => {
      c.models.kimi.pins.flagship = "kimi-k3.1-pro";
      c.providers["kimi-code"].enabled = false;
    });
    expect(resolveSpec("kimi/flagship")).toBe("pp-flant-openai/kimi-k3.1-pro");
  });

  it("prefers an official gateway model when the family version ties", () => {
    setCatalog(["pp-flant-openai/z-ai/glm-5.4", "pp-flant-openai/z-ai/glm-5.4-official"]);
    configure((c) => { c.providers.order = ["llm-api"]; });
    expect(resolveSpec("glm/flagship")).toBe("pp-flant-openai/z-ai/glm-5.4-official");
  });

  it("does not reuse a Moonshot last-good model from the other region", () => {
    configure((c) => {
      c.providers["kimi-code"].enabled = false;
      c.providers["llm-api"].enabled = false;
      c.providers.moonshot.region = "global";
    });
    expect(resolveSpec("kimi/flagship")).toBe("moonshotai/kimi-k3.1");
    configure((c) => {
      c.providers["kimi-code"].enabled = false;
      c.providers["llm-api"].enabled = false;
      c.providers.moonshot.region = "cn";
    });
    setCatalog(["moonshotai/kimi-k3.1"]);
    expect(resolveSpec("kimi/flagship")).toBeNull();
  });

  it("returns a raw pin as is, and nothing when it is not available", () => {
    expect(resolveRef("zai/glm-5.3")).toMatchObject({ spec: "zai/glm-5.3", via: "pin" });
    expect(resolveRef("kimi-coding/kimi-k9").spec).toBeNull();
  });
});

describe("family override", () => {
  it("maps every slot onto the override provider, with per-slot refinement", () => {
    configure((c) => { c.models.claude.override = { provider: "zai", model: "glm-5.3", slots: { haiku: "glm-5.3-flash" } }; });
    expect(resolveRef("claude/opus")).toMatchObject({ spec: "zai/glm-5.3", via: "override" });
    expect(resolveSpec("claude/haiku")).toBe("zai/glm-5.3-flash");
    expect(resolveSpec("gpt/astra")).toBe("openai-codex/gpt-6-astra");
  });

  it("does not fall back to another provider when the override is unavailable", () => {
    configure((c) => { c.models.claude.override = { provider: "kimi-coding", model: "kimi-k3" }; });
    const resolution = resolveRef("claude/opus");
    expect(resolution.spec).toBeNull();
    expect(resolution.steps.join("\n")).toMatch(/kimi-coding does not serve this model/);
  });

  it("describes the slot with the override behind it", () => {
    configure((c) => { c.models.claude.override = { provider: "zai", model: "glm-5.3" }; });
    const description = describeRef("claude/opus");
    expect(description).toMatchObject({ label: "Claude Opus", tier: "smart", vendor: "zhipu", overridden: true, spec: "zai/glm-5.3" });
    expect(displayName(description)).toBe("Claude Opus · override zai/glm-5.3");
    // The default model fills every slot; seen without a role, it is described by the strongest.
    expect(describeSpec("zai/glm-5.3").label).toBe("Claude Fable");
  });
});

describe("vendors", () => {
  it("credits model makers through native and reseller providers", () => {
    expect(vendorOf("github-copilot/claude-opus-5")).toBe("anthropic");
    expect(vendorOf("pp-flant-openai/gpt-6-astra")).toBe("openai");
    expect(vendorOf("pp-flant-openai/z-ai/glm-5.4-official")).toBe("zhipu");
    expect(vendorOf("zai/glm-5.3")).toBe("zhipu");
    expect(vendorOf("pp-flant-openai/kimi-k3.1-pro")).toBe("moonshot");
    expect(vendorOf("kimi-coding/k3")).toBe("moonshot");
    expect(vendorOf("pp-flant-openai/MiniMax-M4")).toBe("minimax");
    expect(vendorOf("pp-flant-openai/deepseek-v4-pro")).toBe("deepseek");
    expect(vendorOf("pp-flant-openai/qwen3.5-plus")).toBe("alibaba");
    expect(vendorOf("pp-flant-openai/gemini-3.1-pro")).toBe("google");
    expect(vendorOf("github-copilot/o3")).toBe("openai");
    expect(vendorOf("github-copilot/claude-3.7-sonnet")).toBe("anthropic");
  });

  it("walks refusal escapes forward through the active set without cycling", () => {
    expect(refusalFallbackSpec("pp-flant-anthropic-sub/sub/claude-opus-5-5")).toBe("openai-codex/gpt-6-sol");
    expect(refusalFallbackSpec("openai-codex/gpt-6-astra")).toBeNull();
    configure((c) => { c.agents.set = "chinese"; });
    expect(refusalFallbackSpec("zai/glm-5.3")).toBe("kimi-coding/k3");
    expect(refusalFallbackSpec("kimi-coding/k3")).toBe("minimax/MiniMax-M3");
    expect(refusalFallbackSpec("minimax/MiniMax-M3")).toBeNull();
    configure((c) => {
      c.agents.set = "chinese";
      c.models.minimax.override = { provider: "zai", model: "glm-5.3-flash" };
    });
    expect(refusalFallbackSpec("zai/glm-5.3-flash")).toBeNull();
  });
});

describe("pauses", () => {
  it("pauses a subscription account as a whole and other providers per slot", () => {
    expect(pauseKeyForSpec("pp-claude-sub/claude-opus-5-5")).toBe("claude-sub");
    expect(pauseKeyForSpec("pp-flant-anthropic-sub/sub/claude-fable-5-1")).toBe("claude-sub");
    expect(pauseKeyForSpec("openai-codex/gpt-6-sol")).toBe("codex");
    expect(pauseKeyForSpec("github-copilot/claude-opus-5")).toBe("copilot:claude/opus");
    expect(pauseKeyForSpec("pp-flant-openai/gpt-6-astra-pro")).toBe("llm-api:gpt/astra");
    expect(pauseKeyForSpec("zai/glm-5.3")).toBe("zai");
    expect(pauseKeyForSpec("kimi-coding/k3")).toBe("kimi-code");
    expect(pauseKeyForSpec("minimax/MiniMax-M3")).toBe("minimax");
  });

  it("routes around a paused provider and comes back when it expires", () => {
    pause("claude-sub", 60_000, "test");
    expect(resolveSpec("claude/opus")).toBe("github-copilot/claude-opus-5");
    clearPauses();
    expect(resolveSpec("claude/opus")).toBe("pp-flant-anthropic-sub/sub/claude-opus-5-5");
  });

  it("drops only the failing route of the subscription", () => {
    pause(routePauseKey("llm-api"), 60_000, "outage");
    expect(resolveSpec("claude/opus")).toBe("pp-claude-sub/claude-opus-5-5");
  });

  it("lets a pause lapse on its own", () => {
    pause("codex", -1, "test");
    expect(isPaused("codex")).toBe(false);
  });

  it("doubles the next pause during a streak, and follows a provider's hint", () => {
    expect(nextPauseMs("copilot:claude/opus", 10)).toBe(600_000);
    pause("copilot:claude/opus", 1, "test");
    expect(nextPauseMs("copilot:claude/opus", 10)).toBe(1_200_000);
    expect(nextPauseMs("copilot:claude/opus", 10, 90_000)).toBe(90_000);
  });

  it("keeps the last working model when nothing serves a slot, unless it is itself unusable", () => {
    expect(resolveSpec("gpt/sol")).toBe("openai-codex/gpt-6-sol");
    setCatalog(CATALOG.filter((s) => !s.includes("gpt-6-sol")));
    expect(resolveRef("gpt/sol").spec).toBeNull();
    setCatalog(CATALOG);
    expect(resolveSpec("gpt/sol")).toBe("openai-codex/gpt-6-sol");
    configure((c) => { c.providers.order = ["codex"]; c.providers["llm-api"].enabled = false; });
    configure((c) => { c.providers.codex.enabled = false; c.providers["llm-api"].enabled = false; });
    expect(resolveRef("gpt/sol").spec).toBeNull();
  });
});

describe("last working model", () => {
  it("does not outlive a change of override or version pin", () => {
    configure((c) => { c.providers.order = ["copilot", "claude-sub", "codex", "llm-api"]; });
    expect(resolveSpec("claude/opus")).toBe("github-copilot/claude-opus-5");
    configure((c) => {
      c.providers.order = ["copilot", "claude-sub", "codex", "llm-api"];
      c.models.claude.override = { provider: "kimi-coding", model: "kimi-k3" };
    });
    expect(resolveRef("claude/opus").spec).toBeNull();
    configure((c) => {
      c.providers.order = ["copilot", "claude-sub", "codex", "llm-api"];
      c.models.claude.pins = { opus: "claude-opus-9" };
    });
    expect(resolveRef("claude/opus").spec).toBeNull();
  });
});

describe("pool names", () => {
  it("names a pool member by slot, and maps an older version-bearing name back to it", () => {
    expect(poolToken("gpt/astra:pro")).toBe("gpt-astra-pro");
    expect(poolToken("claude/fable")).toBe("claude-fable");
    expect(poolToken("zai/glm-5.3")).toBe("glm-5-3");
    expect(slotOfPoolToken("claude-fable")).toBe("claude/fable");
    expect(slotOfPoolToken("claude-fable-5-1")).toBe("claude/fable");
    expect(slotOfPoolToken("gpt-6-astra-pro")).toBe("gpt/astra:pro");
    expect(slotOfPoolToken("glm-flagship")).toBe("glm/flagship");
    expect(slotOfPoolToken("kimi-flagship")).toBe("kimi/flagship");
    expect(slotOfPoolToken("minimax-flagship")).toBe("minimax/flagship");
    expect(slotOfPoolToken("pp-flant-anthropic-sub-sub-claude-fable-5-1")).toBe("claude/fable");
  });
});
