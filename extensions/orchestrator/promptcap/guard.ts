import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { frozenPrefix, type ToolShape } from "../workers/twin.js";
import { BYTES_PER_TOKEN, byteLength, danglingSignatureBytes, Estimator, fixedBytes, messagesBytes } from "./estimate.js";
import { fold, FoldState, incompressibleTokens, tokensOf, type AgentMessage } from "./fold.js";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { limitsFor, imageTokensFor, OVERFLOW_MARGIN, proseLimitsFor, resolveSettings, type PromptcapSettings } from "./limits.js";
import {
  applySummaries,
  blockImages,
  chooseSpans,
  cleanSummary,
  compactionTexts,
  consolidationInstruction,
  messageKey,
  needsConsolidation,
  ambiguousKeys,
  chunksOf,
  rollingRequest,
  serializedBytes,
  spanInstruction,
  stretchTexts,
  summaryTexts,
  SUMMARY_OUTPUT_TOKENS,
  type ProseSummary,
} from "./prose.js";

/** Where the learned ratios outlive the process. */
export interface RatioStore {
  load(): Record<string, number>;
  save(ratios: Record<string, number>): void;
}

export interface GuardHost {
  settings(): PromptcapSettings;
  notify?(message: string, level: "info" | "warning" | "error"): void;
  log?(event: Record<string, unknown>, message: string): void;
  /** Absent means what this guard learns is forgotten when the process ends. */
  ratios?: RatioStore;
  /** Where summaries of old prose are kept. Absent means prose is never summarized. */
  summaries?: SummaryStore;
  /**
   * One completion from the session's model, shaped like the session's own
   * requests so a prompt it shares with them is served from the cache.
   * Absent means prose is never summarized and compaction is left to pi.
   */
  complete?(ctx: any, context: { systemPrompt?: string; messages: any[]; tools?: unknown[] }, options: { maxTokens: number; signal: AbortSignal }): Promise<string>;
}

export interface SummaryStore {
  load(ctx: any): ProseSummary[];
  save(ctx: any, summary: ProseSummary): void;
  /** Whether the model can search the session for what a summary leaves out. */
  recallable(): boolean;
}

// How long one summary request may take, and how long a failed attempt holds
// off the next: every request until then would otherwise stop to try again.
const PROSE_TIMEOUT_MS = 5 * 60_000;
const PROSE_RETRY_MS = 10 * 60_000;

// A chunk read on its own is held to this share of what the window leaves
// after the answer, because the estimate it is sized with is an approximation
// and the cost of overshooting is the summary failing outright.
const CHUNK_SHARE = 0.5;
// What a chunk is held to when nobody knows the window.
const UNKNOWN_WINDOW_CHUNK_TOKENS = 60_000;
// The instructions and tags around a chunk.
const CHUNK_WRAPPER_TOKENS = 1_000;
// Less room than this for the chunk itself, and a summary read in chunks would
// take more requests than it is worth.
const MIN_CHUNK_TOKENS = 256;

/**
 * The guard answering for a session, found by the session manager it folds for.
 *
 * Subagents run in the same process as the session that spawned them, each with
 * its own guard, so a request refused for its size has to reach the one that
 * built it and no other.
 */
const guards = new WeakMap<object, PromptGuard>();

/**
 * Tells the guard that built the last prompt for `session` that the provider
 * refused it for its size, and reports whether anything will come of it.
 *
 * False means a retry would resend what was just rejected: either no guard
 * folds for this session, or the last emergency already took every image the
 * conversation had.
 */
export function noteOversizedRequest(session: any): boolean {
  const manager = session?.sessionManager;
  if (!manager) return false;
  return guards.get(manager)?.noteOversizedRequest() ?? false;
}

/**
 * Holds each prompt inside the limits its model was given, and learns what its
 * estimate is worth from what the provider charges.
 *
 * Folding runs on the copy the host hands the `context` event, which is the
 * last thing to touch the conversation before it becomes an LLM request. The
 * stored session is never edited, so the transcript, the UI and recall all see
 * every byte.
 */
