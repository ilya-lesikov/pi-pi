import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getLogger } from "./log.js";

/**
 * Trusts a linked git worktree (bb, `git worktree add`) whose main checkout pi
 * already trusts. pi saves trust per directory, and a fresh worktree path has
 * none, so in RPC mode its project skills and settings are silently skipped.
 * A decision saved for the worktree or any folder above it still wins: this
 * answers only where pi would otherwise fall back to its default.
 */
export function registerWorktreeTrust(pi: ExtensionAPI, trustFile = join(getAgentDir(), "trust.json")): void {
  pi.on("project_trust", (event) => ({ trusted: trustedThroughMainCheckout(event.cwd, trustFile) ? "yes" : "undecided" }));
}

function trustedThroughMainCheckout(cwd: string, trustFile: string): boolean {
  try {
    const main = mainCheckoutOf(cwd);
    if (!main) return false;
    const saved = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, unknown>;
    if (nearestDecision(saved, canonical(cwd)) !== undefined) return false;
    const trusted = nearestDecision(saved, main) === true;
    if (trusted) getLogger().debug({ s: "trust", cwd, main }, "trusting a worktree of a trusted checkout");
    return trusted;
  } catch {
    return false;
  }
}

/**
 * The main checkout `cwd` is a linked worktree of, or undefined. Both ends of
 * the link must agree: a `.git` file can point anywhere, and only the main
 * repository's own record of the worktree, pointing back at it, shows the
 * worktree was made from it.
 */
function mainCheckoutOf(cwd: string): string | undefined {
  const [top, gitDir, common] = git(cwd, ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"]) ?? [];
  if (!top || !gitDir || !common || basename(common) !== ".git") return undefined;
  if (canonical(dirname(gitDir)) !== canonical(join(common, "worktrees"))) return undefined;
  const backLink = readFileSync(join(gitDir, "gitdir"), "utf8").trim();
  // Folders, not the .git files: a .git symlinked to the real worktree's
  // resolves to the same file from any folder.
  const linked = resolve(gitDir, backLink);
  if (basename(linked) !== ".git" || canonical(dirname(linked)) !== canonical(top)) return undefined;
  const main = canonical(dirname(common));
  if (!statSync(join(main, ".git")).isDirectory() || main === canonical(top)) return undefined;
  return main;
}

// Variables that make git describe the repository they name instead of the
// one `cwd` is in. The rest (GIT_EXEC_PATH, GIT_CONFIG_*) are left to git.
const REPOSITORY_VARIABLES = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM"]);

function git(cwd: string, flags: string[]): string[] | undefined {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !REPOSITORY_VARIABLES.has(key)));
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", ...flags], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    const lines = out.split("\n").map((line) => line.trim());
    return lines.slice(0, flags.length);
  } catch {
    return undefined;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// pi's own lookup: the closest saved decision for the folder or one above it.
function nearestDecision(saved: Record<string, unknown>, path: string): boolean | undefined {
  for (let dir = path; ; dir = dirname(dir)) {
    const value = saved[dir];
    if (value === true || value === false) return value;
    if (dirname(dir) === dir) return undefined;
  }
}
