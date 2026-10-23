// pi-pi's quick agent as a bb AI service: each request runs
// `pi -p --pp-agent quick` once, with only pi-pi loaded, on the machine that
// runs bb's server. The prompt goes in on stdin and is never an argument: pi
// would read an argument starting with "@" as a file, and arguments show in ps.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PI_PI_PACKAGE = "@ilya-lesikov/pi-pi";

export type QuickStatus = { ready: true } | { ready: false; message: string };

export interface QuickAgentOptions {
  /** pi's command, and pi-pi's directory when it is not to be found with `pi list`. */
  settings: () => Promise<{ piCommand: string; piPiPath?: string }>;
  warn: (message: string) => void;
  /** Requests running at once; more wait for a slot. */
  maxConcurrent?: number;
  /** A run nobody aborted is killed after this long. */
  ceilingMs?: number;
}

const OUTPUT_LIMIT = 64 * 1024;
const LIST_TIMEOUT_MS = 15_000;
const CHECK_TIMEOUT_MS = 20_000;
const READY_FOR_MS = 5 * 60_000;
const NOT_READY_FOR_MS = 30_000;
const KILL_GRACE_MS = 1000;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function createQuickAgent(options: QuickAgentOptions) {
  const maxConcurrent = options.maxConcurrent ?? 3;
  const ceilingMs = options.ceilingMs ?? 60_000;
  const children = new Set<ChildProcess>();
  // Kills whose SIGKILL is still to come, which outlive the child they were for.
  const killing = new Set<Promise<void>>();
  const stop = (child: ChildProcess) => {
    const done = kill(child);
    killing.add(done);
    void done.then(() => killing.delete(done));
  };
  let located: { key: string; path: Promise<string> } | null = null;
  let checked: { at: number; status: Promise<QuickStatus> } | null = null;
  let running = 0;
  const waiting: Array<{ take: () => void; drop: (error: Error) => void }> = [];
  let stopped = false;
  const stoppedError = () => new Error("pi-pi's bb plugin is shutting down");

  const run = (command: string, args: string[], { input, cwd, signal, timeoutMs }: { input?: string; cwd?: string; signal?: AbortSignal; timeoutMs: number }) =>
    new Promise<RunResult>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError(signal));
      if (stopped) return reject(stoppedError());
      // Its own process group, so a kill reaches whatever pi started too.
      const child = spawn(command, args, { cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      children.add(child);
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (error: Error | null, result?: RunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(ceiling);
        signal?.removeEventListener("abort", onAbort);
        if (error) {
          stop(child);
          reject(error);
        } else resolve(result!);
      };
      const onAbort = () => finish(abortError(signal!));
      const ceiling = setTimeout(() => finish(new Error(`pi did not answer within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { if (stdout.length < OUTPUT_LIMIT) stdout += chunk; });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < OUTPUT_LIMIT) stderr = (stderr + chunk).slice(-OUTPUT_LIMIT); });
      child.on("error", (error: NodeJS.ErrnoException) => {
        children.delete(child);
        finish(error.code === "ENOENT" ? new Error(`"${command}" was not found on the bb server's machine`) : error);
      });
      child.on("close", (code) => {
        children.delete(child);
        finish(null, { code, stdout, stderr });
      });
      if (input !== undefined) {
        // A child that exits before reading all of it closes the pipe; its exit says why.
        child.stdin!.on("error", () => {});
        child.stdin!.end(input);
      }
    });

  const locate = async (piCommand: string): Promise<string> => {
    const result = await run(piCommand, ["list"], { timeoutMs: LIST_TIMEOUT_MS });
    if (result.code !== 0) throw new Error(`\`${piCommand} list\` failed: ${lastLine(result.stderr) || `exit code ${result.code}`}`);
    // Each package's directory is an indented line under its source, dimmed when pi is made to colour a pipe.
    for (const line of result.stdout.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
      const path = line.trim();
      if (!line.startsWith("    ") || !path.startsWith("/")) continue;
      try {
        if (JSON.parse(await readFile(join(path, "package.json"), "utf8"))?.name === PI_PI_PACKAGE) return path;
      } catch {}
    }
    throw new Error(`pi-pi is not installed in pi on the bb server's machine (\`${piCommand} install npm:${PI_PI_PACKAGE}\`)`);
  };

  const launch = async () => {
    const { piCommand, piPiPath } = await options.settings();
    const command = piCommand.trim() || "pi";
    const configured = piPiPath?.trim();
    const key = `${command}\0${configured ?? ""}`;
    if (located?.key !== key) located = { key, path: configured ? Promise.resolve(configured) : locate(command) };
    const attempt = located;
    try {
      const path = await attempt.path;
      return { command, args: ["-p", "--no-session", "--no-extensions", "-e", path, "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--pp-agent", "quick"] };
    } catch (error) {
      // Looked up again next time: pi-pi may get installed meanwhile.
      if (located === attempt) located = null;
      throw error;
    }
  };

  const failure = (result: RunResult): Error => {
    const reason = lastLine(result.stderr);
    if (/unknown option.*--pp-agent/i.test(reason)) return new Error("the pi-pi installed in pi is too old for --pp-agent; update it");
    return new Error(reason.replace(/^pi-pi: /, "") || `pi exited with code ${result.code}`);
  };

  const check = async (): Promise<QuickStatus> => {
    try {
      const { command, args } = await launch();
      const result = await run(command, [...args, "--pp-agent-check"], { cwd: tmpdir(), timeoutMs: CHECK_TIMEOUT_MS });
      return result.code === 0 ? { ready: true } : { ready: false, message: failure(result).message };
    } catch (error) {
      return { ready: false, message: error instanceof Error ? error.message : String(error) };
    }
  };

  const acquire = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(abortError(signal));
      if (stopped) return reject(stoppedError());
      if (running < maxConcurrent) {
        running++;
        return resolve();
      }
      const entry = {
        take: () => {
          signal.removeEventListener("abort", onAbort);
          running++;
          resolve();
        },
        drop: (error: Error) => {
          signal.removeEventListener("abort", onAbort);
          waiting.splice(waiting.indexOf(entry), 1);
          reject(error);
        },
      };
      const onAbort = () => entry.drop(abortError(signal));
      waiting.push(entry);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  const release = () => {
    running--;
    waiting.shift()?.take();
  };

  return {
    async status(): Promise<QuickStatus> {
      const cached = checked;
      if (cached) {
        const status = await cached.status;
        if (Date.now() - cached.at < (status.ready ? READY_FOR_MS : NOT_READY_FOR_MS)) return status;
      }
      const current = { at: Date.now(), status: check() };
      checked = current;
      return current.status;
    },

    async complete(prompt: string, signal: AbortSignal): Promise<string> {
      if (signal.aborted) throw abortError(signal);
      try {
        // A cold lookup of pi-pi is shared and runs on; only this request stops waiting for it.
        const { command, args } = await untilAborted(launch(), signal);
        await acquire(signal);
        let dir: string | null = null;
        try {
          // An empty directory: pi-pi reads no project's config, and what it writes there goes with it.
          dir = await mkdtemp(join(tmpdir(), "pi-pi-quick-"));
          const result = await run(command, args, { input: prompt, cwd: dir, signal, timeoutMs: ceilingMs });
          if (stopped) throw stoppedError();
          const answer = result.stdout.trim();
          if (result.code === 0 && answer) return answer;
          throw result.code === 0 ? new Error("pi returned no answer") : failure(result);
        } finally {
          release();
          if (dir) await rm(dir, { recursive: true, force: true }).catch((error) => options.warn(`could not remove ${dir}: ${error instanceof Error ? error.message : String(error)}`));
        }
      } catch (error) {
        // What made pi fail may be what the status says is fine; bb giving up or a shutdown says nothing about it.
        if (!signal.aborted && !stopped) checked = null;
        throw error;
      }
    },

    reset(): void {
      located = null;
      checked = null;
    },

    /** Refuse new runs, drop the queued ones and kill the rest, for the plugin's shutdown; settles once every kill is through. */
    async stopAll(): Promise<void> {
      stopped = true;
      for (const entry of [...waiting]) entry.drop(stoppedError());
      for (const child of children) stop(child);
      await Promise.all(killing);
    },
  };
}

// The whole group, and SIGKILL after the grace whether or not pi itself is
// gone: what it started may outlive it.
function kill(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return Promise.resolve();
  const signal = (name: NodeJS.Signals) => {
    try {
      if (process.platform === "win32") child.kill(name);
      else process.kill(-child.pid!, name);
    } catch {}
  };
  signal("SIGTERM");
  return new Promise((resolve) => setTimeout(() => {
    signal("SIGKILL");
    resolve();
  }, KILL_GRACE_MS).unref());
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("The request was cancelled");
}

function lastLine(text: string): string {
  return text.trim().split("\n").filter((line) => line.trim()).pop()?.trim() ?? "";
}
