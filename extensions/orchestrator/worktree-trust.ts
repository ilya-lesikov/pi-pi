import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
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
    const top = git(cwd, "--show-toplevel");
    const common = git(cwd, "--git-common-dir");
    if (!top || !common || basename(common) !== ".git") return false;
    const main = canonical(dirname(common));
    if (main === canonical(top)) return false;
    const saved = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, unknown>;
    if (nearestDecision(saved, canonical(cwd)) !== undefined) return false;
    const trusted = nearestDecision(saved, main) === true;
    if (trusted) getLogger().debug({ s: "trust", cwd, main }, "trusting a worktree of a trusted checkout");
    return trusted;
  } catch {
    return false;
  }
}

function git(cwd: string, flag: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", flag], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return out || undefined;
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
