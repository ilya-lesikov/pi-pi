import { createHash } from "node:crypto";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { BYTES_PER_TOKEN, byteLength } from "./estimate.js";
import { tokensOf, type AgentMessage } from "./fold.js";

/** The custom session entry a summary of old prose is kept in. */
export const PROSE_SUMMARY_TYPE = "pp-prose-summary";

/**
 * One summary standing in for a stretch of the conversation.
 *
 * A stretch ends just before its boundary, a user message named by
 * {@link messageKey}, and starts at the boundary of the summary named by
 * `after` — or at the beginning of the conversation when that is absent. The
 * chain is what lets a summary written after a compaction, or on another
 * branch, be told apart from one that still describes the prompt in hand.
 */
export interface ProseSummary {
  boundary: string;
  after?: string;
  summary: string;
}

// Start and end the text a summary is put into the prompt with, so the next
// request recognises it rather than taking it for something the user wrote.
const SUMMARY_MARKER = "[PI-PI] Summary of the earlier conversation.";
const SUMMARY_END = "[PI-PI] End of the summary; the conversation continues from here.";

/** A block this pass put in front of a user message, as opposed to one the user wrote. */
function insertedSummary(part: any): boolean {
  return part?.type === "text" && typeof part.text === "string" && part.text.startsWith(SUMMARY_MARKER) && part.text.endsWith(SUMMARY_END);
}

// The newest user turns never summarized, however tight the budget: the model
// is still working from them, and an instruction it was given minutes ago must
// stay in its own words.
const KEEP_RECENT_TURNS = 3;

// The most one request summarizes. A long stretch read in one go loses its
// middle; several of these read the same cached prompt, so splitting costs
// little.
export const SPAN_TOKENS = 64_000;

// What one summary is asked to come back at, what that is reckoned to weigh in
// the prompt, and what its request may spend on it.
const SUMMARY_WORDS = 1_500;
const SUMMARY_TOKENS = 2_500;
export const SUMMARY_OUTPUT_TOKENS = 16_000;

// Once the summaries themselves are this share of what summarizing aims for,
// they are rewritten into one, or a session long enough would end up with a
// prompt made of nothing but summaries.
const CONSOLIDATE_FRACTION = 0.25;

/**
 * Who a user message is, across requests: the host hands over a fresh copy of
 * the conversation every time, so nothing on the message itself survives.
 *
 * Built from the stamp and the text the user wrote. Text a fold left in place
 * of an image, and a summary put in front of the message, are left out, so
 * neither changes who the message is.
 */
export function messageKey(message: AgentMessage): string {
  return createHash("sha256").update(`${message?.timestamp ?? ""}\n${ownText(message).join("\n")}`).digest("hex").slice(0, 24);
}

function ownText(message: AgentMessage): string[] {
  const content = message?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string" && !insertedSummary(part))
    .map((part: any) => part.text as string)
    .filter((text) => !text.startsWith("[omitted:"));
}

/**
 * The summaries on the current branch since its last compaction, oldest first.
 *
 * A compaction read the summaries before it into its own, and the context it
 * starts begins with that one: an older summary whose boundary survived in
 * what it kept would otherwise replace the compaction's summary with less.
 */
export function summariesOnBranch(sessionManager: any): ProseSummary[] {
  let branch: any[] = [];
  try {
    branch = sessionManager?.getBranch?.() ?? [];
  } catch {
    return [];
  }
  const compacted = branch.findLastIndex((entry) => entry?.type === "compaction");
  return branch
    .slice(compacted + 1)
    .filter((entry) => entry?.type === "custom" && entry.customType === PROSE_SUMMARY_TYPE && typeof entry.data?.boundary === "string" && typeof entry.data?.summary === "string")
    .map((entry) => entry.data as ProseSummary);
}

/**
 * The summaries that describe `messages`: the newest one whose boundary is in
 * the prompt, and those it continues from. Empty when none applies, or when the
 * chain is broken — then which messages a summary stood for is unknown, and
 * replacing anything would lose them.
 */
function chainFor(messages: AgentMessage[], summaries: ProseSummary[]): { chain: ProseSummary[]; at: number } | null {
  if (summaries.length === 0) return null;
  const users = uniqueUserKeys(messages);
  // A boundary written twice — once by a stretch, again by the rewrite that
  // merged the summaries before it — answers to the newer entry.
  const byBoundary = new Map<string, ProseSummary>();
  for (const summary of summaries) byBoundary.set(summary.boundary, summary);
  for (let i = summaries.length - 1; i >= 0; i--) {
    const at = users.get(summaries[i]!.boundary);
    if (at === undefined) continue;
    const chain: ProseSummary[] = [];
    let link: ProseSummary | undefined = byBoundary.get(summaries[i]!.boundary);
    const seen = new Set<string>();
    while (link) {
      if (seen.has(link.boundary)) return null;
      seen.add(link.boundary);
      chain.unshift(link);
      if (!link.after) return { chain, at };
      link = byBoundary.get(link.after);
    }
    return null;
  }
  return null;
}

