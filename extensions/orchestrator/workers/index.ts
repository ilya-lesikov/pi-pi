import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDefinition, registeredAgentNames, remapPoolName } from "../agents/registry.js";
import { catalogHas, resolveRef } from "../routing.js";
import { getLogger } from "../log.js";
import { getTracer } from "../tracer.js";
import type { Orchestrator } from "../orchestrator.js";
import { WorkerDelivery, WORKER_MESSAGE_TYPE } from "./delivery.js";
import { WorkerManager } from "./manager.js";
import { createChildSessionFactory } from "./session.js";
import { paseoStatus, registerWorkerTools } from "./tools.js";
import { TranscriptStore } from "./transcripts.js";
import { forkRefusal, twinInstruction } from "./twin.js";
import { existsSync } from "node:fs";
import { collectContextFiles, renderContextInjection } from "../context-injection.js";
import { dirname } from "node:path";
import { ledgerFileFor, recoveredRecord, unreportedEntries, WorkerLedger } from "./ledger.js";
import { currentHost, notice } from "../notices.js";
import { isTransientProviderError } from "../provider-retry.js";
import { isRateLimitError } from "../rate-limit-fallback.js";
import type { WorkerEvent, WorkerRecord, WorkerSessionFactory, WorkerSpawnSpec, WorkerUsageSource } from "./types.js";

/** Puts a worker's reply on the root session's bill, which the host's footer and /session otherwise leave out. */
function recordWorkerUsage(orchestrator: Orchestrator, record: WorkerRecord, source: WorkerUsageSource): void {
  orchestrator.pi.appendUsage?.({
    kind: "subagent",
    provider: source.provider,
    model: source.model,
    usage: source.usage as any,
    note: record.spec.type,
  });
}

export interface WorkerHooks {
  /** Validates the spawn and returns preloaded skill documents, or a refusal. */
  preloadSkills(requested: unknown): string[] | string;
  /** Refreshes the catalog and definitions, for a model that may have become available. */
  refreshDefinitions(ctx: any): void;
  childExtension(pi: ExtensionAPI): void;
  onSettled(record: WorkerRecord): void;
  /** For a failed worker: moves routing if the provider refused it and resumes it there. Resolves whether it was resumed. */
  onProviderFailure(record: WorkerRecord): Promise<boolean>;
  /** A message a worker finished, as it arrives. */
  onMessage?(record: WorkerRecord, message: unknown): void;
  onChange(): void;
  /** Sends a custom message into the root session. */
  sendMessage?(message: { customType: string; content: string; display: boolean; details: unknown }): void;
}

const RECOVERY_DECISION_MS = 30_000;
const START_SPACING_MS = 2_000;

/** Failed workers whose provider recovery has not decided yet: neither active nor delivered. */
const recovering = new Set<string>();

export function recoveringWorkers(): number {
  return recovering.size;
}

const RESUME_AFTER_REROUTE = "[PI-PI] The provider that refused your last request has been routed around, and you are now on another one. Everything above is your own work — continue from where you stopped. Do not start over and do not repeat work you already finished.";

/**
 * Builds the worker manager for one root session and its tools. The manager is
 * replaced with the session: workers never outlive the root session that
 * spawned them.
 */
