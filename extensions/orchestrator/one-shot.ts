import { completeSimple } from "@earendil-works/pi-ai/compat";

/**
 * One completion from the session's current model, outside the conversation:
 * nothing is added to the session. Returns the reply's text; throws when the
 * call fails, and when no model or way to call it is at hand.
 */
export async function completeOnce(ctx: any, context: { systemPrompt?: string; messages: any[] }, options: { maxTokens: number; signal: AbortSignal }): Promise<string> {
  return responseText(await completeMessage(ctx, context, options));
}

async function completeMessage(ctx: any, context: { systemPrompt?: string; messages: any[]; tools?: any[] }, options: { maxTokens: number; signal: AbortSignal } & Record<string, unknown>): Promise<any> {
  const registry = ctx?.modelRegistry;
  const model = ctx?.model;
  if (!model) throw new Error("no model selected");
  // The host's own one-shot completion resolves auth and headers itself; the
  // provider call below is the path for hosts whose registry predates it.
  let result: any;
  if (typeof registry?.complete === "function") {
    result = await registry.complete(model, context, options);
  } else if (typeof registry?.getApiKeyAndHeaders === "function" && typeof completeSimple === "function") {
    const auth = await registry.getApiKeyAndHeaders(model);
    if (!auth?.ok) throw new Error(`no credentials for ${model.provider}/${model.id}`);
    result = await completeSimple(model, context as any, { ...options, apiKey: auth.apiKey, headers: auth.headers });
  } else {
    throw new Error("this pi cannot make a one-off model call");
  }
  if (result?.stopReason === "error" || result?.stopReason === "aborted") throw new Error(result.errorMessage || `the call ended: ${result.stopReason}`);
  return result;
}

export interface SessionLikeOptions {
  maxTokens: number;
  signal: AbortSignal;
  /** The session's thinking level: a request that changes it is not served from the session's prompt cache. */
  reasoning?: string;
  /** The session's thinking budgets, for the same reason as its level. */
  thinkingBudgets?: Record<string, number | undefined>;
  /** The session's id, which providers route and cache by. */
  sessionId?: string;
  onPayload?: (payload: unknown) => unknown;
}

/**
 * One complete answer from a request shaped like the session's own, so a
 * provider can serve the prefix it shares with the session from its prompt
 * cache. A host without a model runtime gets a plain completion instead.
 */
export async function completeAsSession(ctx: any, context: { systemPrompt?: string; messages: any[]; tools?: any[] }, options: SessionLikeOptions): Promise<string> {
  const runtime = ctx?.modelRegistry?.runtime;
  const model = ctx?.model;
  const request = {
    maxTokens: options.maxTokens,
    signal: options.signal,
    ...(options.reasoning && options.reasoning !== "off" ? { reasoning: options.reasoning } : {}),
    ...(options.thinkingBudgets ? { thinkingBudgets: options.thinkingBudgets } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.onPayload ? { onPayload: options.onPayload } : {}),
  };
  const result = model && typeof runtime?.completeSimple === "function"
    ? await runtime.completeSimple(model, context, request)
    : await completeMessage(ctx, context, request);
  if (result?.stopReason === "error" || result?.stopReason === "aborted") throw new Error(result.errorMessage || `the call ended: ${result.stopReason}`);
  // What is asked for here is kept as the record of what it answers, so an
  // answer cut off at its limit, or one that went for a tool instead, is no
  // answer at all.
  if (result?.stopReason === "length") throw new Error("the answer hit its output limit and is incomplete");
  if (Array.isArray(result?.content) && result.content.some((part: any) => part?.type === "toolCall")) throw new Error("the model called a tool instead of answering");
  return responseText(result);
}

export function responseText(message: any): string {
  const parts = Array.isArray(message?.content) ? message.content : [];
  return parts
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("")
    .trim();
}
