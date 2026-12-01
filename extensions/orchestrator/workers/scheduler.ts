import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskFeed } from "../tasks/index.js";
import type { WorkerManager } from "./manager.js";

/**
 * Tells the main agent when worker slots sit free while checklist items have
 * not been started. Transient: appended to the end of one request so the
 * cached prefix stays intact, never stored in the session, and shown again
 * only once the free slots or the unstarted items change.
 */
export const SCHEDULER_PREFIX = "[PI-PI] Scheduler:";

export function registerSchedulerReminder(pi: ExtensionAPI, workers: () => WorkerManager | null, tasks: TaskFeed): void {
  let lastShown: string | undefined;
  pi.on("session_start", async () => { lastShown = undefined; });
  pi.on("context", async (event: any) => {
    if (!Array.isArray(event?.messages)) return undefined;
    const manager = workers();
    if (!manager?.hasSpawned()) return undefined;
    const slots = manager.slots();
    const free = slots.max - slots.running - slots.queued;
    const pending = tasks.current().tasks.filter((task) => task.status === "pending");
    if (free <= 0 || !pending.length) {
      lastShown = undefined;
      return undefined;
    }
    const state = JSON.stringify([free, pending.map((task) => [task.id, task.subject])]);
    if (state === lastShown) return undefined;
    lastShown = state;
    const running = manager.list().filter((record) => record.status === "running").map((record) => `${record.id} (${record.spec.description})`);
    const text = `${SCHEDULER_PREFIX} ${free}/${slots.max} worker slots free; running: ${running.join(", ") || "none"}. Unstarted checklist items: ${pending.map((task) => `#${task.id} ${task.subject}`).join(", ")}. Start those that are independent of running work and touch different files, or say what blocks them.`;
    return { messages: [...event.messages, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] };
  });
}
