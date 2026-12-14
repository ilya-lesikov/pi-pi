import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cliModelRequest } from "./cli-model.js";
import type { NormalizedPiPiConfig, PoolEntry, PoolKey } from "./config.js";
import { configureRouting, describeRef, describeSpec, isPaused, resolveRef, resolveSpec, routePauseKey, type ModelDescription } from "./routing.js";
import { VIRTUAL_SPEC } from "./routing-virtual.js";
import { setProbeRoutePolicy } from "./flant-infra.js";
import { createExploreAgent } from "./agents/explore.js";
import { createLibrarianAgent } from "./agents/librarian.js";
import { createTaskAgent } from "./agents/task.js";
import { createAdvisorAgent } from "./agents/advisor.js";
import { createReviewerAgent } from "./agents/reviewer.js";
import { createDeepDebuggerAgent } from "./agents/deep-debugger.js";
import { encodePoolVariant, registerAgentDefinitions } from "./agents/registry.js";
import type { WorkerDelivery } from "./workers/delivery.js";
import type { TranscriptStore } from "./workers/transcripts.js";
import { WorkerHold } from "./workers/hold.js";
import { MainStatusTracker } from "./main-status.js";
import { PendingQuestions } from "./ask/deferred.js";
import { SystemPromptGuard } from "./system-prompt-guard.js";
import type { WorkerManager } from "./workers/manager.js";
import type { WorkerSessionFactory } from "./workers/types.js";
import type { WorkerWidget } from "./workers/ui.js";
import type { PromptGuard } from "./promptcap/guard.js";
import type { LspManager } from "./lsp/manager.js";
import { getLogger } from "./log.js";
import { notice, report } from "./notices.js";
import type { ForkSnapshot } from "./workers/twin.js";

function isEnabled(value: { enabled?: boolean } | undefined): boolean {
  return value?.enabled !== false;
}

export class Orchestrator {
  private _config!: NormalizedPiPiConfig;

  /** Setting the config also re-arms routing, which reads providers/models from it. */
  get config(): NormalizedPiPiConfig {
    return this._config;
  }

