import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pruneTranscripts, TranscriptStore, transcriptRoots } from "./transcripts.js";

let cwd: string;
let cache: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pp-transcripts-"));
  cache = mkdtempSync(join(tmpdir(), "pp-transcripts-cache-"));
  mkdirSync(join(cwd, ".pp"));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(cache, { recursive: true, force: true });
});

const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

describe("TranscriptStore", () => {
  it("writes a pi session file per worker, one line per message, private to the user", async () => {
    const warn = vi.fn();
    const store = new TranscriptStore(cwd, "sess/1", warn, cache);
    store.open("explore-1");
    store.append("explore-1", { role: "user", content: "task" });
    store.append("explore-1", { role: "assistant", content: [{ type: "text", text: "done" }] });
    store.append("explore-1", { nope: true });
    await store.drain("explore-1");
    const file = store.fileFor("explore-1")!;
    expect(file).toBe(join(cwd, ".pp", "workers", "sess_1", "explore-1.jsonl"));
    const [header, first, second, ...rest] = lines(file);
    expect(header).toMatchObject({ type: "session", version: 3, cwd });
    expect(first).toMatchObject({ type: "message", parentId: null, message: { role: "user", content: "task" } });
    expect(second.parentId).toBe(first.id);
    expect(typeof second.timestamp).toBe("string");
    expect(rest).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(cwd, ".pp", ".gitignore"), "utf8")).toBe("*\n");
    expect(warn).not.toHaveBeenCalled();
  });

  it("never edits an existing .gitignore, and moves transcripts out of the project when it does not ignore them", async () => {
    writeFileSync(join(cwd, ".pp", ".gitignore"), "logs/\n");
    const warn = vi.fn();
    const store = new TranscriptStore(cwd, "s", warn, cache);
    store.append("w-1", { role: "user", content: "x" });
    await store.drain("w-1");
    expect(readFileSync(join(cwd, ".pp", ".gitignore"), "utf8")).toBe("logs/\n");
    expect(store.fileFor("w-1")!.startsWith(cache)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/outside the project/));
    writeFileSync(join(cwd, ".pp", ".gitignore"), "state/\nworkers/\n");
    const kept = new TranscriptStore(cwd, "s2", vi.fn(), cache);
    kept.open("w-1");
    expect(kept.fileFor("w-1")!.startsWith(join(cwd, ".pp"))).toBe(true);
  });

  describe("inside a git repository", () => {
    let config: string;
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };

    beforeEach(() => {
      config = mkdtempSync(join(tmpdir(), "pp-transcripts-git-"));
      writeFileSync(join(config, "gitconfig"), "");
      process.env.GIT_CONFIG_GLOBAL = join(config, "gitconfig");
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      execFileSync("git", ["init", "-q"], { cwd });
    });

    afterEach(() => {
      for (const [key, value] of [["GIT_CONFIG_GLOBAL", saved.global], ["GIT_CONFIG_NOSYSTEM", saved.nosystem]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(config, { recursive: true, force: true });
    });

    it("keeps transcripts in the project when a rule outside .pp/.gitignore ignores them", () => {
      writeFileSync(join(cwd, ".pp", ".gitignore"), "state/\nlogs/\n");
      writeFileSync(join(config, "ignore"), "/.pp/\n");
      writeFileSync(join(config, "gitconfig"), `[core]\n\texcludesFile = ${join(config, "ignore")}\n`);
      const warn = vi.fn();
      const store = new TranscriptStore(cwd, "s", warn, cache);
      store.open("w-1");
      expect(store.fileFor("w-1")!.startsWith(join(cwd, ".pp", "workers"))).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      expect(readFileSync(join(cwd, ".pp", ".gitignore"), "utf8")).toBe("state/\nlogs/\n");
    });

    it("does not trust a rule that ignores some files but not the folder", () => {
      writeFileSync(join(cwd, ".pp", ".gitignore"), "*.jsonl\n!w-*.jsonl\n");
      const warn = vi.fn();
      const store = new TranscriptStore(cwd, "s", warn, cache);
      store.open("w-1");
      expect(store.fileFor("w-1")!.startsWith(cache)).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/outside the project/));
    });

    it("moves transcripts out when git says nothing ignores them", () => {
      writeFileSync(join(cwd, ".pp", ".gitignore"), "logs/\n");
      const warn = vi.fn();
      const store = new TranscriptStore(cwd, "s", warn, cache);
      store.open("w-1");
      expect(store.fileFor("w-1")!.startsWith(cache)).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/outside the project/));
    });
  });

  it("does not reuse a file left by an earlier session with the same worker id", async () => {
    const first = new TranscriptStore(cwd, "s", vi.fn(), cache);
    first.append("w-1", { role: "user", content: "one" });
    await first.drain("w-1");
    const second = new TranscriptStore(cwd, "s", vi.fn(), cache);
    second.append("w-1", { role: "user", content: "two" });
    await second.drain("w-1");
    expect(second.fileFor("w-1")).not.toBe(first.fileFor("w-1"));
    expect(lines(first.fileFor("w-1")!)).toHaveLength(2);
  });

  it("turns itself off for a worker when the disk refuses, without throwing", async () => {
    writeFileSync(join(cwd, ".pp", "workers"), "not a directory");
    const store = new TranscriptStore(cwd, "s", vi.fn(), cache);
    store.append("w-1", { role: "user", content: "x" });
    await store.drain("w-1");
    expect(store.fileFor("w-1")).toBeUndefined();
    expect(() => store.append("w-1", { role: "user", content: "y" })).not.toThrow();
  });

  it("stops at the size cap with a marker line", async () => {
    const store = new TranscriptStore(cwd, "s", vi.fn(), cache);
    const big = "x".repeat(1024 * 1024);
    for (let i = 0; i < 25; i++) store.append("w-1", { role: "assistant", content: [{ type: "text", text: big }] });
    await store.drain("w-1");
    const file = join(cwd, ".pp", "workers", "s", "w-1.jsonl");
    const all = lines(file);
    expect(all.at(-1)).toMatchObject({ type: "custom", customType: "pi-pi-truncated" });
    expect(statSync(file).size).toBeLessThan(21 * 1024 * 1024);
    expect(store.fileFor("w-1")).toBeUndefined();
  });
});