/**
 * User messages by key, leaving out keys more than one message shares: a
 * boundary that could be either of two messages could put a summary in front
 * of turns it already covers.
 */
function uniqueUserKeys(messages: AgentMessage[], ambiguous: ReadonlySet<string> = new Set()): Map<string, number> {
  const users = new Map<string, number>();
  const shared = new Set<string>(ambiguous);
  for (let m = 0; m < messages.length; m++) {
    if (messages[m]?.role !== "user") continue;
    const key = messageKey(messages[m]);
    if (users.has(key)) shared.add(key);
    else users.set(key, m);
  }
  for (const key of shared) users.delete(key);
  return users;
}

/**
 * The keys more than one user message in `messages` shares. Taken from the
 * conversation as the host hands it over, before summaries shorten it: a key
 * unique only once an old copy was summarized away is ambiguous again on the
 * next request, which starts from the whole conversation.
 */
export function ambiguousKeys(messages: AgentMessage[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const message of messages) {
    if (message?.role !== "user") continue;
    const key = messageKey(message);
    if (seen.has(key)) shared.add(key);
    seen.add(key);
  }
  return shared;
}

/**
 * Puts the summaries that apply in place of the messages they stand for,
 * mutating `messages`, and returns the ones it used, oldest first.
 *
 * The summaries go in front of the boundary message rather than into one of
 * their own: two user messages in a row are a shape some providers refuse.
 */
export function applySummaries(messages: AgentMessage[], summaries: ProseSummary[], recallHint: boolean): ProseSummary[] {
  const found = chainFor(messages, summaries);
  if (!found) return [];
  const { chain, at } = found;
  const boundary = messages[at]!;
  const text = renderSummaries(chain.map((entry) => entry.summary), recallHint);
  const content = typeof boundary.content === "string" ? [{ type: "text", text: boundary.content }] : Array.isArray(boundary.content) ? boundary.content.filter((part: any) => !insertedSummary(part)) : [];
  messages.splice(0, at + 1, { ...boundary, content: [{ type: "text", text }, ...content] });
  return chain;
}

function renderSummaries(parts: string[], recallHint: boolean): string {
  const recall = recallHint ? " Every original message is still in the session: search it with vcc_recall (source \"current\") when you need a detail this leaves out." : "";
  return [
    `${SUMMARY_MARKER} What came before this point was summarized to keep the prompt within the model's window.${recall}`,
    ...parts.map((part) => `<summary>\n${part}\n</summary>`),
    SUMMARY_END,
  ].join("\n\n");
}

/** A stretch to summarize: `[from, to)` of the prompt, ending just before a user message. */
export interface Span {
  from: number;
  to: number;
  tokens: number;
}

/**
 * Picks the oldest stretches whose removal brings the prose down by `need`
 * tokens, cut only just before a user message so a turn and its tool traffic
 * leave together. Each stretch is weighed by its prose alone, less the summary
 * that replaces it: tool traffic is folding's to remove, and counting it would
 * summarize a stretch that barely moves the floor.
 */
export function chooseSpans(messages: AgentMessage[], need: number, ratio = 1, ambiguous: ReadonlySet<string> = new Set()): Span[] {
  const allUsers: number[] = [];
  for (let m = 1; m < messages.length; m++) if (messages[m]?.role === "user") allUsers.push(m);
  // A stretch may end at the oldest of the turns kept, not only before it.
  const unique = new Set(uniqueUserKeys(messages, ambiguous).values());
  const users = allUsers.slice(0, Math.max(0, allUsers.length - KEEP_RECENT_TURNS + 1)).filter((m) => unique.has(m));
  const limit = users.length;
  if (need <= 0 || limit <= 0) return [];
  // The summaries in front of the first message stay where they are, so they
  // are not counted as something a stretch starting there would free.
  const sizes = stripSummaries(messages.slice(0, 1)).concat(messages.slice(1)).map((message) => tokensOf(proseBytes(message), ratio));
  const spans: Span[] = [];
  let from = 0;
  let tokens = 0;
  let covered = 0;
  let next = 0;
  for (let m = 0; m < users[limit - 1]!; m++) {
    tokens += sizes[m]!;
    while (next < limit && users[next]! <= m) next++;
    if (next >= limit || users[next] !== m + 1) continue;
    if (tokens >= SPAN_TOKENS || covered + tokens - SUMMARY_TOKENS >= need) {
      spans.push({ from, to: m + 1, tokens });
      covered += tokens - SUMMARY_TOKENS;
      from = m + 1;
      tokens = 0;
      if (covered >= need) break;
    }
  }
  if (covered < need && tokens > SUMMARY_TOKENS && from < users[limit - 1]!) spans.push({ from, to: users[limit - 1]!, tokens });
  return spans;
}

