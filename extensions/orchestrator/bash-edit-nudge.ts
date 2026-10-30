import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Shapes of a shell command that rewrites files in place. Generators,
// redirections and scripts writing scratch output are left alone: telling
// those apart from source edits is guesswork, and a wrong nudge costs more
// than a missed one.
// Only where a command starts, so `rg "sed -i"` searching for one is not one.
const IN_PLACE = /(?:^|[;&|(\n]|\bxargs)\s*(?:sed\s+(?:-[a-zA-Z]*i(?=[\s.'"]|$)|--in-place)|perl\s+-[a-zA-Z]*i(?=[\s.'"]|$))/;
const PYTHON = /\bpython3?\b/;
const PYTHON_WRITE = /\.write_text\(|open\([^)]*,\s*["'][wa]\+?["']/;

const NUDGE = "[pi-pi] This command edited files through the shell. For source changes use `edit` (or `write` for a whole file): they report the language server's diagnostics on the result, and hosts show them as diffs.";

// Shown the first few times, then now and then, so a long session that keeps
// editing through the shell is reminded without every result carrying it.
const FIRST = 2;
const EVERY = 10;

/** Whether `command` looks like it edits files in place rather than reading or generating them. */
export function editsThroughShell(command: string): boolean {
  if (IN_PLACE.test(command)) return true;
  return PYTHON.test(command) && PYTHON_WRITE.test(command);
}

/**
 * Appends a one-line reminder to a successful bash result whose command
 * edited files in place. It never blocks the command: shell edits are
 * sometimes the right tool, only not the default one.
 */
export function registerBashEditNudge(pi: ExtensionAPI): void {
  let seen = 0;
  pi.on("tool_result", async (event: any) => {
    if (event.toolName !== "bash" || event.isError) return;
    const command = typeof event.input?.command === "string" ? event.input.command : "";
    if (!editsThroughShell(command)) return;
    seen++;
    if (seen > FIRST && (seen - FIRST) % EVERY !== 0) return;
    return { content: [...(event.content ?? []), { type: "text" as const, text: `\n\n${NUDGE}` }] };
  });
}