describe("pruneTranscripts", () => {
  it("removes session folders untouched for a week and keeps recent ones", async () => {
    const [root] = transcriptRoots(cwd, cache);
    const old = join(root!, "old");
    const fresh = join(root!, "fresh");
    mkdirSync(old, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(old, "w.jsonl"), "{}\n");
    writeFileSync(join(fresh, "w.jsonl"), "{}\n");
    const longAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    utimesSync(join(old, "w.jsonl"), longAgo, longAgo);
    utimesSync(old, longAgo, longAgo);
    await pruneTranscripts([root!, join(cache, "missing")]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe("pruneTranscripts and worker state", () => {
  it("keeps a week-old session folder that still holds a result its parent never took in", async () => {
    const root = join(cwd, ".pp", "workers");
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    for (const [name, delivered] of [["pending", false], ["done", true]] as const) {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "w-1.worker.json"), JSON.stringify({ delivered, version: 1, id: "w-1", status: "completed" }));
      utimesSync(join(dir, "w-1.worker.json"), old / 1000, old / 1000);
      utimesSync(dir, old / 1000, old / 1000);
    }
    await pruneTranscripts([root]);
    expect(existsSync(join(root, "pending"))).toBe(true);
    expect(existsSync(join(root, "done"))).toBe(false);
  });
});

describe("TranscriptStore, round two", () => {
  it("treats a later negation as not ignoring workers", async () => {
    writeFileSync(join(cwd, ".pp", ".gitignore"), "*\n!workers/\n");
    const store = new TranscriptStore(cwd, "s", vi.fn(), cache);
    store.open("w-1");
    expect(store.fileFor("w-1")!.startsWith(cache)).toBe(true);
    writeFileSync(join(cwd, ".pp", ".gitignore"), "workers/**\n!w*/**\n");
    const unclear = new TranscriptStore(cwd, "s3", vi.fn(), cache);
    unclear.open("w-1");
    expect(unclear.fileFor("w-1")!.startsWith(cache)).toBe(true);
    writeFileSync(join(cwd, ".pp", ".gitignore"), "!workers/\nworkers/**\n");
    const again = new TranscriptStore(cwd, "s2", vi.fn(), cache);
    again.open("w-1");
    expect(again.fileFor("w-1")!.startsWith(join(cwd, ".pp"))).toBe(true);
  });

  it("drops queued writes when the file could not be created, rather than writing into someone else's", async () => {
    const store = new TranscriptStore(cwd, "s", vi.fn(), cache);
    store.open("w-1");
    const file = store.fileFor("w-1")!;
    // Another process took the name between the check and the exclusive create.
    mkdirSync(join(cwd, ".pp", "workers", "s"), { recursive: true });
    writeFileSync(file, "theirs\n");
    store.append("w-1", { role: "user", content: "mine" });
    await store.drain("w-1");
    expect(readFileSync(file, "utf8")).toBe("theirs\n");
    expect(store.fileFor("w-1")).toBeUndefined();
  });

  it("continues a resumed worker in a new file", async () => {
    const store = new TranscriptStore(cwd, "s", vi.fn(), cache);
    store.append("w-1", { role: "user", content: "first run" });
    const first = store.fileFor("w-1")!;
    store.rotate("w-1");
    store.append("w-1", { role: "user", content: "second run" });
    await store.drain("w-1");
    const second = store.fileFor("w-1")!;
    expect(second).not.toBe(first);
    expect(lines(first).at(-1).message.content).toBe("first run");
    expect(lines(second).at(-1).message.content).toBe("second run");
  });

  it("never gives a resumed run the name of a file still being created", async () => {
    const store = new TranscriptStore(cwd, "s", vi.fn(), cache);
    store.open("w-1");
    store.rotate("w-1");
    store.append("w-1", { role: "user", content: "second run" });
    await store.drain("w-1");
    expect(store.fileFor("w-1")).toBe(join(cwd, ".pp", "workers", "s", "w-1-2.jsonl"));
    expect(lines(store.fileFor("w-1")!).at(-1).message.content).toBe("second run");
  });
});
