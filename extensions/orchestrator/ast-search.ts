import { execFile } from "child_process";
import { existsSync } from "fs";
import { resolve } from "path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";

const SG_AVAILABLE_KEY = Symbol.for("pi-pi:sg-available");

function isSgAvailable(): boolean {
  const cached = (globalThis as any)[SG_AVAILABLE_KEY];
  if (cached !== undefined) return cached;
  try {
    const { execFileSync } = require("child_process");
    execFileSync("sg", ["--version"], { encoding: "utf-8", stdio: "pipe" });
    (globalThis as any)[SG_AVAILABLE_KEY] = true;
    return true;
  } catch {
    (globalThis as any)[SG_AVAILABLE_KEY] = false;
    return false;
  }
}

const MATCH_SCHEMA = Type.Object({
  file: Type.String(),
  line: Type.Number({ description: "1-based line of the match." }),
  text: Type.String({ description: "The matched code, trimmed." }),
});

const OUTPUT = Type.Object({
  matches: Type.Array(MATCH_SCHEMA, { description: "Matches, in file order." }),
  count: Type.Number(),
});

/** Results as text for the model and as the same matches for scripts. */
function ok(matches: { file: string; line: number; text: string }[]) {
  const lines = matches.map((m) => `${m.file}:${m.line}: ${m.text}`);
  const text = matches.length ? `${matches.length} match(es):\n\n${lines.join("\n")}` : "No matches found.";
  return { content: [{ type: "text" as const, text }], structuredContent: { matches, count: matches.length } as any, details: {} };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const, details: {} };
}

export function registerAstSearchTool(pi: ExtensionAPI, cwd: string): boolean {
  if (!isSgAvailable()) return false;

  pi.registerTool({
    name: "ast_search",
    label: "ast-grep",
    description:
      "Search code using AST-aware structural patterns. Uses ast-grep (sg). " +
      "Patterns use meta-variables: $NAME matches a single node, $$$ matches multiple nodes. " +
      "Examples: 'if err != nil { $$$ }', 'func $NAME($$$) { $$$ }', '$X.($TYPE)'",
    parameters: Type.Object({
      pattern: Type.String({ description: "AST pattern to search for" }),
      lang: Type.Optional(Type.String({ description: "Language hint (e.g. 'go', 'typescript', 'python')" })),
      path: Type.Optional(Type.String({ description: "Directory or file to search (default: project root)" })),
    }),
    outputSchema: OUTPUT,
    annotations: { readOnlyHint: true, openWorldHint: false },
    async execute(_toolCallId: string, params: any) {
      const searchPath = resolve(cwd, params.path ?? ".");
      if (!existsSync(searchPath)) {
        return fail(`Path '${params.path}' does not exist`);
      }

      const args = ["run", "--json", "-p", params.pattern];
      if (params.lang) args.push("-l", params.lang);
      args.push(searchPath);

      try {
        const stdout = await new Promise<string>((res, rej) => {
          execFile("sg", args, { timeout: 30000, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 }, (err, out, stderr) => {
            if (err && !out) return rej(new Error(stderr?.trim() || err.message));
            res(out);
          });
        });

        const results = JSON.parse(stdout || "[]");
        if (!Array.isArray(results) || results.length === 0) {
          return ok([]);
        }

        const matches = results.map((match) => ({
          file: match.file ?? "?",
          line: typeof match.range?.start?.line === "number" ? match.range.start.line + 1 : 0,
          text: String(match.text ?? match.matchedCode ?? "").trim(),
        }));

        return ok(matches);
      } catch (e: any) {
        return fail(`ast_search error: ${e.message}`);
      }
    },
  });

  return true;
}
