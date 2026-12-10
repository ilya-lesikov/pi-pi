import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerWorktreeTrust } from "./worktree-trust.js";

let root: string;
let main: string;
let worktree: string;
let trustFile: string;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });

function decide(cwd: string, saved: Record<string, boolean>): string {
  writeFileSync(trustFile, JSON.stringify(saved));
  let handler: any;
  registerWorktreeTrust({ on: (_event: string, fn: any) => { handler = fn; } } as any, trustFile);
  return handler({ type: "project_trust", cwd }, {}).trusted;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pp-worktree-trust-")));
  main = join(root, "main");
  worktree = join(root, "wt");
  trustFile = join(root, "trust.json");
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", worktree);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("registerWorktreeTrust", () => {
  it("trusts a worktree, and a folder inside it, when the main checkout is trusted", () => {
    expect(decide(worktree, { [main]: true })).toBe("yes");
    mkdirSync(join(worktree, "sub"));
    expect(decide(join(worktree, "sub"), { [main]: true })).toBe("yes");
  });

  it("takes a decision saved above the main checkout, as pi does", () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "pp-worktree-trust-elsewhere-")));
    try {
      const far = join(elsewhere, "wt");
      git(main, "worktree", "add", "-q", "--detach", far);
      expect(decide(far, { [root]: true })).toBe("yes");
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("does not trust a folder that only claims to belong to the trusted repository", () => {
    const forged = join(root, "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, ".git"), `gitdir: ${join(main, ".git")}\n`);
    expect(decide(forged, { [main]: true })).toBe("undecided");
    // Pointing at the real worktree's record fails its link back.
    writeFileSync(join(forged, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    expect(decide(forged, { [main]: true })).toBe("undecided");
    // So does a .git symlinked to the real worktree's own.
    rmSync(join(forged, ".git"));
    symlinkSync(join(worktree, ".git"), join(forged, ".git"));
    expect(decide(forged, { [main]: true })).toBe("undecided");
  });

  it("ignores GIT_DIR and friends in its own environment", () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(main, ".git", "worktrees", "wt");
    try {
      expect(decide(plain, { [main]: true })).toBe("undecided");
      expect(decide(worktree, { [main]: true })).toBe("yes");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("leaves pi to decide when the main checkout is not trusted or is distrusted", () => {
    expect(decide(worktree, {})).toBe("undecided");
    expect(decide(worktree, { [main]: false })).toBe("undecided");
  });

  it("never overrides a decision saved for the worktree or a folder above it", () => {
    expect(decide(worktree, { [main]: true, [worktree]: false })).toBe("undecided");
    expect(decide(worktree, { [main]: true, [root]: false })).toBe("undecided");
  });

  it("leaves the main checkout itself and folders outside git to pi", () => {
    expect(decide(main, { [main]: true })).toBe("undecided");
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(decide(plain, { [main]: true })).toBe("undecided");
  });

  it("answers undecided when the trust file is missing or broken", () => {
    let handler: any;
    registerWorktreeTrust({ on: (_event: string, fn: any) => { handler = fn; } } as any, join(root, "missing.json"));
    expect(handler({ type: "project_trust", cwd: worktree }, {}).trusted).toBe("undecided");
    writeFileSync(trustFile, "{not json");
    registerWorktreeTrust({ on: (_event: string, fn: any) => { handler = fn; } } as any, trustFile);
    expect(handler({ type: "project_trust", cwd: worktree }, {}).trusted).toBe("undecided");
  });
});