export class PromptGuard {
  private readonly estimator = new Estimator();
  private readonly folds = new FoldState();
  private predicted: { modelKey: string; tokens: number; rawTokens: number; danglingSignatures: number } | null = null;
  /** The size the last fold settled on, for the footer and the menu. */
  lastTokens: number | null = null;
  lastCeiling: number | null = null;
  /** Set by a request the provider refused for its size, cleared by the fold it asks for. */
  private imageEmergency = false;
  /** Set once an emergency found no image left to take, so the next one promises nothing. */
  private emergencyExhausted = false;
  /** What the last fold measured, for the prose pass that may follow it. */
  private lastFold: { floor: number; ratio: number; imageTokens: number; modelKey: string; fixed: number; chain: ProseSummary[]; ambiguous: Set<string> } | null = null;
  /** No prose summary is attempted before this time. */
  private proseRetryAt = 0;

  constructor(private readonly host: GuardHost) {
    this.estimator.restore(host.ratios?.load() ?? {});
  }

  /**
   * Called when the conversation is replaced wholesale, not merely extended.
   *
   * What the estimator learned survives: it describes the model rather than the
   * conversation, and a session that starts by sizing its first prompt from the
   * raw estimate folds to the wrong place and stays there.
   */
  reset(): void {
    this.folds.clear();
    this.predicted = null;
    this.lastTokens = null;
    this.lastCeiling = null;
    this.imageEmergency = false;
    this.emergencyExhausted = false;
    this.lastFold = null;
    this.proseRetryAt = 0;
  }

  noteOversizedRequest(): boolean {
    // A guard that is not folding cannot make the next attempt any smaller, and
    // a retry it promised would resend exactly what was refused.
    if (this.emergencyExhausted || !this.host.settings().enabled) return false;
    this.imageEmergency = true;
    return true;
  }

