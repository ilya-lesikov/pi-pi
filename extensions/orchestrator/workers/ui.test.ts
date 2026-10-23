import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_MESSAGE_TYPE, type WorkerMessageDetails } from "./delivery.js";
import { WorkerManager } from "./manager.js";
import type { WorkerSession, WorkerSessionHooks, WorkerSpawnSpec } from "./types.js";
import { PendingQuestions } from "../ask/deferred.js";
import { EXPLAINED } from "../test-helpers.js";
import { openWorkerPicker, openWorkerViewer, registerWorkerUi, WorkerPicker, WorkerViewer, WorkerWidget } from "./ui.js";

// Colors wrap text in escape codes, so a width check proves truncation counts visible cells only.
const theme = { fg: (_color: string, text: string) => `\x1b[33m${text}\x1b[0m`, bold: (text: string) => `\x1b[1m${text}\x1b[22m` };
const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();

const KEY = { escape: "\x1b", enter: "\r", up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~", home: "\x1b[H", end: "\x1b[F" };

function setup() {
  const sessions: Array<{ hooks: WorkerSessionHooks; finish(text?: string): void; transcript: unknown[]; interrupted: number }> = [];
  const manager = new WorkerManager({
    createSession: async (_spec, hooks) => {
      let resolve: () => void = () => {};
      let text = "";
      const entry = { hooks, transcript: [] as unknown[], interrupted: 0, finish(next = "done") { text = next; resolve(); } };
      sessions.push(entry);
      const session: WorkerSession = {
        run: () => new Promise<void>((done) => { resolve = done; }),
        steer() {},
        interruptTool: () => { entry.interrupted++; return entry.interrupted === 1; },
        abort() { resolve(); },
        dispose() {},
        setModel: async () => true,
        lastAssistantText: () => text,
        lastError: () => undefined,
        contextPercent: () => undefined,
        transcript: () => entry.transcript,
      };
      return session;
    },
    maxConcurrent: () => 2,
    stallWarnMs: () => 1000,
    stopGraceMs: 60_000,
  });
  return { manager, sessions };
}

function spec(overrides: Partial<WorkerSpawnSpec> = {}): WorkerSpawnSpec {
  return { type: "explore", description: "look around the auth module", prompt: "find it", model: "p/m", thinking: "high", notify: "wake", ...overrides };
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function expectFits(lines: string[], width: number) {
  for (const line of lines) expect(visibleWidth(line), JSON.stringify(plain(line))).toBeLessThanOrEqual(width);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("worker update renderer", () => {
  function renderer() {
    let render: any;
    const handlers = new Map<string, () => Promise<void>>();
    const orchestrator: any = {
      workers: null,
      questions: new PendingQuestions({ send: () => {}, prompt: () => {} }),
      pi: { registerMessageRenderer: (type: string, fn: any) => { expect(type).toBe(WORKER_MESSAGE_TYPE); render = fn; }, on: (name: string, fn: any) => handlers.set(name, fn) },
    };
    registerWorkerUi(orchestrator);
    return { render: (details: WorkerMessageDetails | undefined, expanded = false) => render({ details }, { expanded }, theme), orchestrator, handlers };
  }

  const item = (overrides: Partial<WorkerMessageDetails["items"][number]> = {}): WorkerMessageDetails["items"][number] => ({
    kind: "settled", id: "explore-1", type: "explore", description: "find x", status: "completed", summary: "found x\nat a.ts:1", toolUses: 3, durationMs: 65_000, ...overrides,
  });

  it("renders nothing for a message without items", () => {
    const { render } = renderer();
    expect(render(undefined)).toBeUndefined();
    expect(render({ items: [] })).toBeUndefined();
  });

  it("shows a completed worker's stats and the first line of its summary, the whole summary when expanded", () => {
    const { render } = renderer();
    const collapsed = render({ items: [item()] }).render(200).map(plain);
    expect(collapsed[0]).toContain("✓ explore find x 1m5s · 3 tools");
    expect(collapsed[1]).toContain("⎿  found x");
    expect(collapsed.join("\n")).not.toContain("at a.ts:1");
    const expanded = render({ items: [item()] }, true).render(200).map(plain).join("\n");
    expect(expanded).toContain("at a.ts:1");
  });

  it("shows a failed worker's status and error, and a reviewer's findings", () => {
    const { render } = renderer();
    const failed = render({ items: [item({ status: "failed", error: "429 rate limited", summary: "" })] }).render(200).map(plain);
    expect(failed[0]).toContain("✗ explore find x failed · 1m5s · 3 tools");
    expect(failed[1]).toContain("⎿  429 rate limited");
    const review = render({ items: [item({ findings: 4, seriousFindings: 2, summary: "" }), item({ findings: 1, summary: "" })] }).render(200).map(plain);
    expect(review[0]).toContain("4 findings (2 critical/major)");
    expect(review[1]).toMatch(/1 findings$/);
  });

  it("shows a question and a stall notice", () => {
    const { render } = renderer();
    const lines = render({ items: [item({ kind: "question", question: "which db?" }), item({ kind: "stall", silentMs: 180_000 })] }).render(200).map(plain);
    expect(lines[0]).toBe("? explore find x asks: which db?");
    expect(lines[1]).toBe("… explore find x silent 3m");
  });

  it("wraps every item within the given width", () => {
    const { render } = renderer();
    const details = { items: [item({ summary: "x".repeat(300) }), item({ kind: "question", question: "why ".repeat(40) }), item({ status: "killed", error: "e".repeat(200) })] };
    for (const width of [20, 40, 80]) expectFits(render(details, true).render(width), width);
  });

  function screens() {
    const shortcuts = new Map<string, any>();
    const handlers = new Map<string, any[]>();
    const on = (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    const orchestrator: any = { pi: { registerMessageRenderer: vi.fn(), on, registerShortcut: (key: string, options: any) => shortcuts.set(key, options) }, workers: setup().manager, questions: new PendingQuestions({ send: () => {}, prompt: () => {} }) };
    registerWorkerUi(orchestrator);
    let panel: { render(width: number): string[] } | null = null;
    let focus: unknown = "editor";
    const tui = { terminal: { rows: 30 }, requestRender: vi.fn(), getFocusedComponent: () => focus };
    const listeners = new Set<(data: string) => { consume?: boolean } | undefined>();
    const onTerminalInput = (listener: any) => { listeners.add(listener); return () => listeners.delete(listener); };
    orchestrator.workerWidget.attach({ ui: { setWidget: (_key: string, factory: any) => { panel = factory ? factory(tui, theme) : null; }, setStatus: vi.fn() } });
    orchestrator.workers.spawn(spec());
    const shown: Array<{ name: string; hidden: boolean; done: () => void; component: any }> = [];
    // Like pi: done() pops the TOPMOST overlay and settles the caller's promise;
    // a screen that closed something other than itself fails the test.
    const custom = vi.fn((factory: any, options: any) => new Promise<void>((resolve) => {
      const entry: any = { hidden: false };
      entry.component = factory({ terminal: { rows: 30 }, requestRender: vi.fn() }, theme, undefined, () => {
        const top = shown.pop();
        expect(top).toBe(entry);
        resolve();
      });
      entry.name = entry.component.constructor.name;
      entry.done = () => entry.component.handleInput(KEY.escape);
      shown.push(entry);
      options?.onHandle?.({ setHidden: (hidden: boolean) => { entry.hidden = hidden; } });
    }));
    const emit = (event: string, payload: any = {}) => handlers.get(event)?.forEach((h) => h(payload));
    // Like pi-tui: listeners see every key first; one not consumed goes on to the focused component.
    const press = (data: string) => [...listeners].some((listener) => listener(data)?.consume);
    const ctx = { ui: { custom, onTerminalInput } };
    const lines = () => panel?.render(120).map(plain) ?? [];
    // The agent's own question, open until the returned function answers it.
    const askAgentQuestion = () => {
      let answer!: () => void;
      orchestrator.questions.register({ tool: "ask_user", title: "Pick", form: "ask", present: () => new Promise((resolve) => { answer = () => resolve({ text: "A", details: {}, wake: true }); }) });
      const ended = orchestrator.questions.turnEnded({}, EXPLAINED);
      return async () => {
        answer();
        await ended;
      };
    };
    return { orchestrator, shortcuts, custom, shown, emit, press, ctx, lines, listeners, askAgentQuestion, setFocus: (next: unknown) => { focus = next; } };
  }

  it("makes the panel selectable in place, leaving the editor and footer where they are", async () => {
    const { shortcuts, custom, press, ctx, lines, listeners } = screens();
    await shortcuts.get("alt+w").handler(ctx);
    // Not an overlay: one is pinned to screen rows, over the editor, and smears as output scrolls.
    expect(custom).not.toHaveBeenCalled();
    expect(lines()[1]).toMatch(/^▌ ⠋ explore: /);
    expect(lines().at(-1)).toMatch(/esc back$/);
    expect(press("k")).toBe(true);
    expect(lines().at(-2)).toBe("  Press k again to kill explore.");
    expect(press(KEY.escape)).toBe(true);
    expect(lines()[0]).toMatch(/alt\+w$/);
    expect(listeners.size).toBe(0);
    expect(press("k")).toBe(false);
  });

  it("lets a dialog opened meanwhile have the keys, and takes them back once it closes", async () => {
    const { shortcuts, press, ctx, lines, emit, setFocus, askAgentQuestion } = screens();
    await shortcuts.get("alt+w").handler(ctx);
    let answer: () => Promise<void> = async () => {};
    for (const [open, close] of [
      [() => emit("ui_prompt_start", { kind: "select" }), () => emit("ui_prompt_end", { kind: "select" })],
      [async () => { answer = askAgentQuestion(); await flush(); }, () => answer()],
      // A dialog pi reports nothing for still moves the focus off the editor.
      [() => setFocus("dialog"), () => setFocus("editor")],
    ]) {
      await open();
      expect(press("j")).toBe(false);
      expect(lines()[0]).toMatch(/alt\+w$/);
      await close();
      expect(press(KEY.down)).toBe(true);
      expect(lines()[1]).toMatch(/^▌ /);
    }
  });

  it("keeps a finished worker selectable, and a message to it open, past the time it would leave the panel", async () => {
    const { orchestrator, shortcuts, press, ctx, lines, listeners } = screens();
    await shortcuts.get("alt+w").handler(ctx);
    press("m");
    const record = orchestrator.workers.list()[0]!;
    orchestrator.workers.kill(record.id, "stopped");
    await flush();
    vi.advanceTimersByTime(60_000);
    expect(press("x")).toBe(true);
    expect(lines().at(-2)).toMatch(/^Message explore: > x/);
    press(KEY.escape);
    press(KEY.escape);
    expect(listeners.size).toBe(0);
    expect(lines()).toEqual([]);
  });

  it("passes terminal replies through, and ignores key releases so the release of alt+w does not close it again", async () => {
    const { shortcuts, press, ctx, lines } = screens();
    await shortcuts.get("alt+w").handler(ctx);
    expect(press("\x1b[119;3:3u")).toBe(true);
    expect(lines()[1]).toMatch(/^▌ /);
    expect(press("\x1b[6;20;10t")).toBe(false);
  });

  it("steps the viewer opened from the selection aside while a question is open, and brings it back", async () => {
    const { shortcuts, shown, emit, press, ctx, lines } = screens();
    await shortcuts.get("alt+w").handler(ctx);
    press(KEY.enter);
    await flush();
    expect(shown.map((entry) => entry.name)).toEqual(["WorkerViewer"]);
    emit("ui_prompt_start", { kind: "select" });
    // Hidden, never closed: closing would remove whatever overlay is on top, maybe the question.
    expect(shown[0]!.hidden).toBe(true);
    emit("ui_prompt_end", { kind: "select" });
    expect(shown[0]!.hidden).toBe(false);
    shown[0]!.done();
    await flush();
    expect(shown).toEqual([]);
    // Back to the editor, with the panel as it was.
    expect(press("k")).toBe(false);
    expect(lines()[0]).toMatch(/alt\+w$/);
  });

  it("hides the /pp viewer for the agent's question even when pi reports no dialog for it", async () => {
    const { orchestrator, custom, shown, askAgentQuestion } = screens();
    const viewing = openWorkerViewer(orchestrator, { ui: { custom } }, orchestrator.workers.list()[0]!.id);
    await flush();
    const answer = askAgentQuestion();
    await flush();
    expect(shown[0]!.hidden).toBe(true);
    await answer();
    expect(shown[0]!.hidden).toBe(false);
    shown[0]!.done();
    await viewing;
  });

  it("does not hide the /pp viewer for the dialog pi reports it as", async () => {
    const { orchestrator, custom, shown, emit } = screens();
    const viewing = openWorkerViewer(orchestrator, { ui: { custom } }, orchestrator.workers.list()[0]!.id);
    await flush();
    emit("ui_prompt_start", { kind: "custom" });
    expect(shown[0]!.hidden).toBe(false);
    shown[0]!.done();
    emit("ui_prompt_end", { kind: "custom" });
    await viewing;
  });

  it("settles whichever order pi delivers a dialog's end and the next one's start", async () => {
    const { shortcuts, emit, press, ctx } = screens();
    await shortcuts.get("alt+w").handler(ctx);
    // A menu closes and a question opens; the two reports arrive swapped.
    emit("ui_prompt_start", { kind: "custom" });
    emit("ui_prompt_start", { kind: "select" });
    emit("ui_prompt_end", { kind: "custom" });
    expect(press(KEY.down)).toBe(false);
    emit("ui_prompt_end", { kind: "select" });
    expect(press(KEY.down)).toBe(true);
    // An end with no start seen (a dialog from before) does not leave it stuck later.
    emit("ui_prompt_end", { kind: "select" });
    emit("ui_prompt_start", { kind: "select" });
    emit("session_start");
    expect(press(KEY.down)).toBe(true);
  });

  it("binds alt+w to the worker selection, in the terminal only", async () => {
    const { shortcuts, ctx, listeners } = screens();
    await shortcuts.get("alt+w").handler({ ...ctx, mode: "rpc" });
    expect(listeners.size).toBe(0);
    await shortcuts.get("alt+w").handler(ctx);
    expect(listeners.size).toBe(1);
  });

  it("detaches the panel when the session shuts down", async () => {
    const { orchestrator, handlers } = renderer();
    expect(orchestrator.workerWidget).toBeInstanceOf(WorkerWidget);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn() };
    orchestrator.workerWidget.attach({ ui });
    await handlers.get("session_shutdown")!();
    expect(ui.setStatus).toHaveBeenLastCalledWith("workers", undefined);
  });
});

describe("WorkerWidget", () => {
  function mount(rows: number | undefined = 40) {
    const { manager, sessions } = setup();
    const orchestrator: any = { workers: manager };
    const widget = new WorkerWidget(orchestrator);
    let component: { render(width: number): string[] } | null = null;
    const tui = { terminal: { rows }, requestRender: vi.fn() };
    const ui = {
      setWidget: vi.fn((_key: string, factory: any) => { component = factory ? factory(tui, theme) : null; }),
      setStatus: vi.fn(),
    };
    widget.attach({ ui });
    return { manager, sessions, widget, ui, tui, orchestrator, render: (width: number) => component!.render(width), mounted: () => component !== null };
  }

  it("stays hidden with no workers and in a session without a UI", () => {
    const { ui, mounted } = mount();
    expect(mounted()).toBe(false);
    expect(ui.setStatus).toHaveBeenLastCalledWith("workers", undefined);
    const { manager } = setup();
    const headless = new WorkerWidget({ workers: manager } as any);
    const hidden = { setWidget: vi.fn(), setStatus: vi.fn() };
    headless.attach({ hasUI: false, ui: hidden });
    manager.spawn(spec());
    expect(hidden.setWidget).not.toHaveBeenCalled();
  });

  it("counts workers by state in the header, and lists the one asking first with its question", async () => {
    const { manager, sessions, ui, render } = mount();
    manager.spawn(spec());
    manager.spawn(spec({ type: "task", description: "fix it" }));
    manager.spawn(spec({ type: "librarian", description: "read docs" }));
    await flush();
    void sessions[1]!.hooks.askParent("which branch?\n  main or dev", undefined);
    expect(ui.setStatus).toHaveBeenLastCalledWith("workers", "3 workers • 1 waiting on you");
    const lines = render(120).map(plain);
    expect(lines[0]).toBe("Workers • 1 asking • 1 running • 1 pending   alt+w");
    expect(lines[1]).toBe("  ? task: fix it • 0s");
    expect(lines[2]).toBe("    ⎿ asks: which branch? main or dev");
    expect(lines[3]).toMatch(/^  ⠋ explore: look around the auth module • 0s$/);
    expect(lines[4]).toBe("    ⎿ starting: sending the prompt");
    expect(lines[5]).toBe("  ○ librarian: read docs • queued");
  });

  it("shows tokens after the time, and what a running worker is doing", async () => {
    const { manager, sessions, render } = mount();
    manager.spawn(spec());
    await flush();
    const hooks = sessions[0]!.hooks;
    hooks.onEvent();
    hooks.onUsage({ input: 100_000, output: 23_000 });
    hooks.onStep("running rg -n 'extension_ui' plugins");
    vi.advanceTimersByTime(130_000);
    hooks.onOutput("…");
    manager.list()[0]!.stallWarned = false;
    const lines = render(200).map(plain);
    expect(lines[1]).toBe("  ⠋ explore: look around the auth module • 2m10s • 123k");
    expect(lines[2]).toBe("    ⎿ running rg -n 'extension_ui' plugins");
    hooks.reportProgress("read 3 of 5 files");
    expect(plain(render(200)[2]!)).toBe("    ⎿ read 3 of 5 files");
    const record = manager.list()[0]!;
    record.progress = undefined;
    record.step = undefined;
    record.lastText = "first\n\n  the   last line \n";
    expect(plain(render(200)[2]!)).toBe("    ⎿ the last line");
  });

  it("marks a silent worker red with how long and where, and advances the spinner while any is active", async () => {
    const { manager, sessions, render, tui } = mount();
    manager.spawn(spec());
    await flush();
    sessions[0]!.hooks.onEvent();
    vi.advanceTimersByTime(200);
    expect(plain(render(200)[1]!)).toMatch(/^  ⠙ /);
    expect(tui.requestRender).toHaveBeenCalled();
    sessions[0]!.hooks.onStep("running web_search");
    vi.setSystemTime(Date.now() + 120_000);
    manager.tick();
    const lines = render(200).map(plain);
    expect(lines[0]).toBe("Workers • 1 silent   alt+w");
    expect(lines[1]).toMatch(/^  ! explore: /);
    expect(lines[2]).toBe("    ⎿ silent 2m in web_search");
  });

  it("shows a finished worker briefly and a failed one until it is opened", async () => {
    const { manager, sessions, render, widget, mounted } = mount();
    manager.spawn(spec());
    manager.spawn(spec({ type: "task", description: "fix it" }));
    await flush();
    sessions[0]!.finish();
    manager.kill(manager.list()[1]!.id, "failed", "provider error 529");
    await flush();
    const lines = render(200).map(plain);
    expect(lines[0]).toBe("Workers • 1 failed • 1 done   alt+w");
    expect(lines[1]).toMatch(/^  ✗ task: fix it • \d+s • failed: provider error 529$/);
    expect(lines[2]).toMatch(/^  ✓ explore: look around the auth module • \d+s$/);
    vi.setSystemTime(Date.now() + 11_000);
    expect(render(200).map(plain)).toEqual(["Workers • 1 failed   alt+w", expect.stringMatching(/^  ✗ task: fix it/)]);
    widget.markSeen(manager.list()[1]!.id);
    expect(mounted()).toBe(false);
  });

  it("shows at most three workers, alerts first, and sums up the rest in one row", async () => {
    const { manager, sessions, render } = mount();
    for (let i = 0; i < 2; i++) manager.spawn(spec({ description: `worker ${i}` }));
    for (let i = 2; i < 5; i++) manager.spawn(spec({ description: `worker ${i}` }));
    await flush();
    void sessions[1]!.hooks.askParent("ok?", undefined);
    const lines = render(200).map(plain);
    expect(lines).toHaveLength(1 + 3 * 2 - 1 + 1);
    expect(lines[0]).toBe("Workers • 1 asking • 1 running • 3 pending   alt+w");
    expect(lines[1]).toBe("  ? explore: worker 1 • 0s");
    expect(lines.at(-1)).toBe("  … 2 more pending");
  });

  it("keeps a failure on the panel when the worker was only opened before it failed", async () => {
    const { manager, render, widget, mounted } = mount();
    const record = manager.spawn(spec());
    await flush();
    widget.markSeen(record.id);
    manager.kill(record.id, "failed", "boom");
    await flush();
    vi.setSystemTime(Date.now() + 11_000);
    expect(plain(render(200)[1]!)).toMatch(/^  ✗ explore: .* failed: boom$/);
    widget.markSeen(record.id);
    expect(mounted()).toBe(false);
  });

  it("shows a stopped worker as stopped, not done", async () => {
    const { manager, sessions, render } = mount();
    const record = manager.spawn(spec());
    await flush();
    manager.stop(record.id);
    sessions[0]!.finish();
    await flush();
    const lines = render(200).map(plain);
    expect(lines[0]).toBe("Workers • 1 stopped   alt+w");
    expect(lines[1]).toMatch(/^  ■ explore: /);
  });

  it("takes a finished worker off on time even when nothing else is running", async () => {
    const { manager, sessions, ui } = mount();
    manager.spawn(spec());
    await flush();
    sessions[0]!.finish();
    await flush();
    vi.advanceTimersByTime(10_100);
    expect(ui.setWidget).toHaveBeenLastCalledWith("workers", undefined);
  });

  it("re-adds itself so it stacks below a panel added after it", async () => {
    const { manager, ui, widget } = mount();
    manager.spawn(spec());
    ui.setWidget.mockClear();
    widget.restack();
    expect(ui.setWidget.mock.calls.map((call: any[]) => [call[0], typeof call[1]])).toEqual([["workers", "undefined"], ["workers", "function"]]);
  });

  it("removes the panel once nothing is visible", async () => {
    const { manager, sessions, ui, widget } = mount();
    manager.spawn(spec());
    await flush();
    sessions[0]!.finish();
    await flush();
    vi.setSystemTime(Date.now() + 11_000);
    widget.update();
    expect(ui.setWidget).toHaveBeenLastCalledWith("workers", undefined);
  });

  it("unregisters itself from its own refresh once the last worker ages out", async () => {
    const { manager, ui } = mount();
    manager.spawn(spec());
    await flush();
    // Settled out of band, so the widget hears nothing and only its ticker notices.
    manager.list()[0]!.status = "completed";
    manager.list()[0]!.settledAt = Date.now() - 31_000;
    vi.advanceTimersByTime(200);
    expect(ui.setWidget).toHaveBeenLastCalledWith("workers", undefined);
  });

  it("never exceeds its share of the terminal or the given width", async () => {
    const { manager, sessions, render } = mount(20);
    for (let i = 0; i < 6; i++) manager.spawn(spec({ description: `worker number ${i} with a long description` }));
    await flush();
    for (const session of sessions) void session.hooks.askParent("a very long question ".repeat(10), undefined);
    for (const width of [6, 10, 30, 80]) {
      const lines = render(width);
      expect(lines.length).toBeLessThanOrEqual(6);
      expectFits(lines, width);
      if (width >= 14) expect(plain(lines.at(-1)!)).toMatch(/… \d+ more/);
    }
  });

  it("caps at twelve rows when the terminal height is unknown", async () => {
    const { manager, render } = mount(undefined);
    for (let i = 0; i < 20; i++) manager.spawn(spec());
    expect(render(80).length).toBeLessThanOrEqual(12);
  });

  it("parks while suspended and comes back on resume", async () => {
    const { manager, ui, widget, mounted } = mount();
    manager.spawn(spec());
    expect(mounted()).toBe(true);
    widget.suspend();
    expect(mounted()).toBe(false);
    manager.spawn(spec());
    expect(mounted()).toBe(false);
    widget.resume();
    expect(mounted()).toBe(true);
    expect(ui.setWidget).toHaveBeenLastCalledWith("workers", expect.any(Function), { placement: "aboveEditor" });
  });

  it("follows the session's new manager and stops listening to the old one", async () => {
    const { manager, orchestrator, widget, ui } = mount();
    const next = setup().manager;
    orchestrator.workers = next;
    widget.follow();
    widget.follow();
    ui.setStatus.mockClear();
    manager.spawn(spec());
    expect(ui.setStatus).not.toHaveBeenCalled();
    next.spawn(spec());
    expect(ui.setStatus).toHaveBeenLastCalledWith("workers", "1 worker");
  });
});

describe("WorkerViewer", () => {
  function open(rows = 30) {
    const { manager, sessions } = setup();
    const tui: any = { terminal: { rows }, requestRender: vi.fn() };
    const done = vi.fn();
    const record = manager.spawn(spec());
    const viewer = new WorkerViewer(tui, theme, manager, record.id, done);
    const text = (width = 100) => viewer.render(width).map(plain);
    const type = (value: string) => { for (const ch of value) viewer.handleInput(ch); };
    return { manager, sessions, record, viewer, done, tui, text, type };
  }

  it("frames the transcript inside the given width", async () => {
    const { sessions, viewer } = open();
    await flush();
    sessions[0]!.transcript.push(
      { role: "user", content: "find the bug ".repeat(30) },
      { role: "assistant", content: [{ type: "text", text: "looking ".repeat(30) }, { type: "toolCall", name: "bash", arguments: { command: "grep -rn ".repeat(30) } }] },
      { role: "toolResult", content: [{ type: "text", text: "r".repeat(700) }] },
    );
    for (const width of [10, 24, 60, 120]) {
      const lines = viewer.render(width);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(visibleWidth(line)).toBe(width);
    }
    expect(viewer.render(9)).toEqual([]);
  });

  it("shows the task, the worker's text and tool calls, truncated results, and the current step", async () => {
    const { sessions, text } = open(60);
    await flush();
    sessions[0]!.hooks.onEvent();
    sessions[0]!.hooks.onStep("thinking");
    sessions[0]!.transcript.push(
      { role: "user", content: "find the bug" },
      { role: "custom", content: [{ type: "text", text: "steer: hurry" }] },
      { role: "assistant", content: [{ type: "text", text: "I will grep." }, { type: "toolCall", name: "bash", arguments: { command: "grep  -rn\nfoo" } }, { type: "toolCall", name: "x", arguments: { a: 1 } }] },
      { role: "toolResult", content: [{ type: "text", text: "r".repeat(700) }] },
      { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: null }] },
      { role: "toolResult", content: "  " },
    );
    const body = text(200).join("\n");
    expect(body).toContain("explore look around the auth module · running");
    expect(body).toContain("[Task]");
    expect(body).toContain("find the bug");
    expect(body).toContain("[Message]");
    expect(body).toContain("steer: hurry");
    expect(body).toContain("[Worker]");
    expect(body).toContain("I will grep.");
    expect(body).toContain("[bash] grep -rn foo");
    expect(body).toContain('[x] {"a":1}');
    expect(body).toContain("… (truncated)");
    expect(body).toContain("▍ thinking (0s)");
    expect(body).toContain("Enter steer · i interrupt tool · x stop · K kill · ↑↓ PgUp/PgDn scroll · Esc close");
  });

  it("shows the result and error of a finished worker", async () => {
    const { sessions, record, text } = open();
    await flush();
    sessions[0]!.hooks.submitResult({ status: "partial", summary: "half done", body: "the rest is blocked" });
    sessions[0]!.finish();
    await flush();
    record.error = "ran out of time";
    const body = text(120).join("\n");
    expect(body).toContain("(no transcript retained)");
    expect(body).toContain("[Result: partial]");
    expect(body).toContain("half done");
    expect(body).toContain("the rest is blocked");
    expect(body).toContain("[Error]");
    expect(body).toContain("ran out of time");
    expect(body).toContain("Enter follow-up · ↑↓ PgUp/PgDn scroll · Esc close");
  });

  it("says when a worker is queued or no longer retained", () => {
    const { manager } = setup();
    const queued = [manager.spawn(spec()), manager.spawn(spec()), manager.spawn(spec())][2]!;
    const t = { terminal: { rows: 30 }, requestRender: vi.fn() } as any;
    const body = new WorkerViewer(t, theme, manager, queued.id, () => {}).render(80).map(plain).join("\n");
    expect(body).toContain("(queued)");
    const gone = new WorkerViewer(t, theme, manager, "nobody", () => {}).render(80).map(plain);
    expect(gone.join("\n")).toContain("This worker is no longer retained.");
    expect(gone).toHaveLength(4);
  });

  it("answers a pending question from the composer", async () => {
    const { sessions, viewer, text, type } = open();
    await flush();
    const answer = sessions[0]!.hooks.askParent("which db?", undefined);
    expect(text().join("\n")).toContain("? which db?");
    expect(text().at(-2)).toContain("Enter answer");
    viewer.handleInput("a");
    expect(text().at(-2)).toContain("answer ›");
    type("postgres");
    viewer.handleInput(KEY.enter);
    await expect(answer).resolves.toBe("postgres");
    expect(text().at(-2)).toContain("Answer sent.");
  });

  it("steers a running worker, ignores an empty message, and closes the composer on escape", async () => {
    const { manager, viewer, text, type, record } = open();
    await flush();
    const send = vi.spyOn(manager, "send");
    viewer.handleInput(KEY.enter);
    expect(text().at(-2)).toContain("steer ›");
    viewer.handleInput(KEY.escape);
    expect(text().at(-2)).not.toContain("steer ›");
    viewer.handleInput(KEY.enter);
    type("   ");
    viewer.handleInput(KEY.enter);
    expect(send).not.toHaveBeenCalled();
    viewer.handleInput(KEY.enter);
    type("hurry up");
    viewer.handleInput(KEY.enter);
    expect(send).toHaveBeenCalledWith(record.id, "hurry up");
    expect(text().at(-2)).toContain("Steer sent.");
  });

  it("reports what a message to a finished, queued or released worker did", async () => {
    const { manager, viewer, text, type } = open();
    const send = vi.spyOn(manager, "send");
    for (const [outcome, notice] of [["resumed", "Resumed with your message."], ["queued", "Added to its task."], ["gone", "It can no longer take messages."]] as const) {
      send.mockReturnValueOnce(outcome);
      viewer.handleInput(KEY.enter);
      type("more");
      viewer.handleInput(KEY.enter);
      expect(text().at(-2)).toContain(notice);
    }
  });

  it("interrupts the current tool and asks twice before stopping or killing", async () => {
    const { manager, record, viewer, text, sessions } = open();
    await flush();
    viewer.handleInput("i");
    expect(text().at(-2)).toContain("Interrupted the current tool call.");
    viewer.handleInput("i");
    expect(text().at(-2)).toContain("No tool call in progress.");
    expect(sessions[0]!.interrupted).toBe(2);
    const stop = vi.spyOn(manager, "stop");
    viewer.handleInput("x");
    expect(text().at(-2)).toContain("x again to STOP");
    viewer.handleInput("z");
    expect(text().at(-2)).not.toContain("x again to STOP");
    viewer.handleInput("x");
    viewer.handleInput("x");
    expect(stop).toHaveBeenCalledWith(record.id);
    expect(text().at(-2)).toContain("Asked to wrap up");
    viewer.handleInput("K");
    expect(text(200).at(-2)).toContain("K again to KILL");
    viewer.handleInput("K");
    expect(record.status).toBe("killed");
    expect(text(200).at(-2)).toContain("Killed.");
    viewer.handleInput("i");
    viewer.handleInput("x");
    expect(text().at(-2)).not.toContain("STOP");
  });

  // A failed worker waiting on its retry takes Stop and Kill, which cancel
  // that retry; it says so rather than claiming to wrap up or kill a session.
  it("offers Stop and Kill for a worker waiting on its retry, and says they cancel it", async () => {
    for (const [key, keys] of [["x", "xx"], ["K", "KK"]] as const) {
      const { manager, record, viewer, text, sessions } = open();
      await flush();
      sessions[0]!.finish();
      await flush();
      record.status = "failed";
      manager.beginRecovery(record.id, () => {});
      expect(text(200).at(-2)).toContain("x stop · K kill");
      for (const ch of keys) viewer.handleInput(ch);
      expect(manager.recovering(record.id)).toBe(false);
      expect(text(200).at(-2)).toContain("Failed; its retry was cancelled.");
      void key;
    }
  });

  it("scrolls the transcript and follows new output only from the bottom", async () => {
    const { sessions, viewer, text, tui, record } = open(12);
    await flush();
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    sessions[0]!.transcript.push({ role: "user", content: lines });
    record.step = undefined;
    const visible = () => text(60).slice(3, 9).map((line) => line.replace(/[│ ]/g, ""));
    expect(visible().at(-1)).toBe("line39");
    viewer.handleInput(KEY.home);
    expect(visible()[0]).toBe("[Task]");
    viewer.handleInput(KEY.down);
    expect(visible()[0]).toBe("line0");
    viewer.handleInput(KEY.pageDown);
    expect(visible()[0]).toBe("line6");
    viewer.handleInput(KEY.pageUp);
    viewer.handleInput(KEY.up);
    expect(visible()[0]).toBe("[Task]");
    sessions[0]!.transcript.push({ role: "user", content: "newer" });
    expect(visible().at(-1)).toBe("line4");
    viewer.handleInput(KEY.end);
    expect(visible().at(-1)).toBe("newer");
    tui.requestRender.mockClear();
    viewer.handleInput("w");
    expect(tui.requestRender).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(tui.requestRender).toHaveBeenCalledTimes(1);
  });

  it("closes on escape or q and stops refreshing", () => {
    for (const key of [KEY.escape, "q"]) {
      const { viewer, done, tui } = open();
      viewer.handleInput(key);
      expect(done).toHaveBeenCalledTimes(1);
      tui.requestRender.mockClear();
      vi.advanceTimersByTime(2000);
      expect(tui.requestRender).not.toHaveBeenCalled();
    }
  });
});

describe("openWorkerViewer", () => {
  it("opens a full-screen overlay with the panel parked, and restores it after", async () => {
    const { manager } = setup();
    const record = manager.spawn(spec());
    const workerWidget = { suspend: vi.fn(), resume: vi.fn(), markSeen: vi.fn() };
    const orchestrator: any = { workers: manager, workerWidget };
    let viewer: any;
    const custom = vi.fn(async (factory: any, options: any) => {
      expect(workerWidget.suspend).toHaveBeenCalled();
      expect(workerWidget.resume).not.toHaveBeenCalled();
      expect(options).toMatchObject({ overlay: true, overlayOptions: { width: "100%" } });
      let closed: unknown = "open";
      viewer = factory({ terminal: { rows: 30 }, requestRender() {} }, theme, {}, (value: unknown) => { closed = value; });
      viewer.handleInput("q");
      expect(closed).toBeUndefined();
    });
    await openWorkerViewer(orchestrator, { ui: { custom } }, record.id);
    expect(viewer).toBeInstanceOf(WorkerViewer);
    expect(workerWidget.resume).toHaveBeenCalled();
  });

  it("restores the panel even when the overlay fails", async () => {
    const { manager } = setup();
    const record = manager.spawn(spec());
    const workerWidget = { suspend: vi.fn(), resume: vi.fn(), markSeen: vi.fn() };
    await expect(openWorkerViewer({ workers: manager, workerWidget } as any, { ui: { custom: async () => { throw new Error("no tty"); } } }, record.id)).rejects.toThrow("no tty");
    expect(workerWidget.resume).toHaveBeenCalled();
  });

  it("does nothing for an unknown worker or a UI without overlays", async () => {
    const { manager } = setup();
    const record = manager.spawn(spec());
    const custom = vi.fn();
    await openWorkerViewer({ workers: manager } as any, { ui: { custom } }, "nobody");
    await openWorkerViewer({ workers: manager } as any, { ui: {} }, record.id);
    await openWorkerViewer({ workers: null } as any, { ui: { custom } }, record.id);
    expect(custom).not.toHaveBeenCalled();
  });
});

describe("WorkerPicker (alt+w)", () => {
  function open() {
    const { manager, sessions } = setup();
    const orchestrator: any = { workers: manager };
    const widget = new WorkerWidget(orchestrator);
    orchestrator.workerWidget = widget;
    widget.attach({ ui: { setWidget: vi.fn(), setStatus: vi.fn() } });
    const opened: string[] = [];
    let closed = false;
    const tui = { terminal: { rows: 40 }, requestRender: vi.fn() };
    const picker = new WorkerPicker(tui as any, theme, widget, manager, (id) => { opened.push(id); }, () => { closed = true; });
    return { manager, sessions, picker, opened, isClosed: () => closed };
  }

  it("selects with the arrows, starting at the worker that needs the user, and opens its output on enter", async () => {
    const { manager, sessions, picker, opened, isClosed } = open();
    manager.spawn(spec());
    manager.spawn(spec({ type: "librarian", description: "read docs" }));
    await flush();
    void sessions[1]!.hooks.askParent("which?", undefined);
    let lines = picker.render(120).map(plain);
    expect(lines[0]).toBe("Workers • 1 asking • 1 running");
    expect(lines[1]).toMatch(/^▌ \? librarian: read docs/);
    expect(lines.at(-1)).toBe("  ↑↓ select · enter output · m answer · i interrupt · s stop · k kill · esc back");
    picker.handleInput(KEY.down);
    lines = picker.render(120).map(plain);
    expect(lines[3]).toMatch(/^▌ ⠋ explore: /);
    picker.handleInput(KEY.enter);
    await flush();
    expect(opened).toEqual([manager.list()[0]!.id]);
    expect(isClosed()).toBe(true);
  });

  it("answers the selected worker's question from the message box", async () => {
    const { manager, sessions, picker } = open();
    manager.spawn(spec());
    await flush();
    const answer = sessions[0]!.hooks.askParent("which branch?", undefined);
    picker.handleInput("m");
    expect(plain(picker.render(120).at(-2)!)).toMatch(/^Answer explore: /);
    for (const ch of "main") picker.handleInput(ch);
    picker.handleInput(KEY.enter);
    expect(await answer).toBe("main");
    expect(plain(picker.render(120).at(-2)!)).toBe("  Answer sent.");
  });

  it("keeps acting on the worker it selected and confirmed, however the list re-sorts", async () => {
    const { manager, sessions, picker } = open();
    const a = manager.spawn(spec({ description: "A" }));
    const b = manager.spawn(spec({ description: "B" }));
    await flush();
    picker.handleInput(KEY.down);
    expect(plain(picker.render(120)[3]!)).toMatch(/^▌ ⠋ explore: B/);
    picker.handleInput("k");
    // A asks a question and moves first; the selection and the armed kill stay on B.
    void sessions[0]!.hooks.askParent("?", undefined);
    picker.handleInput("k");
    expect(b.status).toBe("killed");
    expect(a.status).toBe("running");
  });

  it("offers Stop and Kill for a worker waiting on its retry, and says they cancel it", async () => {
    for (const keys of ["s", "kk"]) {
      const { manager, sessions, picker } = open();
      const record = manager.spawn(spec());
      await flush();
      sessions[0]!.finish();
      await flush();
      record.status = "failed";
      manager.beginRecovery(record.id, () => {});
      expect(plain(picker.render(120).at(-1)!)).toContain("s stop · k kill");
      for (const ch of keys) picker.handleInput(ch);
      expect(manager.recovering(record.id)).toBe(false);
      expect(plain(picker.render(120).at(-2)!)).toContain("explore failed; its retry was cancelled.");
    }
  });

  it("fits the overlay's height with the overflow markers and the message box showing", async () => {
    const { manager } = open();
    const tui = { terminal: { rows: 16 }, requestRender: vi.fn() };
    const orchestrator: any = { workers: manager };
    const picker = new WorkerPicker(tui as any, theme, new WorkerWidget(orchestrator), manager, () => {}, () => {});
    for (let i = 0; i < 10; i++) manager.spawn(spec({ description: `w${i}` }));
    await flush();
    for (let i = 0; i < 7; i++) picker.handleInput(KEY.down);
    picker.handleInput("m");
    const lines = picker.render(120).map(plain);
    // pickerHeight(16) is 6.
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.at(-2)).toMatch(/^Message explore: /);
    expect(lines.some((line) => /^▌ ○ explore: w7/.test(line))).toBe(true);
    // It follows a resize: taller terminal, more rows, still within its share.
    tui.terminal.rows = 40;
    expect(picker.render(120).length).toBeLessThanOrEqual(16);
    expect(picker.render(120).length).toBeGreaterThan(6);
    // Never taller than the terminal; the message box stays the last lines.
    tui.terminal.rows = 6;
    const tiny = picker.render(120).map(plain);
    expect(tiny.length).toBeLessThanOrEqual(6);
    expect(tiny.at(-2)).toMatch(/^Message explore: /);
  });

  it("scrolls a long list to keep the selected worker on screen", async () => {
    const { manager } = open();
    const tui = { terminal: { rows: 16 }, requestRender: vi.fn() };
    const orchestrator: any = { workers: manager };
    const widget = new WorkerWidget(orchestrator);
    const picker = new WorkerPicker(tui as any, theme, widget, manager, () => {}, () => {});
    for (let i = 0; i < 6; i++) manager.spawn(spec({ description: `w${i}` }));
    await flush();
    for (let i = 0; i < 5; i++) picker.handleInput(KEY.down);
    const lines = picker.render(120).map(plain);
    // At most 40% of the terminal.
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.some((line) => /^▌ ○ explore: w5/.test(line))).toBe(true);
    expect(lines.some((line) => /^  ↑ \d+ more$/.test(line))).toBe(true);
  });

  it("interrupts, stops, and kills only after a second k", async () => {
    const { manager, sessions, picker } = open();
    const record = manager.spawn(spec());
    const other = manager.spawn(spec({ description: "other" }));
    await flush();
    picker.handleInput("i");
    expect(sessions[0]!.interrupted).toBe(1);
    picker.handleInput(KEY.down);
    picker.handleInput("s");
    // Stopping asks it to wrap up; it is stopped once its session ends.
    expect(plain(picker.render(120).at(-2)!)).toMatch(/^  Asked explore to wrap up/);
    sessions[1]!.finish();
    await flush();
    expect(other.status).toBe("stopped");
    picker.handleInput(KEY.up);
    picker.handleInput("k");
    expect(record.status).toBe("running");
    expect(plain(picker.render(120).at(-2)!)).toBe("  Press k again to kill explore.");
    picker.handleInput("k");
    expect(record.status).toBe("killed");
  });

  it("gives the editor back on esc, or when there is nothing to select", async () => {
    const { manager, picker, isClosed } = open();
    manager.spawn(spec());
    picker.handleInput(KEY.escape);
    expect(isClosed()).toBe(true);
    const notify = vi.fn();
    const onTerminalInput = vi.fn();
    openWorkerPicker({ workers: setup().manager, workerWidget: new WorkerWidget({ workers: setup().manager } as any) } as any, { ui: { onTerminalInput, notify } });
    expect(onTerminalInput).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("No workers to select.", "info");
  });
});
