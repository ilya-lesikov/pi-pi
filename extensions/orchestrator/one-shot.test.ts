import { describe, it, expect, vi } from "vitest";
import { completeAsSession } from "./one-shot.js";

const ctxWith = (result: any) => {
  const completeSimple = vi.fn(async () => result);
  return { ctx: { model: { provider: "p", id: "m" }, modelRegistry: { runtime: { completeSimple } } }, completeSimple };
};
const options = { maxTokens: 100, signal: new AbortController().signal };

describe("completeAsSession", () => {
  it("sends the session's thinking level, id and payload hook", async () => {
    const onPayload = (payload: unknown) => payload;
    const { ctx, completeSimple } = ctxWith({ stopReason: "stop", content: [{ type: "text", text: " done " }] });
    expect(await completeAsSession(ctx, { messages: [] }, { ...options, reasoning: "high", sessionId: "s1", onPayload })).toBe("done");
    expect(completeSimple).toHaveBeenCalledWith(ctx.model, { messages: [] }, expect.objectContaining({ reasoning: "high", sessionId: "s1", onPayload }));
  });

  it("refuses an answer cut off at its limit or one that called a tool", async () => {
    await expect(completeAsSession(ctxWith({ stopReason: "length", content: [{ type: "text", text: "half" }] }).ctx, { messages: [] }, options)).rejects.toThrow(/output limit/);
    await expect(completeAsSession(ctxWith({ stopReason: "toolUse", content: [{ type: "text", text: "let me look" }, { type: "toolCall", id: "c", name: "read", arguments: {} }] }).ctx, { messages: [] }, options)).rejects.toThrow(/called a tool/);
  });
});