  /**
   * Folds `messages` to fit. `frozen` goes out ahead of them untouched (a
   * twin's copy of the main agent's conversation), so it counts like the
   * system prompt: part of every request, never something folding can take.
   */
  apply(messages: AgentMessage[], ctx: any, tools: unknown[], frozen: AgentMessage[] = []): AgentMessage[] {
    const settings = this.host.settings();
    applyCacheRetention(settings);
    if (ctx?.sessionManager) guards.set(ctx.sessionManager, this);
    const modelKey = modelKeyOf(ctx);
    const systemPrompt = typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
    const imageTokens = imageTokensFor(settings, modelKey);
    const fixed = fixedBytes(systemPrompt, tools) + (frozen.length ? messagesBytes(frozen, imageTokens) : 0);
    const ratio = this.estimator.ratioFor(modelKey) ?? 1;

    const window = ctx?.getContextUsage?.()?.contextWindow;
    // Summaries already written replace what they stand for before anything is
    // measured, so every request carries the same text in their place and the
    // prefix the cache is keyed on does not move.
    const prose = settings.enabled && settings.proseFolding !== false && this.host.summaries;
    const ambiguous = prose ? ambiguousKeys(messages) : new Set<string>();
    const chain = prose ? applySummaries(messages, this.host.summaries!.load(ctx), this.host.summaries!.recallable()) : [];
    const floor = incompressibleTokens(messages, fixed, ratio, imageTokens);
    const limits = limitsFor(settings, modelKey, floor, typeof window === "number" ? window : undefined);

    // A body the provider refused is not a budget to be trimmed to but one to
    // be emptied: a ceiling of a single byte with nothing kept under it takes
    // every image folding may touch, which is the largest thing this can do to
    // a request between one attempt and the next.
    const emergency = this.imageEmergency;
    this.imageEmergency = false;
    if (emergency) {
      limits.imageCeiling = 1;
      limits.imageLowWater = 0;
    }

    if (!settings.enabled) {
      this.lastTokens = null;
      this.lastCeiling = null;
      this.lastFold = null;
      return messages;
    }
    this.lastFold = { floor, ratio, imageTokens, modelKey, fixed, chain, ambiguous };

    const result = fold(messages, fixed, limits, this.folds, ratio, imageTokens);
    if (emergency) {
      const freedNothing = result.imagesFolded === 0;
      // Another attempt at this can only help while an image is still there to
      // be taken, so a conversation already emptied of them stops promising a
      // retry that would resend exactly what was refused.
      this.emergencyExhausted = freedNothing || result.imageBytes === 0;
      this.host.log?.(
        { s: "promptcap", model: modelKey, imagesFolded: result.imagesFolded, imageBytes: result.imageBytes },
        "the provider refused the request for its size; took the images off what it may",
      );
      if (freedNothing) {
        this.host.notify?.(
          "The provider refused this request as too large and there was no image left to drop. Start a new session, or raise the request size limit on the gateway.",
          "error",
        );
      }
    }
    // Carried to calibration so one real turn can answer whether reasoning
    // blocks left with a signature and no text reach the provider: the adapters
    // disagree, and this is the difference the answer would show up as. Scaled
    // by the same learned ratio as the prediction it will be subtracted from,
    // or the two would be in different units and the comparison would mean
    // nothing on any model that has learned a ratio.
    const dangling = tokensOf(danglingSignatureBytes(messages), ratio);
    // The raw count is what the next charge is measured against: a ratio
    // learned from a prediction the last ratio already scaled would fold its
    // own correction back in.
    this.predicted = {
      modelKey,
      tokens: result.tokens,
      rawTokens: tokensOf(fixed + messagesBytes(messages, imageTokens), 1),
      danglingSignatures: dangling,
    };
    this.lastTokens = result.tokens;
    this.lastCeiling = limits.ceiling;

    if (result.rewroteFrom >= 0) {
      // Logged whatever it saved, and naming the message it moved: everything
      // after that message is re-billed, so a fold that freed little is a
      // charge to account for rather than a quiet success.
      this.host.log?.(
        {
          s: "promptcap",
          model: modelKey,
          before: result.tokensBefore,
          after: result.tokens,
          ceiling: limits.ceiling,
          lowWater: limits.lowWater,
          floor,
          folded: result.folded,
          promoted: result.promoted,
          imagesFolded: result.imagesFolded,
          imageBytes: result.imageBytes,
          rewroteFrom: result.rewroteFrom,
          messages: messages.length,
        },
        "folded old tool calls, re-billing the prompt from the message it rewrote",
      );
    } else if (result.held) {
      this.host.log?.(
        { s: "promptcap", model: modelKey, tokens: result.tokens, ceiling: limits.ceiling, floor },
        "over the ceiling, but folding would not free enough to pay for the cache miss",
      );
    }

    // Prose is never folded, so a conversation can outgrow its window on prose
    // alone. Warning rather than refusing keeps the turn the provider might
    // still accept: the estimate is an approximation, and the alternative is a
    // dead session with no way out but a new one.
    //
    // Measured against `urgent` rather than the ceiling: a floor that has
    // outgrown the window raises the ceiling above it to keep recent tool
    // traffic, and a limit raised to accommodate the overflow cannot also be
    // what detects it.
    const overflow = limits.urgent ?? limits.ceiling * OVERFLOW_MARGIN;
    if (result.tokens > overflow) {
      this.host.log?.({ s: "promptcap", model: modelKey, tokens: result.tokens, ceiling: limits.ceiling, overflow }, "the conversation does not fit even fully folded");
      this.host.notify?.(
        `This conversation no longer fits the model's window even with old tool calls folded away (~${Math.round(result.tokens / 1000)}K of ~${Math.round(overflow / 1000)}K). Start a new session, or switch to a model with a larger window.`,
        "warning",
      );
    }

    return messages;
  }