  set config(next: NormalizedPiPiConfig) {
    this._config = next;
    if (!next?.providers || !next?.models) return;
    configureRouting(next);
    setProbeRoutePolicy(next.providers["claude-sub"].route, (route) => isPaused(routePauseKey(route)));
  }
  configError: string | null = null;
  duplicateExtensionError = false;
  cwd = "";
  lastCtx: any = null;
  /** The root session's workers; replaced with the session, so none outlives it. */
  workers: WorkerManager | null = null;
  workerDelivery: WorkerDelivery | null = null;
  /** Set while turn_end keeps the run open for active workers; delivery steers into it. */
  holdingRun = false;
  /** The idle clock of that hold, shared across the turns of a session. */
  workerHold = new WorkerHold();
  /** What the main agent is doing, for the footer's first line. */
  mainStatus = new MainStatusTracker({
    holdingWorkers: () => (this.holdingRun ? this.workers?.active().length ?? 0 : 0),
    activeWaits: () => this.workers?.list().filter((record) => record.waitHolds > 0 && record.status === "running").length ?? 0,
  });
  /** Keeps pi-pi's system prompt on runs pi starts without asking for one. */
  systemPromptGuard = new SystemPromptGuard();
  /** ask_user and confirm questions waiting for the end of the turn, or open. */
  questions = new PendingQuestions({
    send: (message, options) => this.pi.sendMessage(message as any, options as any),
    // bb shows nothing said while idle until a turn opens; a report it shows at once.
    warn: (text) => void report(this.lastCtx, "Your answer", text, "warning").catch(() => {}),
  });
  /** Where the root session's workers write their transcripts; null without a session id. */
  workerTranscripts: TranscriptStore | null = null;
  workerWidget: WorkerWidget | null = null;
  /** The root session's language servers, shared with its workers; replaced with the session. */
  lsp: LspManager | null = null;
  /** Replaces how worker sessions are built; for tests that drive workers without a model. */
  workerSessionFactory: WorkerSessionFactory | undefined = undefined;
  /** Workers already put back to work on a new provider tier, retried at most once. */
  retriedSubagentIds = new Set<string>();
  mainTurnTimer: ReturnType<typeof setInterval> | null = null;
  mainTurnLastActivity = 0;
  mainTurnInFlight = false;
  mainTurnRecovering = false;
  mainTurnToolInFlight = 0;
  requestHadTools = false;
  requestToolCallCount = 0;
  requestHadFileMutation = false;
  requestHadEdit = false;
  continuationGeneration = 0;
  continuationCount = 0;
  objectiveContinuationCount = 0;
  continuationHalted = false;
  /**
   * Refusals since the last turn that produced anything. The count decides
   * whether the request is resent as it was or the session leaves the vendor,
   * so it survives a user turn: the content being refused does too.
   */
  refusalCount = 0;
  pendingContinuations = new Map<string, { invisible: boolean }>();
  /** Messages of the most recent LLM call, replayed by the continuation check. */
  lastContextMessages: any[] = [];
  /** The most recent LLM call as it went out, from which a twin starts. */
  lastRequest: ForkSnapshot | null = null;
  /** Set once the session registers one; the footer and the menu read its sizing. */
  promptGuard: PromptGuard | null = null;
  /**
   * Model switches pi-pi decided on while a request was still streaming, held
   * until a turn boundary. Switching providers mid-run resends the whole
   * conversation on a cold prompt cache from inside a tool-call chain.
   *
   * A queue, not a slot: the rate-limit machinery parks from several timers,
   * and a second one replacing the first would drop, among others, the
   * subscription probe's restore — the only code that lifts the fallback latch,
   * leaving the session pinned to the fallback tier for the rest of its life.
   */
  pendingModelSwitches: Array<() => Promise<void>> = [];
  modelSwitchPollTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Set while a parked switch is being carried out. Holds continuations back so
   * the resumed request runs on the model the switch lands on.
   */
  modelSwitchInFlight = false;
  idlePollTimer: ReturnType<typeof setTimeout> | null = null;
  /** The subscription model the account-pause probe sends its check to. */
  subProbeSpec: string | null = null;
  /**
   * Main-session moves a pause made, keyed by the pause, so its expiry can undo
   * exactly that: whether pi-pi owned the session's model, and whether the
   * request was left waiting rather than moved.
   */
  pausedMainRoutes = new Map<string, { from: string; to: string; owned: boolean; resume: boolean; generation: number }>();
  /**
   * The spec pi-pi last routed the root session onto. A live model still equal
   * to it is one pi-pi chose, so re-routing it is safe; anything else is the
   * user's own /model pick and must be left alone.
   */
  routedMainSpec: string | null = null;
  /**
   * Set when the session started on a model given with `--model`: settings
   * changes then leave it where it is. (A later /model pick is caught by
   * restoreMainRouting, which only moves a session still on routedMainSpec.)
   */
  mainPickedByHand = false;
  /** Whether the host has pi-pi's virtual main model, so the session runs on it. */
  virtualMain = false;
  private agentRegistrationSignature = "";
  subSwitchBackTimer: ReturnType<typeof setTimeout> | null = null;
  /** Expiry timers of the timed routing pauses, keyed by pause. */
  pauseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  tokenRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private _interactivePromptOpen = false;

  static current: Orchestrator | null = null;

  constructor(readonly pi: ExtensionAPI) {
    Orchestrator.current = this;
    this.questions.subscribe((open) => {
      this.interactivePromptOpen = open;
      if (open) this.mainStatus.dialogOpened();
      else this.mainStatus.dialogClosed();
    });
  }

  get interactivePromptOpen(): boolean {
    return this._interactivePromptOpen;
  }

  set interactivePromptOpen(open: boolean) {
    this._interactivePromptOpen = open;
  }

