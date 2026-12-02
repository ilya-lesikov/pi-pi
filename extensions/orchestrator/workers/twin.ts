/**
 * Twins: workers started from a copy of the main agent's conversation.
 *
 * A twin needs no brief and rediscovers nothing, and it is cheap only while
 * its requests begin exactly as the main agent's last one did: the same
 * system prompt, the same tools in the same order, the same messages as they
 * were sent, folded the same way. Everything here exists to keep that prefix
 * byte for byte, so the provider can serve it from its cache.
 */

/** Begins the message that hands a twin its task; everything before it is the main agent's. */
export const TWIN_MARKER = "[PI-PI] You are a twin";

/** The roles a twin may take: the others are worth having for a view the main agent does not share. */
export const TWIN_TYPES = new Set(["task", "explore"]);

/** A twin is refused once the main agent's prompt fills more of its window than this. */
export const TWIN_MAX_WINDOW_SHARE = 0.5;

export interface ToolShape {
  name: string;
  description: string;
  parameters: unknown;
  constrainedSampling?: unknown;
}

/** The main agent's last request as it went to the provider, from which a twin starts. */
export interface ForkSnapshot {
  systemPrompt: string;
  /** The messages after every request hook ran, so after folding. */
  messages: unknown[];
  tools: ToolShape[];
  /** provider/id */
  model: string;
  thinking: string;
  /** The main session's id, which OpenAI's APIs send as the prompt cache key. */
  sessionId?: string;
  /** The prompt's estimated size, when known. */
  tokens?: number;
  window?: number;
}

/** Why `snapshot` cannot start a twin of `type`, or undefined when it can. */
export function forkRefusal(snapshot: ForkSnapshot | null | undefined, type: string): string | undefined {
  if (!TWIN_TYPES.has(type)) return `fork is only for ${[...TWIN_TYPES].join(" and ")} workers: the other roles are worth having for a view you do not share.`;
  if (!snapshot || snapshot.messages.length === 0) return "fork needs a request of yours to copy, and there is none yet.";
  if (snapshot.tokens && snapshot.window && snapshot.tokens > snapshot.window * TWIN_MAX_WINDOW_SHARE) {
    return `fork copies your whole conversation (about ${Math.round(snapshot.tokens / 1000)}K tokens, over half the window), and every step of the twin would read it again. Spawn a fresh worker with a brief instead.`;
  }
  return undefined;
}

export function twinInstruction(brief: string, type: string): string {
  const role = type === "explore"
    ? "You only read: edits and writes are refused, and you run no command that changes anything."
    : "Do not commit, push or open anything on a forge unless the task says so.";
  return [
    `${TWIN_MARKER}: a copy of the agent above, started by it to do one task while it carries on. Everything above is shared context, not your task list.`,
    "",
    "Your task:",
    brief,
    "",
    `Work only on this task. You cannot start or message workers, ask the user, or change the checklist: those tools are refused. Load only skills marked as usable by subagents. ${role}`,
    "When you are done, end with your result as your final message, for the agent that started you: what you did, the evidence for it, and anything left unresolved.",
  ].join("\n");
}

/**
 * The tools a twin sends: the main agent's, in its order and with its
 * schemas, so the request's tool block is the one the cache holds. Each runs
 * the twin's own tool of that name when the twin has one, and is refused
 * otherwise.
 */
export function shapeTwinTools(own: any[], shapes: ToolShape[]): any[] {
  const byName = new Map(own.map((tool) => [tool.name, tool]));
  return shapes.map((shape) => {
    const tool = byName.get(shape.name);
    const sent = { description: shape.description, parameters: shape.parameters, ...(shape.constrainedSampling !== undefined ? { constrainedSampling: shape.constrainedSampling } : {}) };
    if (tool) return { ...tool, ...sent };
    return {
      name: shape.name,
      label: shape.name,
      ...sent,
      execute: async () => {
        throw new Error(`${shape.name} is not available to a twin. Do the task with the tools you have, and say in your result what the agent that started you should do with ${shape.name}.`);
      },
    };
  });
}

/**
 * A twin's request with the main agent's prompt cache key, where the request
 * carries one (OpenAI's APIs do): requests under one key reuse one cache, and
 * the key is all a twin borrows. Its session id, its connection and the state
 * that chains its own requests stay its own, so neither session can disturb
 * the other's.
 */
export function withMainCacheKey(payload: unknown, sessionId: string | undefined): unknown {
  if (!sessionId || !payload || typeof payload !== "object" || typeof (payload as any).prompt_cache_key !== "string") return undefined;
  return { ...(payload as object), prompt_cache_key: Array.from(sessionId).slice(0, 64).join("") };
}

/**
 * The main agent's messages a twin starts with. A reminder meant only for the
 * main agent at the end of them (to start workers, which a twin cannot) is left
 * off: it costs the cache only the reminder itself.
 */
export function twinSeed(messages: readonly any[], mainOnly: (text: string) => boolean): any[] {
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1];
    const content = message?.role === "user" ? message.content : undefined;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.find((part: any) => part?.type === "text")?.text : undefined;
    if (typeof text !== "string" || !mainOnly(text)) break;
    end--;
  }
  return messages.slice(0, end) as any[];
}

/** How many messages at the start of `messages` are the copied conversation, to be sent untouched. */
export function frozenPrefix(messages: readonly any[]): number {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    const content = message.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.find((part: any) => part?.type === "text")?.text : undefined;
    if (typeof text === "string" && text.startsWith(TWIN_MARKER)) return i;
  }
  return 0;
}