export function createWorkers(orchestrator: Orchestrator, hooks: WorkerHooks, createSession?: WorkerSessionFactory): { manager: WorkerManager; delivery: WorkerDelivery; transcripts: TranscriptStore | null } {
  const config = () => orchestrator.config;
  const ctx = () => orchestrator.lastCtx;
  const sessionId = ctx()?.sessionManager?.getSessionId?.();
  const transcripts = orchestrator.cwd && sessionId ? new TranscriptStore(orchestrator.cwd, sessionId, (message) => notice(ctx(), message, "warning")) : null;
  const ledger = transcripts ? new WorkerLedger() : null;
  const manager = new WorkerManager({
    onMessage: (record, message) => {
      transcripts?.append(record.id, message);
      hooks.onMessage?.(record, message);
    },
    createSession: createSession ?? createChildSessionFactory({
      cwd: orchestrator.cwd,
      modelRegistry: () => ctx()?.modelRegistry,
      systemPrompt: (spec) => systemPromptFor(spec, orchestrator),
      toolNames: (spec) => getAgentDefinition(spec.type)?.tools ?? [],
      childExtension: (pi) => hooks.childExtension(pi),
      bashTimeoutSec: () => (config()?.performance?.internals?.workerBashTimeout ?? 0) / 1000,
      projectTrusted: () => ctx()?.isProjectTrusted?.() ?? false,
    }),
    maxConcurrent: () => config()?.agents?.maxConcurrentSubagents ?? 4,
    startSpacingMs: START_SPACING_MS,
    stallWarnMs: () => config()?.performance?.internals?.workerStallWarn ?? 0,
    startTimeoutMs: () => config()?.performance?.internals?.workerStartTimeout ?? 0,
    modelStaleMs: () => config()?.performance?.internals?.workerModelStale ?? 0,
    questionTimeoutMs: () => config()?.performance?.internals?.workerQuestionTimeout ?? 10 * 60_000,
    // A rate limit is pi's to retry and the fallback's to route around.
    isTransientError: (error) => isTransientProviderError(error) && !isRateLimitError(error),
    onUsage: (record, source) => recordWorkerUsage(orchestrator, record, source),
    onPruned: (record) => ledger?.forget(record),
    onShutdown: () => ledger?.release(),
  });
  const delivery = new WorkerDelivery({
    // mainTurnInFlight spans one turn; between turns and while compacting the
    // host is not idle yet cannot take a steer either, so delivery holds.
    isStreaming: () => orchestrator.mainTurnInFlight || orchestrator.holdingRun,
    // A silent result normally waits for the next prompt, which a run
    // without a UI never gets and an app turn ends before: outside the
    // terminal it goes into the run like any other.
    isHolding: () => orchestrator.holdingRun || (ctx()?.mode !== undefined && ctx()?.mode !== "tui"),
    isBusy: () => !orchestrator.mainTurnInFlight && !orchestrator.holdingRun && ctx()?.isIdle?.() === false,
    canWake: () => {
      const current = ctx();
      if (!current || orchestrator.modelSwitchInFlight || orchestrator.interactivePromptOpen) return false;
      // Outside the terminal a run nobody prompted reaches the host outside
      // any turn: results wait inside a held run, or for the next prompt.
      if (current.mode !== undefined && current.mode !== "tui") return false;
      if (typeof current.isIdle === "function" && !current.isIdle()) return false;
      if (current.hasPendingMessages?.()) return false;
      const draft = current.ui?.getEditorText?.();
      return typeof draft !== "string" || draft.trim() === "";
    },
    // bb shows a custom message as its raw text, and its plugin shows the
    // workers already; the model gets the update either way.
    send: (message, options) => orchestrator.pi.sendMessage((currentHost().id === "bb" ? { ...message, display: false } : message) as any, options as any),
    onDelivered: (acks) => ledger?.delivered(acks),
    slots: () => manager.slots(),
    now: () => Date.now(),
  });
  manager.subscribe((event) => onWorkerEvent(event, manager, hooks, delivery, transcripts, ledger));
  if (transcripts && ledger) recoverOtherProcesses(manager, delivery, transcripts, ledger);
  return { manager, delivery, transcripts };
}

const RESCAN_MS = 30_000;

/**
 * Hands the parent what another pi process of this session never reported:
 * settlements it did not take in, and workers that process left unfinished.
 * Workers still going in a live process are looked at again until they are
 * done there or that process is gone. Each goes out once; the parent having
 * it on record marks its entry delivered.
 */
function recoverOtherProcesses(manager: WorkerManager, delivery: WorkerDelivery, transcripts: TranscriptStore, ledger: WorkerLedger): void {
  // Entries kept outside where this session now writes are only read, and so
  // are offered again by every later process until they are taken in there.
  const readOnly = new Set<string>();
  const scan = (): number => {
    const home = transcripts.directory();
    const { found, waiting } = unreportedEntries(transcripts.existingDirectories(), (file) => ledger.owns(file) || readOnly.has(file));
    const now = Date.now();
    for (const { file, entry } of found) {
      const record = manager.adopt(recoveredRecord(entry, now));
      if (dirname(file) === home) ledger.track(record, file, true);
      else readOnly.add(file);
      delivery.enqueue({ kind: "settled", record });
    }
    return waiting;
  };
  if (!scan()) return;
  const timer = setInterval(() => {
    if (!scan()) clearInterval(timer);
  }, RESCAN_MS);
  timer.unref?.();
  delivery.onClose(() => clearInterval(timer));
}

/** Running under Paseo: its pi adapter turns these into native sub-agent cards that follow the transcript. */
export function paseoCards(): boolean {
  return !!process.env.PASEO_AGENT_ID;
}