  /**
   * Summarizes the oldest prose once what cannot be folded has outgrown its
   * share of the window, mutating `messages` to carry the summaries.
   *
   * Prose is what tool folding never touches, so a session long enough
   * outgrows its window on prose alone. Each stretch is summarized by the
   * session's own model reading the prompt it already has, with one question
   * appended: the provider serves that prompt from its cache, and the model
   * sees what came after the stretch, which is what tells it what still
   * matters. A prompt too big to be sent again with room for an answer has its
   * stretches summarized from their text alone.
   *
   * The session store is never edited: summaries are kept beside it, and every
   * original message stays there for the transcript and for recall.
   */
  async foldProse(messages: AgentMessage[], ctx: any, tools: unknown[]): Promise<void> {
    const store = this.host.summaries;
    const complete = this.host.complete;
    const fold = this.lastFold;
    if (!store || !complete || !fold) return;
    const window = ctx?.getContextUsage?.()?.contextWindow;
    const limits = proseLimitsFor(this.host.settings(), fold.modelKey, typeof window === "number" ? window : undefined);
    if (!limits || fold.floor <= limits.ceiling || Date.now() < this.proseRetryAt) return;

    const consolidate = needsConsolidation(fold.chain, limits.lowWater);
    const spans = chooseSpans(messages, fold.floor - limits.lowWater, fold.ratio, fold.ambiguous);
    if (spans.length === 0 && !consolidate) {
      this.host.log?.({ s: "promptcap", floor: fold.floor, ceiling: limits.ceiling }, "prose over its ceiling, but no stretch old enough to summarize");
      return;
    }
    const freeing = spans.reduce((sum, span) => sum + span.tokens, 0);
    this.host.notify?.(`Summarizing the oldest ~${Math.round(freeing / 1000)}K tokens of this conversation so it keeps fitting the model's window.`, "info");

    const signals = [AbortSignal.timeout(PROSE_TIMEOUT_MS), ...(ctx?.signal ? [ctx.signal as AbortSignal] : [])];
    const signal = AbortSignal.any(signals);
    const output = outputTokens(limits.window, ctx?.model);
    const options = { maxTokens: output, signal };
    const systemPrompt = typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
    // Images go as the notice pi sends when they are blocked: whether this
    // session blocks them is held by a settings object no extension can reach,
    // and the stretch being summarized lies before every image still unfolded.
    const history = blockImages(convertToLlm(messages as any));
    // Sent again in full with an answer to come, the prompt has to fit the
    // window; the estimate it is judged by is this guard's own.
    const promptTokens = this.lastTokens ?? fold.floor;
    const forkFits = !limits.window || promptTokens + output < limits.window * 0.95;
    const fork = async (instruction: string): Promise<string | null> => {
      if (!forkFits) return null;
      try {
        return cleanSummary(await complete(ctx, {
          systemPrompt,
          tools: tools.length > 0 ? tools : undefined,
          messages: [...history, { role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() }],
        }, options));
      } catch (error: any) {
        this.host.log?.({ s: "promptcap", err: error?.message }, "summary over the cached prompt failed; summarizing the stretch alone");
        return null;
      }
    };
    const alone = async (span: AgentMessage[]): Promise<string | null> => {
      try {
        return (await this.readInChunks(ctx, stretchTexts(span), { window: limits.window, ratio: fold.ratio, signal })).summary;
      } catch (error: any) {
        this.host.log?.({ s: "promptcap", err: error?.message }, "summarizing a stretch alone failed");
        return null;
      }
    };

    const chainBoundary = fold.chain.length > 0 ? messageKey(messages[0]!) : undefined;
    const [merged, ...parts] = await Promise.all([
      consolidate
        ? fork(consolidationInstruction()).then(async (text) => {
          if (text) return text;
          try {
            return (await this.readInChunks(ctx, summaryTexts(fold.chain), { window: limits.window, ratio: fold.ratio, signal })).summary;
          } catch (error: any) {
            this.host.log?.({ s: "promptcap", err: error?.message }, "rewriting the summaries alone failed");
            return null;
          }
        })
        : Promise.resolve(null),
      ...spans.map((span) => fork(spanInstruction(messages, span, fold.chain.length > 0)).then((text) => text ?? alone(messages.slice(span.from, span.to)))),
    ]);

    // A run the user stopped has no prompt left to keep in shape.
    if (ctx?.signal?.aborted) return;

    // A stretch is kept only behind every stretch before it: one summarized
    // after a gap would claim to continue from a summary that was never kept.
    let after = chainBoundary;
    let saved = 0;
    if (merged && chainBoundary) {
      store.save(ctx, { boundary: chainBoundary, summary: merged });
      saved++;
    }
    for (let i = 0; i < spans.length; i++) {
      const summary = parts[i];
      if (!summary) break;
      const boundary = messageKey(messages[spans[i]!.to]!);
      store.save(ctx, { boundary, ...(after ? { after } : {}), summary });
      after = boundary;
      saved++;
    }
    if (saved < spans.length + (consolidate ? 1 : 0)) {
      this.proseRetryAt = Date.now() + PROSE_RETRY_MS;
      this.host.notify?.("Summarizing the oldest part of this conversation failed; it will be tried again in a few minutes. Until then the prompt keeps growing.", "warning");
    }
    if (saved === 0) return;

    const before = this.lastTokens;
    applySummaries(messages, store.load(ctx), store.recallable());
    // The prompt the provider is about to be charged for is not the one the
    // fold predicted, so this request teaches the estimator nothing.
    this.predicted = null;
    this.lastTokens = tokensOf(fold.fixed + messagesBytes(messages, fold.imageTokens), fold.ratio);
    this.host.log?.({ s: "promptcap", model: fold.modelKey, spans: spans.length, saved, consolidated: Boolean(merged), before, after: this.lastTokens }, "summarized the oldest prose");
  }