  sendUserMessageWhenIdle(text: string, generation: number, attempt = 0): void {
    const ctx = this.lastCtx;
    if (!ctx || generation !== this.continuationGeneration) return;
    // Several polling chains can be alive for one text (a redelivery does not
    // cancel the chain it overlaps), so the queue entry is the claim: whoever
    // takes it sends, the rest find it gone and stop.
    const pending = this.pendingContinuations.get(text);
    if (!pending) return;
    if (!this.modelSwitchInFlight && (typeof ctx.isIdle !== "function" || ctx.isIdle())) {
      this.pendingContinuations.delete(text);
      // Put the claim back if the host refused it, so a later redelivery can
      // still get the message out instead of losing it silently.
      if (!this.deliverContinuation(text, pending.invisible)) this.pendingContinuations.set(text, pending);
      return;
    }
    if (attempt >= 120) {
      // Give up polling, but leave the text queued: whatever was blocking it
      // redelivers on the way out.
      getLogger().warn({ s: "continuation", attempts: attempt }, "gave up waiting for an idle session");
      return;
    }
    this.idlePollTimer = setTimeout(() => {
      this.idlePollTimer = null;
      this.sendUserMessageWhenIdle(text, generation, attempt + 1);
    }, 1000);
  }

  /** Re-drive continuations still queued after whatever was blocking them cleared. */
  redeliverPendingContinuations(): void {
    for (const text of [...this.pendingContinuations.keys()]) {
      this.sendUserMessageWhenIdle(text, this.continuationGeneration);
    }
  }

  resetContinuation(): void {
    this.continuationGeneration++;
    this.continuationCount = 0;
    this.objectiveContinuationCount = 0;
    this.continuationHalted = false;
    this.pendingContinuations.clear();
  }

  /**
   * Queue a continuation. An invisible one is delivered as a hidden message:
   * it reaches the model but leaves no prompt in the transcript, so recovering
   * from a premature stop does not read as the user asking for one.
   */
  queueContinuation(text: string, invisible = false): void {
    const tagged = invisible ? text : `${text}\n[continuation:${this.continuationGeneration}]`;
    this.pendingContinuations.set(tagged, { invisible });
    this.sendUserMessageWhenIdle(tagged, this.continuationGeneration);
  }

  /**
   * Outside the terminal, from a turn_end handler of a run that is still
   * live: queues the continuation as a follow-up of this run, so pi continues
   * it instead of the host seeing the turn end and an unprompted run start.
   * The terminal keeps the idle pause before continuing, where the user can
   * step in. Returns false when it did not apply and the caller should queue
   * the continuation the usual way.
   */
  continueInRun(ctx: any, text: string, invisible = false): boolean {
    if (ctx?.mode === undefined || ctx?.mode === "tui") return false;
    const signal = ctx?.signal as AbortSignal | undefined;
    if (!signal || signal.aborted) return false;
    const tagged = invisible ? text : `${text}\n[continuation:${this.continuationGeneration}]`;
    // The entry is the claim the idle poller and redelivery check; taking it
    // here, in either visibility, means neither sends this text again.
    this.pendingContinuations.delete(text);
    this.pendingContinuations.delete(`${text}\n[continuation:${this.continuationGeneration}]`);
    try {
      if (invisible) this.pi.sendMessage({ customType: "pp-continuation", content: text, display: false }, { deliverAs: "followUp", triggerTurn: true });
      else this.pi.sendUserMessage(tagged, { deliverAs: "followUp" });
      getLogger().debug({ s: "continuation" }, "continued inside the ending run");
      return true;
    } catch (error: any) {
      getLogger().debug({ s: "continuation", err: error?.message }, "in-run continuation refused; queueing for idle");
      return false;
    }
  }

  private deliverContinuation(text: string, invisible: boolean): boolean {
    if (!invisible) return this.safeSendUserMessage(text);
    try {
      this.pi.sendMessage({ customType: "pp-continuation", content: text, display: false }, { deliverAs: "followUp", triggerTurn: true });
      getLogger().debug({ s: "continuation" }, "delivered a hidden continuation");
      return true;
    } catch (error: any) {
      getLogger().debug({ s: "continuation", err: error?.message }, "hidden continuation refused; falling back to a visible one");
      return this.safeSendUserMessage(text);
    }
  }

  safeSendUserMessage(text: string): boolean {
    try {
      this.pi.sendUserMessage(text, { deliverAs: "followUp" });
      return true;
    } catch {
      try {
        this.pi.sendUserMessage(text);
        return true;
      } catch {
        getLogger().error({ s: "continuation" }, "the host refused an automatic continuation");
        return false;
      }
    }
  }

  /** Whether a model switch can be carried out right now. */
  private canSwitchModelNow(ctx: any): boolean {
    if (this.modelSwitchInFlight) return false;
    return !ctx || typeof ctx.isIdle !== "function" || ctx.isIdle();
  }