/**
 * Tells Paseo a worker's card changed. Sent only after what the worker wrote
 * so far is on disk: Paseo reads the file once more when a card turns final
 * and then stops following it. Hidden from the transcript and from the model.
 */
// Per worker, so a resumed run's update never overtakes the previous run's final one.
const paseoQueues = new Map<string, Promise<void>>();

function paseoUpdate(record: WorkerRecord, transcripts: TranscriptStore | null, sendMessage: (message: any) => void): void {
  if (!paseoCards()) return;
  // Taken now: by the time the transcript is drained the worker may already be on its next run.
  const status = paseoStatus(record.status);
  const outputFile = transcripts?.fileFor(record.id);
  const send = (file: string | undefined) => {
    try {
      sendMessage({
        customType: status === "running" ? "subagent-update" : "subagent-notification",
        content: "",
        display: false,
        details: { id: record.id, status, description: record.spec.description, ...(file ? { outputFile: file } : {}) },
      });
    } catch {}
  };
  if (!transcripts) return send(outputFile);
  // Paseo reads the file once more on a final status and then stops following
  // it; a drain that timed out sends the status anyway, with the file left out
  // so the card does not claim a complete transcript.
  const previous = paseoQueues.get(record.id) ?? Promise.resolve();
  const next = previous.then(async () => {
    const complete = await transcripts.drain(record.id);
    if (!complete) transcripts.abandon(record.id);
    send(complete ? outputFile : undefined);
  });
  paseoQueues.set(record.id, next);
  void next.finally(() => { if (paseoQueues.get(record.id) === next) paseoQueues.delete(record.id); });
}

function onWorkerEvent(event: WorkerEvent, manager: WorkerManager, hooks: WorkerHooks, delivery: WorkerDelivery, transcripts: TranscriptStore | null, ledger: WorkerLedger | null): void {
  const { record } = event;
  switch (event.type) {
    case "created":
      transcripts?.open(record.id);
      record.transcript = transcripts?.fileFor(record.id);
      ledger?.track(record, ledgerFileFor(record.transcript));
      getTracer()?.openSubagent({ subagentId: record.id, type: record.spec.type, description: record.spec.description, parentToolCallId: record.spec.parentToolCallId, depth: 1 });
      break;
    case "started":
      if (record.runs > 1) {
        transcripts?.rotate(record.id);
        record.transcript = transcripts?.fileFor(record.id) ?? record.transcript;
        paseoUpdate(record, transcripts, hooks.sendMessage ?? (() => {}));
      }
      ledger?.sync(record);
      break;
    case "changed":
      ledger?.sync(record);
      break;
    case "settled": {
      // Only a file that is really there: one whose creation failed is not worth pointing at; one cut off at its size cap still is.
      if (transcripts) record.transcript = transcripts.fileFor(record.id) ?? (record.transcript && existsSync(record.transcript) ? record.transcript : undefined);
      ledger?.sync(record);
      // Bookkeeping that fails must not cost the parent the update below.
      try {
        paseoUpdate(record, transcripts, hooks.sendMessage ?? (() => {}));
        getTracer()?.traceSubagent(record.id, "subagent_settled", {
          status: record.status,
          error: record.error,
          result: record.result,
          tokens: record.runUsage,
          durationMs: (record.settledAt ?? Date.now()) - (record.startedAt ?? record.createdAt),
          toolUses: record.toolUses,
          modelId: record.modelId,
        });
        hooks.onSettled(record);
      } catch (error: any) {
        getLogger().error({ s: "agents", id: record.id, err: error?.message }, "recording a settled worker failed");
      }
      const deliver = () => delivery.enqueue({ kind: "settled", record });
      if (record.status !== "failed" || !record.error) {
        deliver();
        break;
      }
      // Held until the routing decision: a worker resumed on another provider
      // has nothing to report yet. Bounded, so a decision that never comes
      // still lets the failure through.
      // A stop or a kill ends it at once, as does a resume from elsewhere: the
      // failure goes out now, or the resumed run reports for itself.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let cancel!: () => void;
      const cancelled = new Promise<boolean>((resolve) => {
        cancel = () => {
          // Nothing holds the parent for it from here on.
          recovering.delete(record.id);
          clearTimeout(deadline);
          resolve(false);
        };
      });
      manager.beginRecovery(record.id, cancel);
      const decision = hooks.onProviderFailure(record).catch((error: any) => {
        getLogger().error({ s: "agents", id: record.id, err: error?.message }, "worker failure handling failed");
        return false;
      });
      const timeout = new Promise<boolean>((resolve) => { deadline = setTimeout(() => resolve(false), RECOVERY_DECISION_MS); deadline.unref?.(); });
      recovering.add(record.id);
      void Promise.race([decision, timeout, cancelled]).then((resumed) => {
        clearTimeout(deadline);
        recovering.delete(record.id);
        // A decision still under way past the deadline must not resume a
        // worker whose failure goes out now.
        manager.endRecovery(record.id);
        if (!resumed && record.status === "failed") deliver();
      });
      break;
    }
    case "phase":
      getTracer()?.traceSubagent(record.id, "subagent_phase", { phase: event.phase, modelId: record.modelId });
      getLogger().debug({ s: "agents", id: record.id, model: record.modelId, phase: event.phase }, "worker start phase");
      return;
    case "question":
      delivery.enqueue({ kind: "question", record });
      break;
    case "stall_warning":
      delivery.enqueue({ kind: "stall", record });
      break;
  }
  hooks.onChange();
}

