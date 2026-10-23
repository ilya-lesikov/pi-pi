import { expect } from "vitest";
import { ANSWER_SHOWN_TYPE, PendingQuestions } from "./ask/deferred.js";
import { registerAskUser, registerConfirm } from "./ask/index.js";

export type TextMatch = string | RegExp | ((value: string) => boolean);

export interface MenuExpectation {
  question?: TextMatch;
  options?: {
    exact?: TextMatch[];
    include?: TextMatch[];
    exclude?: TextMatch[];
  };
  // When set, the harness returns a cancel (as askUser/isCancel would on ESC)
  // instead of choosing an option. `choose` is ignored in that case.
  cancel?: "user" | "timeout" | "signal";
  choose?: TextMatch | ((options: string[]) => string);
}

export interface MenuTranscriptEntry {
  question: string;
  options: Array<{ title: string; description?: string }>;
  chosen: string;
}

export interface AskUserHarness {
  transcript: MenuTranscriptEntry[];
  expect(step: MenuExpectation): AskUserHarness;
  handle(opts: any): Promise<{ kind: "selection"; selections: [string] } | { __cancel: true; reason: "user" | "timeout" | "signal" }>;
  assertDone(): void;
}

interface MenuOption {
  title: string;
  description?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stringifyMatcher(matcher: TextMatch | undefined): string {
  if (matcher === undefined) return "<none>";
  if (typeof matcher === "string") return JSON.stringify(matcher);
  if (matcher instanceof RegExp) return matcher.toString();
  return "<function>";
}

function matchText(matcher: TextMatch, value: string): boolean {
  if (typeof matcher === "string") return value === matcher;
  if (matcher instanceof RegExp) return matcher.test(value);
  return matcher(value);
}

function renderMenu(question: string, options: MenuOption[]): string {
  const lines = options.map((option) => {
    if (!option.description) return `- ${option.title}`;
    return `- ${option.title} — ${option.description}`;
  });
  return `question=${JSON.stringify(question)}\noptions:\n${lines.join("\n")}`;
}

export function createAskUserHarness(): AskUserHarness {
  const queue: MenuExpectation[] = [];
  const transcript: MenuTranscriptEntry[] = [];

  return {
    transcript,
    expect(step: MenuExpectation) {
      queue.push(step);
      return this;
    },
    async handle(opts: any) {
      const question = String(opts?.question ?? "");
      const options: MenuOption[] = (Array.isArray(opts?.options) ? opts.options : []).map((option: any): MenuOption => {
        if (typeof option === "string") return { title: option };
        return {
          title: String(option?.title ?? ""),
          description: option?.description === undefined ? undefined : String(option.description),
        };
      });
      const titles: string[] = options.map((option: MenuOption) => option.title);

      if (queue.length === 0) {
        throw new Error(`Unexpected menu: ${renderMenu(question, options)}`);
      }

      const expected = queue.shift()!;

      if (expected.question && !matchText(expected.question, question)) {
        throw new Error(
          `Question mismatch: expected ${stringifyMatcher(expected.question)}, actual ${JSON.stringify(question)}\n${renderMenu(question, options)}`,
        );
      }

      if (expected.options?.include) {
        for (const include of expected.options.include) {
          const found = titles.some((title: string) => matchText(include, title));
          if (!found) {
            throw new Error(
              `Missing expected option ${stringifyMatcher(include)}\n${renderMenu(question, options)}`,
            );
          }
        }
      }

      if (expected.options?.exclude) {
        for (const exclude of expected.options.exclude) {
          const found = titles.some((title: string) => matchText(exclude, title));
          if (found) {
            throw new Error(
              `Found excluded option ${stringifyMatcher(exclude)}\n${renderMenu(question, options)}`,
            );
          }
        }
      }

      if (expected.options?.exact) {
        expect(titles.length).toBe(expected.options.exact.length);
        for (let i = 0; i < expected.options.exact.length; i += 1) {
          const matcher = expected.options.exact[i]!;
          const actual = titles[i] ?? "";
          if (!matchText(matcher, actual)) {
            throw new Error(
              `Exact options mismatch at index ${i}: expected ${stringifyMatcher(matcher)}, actual ${JSON.stringify(actual)}\n${renderMenu(question, options)}`,
            );
          }
        }
      }

      if (expected.cancel) {
        transcript.push({ question, options, chosen: `<cancel:${expected.cancel}>` });
        return { __cancel: true, reason: expected.cancel };
      }

      if (expected.choose === undefined) {
        throw new Error(`Menu expectation is missing a chooser\n${renderMenu(question, options)}`);
      }

      let chosen: string;
      if (typeof expected.choose === "function") {
        const maybeChoice = (expected.choose as (options: string[]) => unknown)(titles);
        if (typeof maybeChoice === "string") {
          chosen = maybeChoice;
        } else {
          const matcher = expected.choose as (value: string) => boolean;
          const picked = titles.find((title: string) => matcher(title));
          if (!picked) {
            throw new Error(`No option matched chooser function\n${renderMenu(question, options)}`);
          }
          chosen = picked;
        }
      } else {
        const picked = titles.find((title: string) => matchText(expected.choose as TextMatch, title));
        if (!picked) {
          throw new Error(
            `No option matched chooser ${stringifyMatcher(expected.choose as TextMatch)}\n${renderMenu(question, options)}`,
          );
        }
        chosen = picked;
      }

      if (!titles.includes(chosen)) {
        throw new Error(`Chosen option not found: ${JSON.stringify(chosen)}\n${renderMenu(question, options)}`);
      }

      transcript.push({ question, options, chosen });

      return { kind: "selection", selections: [chosen] };
    },
    assertDone() {
      if (queue.length > 0) {
        const next = queue[0]!;
        throw new Error(
          `Unconsumed menu expectations: ${queue.length}. Next expected question=${stringifyMatcher(next.question)} choose=${stringifyMatcher(
            typeof next.choose === "function" ? undefined : next.choose,
          )}`,
        );
      }
    },
  };
}

export const m = {
  taskMenu: (type: string, phase: string) =>
    (q: string) => q.includes(`Task: ${type}`) && q.includes(`Phase: ${phase}`),
  anyTaskMenu: (q: string) => q.startsWith("/pp"),
  preset: (name: string) => new RegExp(`^${escapeRegExp(name)}(?: \\[default\\])?$`),
  autoReview: /^Auto review(?: \(pass \d+\))?$/,
};

export function expectActiveTaskNext(menu: AskUserHarness, choose: string): void {
  menu.expect({ question: m.anyTaskMenu, options: { include: ["Next"] }, choose: "Next" });
  menu.expect({ question: "Next", options: { include: [choose] }, choose });
}

export function expectBrainstormToPlan(menu: AskUserHarness): void {
  expectActiveTaskNext(menu, "Continue to plan & implement");
  menu.expect({ question: "Planner preset", options: { include: [m.preset("regular"), "Back"] }, choose: m.preset("regular") });
}

export function expectPlanToImplement(menu: AskUserHarness): void {
  expectActiveTaskNext(menu, "Continue to implement");
}

export function expectImplementToDone(menu: AskUserHarness): void {
  expectActiveTaskNext(menu, "Complete");
}

export function expectQuickMenu(menu: AskUserHarness, choose: string): void {
  menu.expect({ question: m.anyTaskMenu, options: { include: [choose] }, choose });
}

export function expectReviewAuto(menu: AskUserHarness, preset = "regular"): void {
  menu.expect({ question: m.anyTaskMenu, options: { include: ["Review"] }, choose: "Review" });
  menu.expect({ question: "Review", options: { include: [m.autoReview] }, choose: m.autoReview });
  menu.expect({ question: "Review preset", options: { include: [m.preset(preset), "Back"] }, choose: m.preset(preset) });
}

export function expectReviewOnMyOwn(menu: AskUserHarness, editorGate?: "Done" | "Skip markers"): void {
  menu.expect({ question: m.anyTaskMenu, options: { include: ["Review"] }, choose: "Review" });
  menu.expect({ question: "Review", options: { include: ["Review on my own"] }, choose: "Review on my own" });
  if (editorGate) {
    menu.expect({ question: "Editor review", options: { include: [editorGate] }, choose: editorGate });
  }
}

export function expectPpStartImplementAutonomous(menu: AskUserHarness): void {
  menu.expect({ question: "/pp", options: { include: ["Task"] }, choose: "Task" });
  menu.expect({ question: "Task", options: { include: ["Implement"] }, choose: "Implement" });
  menu.expect({ question: "Implement", options: { include: ["New"] }, choose: "New" });
  menu.expect({ question: "Mode", options: { include: ["Guided", "Autonomous", "Back"] }, choose: "Autonomous" });
  menu.expect({ question: "Autonomous", options: { include: ["Start", "Back"] }, choose: "Start" });
}

/** A turn that ended on its explanation, as a question needs one to open under. */
export const EXPLAINED = { stopReason: "stop", content: [{ type: "text", text: "Here is why." }] };

/**
 * ask_user and confirm as a model meets them: the call registers its
 * question, the turn ends on it, and the answer comes back as a message.
 * `run` returns that message shaped like a tool result, with how it was
 * delivered; a call that did not register returns its own result, and a
 * question that delivered nothing (aborted) returns null.
 */
export function questionTools() {
  const sent: Array<{ message: any; options: any }> = [];
  const prompts: string[] = [];
  const waiters: Array<() => void> = [];
  const questions = new PendingQuestions({
    send: (message, options) => {
      sent.push({ message, options });
      if (message.customType !== ANSWER_SHOWN_TYPE) waiters.shift()?.();
    },
    prompt: (text) => {
      prompts.push(text);
      waiters.shift()?.();
    },
  });
  const registered = new Map<string, any>();
  const renderers = new Map<string, any>();
  const pi: any = { registerTool: (tool: any) => registered.set(tool.name, tool), registerMessageRenderer: (type: string, render: any) => renderers.set(type, render) };
  registerAskUser(pi, questions);
  registerConfirm(pi, questions);
  const run = async (name: string, params: any, ctx: any, options: { signal?: AbortSignal } = {}): Promise<any> => {
    const tool = registered.get(name)!;
    const result = await tool.execute("id", tool.prepareArguments ? tool.prepareArguments(params) : params, undefined, undefined, ctx);
    if ((result.details?.status ?? result.details?.decision) !== "registered") return result;
    const before = sent.length;
    const promptsBefore = prompts.length;
    const delivered = new Promise<void>((resolve) => waiters.push(resolve));
    const turnCtx = { ...ctx, signal: options.signal };
    await questions.turnEnded(turnCtx, EXPLAINED);
    if (questions.waiting) {
      questions.settled(turnCtx);
      await delivered;
    }
    if (sent.length === before) {
      waiters.length = 0;
      return null;
    }
    const { message, options: delivery } = sent.at(-1)!;
    // An answer that starts a run of its own goes out as a prompt, beside the message that shows it.
    if (prompts.length > promptsBefore) return { content: [{ type: "text", text: prompts.at(-1)! }], details: message.details, delivery: { prompt: true }, registration: result };
    return { content: [{ type: "text", text: message.content }], details: message.details, delivery, registration: result };
  };
  return { run, questions, registered, renderers, sent, prompts };
}