  /**
   * Writes the summary for a compaction pi has decided on, in chunks the
   * window can hold, or returns undefined to leave it to pi.
   *
   * pi summarizes the whole stored history in one request, and the stored
   * history is not what the prompts were: folding kept those small while the
   * history behind them grew, so the one request can be twice the window and
   * fail on every attempt. Here what the history says is cut down first —
   * summaries already written stand in for their stretches, and tool traffic
   * becomes a line, since recall keeps every byte — and what is left is read
   * in chunks, each folded into the summary of those before it.
   */
  async compaction(event: any, ctx: any): Promise<unknown> {
    const preparation = event?.preparation;
    const settings = this.host.settings();
    if (!settings.enabled || !this.host.complete || !preparation) return undefined;
    const history: AgentMessage[] = preparation.messagesToSummarize ?? [];
    const prefix: AgentMessage[] = preparation.turnPrefixMessages ?? [];
    const modelKey = modelKeyOf(ctx);
    const ratio = this.estimator.ratioFor(modelKey) ?? 1;
    const window = this.windowOf(ctx, modelKey);
    const summaries = settings.proseFolding !== false ? this.host.summaries?.load(ctx) ?? [] : [];
    const { texts, covered } = compactionTexts([...history, ...prefix], summaries);
    if (texts.length === 0) return undefined;
    // A summary chain at the start was written after the last compaction, from
    // a context that began with that compaction's summary, so it carries it.
    const previous: string | undefined = covered ? undefined : preparation.previousSummary;
    try {
      const signal = event.signal ?? AbortSignal.timeout(PROSE_TIMEOUT_MS);
      const { summary, chunks } = await this.readInChunks(ctx, texts, { window, ratio, signal, previous, focus: event.customInstructions });
      this.host.log?.({ s: "promptcap", chunks }, "wrote the compaction summary in chunks");
      return { compaction: { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, details: { chunks } } };
    } catch (error: any) {
      if (event?.signal?.aborted) return { cancel: true };
      this.host.log?.({ s: "promptcap", err: error?.message }, "chunked compaction failed");
      this.host.notify?.(`Compaction failed: ${error?.message ?? error}. The conversation is unchanged; try /compact again, or start a new session.`, "error");
      // pi's own attempt sends the history in one request and a split turn's
      // start in another, which is what this exists to avoid: it is let
      // through only when each of those requests would fit.
      const reserve = typeof preparation.settings?.reserveTokens === "number" ? preparation.settings.reserveTokens : SUMMARY_OUTPUT_TOKENS;
      const cap = typeof ctx?.model?.maxTokens === "number" && ctx.model.maxTokens > 0 ? ctx.model.maxTokens : Number.POSITIVE_INFINITY;
      const carried = byteLength(preparation.previousSummary ?? "") + byteLength(event.customInstructions ?? "");
      const requests = [
        ...(history.length > 0 ? [tokensOf(serializedBytes(history) + carried, ratio) + Math.min(cap, Math.floor(reserve * 0.8))] : []),
        ...(prefix.length > 0 ? [tokensOf(serializedBytes(prefix), ratio) + Math.min(cap, Math.floor(reserve * 0.5))] : []),
      ];
      return window > 0 && requests.every((tokens) => tokens < window * 0.9) ? undefined : { cancel: true };
    }
  }

