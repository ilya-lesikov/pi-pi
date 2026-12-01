import { describe, expect, it } from "vitest";
import { WorkerManager } from "./manager.js";
import { registerSchedulerReminder } from "./scheduler.js";
import { createTask, emptySnapshot, updateTask } from "../tasks/state.js";
import type { WorkerSession } from "./types.js";

function setup() {
  const handlers = new Map<string, Array<(event: any) => any>>();
  const pi = { on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]) };
  const manager = new WorkerManager({
    createSession: async () => ({
      run: () => new Promise<void>(() => {}),
      steer() {},
      interruptTool: () => false,
      abort() {},
      dispose() {},
      setModel: async () => true,
      lastAssistantText: () => "",
      lastError: () => undefined,
      contextPercent: () => undefined,
      transcript: () => [],
    } satisfies WorkerSession),
    maxConcurrent: () => 3,
    stallWarnMs: () => 0,
  });
  const snapshot = emptySnapshot();
  registerSchedulerReminder(pi as any, () => manager, { current: () => snapshot, subscribe: () => () => {} });
  const conversation = [{ role: "user", content: "go" }];
  const reminder = async () => {
    let out: any;
    for (const handler of handlers.get("context") ?? []) out = await handler({ messages: conversation });
    if (!out) return undefined;
    expect(out.messages.slice(0, -1)).toEqual(conversation);
    return out.messages.at(-1).content[0].text as string;
  };
  const spawn = (description: string) => manager.spawn({ type: "task", description, prompt: "p", model: "p/m", thinking: "high", notify: "wake" });
  return { manager, snapshot, reminder, spawn, conversation };
}

describe("scheduler reminder", () => {
  it("names free slots, running workers and unstarted items at the end of the request, once per state", async () => {
    const { snapshot, reminder, spawn, conversation } = setup();
    createTask(snapshot, { subject: "write parser", description: "" });
    createTask(snapshot, { subject: "write docs", description: "" });
    createTask(snapshot, { subject: "ship", description: "" });
    updateTask(snapshot, "3", { status: "in_progress" }, 0);
    expect(await reminder()).toBeUndefined();
    spawn("parser work");
    expect(await reminder()).toBe("[PI-PI] Scheduler: 2/3 worker slots free; running: task-1 (parser work). Unstarted checklist items: #1 write parser, #2 write docs. Start those that are independent of running work and touch different files, or say what blocks them.");
    expect(conversation).toHaveLength(1);
    expect(await reminder()).toBeUndefined();
    updateTask(snapshot, "1", { status: "in_progress" }, 0);
    expect(await reminder()).toContain("Unstarted checklist items: #2 write docs.");
    updateTask(snapshot, "2", { status: "completed" }, 0);
    expect(await reminder()).toBeUndefined();
  });

  it("shows a state again after it stopped applying, and when an unstarted item is renamed", async () => {
    const { snapshot, reminder, spawn } = setup();
    createTask(snapshot, { subject: "a", description: "" });
    spawn("one");
    expect(await reminder()).toContain("#1 a.");
    updateTask(snapshot, "1", { status: "in_progress" }, 0);
    expect(await reminder()).toBeUndefined();
    updateTask(snapshot, "1", { status: "pending" }, 0);
    expect(await reminder()).toContain("#1 a.");
    updateTask(snapshot, "1", { subject: "b" }, 0);
    expect(await reminder()).toContain("#1 b.");
  });

  it("stays quiet while every slot is taken", async () => {
    const { manager, snapshot, reminder, spawn } = setup();
    createTask(snapshot, { subject: "a", description: "" });
    spawn("one");
    spawn("two");
    spawn("three");
    expect(manager.slots().running + manager.slots().queued).toBe(3);
    expect(await reminder()).toBeUndefined();
  });
});