/**
 * What of a message no tool fold removes: what the user and the model said.
 * Reasoning and tool traffic in older turns fold away, so they do not count.
 */
function proseBytes(message: AgentMessage): number {
  if (message?.role !== "user" && message?.role !== "assistant") return 0;
  const content = message.content;
  if (typeof content === "string") return byteLength(content);
  if (!Array.isArray(content)) return 0;
  let size = 0;
  for (const part of content) if (part?.type === "text" && typeof part.text === "string") size += byteLength(part.text);
  return size;
}

/** Whether the summaries already in the prompt weigh enough to be rewritten into one. */
export function needsConsolidation(summaries: ProseSummary[], lowWater: number): boolean {
  if (summaries.length < 2) return false;
  const bytes = summaries.reduce((sum, entry) => sum + byteLength(entry.summary), 0);
  return bytes / BYTES_PER_TOKEN > lowWater * CONSOLIDATE_FRACTION;
}

function quote(message: AgentMessage): string {
  const text = ownText(message).join(" ").replace(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** Names a user message so the model can find it in the prompt, with its position when its opening is not unique. */
function locate(messages: AgentMessage[], index: number): string {
  const opening = quote(messages[index]!);
  let nth = 0;
  let total = 0;
  for (let m = 0; m < messages.length; m++) {
    if (messages[m]?.role !== "user" || quote(messages[m]!) !== opening) continue;
    total++;
    if (m <= index) nth++;
  }
  const which = total > 1 ? ` (occurrence ${nth} of ${total} user messages that begin this way)` : "";
  return `the user message that begins «${opening}»${which}`;
}

const SUMMARY_RULES = [
  "The summary will stand in for those messages from now on, so keep what is needed to carry on the work:",
  "- what the user asked for, their decisions, constraints and preferences, quoted where the wording matters;",
  "- what was done, found and verified, with exact file paths, identifiers, commands, commits and error messages;",
  "- questions put to the user and their answers, commitments made, and items still open.",
  `Leave out tool output and anything a later message in the same stretch overrides. Plain markdown, at most about ${SUMMARY_WORDS} words. Output only the summary.`,
];

/**
 * The question asked of the session's own model, appended to the prompt it
 * already has: the stretch is named by the messages around it, since nothing
 * can be marked in a prompt that must stay byte-identical to be cached.
 */
export function spanInstruction(messages: AgentMessage[], span: Span, startsAfterSummary: boolean): string {
  const start = span.from === 0
    ? startsAfterSummary
      ? `starting at ${locate(messages, 0)} (the summary in front of it already covers what came before — do not repeat it)`
      : "from its beginning"
    : `starting at ${locate(messages, span.from)}`;
  return [
    "[PI-PI] Out-of-band request — this message is not part of the conversation. Call no tools.",
    `Summarize the conversation above ${start}, up to but not including ${locate(messages, span.to)}.`,
    ...SUMMARY_RULES,
  ].join("\n");
}

/** The summaries alone, for rewriting them into one without the prompt around them. */
export function summaryTexts(chain: ProseSummary[]): string[] {
  return chain.map((entry) => entry.summary);
}

export function consolidationInstruction(): string {
  return [
    "[PI-PI] Out-of-band request — this message is not part of the conversation. Call no tools.",
    `Rewrite the <summary> parts inside the "${SUMMARY_MARKER}" block at the start of the conversation above into one summary of everything they cover. Do not summarize anything after that block.`,
    ...SUMMARY_RULES,
  ].join("\n");
}

const STANDALONE_SYSTEM_PROMPT = "You summarize part of a conversation between a user and a coding agent, so that the agent can carry on from the summary. Output only the summary.";

function stripSummaries(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) => {
    if (message?.role !== "user" || !Array.isArray(message.content)) return message;
    return { ...message, content: message.content.filter((part: any) => !insertedSummary(part)) };
  });
}

function serialize(messages: AgentMessage[]): string {
  return serializeConversation(convertToLlm(messages as any));
}

/** What pi's own summary request would carry for `messages`, in bytes. */
export function serializedBytes(messages: AgentMessage[]): number {
  return byteLength(serialize(messages));
}

/**
 * A stretch as text, one entry per message, for summarizing it without the
 * prompt around it: tool traffic is cut to a line, since every byte of it stays
 * in the session for recall.
 */
export function stretchTexts(messages: AgentMessage[]): string[] {
  return shrinkToolTraffic(stripSummaries(messages)).map((message) => serialize([message])).filter((text) => text.trim().length > 0);
}