  /**
   * Summarizes `texts` a chunk at a time, each request folding the next chunk
   * into the summary so far. Every request is sized against the window with the
   * summary it carries and the answer it asks for, and a text bigger than a
   * chunk is split rather than cut, so every byte is read by some request.
   */
  private async readInChunks(
    ctx: any,
    texts: string[],
    options: { window: number; ratio: number; signal: AbortSignal; previous?: string; focus?: string },
  ): Promise<{ summary: string; chunks: number }> {
    const complete = this.host.complete;
    if (!complete) throw new Error("no way to call the model");
    const output = outputTokens(options.window, ctx?.model);
    const wrapper = options.window > 0 ? Math.min(CHUNK_WRAPPER_TOKENS, Math.floor(options.window / 16)) : CHUNK_WRAPPER_TOKENS;
    let summary = options.previous;
    let chunks = 0;
    const budget = (): number => {
      const carried = tokensOf(byteLength(summary ?? "") + byteLength(options.focus ?? ""), options.ratio);
      const room = options.window > 0
        ? Math.floor((options.window - output) * CHUNK_SHARE) - carried - wrapper
        : UNKNOWN_WINDOW_CHUNK_TOKENS - carried;
      if (room < MIN_CHUNK_TOKENS) throw new Error("the model's window is too small to hold the summary and anything to add to it");
      return Math.floor((room * BYTES_PER_TOKEN) / options.ratio);
    };
    for (const chunk of chunksOf(texts, budget)) {
      const next = cleanSummary(await complete(ctx, rollingRequest(chunk, summary, options.focus), { maxTokens: output, signal: options.signal }));
      if (!next) throw new Error("the model returned an empty summary");
      summary = next;
      chunks++;
    }
    if (summary === undefined) throw new Error("nothing to summarize");
    return { summary, chunks };
  }

  /** The window the model answering for `ctx` has, as the operator declared it or the host reports it; 0 when unknown. */
  private windowOf(ctx: any, modelKey: string): number {
    const declared = resolveSettings(this.host.settings(), modelKey).contextWindow;
    if (declared && declared > 0) return declared;
    const reported = ctx?.getContextUsage?.()?.contextWindow ?? ctx?.model?.contextWindow;
    return typeof reported === "number" && reported > 0 ? reported : 0;
  }

  /** Teaches the estimator what the prompt it sized actually cost. */
  calibrate(charged: number, modelKey: string): void {
    const predicted = this.predicted;
    this.predicted = null;
    if (!predicted || charged <= 0) return;
    // Something was billed for, so a prompt was accepted, and whatever the
    // provider refused before is no longer what this session is up against.
    // Read from the charge rather than from the turn ending, because a turn
    // ends on a refusal too — carrying no charge, and carrying the very
    // refusal this would be forgetting.
    this.emergencyExhausted = false;
    // A turn answered by a model other than the one the prompt was sized for
    // teaches the wrong estimator: the fallback path switches providers between
    // the fold and the response.
    if (predicted.modelKey !== modelKey) return;
    if (predicted.danglingSignatures > 0) {
      this.host.log?.(
        {
          s: "promptcap",
          model: modelKey,
          predicted: predicted.tokens,
          charged,
          danglingSignatures: predicted.danglingSignatures,
          predictedWithout: predicted.tokens - predicted.danglingSignatures,
        },
        "signature-only reasoning blocks were in the prompt: charged sits at whichever prediction it matches",
      );
    }
    this.estimator.observe(modelKey, predicted.rawTokens, charged);
    this.host.ratios?.save(this.estimator.snapshot());
  }

  ratioFor(modelKey: string): number | undefined {
    return this.estimator.ratioFor(modelKey);
  }
}

export function modelKeyOf(ctx: any): string {
  const provider = ctx?.model?.provider;
  const id = ctx?.model?.id;
  if (provider && id) return `${provider}/${id}`;
  return id ?? "";
}