/**
 * Moves a worker that died on a refused provider onto the tier its role now
 * resolves to and resumes it in place, keeping its transcript. Once per worker.
 */
export async function resumeOnNewRouting(manager: WorkerManager, record: WorkerRecord, retried: Set<string>, setModel: (record: WorkerRecord, spec: string) => Promise<boolean>): Promise<boolean> {
  if (retried.has(record.id) || record.status !== "failed" || !manager.recovering(record.id)) return false;
  // A twin is worth having only on the main agent's model, whose cache holds
  // its conversation: on its role's model it would pay for all of it again.
  if (record.spec.fork) return false;
  const target = getAgentDefinition(record.spec.type)?.model;
  if (!target || target === record.modelId) return false;
  if (!await setModel(record, target)) return false;
  if (!manager.recovering(record.id)) return false;
  retried.add(record.id);
  getTracer()?.traceSubagent(record.id, "subagent_retried", { from: record.modelId, to: target });
  record.modelId = target;
  record.spec = { ...record.spec, model: target };
  manager.endRecovery(record.id);
  return manager.resume(record.id, RESUME_AFTER_REROUTE);
}

const RESUME_AFTER_LIMIT = "[PI-PI] Your last request was rate-limited and is being retried on the same model. Everything above is your own work — continue from where you stopped. Do not start over and do not repeat work you already finished.";

/**
 * Resumes a rate-limited worker on the model that refused it, as pi's own
 * retry would have. Counts as the worker's one move, so a limit it hits again
 * stays with pi's retries.
 */
export const RESUME_AFTER_RENEWAL = "[PI-PI] Your last request was rejected because the provider login had expired; it has been renewed. Everything above is your own work — continue from where you stopped. Do not start over and do not repeat work you already finished.";

export function resumeInPlace(manager: WorkerManager, record: WorkerRecord, retried: Set<string>, message = RESUME_AFTER_LIMIT): boolean {
  if (retried.has(record.id) || record.status !== "failed" || !manager.recovering(record.id)) return false;
  retried.add(record.id);
  getTracer()?.traceSubagent(record.id, "subagent_retried", { from: record.modelId, to: record.modelId });
  manager.endRecovery(record.id);
  return manager.resume(record.id, message);
}

// pi's own context files stay off in the child session (noContextFiles): this
// block carries the same files the root's prompt does, under the same toggles.
function systemPromptFor(spec: WorkerSpawnSpec, orchestrator: Orchestrator): string {
  const cwd = orchestrator.cwd;
  const definition = getAgentDefinition(spec.type);
  const toggles = orchestrator.config?.contextInjection;
  const projectContext = toggles ? renderContextInjection(collectContextFiles(cwd, toggles)) : "";
  return [
    `<active_agent name="${spec.type}"/>`,
    "",
    "You are a pi-pi worker agent, started by a parent agent to handle one task autonomously.",
    "",
    "# Environment",
    `Working directory: ${cwd}`,
    `Platform: ${process.platform}`,
    "",
    definition?.systemPrompt ?? "",
    "",
    "<worker_channel>",
    "- Finish by calling submit_result exactly once, then end your turn. Everything the parent needs goes in it; it does not see your other messages.",
    "- report_progress shows a one-line note to the user at milestones of long work; it does not reach the parent.",
    "- ask_parent only for a decision that changes the work and that you cannot settle under the safest reversible reading; it waits for the answer.",
    "- If you are told to stop, call submit_result with status \"partial\" and what you have, immediately.",
    "</worker_channel>",
    "",
    "<steps>",
    "Every step is a full model round trip. Calls that do not depend on each other go in the same step: several reads, searches or independent commands at once, not one after another.",
    "</steps>",
    ...(projectContext ? ["", `<project_context>\n${projectContext}\n</project_context>`] : []),
  ].join("\n");
}