  /**
   * Carry out a model switch pi-pi owns, but never from inside a live request:
   * a streaming session parks it for the next turn boundary instead.
   */
  async runModelSwitchBetweenTurns(action: () => Promise<void>): Promise<void> {
    if (!this.canSwitchModelNow(this.lastCtx)) {
      this.pendingModelSwitches.push(action);
      this.pollPendingModelSwitch();
      return;
    }
    await this.runSwitchAction(action);
  }

  /**
   * Carry out one switch under the in-flight flag, whichever path reached it.
   * The flag is what holds continuations back until the session is on the model
   * the switch lands on, and what keeps a second path from switching underneath
   * this one while it awaits.
   */
  async runSwitchAction(action: () => Promise<void>): Promise<void> {
    this.modelSwitchInFlight = true;
    try {
      await action();
    } catch (error: any) {
      getLogger().error({ s: "model", err: error?.message }, "a model switch failed");
    } finally {
      this.modelSwitchInFlight = false;
      this.redeliverPendingContinuations();
    }
  }

  /**
   * Backstop for a switch parked with no turn boundary left to drain it: a
   * probe that lands after the last turn_end of a request would otherwise stay
   * parked until some later request happened to end, running that one on the
   * model the switch was supposed to leave behind.
   */
  pollPendingModelSwitch(): void {
    if (this.modelSwitchPollTimer || this.pendingModelSwitches.length === 0) return;
    this.modelSwitchPollTimer = setTimeout(() => {
      this.modelSwitchPollTimer = null;
      if (this.pendingModelSwitches.length === 0) return;
      if (!this.canSwitchModelNow(this.lastCtx)) {
        this.pollPendingModelSwitch();
        return;
      }
      const action = this.pendingModelSwitches.shift()!;
      void this.runSwitchAction(action).finally(() => this.pollPendingModelSwitch());
    }, 1000);
    this.modelSwitchPollTimer.unref?.();
  }

  /**
   * Put the root session on `spec`, an exact registered model. The thinking
   * level is clamped by pi to what the model supports.
   */
  async switchModel(ctx: ExtensionContext, spec: string, thinking: string): Promise<boolean> {
    const separator = spec.indexOf("/");
    if (separator < 1) return false;
    const provider = spec.slice(0, separator);
    const id = spec.slice(separator + 1);
    const model = (ctx as any).modelRegistry?.find?.(provider, id)
      ?? (ctx as any).modelRegistry?.getAvailable?.().find((entry: any) => entry.provider === provider && entry.id === id);
    if (!model || typeof (this.pi as any).setModel !== "function") return false;
    const switched = await (this.pi as any).setModel(model);
    if (switched === false) return false;
    if (typeof (this.pi as any).setThinkingLevel === "function") {
      await (this.pi as any).setThinkingLevel(thinking);
    }
    return true;
  }

  /**
   * Re-route the root session onto what the configured main model resolves to
   * now, when that changed: a provider came back, a credential appeared, or the
   * user reordered providers or changed an override. Only a session still on
   * the model pi-pi last routed it to is moved; anything else is the user's
   * own /model pick.
   */
  async restoreMainRouting(ctx: ExtensionContext): Promise<boolean> {
    const main = this.config?.agents?.main;
    if (!main || !this.routedMainSpec) return true;
    const live = ctx.model?.provider && ctx.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : "";
    if (live !== this.routedMainSpec) return true;
    const target = resolveSpec(main.model);
    if (!target) return false;
    if (target === live) return true;
    try {
      if (!await this.switchModel(ctx, target, main.thinking)) return false;
      this.routedMainSpec = target;
      for (const [key, moved] of this.pausedMainRoutes) if (moved.to === live) this.pausedMainRoutes.delete(key);
      getLogger().info({ s: "model", from: live, to: target }, "re-routed the main model");
      notice(ctx, `Routing changed; switched to ${target}.`, "info");
      return true;
    } catch {
      return false;
    }
  }

  updateStatus(ctx: any): void {
    this.lastCtx = ctx;
    ctx?.ui?.requestRender?.();
  }

  /** Whether any worker is still queued or running. */
  hasActiveWorkers(): boolean {
    return (this.workers?.active().length ?? 0) > 0;
  }