/**
 * Wires a guard into a session. `context` fires immediately before every LLM
 * call with a copy of the conversation; `turn_end` reports what the provider
 * charged for the prompt that copy became.
 */
export function registerPromptGuard(pi: ExtensionAPI, guard: PromptGuard): void {
  pi.on("context", async (event, ctx) => {
    const messages = event?.messages as AgentMessage[] | undefined;
    if (!Array.isArray(messages)) return undefined;
    // A twin's copy of the main agent's conversation went out folded already,
    // and the cache holds it as it went: only what the twin adds is folded.
    const frozen = frozenPrefix(messages);
    if (!frozen) {
      const folded = guard.apply(messages, ctx, activeTools(pi));
      await guard.foldProse(folded, ctx, requestTools(pi));
      return { messages: folded as any };
    }
    // A twin sends the main agent's tool block, which its own registry only
    // partly holds. It summarizes no prose: its copy may not change, and what
    // it adds on a short task is not worth a summary request.
    const folded = guard.apply(messages.slice(frozen), ctx, twinTools.get(pi) ?? activeTools(pi), messages.slice(0, frozen));
    return { messages: [...messages.slice(0, frozen), ...folded] as any };
  });

  pi.on("session_before_compact", (event: any, ctx: any) => guard.compaction(event, ctx) as any);

  pi.on("turn_end", (event: any, ctx) => {
    const usage = event?.message?.usage;
    if (!usage) return;
    const charged = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    guard.calibrate(charged, modelKeyOf(ctx));
  });
}

/**
 * Asks the Anthropic adapters for the hour-long prompt cache.
 *
 * The adapter reads this off the environment, so the reach is the process and
 * every Anthropic-shaped provider in it. An operator who has already stated a
 * preference keeps it; one who withdraws this setting mid-session gets the
 * provider's own default back, which is why what was set here is remembered
 * rather than assumed.
 */
function applyCacheRetention(settings: PromptcapSettings): void {
  if (settings.longCacheRetention === false) {
    if (appliedRetention && process.env.PI_CACHE_RETENTION === appliedRetention) delete process.env.PI_CACHE_RETENTION;
    appliedRetention = null;
    return;
  }
  if (process.env.PI_CACHE_RETENTION) return;
  process.env.PI_CACHE_RETENTION = "long";
  appliedRetention = "long";
}

/** What this process asked for, so withdrawing the setting can undo it. */
let appliedRetention: string | null = null;

/**
 * The tools as the session's requests carry them, in the order pi sends them:
 * a summary request sharing the session's cached prompt has to match it to the
 * byte, and tools come before every message.
 */
const twinTools = new WeakMap<ExtensionAPI, ToolShape[]>();

/** The tools a twin's requests carry: the main agent's, which its registry does not hold. */
export function setTwinTools(pi: ExtensionAPI, tools: ToolShape[]): void {
  twinTools.set(pi, tools);
}

export function requestTools(pi: ExtensionAPI): ToolShape[] {
  if (typeof pi.getAllTools !== "function") return [];
  const all = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
  const names = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [...all.keys()];
  return names
    .map((name) => all.get(name))
    .filter((tool): tool is NonNullable<typeof tool> => Boolean(tool))
    .map((tool: any) => ({ name: tool.name, description: tool.description, parameters: tool.parameters as unknown, ...(tool.constrainedSampling !== undefined ? { constrainedSampling: tool.constrainedSampling } : {}) }));
}

/** What a summary request may answer with: no more than the model can produce or the window can hold. */
function outputTokens(window: number, model: any): number {
  let tokens = SUMMARY_OUTPUT_TOKENS;
  if (typeof model?.maxTokens === "number" && model.maxTokens > 0) tokens = Math.min(tokens, model.maxTokens);
  if (window > 0) tokens = Math.min(tokens, Math.floor(window / 4));
  return tokens;
}

function activeTools(pi: ExtensionAPI): unknown[] {
  if (typeof pi.getAllTools !== "function") return [];
  const active = new Set(typeof pi.getActiveTools === "function" ? pi.getActiveTools() : []);
  return pi
    .getAllTools()
    .filter((tool) => active.size === 0 || active.has(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}