function shrinkToolTraffic(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) => {
    if (message?.role === "toolResult") {
      const text = (Array.isArray(message.content) ? message.content : []).filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n");
      return { ...message, content: [{ type: "text", text: text.length > 300 ? `${text.slice(0, 300)}… [${text.length - 300} chars left out]` : text }] };
    }
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part: any) => {
        if (part?.type !== "toolCall" || !part.arguments || typeof part.arguments !== "object") return part;
        const args: Record<string, string> = {};
        for (const [key, value] of Object.entries(part.arguments)) {
          const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
          args[key] = text.length > 200 ? `${text.slice(0, 200)}…` : text;
        }
        return { ...part, arguments: args };
      }),
    };
  });
}

/**
 * What a compaction summarizes, as text: summaries already written stand in for
 * what they cover, and tool traffic is cut to a line. `covered` says whether a
 * summary chain stands at the start, which then already carries whatever the
 * previous compaction's summary said.
 */
export function compactionTexts(messages: AgentMessage[], summaries: ProseSummary[]): { texts: string[]; covered: boolean } {
  const copy: AgentMessage[] = structuredClone(messages);
  const chain = applySummaries(copy, summaries, false);
  // The summaries themselves are what stands for the stretch, so they are read
  // here rather than stripped like they are from a stretch being summarized.
  const texts = shrinkToolTraffic(copy).map((message) => serialize([message])).filter((text) => text.trim().length > 0);
  return { texts, covered: chain.length > 0 };
}

/**
 * Splits `texts` into chunks of at most `budgetBytes(index)` each, splitting a
 * text that alone is bigger, so every byte is read by some request. The budget
 * is asked for each chunk in turn, since what a request carries besides its
 * chunk grows as the summary does.
 */
export function* chunksOf(texts: string[], budgetBytes: () => number): Generator<string> {
  let parts: string[] = [];
  let size = 0;
  let budget = budgetBytes();
  for (let text of texts) {
    let bytes = byteLength(text);
    while (true) {
      if (parts.length > 0 && size + bytes + 2 > budget) {
        yield parts.join("\n\n");
        parts = [];
        size = 0;
        budget = budgetBytes();
      }
      if (bytes <= budget) break;
      let cut = Math.min(text.length, budget);
      let piece = byteLength(text.slice(0, cut));
      while (cut > 1 && piece > budget) {
        cut = Math.max(1, Math.floor((cut * budget) / piece) - 1);
        piece = byteLength(text.slice(0, cut));
      }
      // Never between the two halves of a character outside the BMP.
      const unit = text.charCodeAt(cut - 1);
      if (cut > 1 && unit >= 0xd800 && unit <= 0xdbff) piece = byteLength(text.slice(0, --cut));
      yield text.slice(0, cut);
      text = text.slice(cut);
      bytes -= piece;
      budget = budgetBytes();
    }
    if (bytes === 0) continue;
    parts.push(text);
    size += bytes + (parts.length > 1 ? 2 : 0);
  }
  if (parts.length > 0) yield parts.join("\n\n");
}

/** Accepts a summary only when it says something. Its length is bounded by the request's output limit. */
export function cleanSummary(text: string): string | null {
  const trimmed = text.trim();
  return trimmed ? trimmed : null;
}

/** One step of a summary read in chunks: what came before, folded together with the next chunk. */
export function rollingRequest(chunk: string, previous: string | undefined, focus?: string): { systemPrompt: string; messages: any[] } {
  const before = previous ? `<previous-summary>\n${previous}\n</previous-summary>\n\nThe previous summary covers what came before; fold what the conversation below adds into it and return the whole.\n\n` : "";
  const extra = focus ? `\nAdditional focus: ${focus}` : "";
  return {
    systemPrompt: STANDALONE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: [{ type: "text", text: `${before}<conversation>\n${chunk}\n</conversation>\n\nSummarize the conversation above.\n${SUMMARY_RULES.join("\n")}${extra}` }], timestamp: Date.now() }],
  };
}

/**
 * The prompt as pi would send it with images blocked: the summary request
 * carries the prompt the session sends, and a session told not to send images
 * must not send them this way either.
 */
export function blockImages(messages: any[]): any[] {
  const notice = "Image reading is disabled.";
  return messages.map((message) => {
    if ((message?.role !== "user" && message?.role !== "toolResult") || !Array.isArray(message.content) || !message.content.some((part: any) => part?.type === "image")) return message;
    const content = message.content
      .map((part: any) => (part?.type === "image" ? { type: "text", text: notice } : part))
      .filter((part: any, i: number, all: any[]) => !(part.type === "text" && part.text === notice && i > 0 && all[i - 1].type === "text" && all[i - 1].text === notice));
    return { ...message, content };
  });
}
