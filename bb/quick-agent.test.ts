import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createQuickAgent, PI_PI_PACKAGE } from "./quick-agent.js";

// A stand-in for pi: `list` names a pi-pi directory, the check and the request
// behave as FAKE_CHECK and FAKE_MODE say, and every run is logged as a JSON line.
const FAKE_PI = `#!/usr/bin/env node
(() => {
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ ...entry, args, cwd: process.cwd(), at: Date.now() }) + "\\n");
if (args[0] === "list") {
  log({ kind: "list" });
  const dim = (text) => process.env.FAKE_COLOR ? "\\x1b[2m" + text + "\\x1b[22m" : text;
  setTimeout(() => {
    process.stdout.write("User packages:\\n  npm:other\\n" + dim("    " + process.env.FAKE_OTHER) + "\\n  " + process.env.FAKE_PIPI + "\\n" + dim("    " + process.env.FAKE_PIPI) + "\\n");
    process.exit(0);
  }, Number(process.env.FAKE_LIST_DELAY ?? 0));
  return;
}
if (args.includes("--pp-agent-check")) {
  log({ kind: "check" });
  if (process.env.FAKE_CHECK === "fail") { process.stderr.write("noise\\npi-pi: agents.quick: claude/haiku has nothing to run on\\n"); process.exit(2); }
  if (process.env.FAKE_CHECK === "old") { process.stderr.write("Error: Unknown option: --pp-agent\\n"); process.exit(1); }
  process.stdout.write("zai/glm-5-air\\n");
  process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; }).on("end", () => {
  const mode = process.env.FAKE_MODE;
  if (mode === "hang") {
    // Deaf to SIGTERM, so only the group's SIGKILL ends it once pi is gone; reported once it is deaf, not before.
    const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('deaf'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    grandchild.stdout.once("data", () => log({ kind: "run", input, pid: process.pid, grandchild: grandchild.pid }));
    setInterval(() => {}, 1000);
    return;
  }
  log({ kind: "run", input });
  if (mode === "fail") { process.stderr.write("pi-pi: agents.quick: zai/glm-5-air is not usable (no model or no credentials)\\n"); process.exit(2); }
  if (mode === "empty") process.exit(0);
  setTimeout(() => { process.stdout.write("  Title for " + input.length + " chars\\n\\n"); process.exit(0); }, mode === "slow" ? 300 : 0);
});
})();
`;

let root: string;
let pi: string;
let logFile: string;

const entries = (): any[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const agent = (overrides: { piCommand?: string; piPiPath?: string; maxConcurrent?: number } = {}) => {
  const warnings: string[] = [];
  const quick = createQuickAgent({
    settings: async () => ({ piCommand: overrides.piCommand ?? pi, piPiPath: overrides.piPiPath }),
    warn: (message) => warnings.push(message),
    maxConcurrent: overrides.maxConcurrent,
  });
  return Object.assign(quick, { warnings });
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "pp-bb-quick-"));
  pi = join(root, "pi");
  writeFileSync(pi, FAKE_PI);
  chmodSync(pi, 0o755);
  for (const [dir, name] of [["pi-pi", PI_PI_PACKAGE], ["other", "other"]] as const) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "package.json"), JSON.stringify({ name }));
  }
  process.env.FAKE_PIPI = join(root, "pi-pi");
  process.env.FAKE_OTHER = join(root, "other");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const FAKE_SWITCHES = ["FAKE_MODE", "FAKE_CHECK", "FAKE_COLOR", "FAKE_LIST_DELAY"];

beforeEach(() => {
  logFile = join(root, `log-${Math.random().toString(36).slice(2)}.jsonl`);
  process.env.FAKE_LOG = logFile;
  for (const name of FAKE_SWITCHES) delete process.env[name];
});

afterEach(() => {
  for (const name of FAKE_SWITCHES) delete process.env[name];
});

