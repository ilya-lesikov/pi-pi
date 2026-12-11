/**
 * The real side effects behind ProvisionEffects. Kept apart from the decision
 * logic so tests exercise that logic without a network or a filesystem.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { which as whichOnPath } from "../lsp/servers.js";
import type { ProvisionEffects } from "./install.js";

const FETCH_TIMEOUT_MS = 120_000;

/**
 * The timeout has to outlive the headers. A server that answers and then
 * stalls mid-body would otherwise hang the download forever — and an `lsp`
 * call awaiting a lazy install would hang with it — so cancellation stays
 * armed until the body has been consumed.
 */
async function fetchWithin<T>(url: string, consume: (response: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      // GitHub's API rejects requests without one.
      headers: { "user-agent": "pi-pi", accept: "application/vnd.github+json" },
      redirect: "follow",
    });
    if (!response.ok) throw new Error(`GET ${url} → HTTP ${response.status}`);
    return await consume(response);
  } finally {
    clearTimeout(timer);
  }
}

export const nodeProvisionEffects: ProvisionEffects = {
  // PATH only: Windows `where` also searches the current directory, and the
  // probe below would then run a binary the workspace put there.
  which(command) {
    return whichOnPath(command);
  },

  runs(path, args) {
    try {
      execFileSync(path, [...args], {
        stdio: "ignore",
        timeout: 10_000,
        // A shim that traps SIGTERM would otherwise hold the session past the timeout.
        killSignal: "SIGKILL",
        // npm installs servers on Windows as .cmd shims, which only a shell runs.
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(path),
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  },

  async fetchBytes(url) {
    return fetchWithin(url, async (response) => Buffer.from(await response.arrayBuffer()));
  },

  async fetchText(url) {
    return fetchWithin(url, (response) => response.text());
  },

  run(command, args, options) {
    execFileSync(command, args, {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : undefined,
      timeout: options?.timeoutMs ?? 300_000,
      stdio: "pipe",
      encoding: "utf-8",
      // npm and other node tooling ship as .cmd launchers on Windows, which
      // CreateProcess cannot execute directly; only a shell can.
      shell: process.platform === "win32",
    });
  },

  extract(archive, kind, binary, dir) {
    const staging = mkdtempSync(join(tmpdir(), "pi-pi-provision-"));
    const exe = process.platform === "win32" ? `${binary}.exe` : binary;
    // Registered before anything can throw: the caller copies the binary out,
    // and neither the archive nor the unpacked tree should outlive that.
    stagingDirs.add(staging);

    if (kind === "gz" || kind === "raw") {
      const target = join(staging, exe);
      writeFileSync(target, kind === "gz" ? gunzipSync(archive) : archive);
      return target;
    }

    const archivePath = join(staging, `archive.${kind}`);
    writeFileSync(archivePath, archive);

    if (kind === "tar.gz") {
      execFileSync("tar", ["-xf", archivePath, "-C", staging], { stdio: "pipe", timeout: 120_000 });
    } else if (kind === "zip") {
      // PowerShell is always present on Windows; unzip is not always present
      // elsewhere, so tar (which reads zip since bsdtar) is the safer default.
      if (process.platform === "win32") {
        // A single quote inside a PowerShell literal ends it. -LiteralPath
        // stops wildcard expansion, not command parsing, so the quote has to
        // be doubled before the path reaches the parser.
        const quote = (path: string) => `'${path.replaceAll("'", "''")}'`;
        execFileSync(
          "powershell",
          ["-NoProfile", "-NonInteractive", "-Command", `Expand-Archive -LiteralPath ${quote(archivePath)} -DestinationPath ${quote(staging)} -Force`],
          { stdio: "pipe", timeout: 120_000 },
        );
      } else {
        execFileSync("tar", ["-xf", archivePath, "-C", staging], { stdio: "pipe", timeout: 120_000 });
      }
    } else {
      throw new Error(`unsupported archive kind: ${kind}`);
    }

    const found = findBinary(staging, exe);
    if (!found) throw new Error(`no ${exe} inside the downloaded archive`);
    return found;
  },

  discardStaging() {
    for (const dir of stagingDirs) rmSync(dir, { recursive: true, force: true });
    stagingDirs.clear();
  },
};

const stagingDirs = new Set<string>();

/** Release archives nest the binary under a versioned directory. */
function findBinary(root: string, name: string, depth = 0): string | null {
  if (depth > 3) return null;
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const stat = statSync(path);
    if (stat.isFile() && entry === name) return path;
    if (stat.isDirectory()) {
      const nested = findBinary(path, name, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}