export function registerWorkerToolsFor(orchestrator: Orchestrator, hooks: WorkerHooks): void {
  registerWorkerTools(orchestrator.pi, {
    manager: () => orchestrator.workers,
    transcriptFile: (id) => orchestrator.workerTranscripts?.fileFor(id),
    paseoCards,
    prepareSpawn: (params, toolCallId, ctx) => prepareSpawn(orchestrator, hooks, params, toolCallId, ctx),
    consumed: (records, kind = "settled") => {
      if (kind === "settled") {
        orchestrator.workers?.markDelivered(records);
        orchestrator.workerDelivery?.acknowledge(records);
      }
      orchestrator.workerDelivery?.forget(records.map((record) => record.id), kind);
    },
  });
}

function prepareSpawn(orchestrator: Orchestrator, hooks: WorkerHooks, params: { subagent_type: string; description: string; prompt: string; skills?: string[]; notify?: "wake" | "silent"; fork?: boolean }, toolCallId: string, ctx: any): WorkerSpawnSpec | string {
  if (!orchestrator.config) return "Workers are unavailable: the configuration did not load.";
  const requested = String(params.subagent_type ?? "").toLowerCase();
  const valid = registeredAgentNames(orchestrator.config);
  const type = valid.includes(requested) ? requested : remapPoolName(orchestrator.config, requested);
  if (!type) return `subagent_type must be one of: ${valid.join(", ")}`;
  // A twin runs on the main agent's model, so its role's model does not matter.
  if (params.fork === true) {
    const refusal = forkRefusal(orchestrator.lastRequest, type);
    if (refusal) return refusal;
    const fork = orchestrator.lastRequest!;
    // The code rules only when the copied conversation does not already hold
    // them whole: the instruction is read again on every step of the twin.
    const holdsRules = JSON.stringify(fork.messages).includes('<skill name=\\"pp-code-rules\\"');
    const preload = holdsRules ? hooks.preloadSkills(params.skills) : preloadFor(hooks, type, params.skills);
    if (typeof preload === "string") return preload;
    return {
      type,
      description: String(params.description ?? type).slice(0, 120),
      prompt: twinInstruction([...preload, String(params.prompt ?? "")].join("\n\n"), type),
      model: fork.model,
      thinking: fork.thinking,
      notify: params.notify === "silent" ? "silent" : "wake",
      parentToolCallId: toolCallId,
      fork,
    };
  }
  let definition = getAgentDefinition(type);
  if (definition?.ref && !catalogHas(definition.model)) {
    hooks.refreshDefinitions(ctx ?? orchestrator.lastCtx);
    definition = getAgentDefinition(type);
  }
  if (!definition) return `${type} is not registered yet; try again in a moment.`;
  if (definition.ref && !catalogHas(definition.model)) {
    return `${type} has no model to run on right now (${definition.ref}):\n${resolveRef(definition.ref).steps.join("\n")}\nPick another subagent, or fix routing in /pp › Settings › Providers.`;
  }
  const preload = preloadFor(hooks, type, params.skills);
  if (typeof preload === "string") return preload;
  const prompt = [...preload, String(params.prompt ?? "")].join("\n\n");
  return {
    type,
    description: String(params.description ?? type).slice(0, 120),
    prompt,
    model: definition.model,
    thinking: definition.thinking,
    notify: params.notify === "silent" ? "silent" : "wake",
    ...(type.startsWith("reviewer_") ? { resultSchema: "findings" as const } : {}),
    parentToolCallId: toolCallId,
  };
}

/**
 * The skill documents a spawn starts with. A task worker always writes under
 * the code rules; where they are not in use (turned off, or replaced by
 * nothing shareable) it goes without them.
 */
function preloadFor(hooks: WorkerHooks, type: string, requested: string[] | undefined): string[] | string {
  const skills = requested ?? [];
  const withRules = type === "task" && Array.isArray(skills) ? hooks.preloadSkills([...skills, "pp-code-rules"]) : undefined;
  return withRules === undefined || typeof withRules === "string" ? hooks.preloadSkills(requested) : withRules;
}

export { WORKER_MESSAGE_TYPE };
