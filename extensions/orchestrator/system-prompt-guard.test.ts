import { describe, expect, it } from "vitest";
import { SystemPromptGuard } from "./system-prompt-guard.js";

const payload = (system: string) => ({ system: [{ type: "text", text: "You are Claude Code." }, { type: "text", text: system }], messages: [{ role: "user", content: "hi" }] });

describe("SystemPromptGuard", () => {
  it("swaps pi's prompt for pi-pi's in a run that started without before_agent_start", () => {
    const guard = new SystemPromptGuard();
    guard.prompted("BASE", "PI-PI");
    guard.runStarted();
    expect(guard.rewrite(payload("PI-PI"), "PI-PI")).toBeUndefined();
    guard.runEnded();
    guard.runStarted();
    expect(guard.rewrite(payload("BASE"), "PI-PI")).toEqual(payload("PI-PI"));
    // pi rebuilt its base for a new tool set since.
    expect(guard.rewrite(payload("BASE 2"), "BASE 2")).toEqual(payload("PI-PI"));
    expect(guard.rewrite(payload("something else"), "BASE 2")).toBeUndefined();
  });

  it("leaves a prompted run alone, and does not reuse a one-off prompt for later runs", () => {
    const guard = new SystemPromptGuard();
    guard.prompted("BASE", "PI-PI");
    guard.prompted("BASE");
    guard.runStarted();
    expect(guard.rewrite(payload("Superseded."), "Superseded.")).toBeUndefined();
    guard.runEnded();
    guard.runStarted();
    expect(guard.rewrite(payload("BASE"), "Superseded.")).toEqual(payload("PI-PI"));
  });

  it("also swaps a base pi rebuilt during the last run, which keeps its opening", () => {
    const base = `You are pi. ${"x".repeat(300)}`;
    const guard = new SystemPromptGuard();
    guard.prompted(base, "PI-PI");
    guard.runStarted();
    guard.runEnded();
    guard.runStarted();
    const rebuilt = payload(`${base}\nNew tool section.`);
    expect(guard.rewrite(rebuilt, "PI-PI")).toEqual(payload("PI-PI"));
    // Untouched parts are not copied.
    expect((guard.rewrite(rebuilt, "PI-PI") as any).messages).toBe(rebuilt.messages);
  });

  it("does nothing before pi-pi has built a prompt", () => {
    const guard = new SystemPromptGuard();
    guard.runStarted();
    expect(guard.rewrite(payload("BASE"), "BASE")).toBeUndefined();
  });
});
