import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getLogger } from "./log.js";
import { resolveSpec } from "./routing.js";

/** The provider id the main session's virtual model is listed under; no physical provider uses it. */
export const VIRTUAL_PROVIDER = "pi-pi";
export const VIRTUAL_MODEL_ID = "main";
export const VIRTUAL_SPEC = `${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID}`;

export interface MainVirtualModelHost {
  /** The configured main model reference and thinking level, read per request. */
  mainAgentConfig(): { model: string; thinking: string };
}

let lastRouted: string | null = null;

/** The model the last route() picked, as provider/id. */
export function lastRoutedSpec(): string | null {
  return lastRouted;
}

/**
 * Registers the main session's virtual model. Every request it makes resolves
 * the configured main model afresh: a route the fallback paused is skipped
 * without a model switch, and the session is back on it as soon as the pause
 * lifts. The pause bookkeeping stays in rate-limit-fallback.ts; this is only
 * the switch. Cost stays recorded per physical model.
 */
export function registerMainVirtualModel(pi: ExtensionAPI, host: MainVirtualModelHost & { virtualMain?: boolean }): void {
  pi.registerVirtualModel({
    provider: VIRTUAL_PROVIDER,
    id: VIRTUAL_MODEL_ID,
    name: "pi-pi main",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    route(request, ctx) {
      const { model: ref, thinking } = host.mainAgentConfig();
      const spec = resolveSpec(ref);
      const model = spec ? findModel(ctx, spec) : undefined;
      if (model) {
        lastRouted = spec;
        return { model, thinkingLevel: thinking as any };
      }
      // Nothing in the catalog serves the configured model: the model that
      // answered last keeps the prompt cache; without one, pi reports the error.
      const previous = request.previous?.model;
      if (previous) return { model: previous, thinkingLevel: request.previous?.thinkingLevel ?? (thinking as any) };
      getLogger().warn({ s: "routing", ref }, "the configured main model resolves to nothing and no earlier response names another");
      throw new Error(`The main model "${ref}" is not available right now.`);
    },
  });
  if (host && "virtualMain" in host) (host as any).virtualMain = true;
}

function findModel(ctx: ExtensionContext, spec: string): any {
  const slash = spec.indexOf("/");
  return ctx.modelRegistry?.find?.(spec.slice(0, slash), spec.slice(slash + 1));
}
