import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adjudicateCheckIn, adjudicateContinuation, buildAdjudicationContext, parseAdjudication, parseCheckInAdjudication, runningChildThreads } from "./continuation-adjudicator.js";

const completeSimpleMock = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", () => ({
  completeSimple: (...args: unknown[]) => completeSimpleMock(...args),
}));

function makePi(tools: Array<{ name: string; description: string; parameters: unknown }> = []): any {
  return {
    getAllTools: () => tools,
    getActiveTools: () => tools.map((tool) => tool.name),
  };
}

describe("continuation adjudication", () => {
  it("treats anything but a leading yes as no", () => {
    expect(parseAdjudication("YES")).toBe(true);
    expect(parseAdjudication("  yes.\n")).toBe(true);
    expect(parseAdjudication("**YES**")).toBe(true);
    expect(parseAdjudication("NO")).toBe(false);
    expect(parseAdjudication("")).toBe(false);
    // A hedged answer is not a mandate to restart work.
    expect(parseAdjudication("Probably yes")).toBe(false);
    expect(parseAdjudication("yesterday's run finished")).toBe(false);
  });

  // The replay only earns its prompt-cache hit if it reuses the prefix the turn
  // itself ran with, so system prompt, tools and history all have to come along.
  it("replays the turn's own prompt prefix with the question appended", () => {
    const pi = makePi([
      { name: "read", description: "read a file", parameters: { type: "object" } },
      { name: "retired", description: "not active", parameters: { type: "object" } },
    ]);
    pi.getActiveTools = () => ["read"];
    const contextMessages = [
      { role: "user", content: [{ type: "text", text: "do the thing" }], timestamp: 1 },
    ];
    const final = { role: "assistant", content: [{ type: "text", text: "Did part of it." }], timestamp: 2 };

    const context = buildAdjudicationContext(pi, { getSystemPrompt: () => "SYSTEM" }, contextMessages, final);

    expect(context.systemPrompt).toBe("SYSTEM");
    expect(context.tools).toEqual([{ name: "read", description: "read a file", parameters: { type: "object" } }]);
    expect(context.messages.slice(0, 2)).toEqual([contextMessages[0], final]);
    const question = context.messages[context.messages.length - 1];
    expect(question.role).toBe("user");
    expect(question.content[0].text).toContain("YES or NO");
    // An answer the user asked for is a stop even with work left over: they
    // have to react to it before the agent carries on.
    expect(question.content[0].text).toContain("asked you something and this turn answered it");
    // A parent that only waits for its child threads is done until they report.
    expect(question.content[0].text).toContain("child thread's report");
  });

  it("names the child threads still running when asking", async () => {
    const pi = makePi();
    const complete = vi.fn(async (_model: any, _context: any) => ({ content: [{ type: "text", text: "NO" }] }));
    const ctx = { model: { provider: "p", id: "m" }, modelRegistry: { complete }, getSystemPrompt: () => "SYSTEM" };
    await adjudicateContinuation(pi, ctx, [], null, ["thr_a (card 1)", "thr_b"]);
    expect(complete.mock.calls[0][1].messages.at(-1).content[0].text).toMatch(/still running.*thr_a \(card 1\); thr_b\.$/);
    await adjudicateContinuation(pi, ctx, [], null);
    expect(complete.mock.calls[1][1].messages.at(-1).content[0].text).not.toContain("still running");
  });

  // A question the agent chose to end on is overridden only on an unhedged
  // verdict: the cost of a wrong OPTIONAL is the agent acting unasked.
  it("overrides a closing question only on an unhedged optional", async () => {
    expect(parseCheckInAdjudication("OPTIONAL")).toBe(true);
    expect(parseCheckInAdjudication("**optional**")).toBe(true);
    expect(parseCheckInAdjudication("BLOCKING")).toBe(false);
    expect(parseCheckInAdjudication("probably optional")).toBe(false);
    expect(parseCheckInAdjudication("")).toBe(false);

    const pi = makePi();
    const complete = vi.fn(async (_model: any, _context: any) => ({ content: [{ type: "text", text: "OPTIONAL" }] }));
    const ctx = { model: { provider: "p", id: "m" }, modelRegistry: { complete }, getSystemPrompt: () => "SYSTEM" };
    await expect(adjudicateCheckIn(pi, ctx, [], { role: "assistant", content: [{ type: "text", text: "Reorder it?" }] })).resolves.toBe(true);
    expect(complete.mock.calls[0][1].messages.at(-1).content[0].text).toContain("BLOCKING or OPTIONAL");
  });

  it("answers no when the check cannot run or fails", async () => {
    const pi = makePi();
    await expect(adjudicateContinuation(pi, { model: { provider: "p", id: "m" } }, [], null)).resolves.toBe(false);
    await expect(adjudicateContinuation(pi, { modelRegistry: { complete: vi.fn() } }, [], null)).resolves.toBe(false);
    const failing = { model: { provider: "p", id: "m" }, modelRegistry: { complete: vi.fn(async () => { throw new Error("provider down"); }) } };
    await expect(adjudicateContinuation(pi, failing, [], null)).resolves.toBe(false);
  });

  it("reads the verdict off the completion", async () => {
    const pi = makePi();
    const ctx = (answer: string) => ({
      model: { provider: "p", id: "m" },
      getSystemPrompt: () => "SYSTEM",
      modelRegistry: { complete: vi.fn(async () => ({ content: [{ type: "text", text: answer }] })) },
    });
    await expect(adjudicateContinuation(pi, ctx("YES"), [], null)).resolves.toBe(true);
    await expect(adjudicateContinuation(pi, ctx("NO"), [], null)).resolves.toBe(false);
    // A tool call instead of a word is not an answer.
    const toolCall = {
      model: { provider: "p", id: "m" },
      modelRegistry: { complete: vi.fn(async () => ({ content: [{ type: "toolCall", name: "read", arguments: {} }] })) },
    };
    await expect(adjudicateContinuation(pi, toolCall, [], null)).resolves.toBe(false);
  });

  // Older hosts expose no one-shot completion on the registry, and silently
  // never continuing would be indistinguishable from a model that always says no.
  it("calls the provider directly when the host has no completion helper", async () => {
    const pi = makePi();
    completeSimpleMock.mockResolvedValueOnce({ content: [{ type: "text", text: "YES" }] });
    const ctx = {
      model: { provider: "p", id: "m" },
      getSystemPrompt: () => "SYSTEM",
      modelRegistry: { getApiKeyAndHeaders: vi.fn(async () => ({ ok: true, apiKey: "k", headers: { h: "v" } })) },
    };
    await expect(adjudicateContinuation(pi, ctx, [], null)).resolves.toBe(true);
    expect(completeSimpleMock).toHaveBeenCalledWith(ctx.model, expect.objectContaining({ systemPrompt: "SYSTEM" }), expect.objectContaining({ apiKey: "k", headers: { h: "v" } }));

    // Unresolvable auth answers no rather than sending an unauthenticated call.
    const unauthorized = { model: { provider: "p", id: "m" }, modelRegistry: { getApiKeyAndHeaders: vi.fn(async () => ({ ok: false, error: "no key" })) } };
    await expect(adjudicateContinuation(pi, unauthorized, [], null)).resolves.toBe(false);
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
  });

  describe("runningChildThreads", () => {
    let dir: string;
    const fakeBb = (script: string) => {
      dir = mkdtempSync(join(tmpdir(), "pp-bb-cli-"));
      const cli = join(dir, "bb");
      writeFileSync(cli, `#!/bin/sh\n${script}\n`);
      chmodSync(cli, 0o755);
      return cli;
    };
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("lists the running children of this thread, and nothing outside bb", async () => {
      const cli = fakeBb(`[ "$4" = thr_parent ] && [ "$5" = --include-hidden ] || exit 1; echo '[{"id":"thr_a","status":"active","title":"card 1","parentNotifications":"auto"},{"id":"thr_b","status":"idle","title":"done"},{"id":"thr_c","status":"starting","title":null},{"id":"thr_d","status":"pending","title":"queued"},{"id":"thr_e","status":"active","title":"quiet","parentNotifications":"stuck"},{"id":"thr_f","status":"active","title":"muted","parentNotifications":"off"}]'`);
      await expect(runningChildThreads({ BB_THREAD_ID: "thr_parent", BB_CLI: cli })).resolves.toEqual(["thr_a (card 1)", "thr_c", "thr_d (queued)"]);
      await expect(runningChildThreads({ BB_CLI: cli })).resolves.toEqual([]);
    });

    it("answers none when the CLI fails or prints something else", async () => {
      await expect(runningChildThreads({ BB_THREAD_ID: "thr_parent", BB_CLI: fakeBb("exit 3") })).resolves.toEqual([]);
      rmSync(dir, { recursive: true, force: true });
      await expect(runningChildThreads({ BB_THREAD_ID: "thr_parent", BB_CLI: fakeBb(`echo '{"ok":false}'`) })).resolves.toEqual([]);
    });
  });
});