  abortAllSubagents(): void {
    this.workers?.killAll();
  }

  /**
   * (Re)register every agent definition from the current config, so a routing
   * change reaches the NEXT spawn: a definition carries the model it was built
   * with, so one left behind by a provider-tier move keeps sending workers to
   * the tier that just failed.
   *
   * Idempotent, so routing paths can call it unconditionally; `force` rebuilds
   * regardless, for a config reload that may have changed a prompt the signature
   * below does not cover.
   */
  registerAgents(force = false): void {
    const definitions: Array<{ type: string; variant: string | null; frontmatter: any; prompt: string }> = [];
    const add = (type: string, value: { frontmatter: any; prompt: string }, variant: string | null = null) => {
      definitions.push({ type, variant, frontmatter: value.frontmatter, prompt: value.prompt });
    };
    add("explore", createExploreAgent(this.config));
    add("librarian", createLibrarianAgent(this.config));
    add("task", createTaskAgent(this.config));
    const factories: Record<PoolKey, { type: string; create: (entry: PoolEntry) => { frontmatter: any; prompt: string } }> = {
      advisors: { type: "advisor", create: createAdvisorAgent },
      reviewers: { type: "reviewer", create: createReviewerAgent },
      deepDebuggers: { type: "deep-debugger", create: createDeepDebuggerAgent },
    };
    for (const [pool, factory] of Object.entries(factories) as Array<[PoolKey, typeof factories[PoolKey]]>) {
      for (const entry of this.config.agents.subagents.pools[pool]) {
        if (!isEnabled(entry)) continue;
        add(factory.type, factory.create(entry), encodePoolVariant(entry.model, entry.thinking));
      }
    }
    const signature = definitions
      .map((d) => `${d.type}_${d.variant ?? ""}:${d.frontmatter.model}:${d.frontmatter.thinking}`)
      .join("|");
    if (!force && signature === this.agentRegistrationSignature) return;
    this.agentRegistrationSignature = signature;
    registerAgentDefinitions(definitions);
  }

  /**
   * Leaves the root session on the model pi was started with, when one was
   * given: it counts as the user's own pick, routing never moves it, and
   * workers keep their routed models. Returns false when there is none.
   */
  keepCliModel(request = cliModelRequest()): boolean {
    if (!request) return false;
    // pi already started the session on it (and exits when it cannot); all
    // pi-pi has to do is not move it.
    this.routedMainSpec = null;
    this.mainPickedByHand = true;
    return true;
  }

  mainAgentConfig(): { model: string; thinking: string } {
    return this.config.agents.main;
  }

  /**
   * Route the root session onto the configured main agent model/thinking.
   * Returns false (and leaves the current model alone) when the configured
   * model is not available in the registry.
   */
  async applyMainAgent(ctx: ExtensionContext): Promise<boolean> {
    const main = this.config?.agents?.main;
    if (!main) return false;
    const resolution = resolveRef(main.model).spec;
    if (!resolution) {
      getLogger().warn({ s: "model", ref: main.model }, "the main model resolves to nothing");
      return false;
    }
    try {
      // The session runs on pi-pi's virtual model, which resolves the
      // configured main model before every request; a route the fallback
      // paused is skipped without a model switch, and the session is back
      // on it once the pause lifts. Without one, the physical model serves.
      if (!await this.switchModel(ctx, this.virtualMain ? VIRTUAL_SPEC : resolution, main.thinking)) return false;
      // Recorded ONLY here and by re-routing: these are the places pi-pi routes
      // the session from the configured main model. Recording it for every
      // switch would also claim a pause's restore of a model the user picked by
      // hand, and re-resolving would then overwrite that choice.
      this.routedMainSpec = this.virtualMain ? VIRTUAL_SPEC : resolution;
      return true;
    } catch {
      return false;
    }
  }

  /** What the root session runs on: the live model, or the configured one before any is live. */
  mainModelInfo(ctx?: any): ModelDescription {
    const live = ctx?.model?.provider && ctx?.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : "";
    if (!live) return describeRef(this.config.agents.main.model);
    return this.routedMainSpec === live || live === VIRTUAL_SPEC ? describeRef(this.config.agents.main.model) : describeSpec(live);
  }
}