describe("the quick agent's AI service", () => {
  it("sends the prompt on stdin to pi with only pi-pi loaded, from a directory it removes", async () => {
    const prompt = "@README.md --version\nname this thread";
    const answer = await agent().complete(prompt, new AbortController().signal);
    expect(answer).toBe(`Title for ${prompt.length} chars`);
    const run = entries().find((entry) => entry.kind === "run");
    expect(run.input).toBe(prompt);
    expect(run.args).toEqual(["-p", "--no-session", "--no-extensions", "-e", join(root, "pi-pi"), "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--pp-agent", "quick"]);
    expect(run.args.join(" ")).not.toContain("README");
    expect(run.cwd.startsWith(join(tmpdir(), "pi-pi-quick-"))).toBe(true);
    expect(existsSync(run.cwd)).toBe(false);
  });

  it("finds pi-pi in a coloured `pi list` too", async () => {
    process.env.FAKE_COLOR = "1";
    await agent().complete("a", new AbortController().signal);
    expect(entries().pop().args[4]).toBe(join(root, "pi-pi"));
  });

  it("stops waiting for a slow lookup of pi-pi when bb stops waiting", async () => {
    process.env.FAKE_LIST_DELAY = "3000";
    const controller = new AbortController();
    const started = Date.now();
    const pending = agent().complete("a", controller.signal);
    setTimeout(() => controller.abort(new Error("gave up")), 100);
    await expect(pending).rejects.toThrow("gave up");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("finds pi-pi once, and not at all when its directory is configured", async () => {
    const quick = agent();
    await quick.complete("a", new AbortController().signal);
    await quick.complete("b", new AbortController().signal);
    expect(entries().filter((entry) => entry.kind === "list")).toHaveLength(1);
    await agent({ piPiPath: "/opt/pi-pi" }).complete("c", new AbortController().signal);
    expect(entries().filter((entry) => entry.kind === "list")).toHaveLength(1);
    expect(entries().pop().args[4]).toBe("/opt/pi-pi");
  });

  it("kills pi and what it started when bb stops waiting", async () => {
    process.env.FAKE_MODE = "hang";
    const controller = new AbortController();
    const pending = agent().complete("x", controller.signal);
    await expect.poll(() => entries().find((entry) => entry.kind === "run"), { timeout: 5000 }).toBeTruthy();
    const run = entries().find((entry) => entry.kind === "run");
    controller.abort(new Error("Timed out after 8000ms"));
    await expect(pending).rejects.toThrow("Timed out after 8000ms");
    await expect.poll(() => alive(run.pid) || alive(run.grandchild), { timeout: 5000 }).toBe(false);
    await expect.poll(() => existsSync(run.cwd), { timeout: 5000 }).toBe(false);
  });

  it("fails with pi-pi's reason, and an empty answer is a failure too", async () => {
    process.env.FAKE_MODE = "fail";
    await expect(agent().complete("x", new AbortController().signal)).rejects.toThrow(/^agents\.quick: zai\/glm-5-air is not usable/);
    process.env.FAKE_MODE = "empty";
    await expect(agent().complete("x", new AbortController().signal)).rejects.toThrow("pi returned no answer");
  });

  it("runs a bounded number of requests at once, and drops one aborted while it waits", async () => {
    process.env.FAKE_MODE = "slow";
    const quick = agent({ maxConcurrent: 1 });
    const controller = new AbortController();
    const first = quick.complete("one", new AbortController().signal);
    const dropped = quick.complete("two", controller.signal);
    const third = quick.complete("three", new AbortController().signal);
    await expect.poll(() => entries().some((entry) => entry.kind === "run"), { timeout: 5000 }).toBe(true);
    controller.abort(new Error("dropped"));
    await expect(dropped).rejects.toThrow("dropped");
    await Promise.all([first, third]);
    const runs = entries().filter((entry) => entry.kind === "run");
    expect(runs.map((entry) => entry.input)).toEqual(["one", "three"]);
    expect(runs[1].at - runs[0].at).toBeGreaterThanOrEqual(250);
  });

  it("refuses new and queued requests and kills running ones once the plugin stops", async () => {
    process.env.FAKE_MODE = "hang";
    const quick = agent({ maxConcurrent: 1 });
    const running = quick.complete("one", new AbortController().signal);
    await expect.poll(() => entries().find((entry) => entry.kind === "run"), { timeout: 5000 }).toBeTruthy();
    const queued = quick.complete("two", new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopping = quick.stopAll();
    await expect(queued).rejects.toThrow("shutting down");
    await expect(running).rejects.toThrow("shutting down");
    await expect(quick.complete("three", new AbortController().signal)).rejects.toThrow("shutting down");
    await stopping;
    const run = entries().find((entry) => entry.kind === "run");
    // Dead once the SIGKILL lands; a moment for the kernel to reap what it hit.
    await expect.poll(() => alive(run.pid) || alive(run.grandchild), { timeout: 300 }).toBe(false);
    expect(entries().filter((entry) => entry.kind === "run")).toHaveLength(1);
  });

  it("waits out a kill already under way when the plugin stops", async () => {
    process.env.FAKE_MODE = "hang";
    const quick = agent();
    const controller = new AbortController();
    const pending = quick.complete("x", controller.signal);
    await expect.poll(() => entries().find((entry) => entry.kind === "run"), { timeout: 5000 }).toBeTruthy();
    const run = entries().find((entry) => entry.kind === "run");
    controller.abort(new Error("Timed out"));
    await expect(pending).rejects.toThrow("Timed out");
    await expect.poll(() => alive(run.pid), { timeout: 5000 }).toBe(false);
    expect(alive(run.grandchild)).toBe(true);
    await quick.stopAll();
    await expect.poll(() => alive(run.grandchild), { timeout: 300 }).toBe(false);
  });

  it("checks again after pi fails, but not after bb gives up waiting", async () => {
    process.env.FAKE_MODE = "slow";
    const quick = agent();
    expect(await quick.status()).toEqual({ ready: true });
    const controller = new AbortController();
    const abandoned = quick.complete("x", controller.signal);
    setTimeout(() => controller.abort(new Error("Timed out")), 100);
    await expect(abandoned).rejects.toThrow("Timed out");
    expect(await quick.status()).toEqual({ ready: true });
    expect(entries().filter((entry) => entry.kind === "check")).toHaveLength(1);
    process.env.FAKE_MODE = "fail";
    await expect(quick.complete("x", new AbortController().signal)).rejects.toThrow("not usable");
    expect(await quick.status()).toEqual({ ready: true });
    expect(entries().filter((entry) => entry.kind === "check")).toHaveLength(2);
  });

  it("survives a reset while a cached check is still running", async () => {
    const quick = agent();
    const first = quick.status();
    const second = quick.status();
    quick.reset();
    expect(await Promise.all([first, second])).toEqual([{ ready: true }, { ready: true }]);
  });

  it("is ready once pi-pi can run the quick agent, and remembers it", async () => {
    const quick = agent();
    expect(await quick.status()).toEqual({ ready: true });
    expect(await quick.status()).toEqual({ ready: true });
    expect(entries().filter((entry) => entry.kind === "check")).toHaveLength(1);
    expect(entries().find((entry) => entry.kind === "check").args).toContain("--pp-agent-check");
  });

  it("says why it is not ready", async () => {
    process.env.FAKE_CHECK = "fail";
    expect(await agent().status()).toEqual({ ready: false, message: "agents.quick: claude/haiku has nothing to run on" });
    process.env.FAKE_CHECK = "old";
    expect(await agent().status()).toEqual({ ready: false, message: "the pi-pi installed in pi is too old for --pp-agent; update it" });
    expect(await agent({ piCommand: join(root, "missing-pi") }).status()).toEqual({ ready: false, message: `"${join(root, "missing-pi")}" was not found on the bb server's machine` });
    process.env.FAKE_PIPI = join(root, "other");
    try {
      expect(await agent().status()).toEqual({ ready: false, message: `pi-pi is not installed in pi on the bb server's machine (\`${pi} install npm:${PI_PI_PACKAGE}\`)` });
    } finally {
      process.env.FAKE_PIPI = join(root, "pi-pi");
    }
  });
});
