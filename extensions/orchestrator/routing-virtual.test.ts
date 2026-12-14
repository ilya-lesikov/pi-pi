import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig } from "./config.js";
import { clearPauses, configureRouting, forgetLastGood, pause, resolveSpec, setCatalog, setOpenAiSubscriptionEligible } from "./routing.js";
import { lastRoutedSpec, registerMainVirtualModel, VIRTUAL_MODEL_ID, VIRTUAL_PROVIDER, VIRTUAL_SPEC } from "./routing-virtual.js";

const CATALOG = ["pp-flant-anthropic-sub/sub/claude-opus-5-5", "pp-flant-anthropic-sub/sub/claude-sonnet-5-5", "openai-codex/gpt-6-astra", "github-copilot/gpt-6-astra", "pp-flant-openai/gpt-6-sol"];

function host(model = "claude/opus", thinking = "high") {
  return { mainAgentConfig: () => ({ model, thinking }) };
}

function registry() {
  const find = (provider: string, id: string) => (CATALOG.includes(`${provider}/${id}`) ? { provider, id, api: "test" } : undefined);
  return { find: vi.fn(find) };
}

async function route(model: string, request: any = {}) {
  const registered: any[] = [];
  registerMainVirtualModel({ registerVirtualModel: (m: any) => registered.push(m) } as any, host(model));
  const ctx = { modelRegistry: registry() } as any;
  return { result: await registered[0].route(request, ctx), definition: registered[0], registry: ctx.modelRegistry };
}

describe("the main session's virtual model", () => {
  beforeEach(() => {
    clearPauses();
    forgetLastGood();
    setCatalog(CATALOG);
    setOpenAiSubscriptionEligible(false);
    configureRouting(getDefaultConfig());
  });
  afterEach(() => clearPauses());

  it("is listed under a provider no physical model uses", () => {
    expect(VIRTUAL_SPEC).toBe(`${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID}`);
  });

  it("routes each request to the configured main model at its thinking level", async () => {
    const { result } = await route("claude/opus");
    expect(result.model).toEqual({ provider: "pp-flant-anthropic-sub", id: "sub/claude-opus-5-5", api: "test" });
    expect(result.thinkingLevel).toBe("high");
    expect(lastRoutedSpec()).toBe("pp-flant-anthropic-sub/sub/claude-opus-5-5");
  });

  it("skips a route the fallback paused, with no model switch", async () => {
    // codex serves gpt/astra first; pausing it moves the slot to Copilot's.
    expect(resolveSpec("gpt/astra")).toBe("openai-codex/gpt-6-astra");
    pause("codex", 60_000, "Rate limit");
    const { result } = await route("gpt/astra");
    expect(result.model).toEqual({ provider: "github-copilot", id: "gpt-6-astra", api: "test" });
  });

  it("is back on the configured model as soon as the pause lifts", async () => {
    const { result: during } = await route("gpt/astra");
    pause("codex", 60_000, "Rate limit");
    const { result: after } = await route("gpt/astra");
    expect(during.model.provider).toBe("openai-codex");
    expect(after.model.provider).toBe("github-copilot");
    clearPauses();
    const { result: restored } = await route("gpt/astra");
    expect(restored.model).toEqual(during.model);
  });

  it("keeps the model that answered last when the configured one resolves to nothing", async () => {
    const previous = { model: { provider: "openai-codex", id: "gpt-6-astra", api: "test" }, thinkingLevel: "medium" };
    setCatalog([]);
    const { result } = await route("gpt/astra", { previous });
    expect(result).toEqual({ model: previous.model, thinkingLevel: "medium" });
  });

  it("reports an error when neither the configured model nor an earlier response names one", async () => {
    setCatalog([]);
    await expect(route("claude/opus").then((r) => r.result)).rejects.toThrow(/not available/);
  });
});
