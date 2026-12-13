import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pp-quick-agent-"));
});

const mocks = vi.hoisted(() => ({
  initFlantSync: vi.fn(),
  refreshClaudeOAuthToken: vi.fn(async () => null),
  refreshCodexOAuthToken: vi.fn(async () => null),
  refreshCopilotOAuthToken: vi.fn(async () => null),
  writeSync: vi.fn(),
}));

vi.mock("./flant-infra.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./flant-infra.js")>()),
  initFlantSync: (...args: any[]) => (mocks.initFlantSync as any)(...args),
  refreshClaudeOAuthToken: () => mocks.refreshClaudeOAuthToken(),
  refreshCodexOAuthToken: () => mocks.refreshCodexOAuthToken(),
  refreshCopilotOAuthToken: () => mocks.refreshCopilotOAuthToken(),
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: (...args: any[]) => (mocks.writeSync as any)(...args),
}));

import { registerQuickAgent } from "./quick-agent.js";

class Exit extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

function makePi() {
  const handlers = new Map<string, (...args: any[]) => any>();
  return {
    handlers,
    on: vi.fn((event: string, handler: (...args: any[]) => any) => handlers.set(event, handler)),
    setModel: vi.fn(async () => true),
    setThinkingLevel: vi.fn(),
    setActiveTools: vi.fn(),
  };
}

function makeCtx(models: Array<{ provider: string; id: string }>, mode = "print") {
  return {
    mode,
    modelRegistry: {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
    },
  };
}

function writeProjectConfig(quick: { model: string; thinking: string }): void {
  mkdirSync(join(cwd, ".pp"), { recursive: true });
  writeFileSync(join(cwd, ".pp", "config.json"), JSON.stringify({ agents: { quick } }));
}

let cwd: string;
let stderr: string;
const originalCwd = process.cwd();

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockClear();
  cwd = mkdtempSync(join(tmpdir(), "pp-quick-cwd-"));
  process.chdir(cwd);
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => { stderr += String(chunk); return true; });
  vi.spyOn(process, "exit").mockImplementation((code?: any) => { throw new Exit(code); });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  rmSync(cwd, { recursive: true, force: true });
});

describe("registerQuickAgent", () => {
  it("runs the configured quick model with no tools and its own system prompt", async () => {
    writeProjectConfig({ model: "zai/glm-5-air", thinking: "low" });
    const pi = makePi();
    registerQuickAgent(pi as any, "quick");
    await pi.handlers.get("session_start")!({}, makeCtx([{ provider: "zai", id: "glm-5" }, { provider: "zai", id: "glm-5-air" }]));
    expect(pi.setModel).toHaveBeenCalledWith({ provider: "zai", id: "glm-5-air" });
    expect(pi.setThinkingLevel).toHaveBeenCalledWith("low");
    expect(pi.setActiveTools).toHaveBeenCalledWith([]);
    expect(mocks.initFlantSync).toHaveBeenCalledTimes(2);
    expect(mocks.initFlantSync.mock.calls.every((call) => call[1] === process.cwd())).toBe(true);
    const { systemPrompt } = await pi.handlers.get("before_agent_start")!({ prompt: "x", systemPrompt: "orchestrator" });
    expect(systemPrompt).toMatch(/^You answer exactly one request/);
    expect(pi.handlers.has("turn_end")).toBe(false);
    expect(mocks.writeSync).not.toHaveBeenCalled();
  });

  it("reads the project config without creating a .pp directory", () => {
    registerQuickAgent(makePi() as any, "quick");
    expect(() => rmSync(join(cwd, ".pp"))).toThrow(/ENOENT/);
  });

  it("refreshes only the credential of the provider it resolved to", async () => {
    writeProjectConfig({ model: "openai-codex/gpt-6-luna", thinking: "off" });
    const pi = makePi();
    registerQuickAgent(pi as any, "quick");
    await pi.handlers.get("session_start")!({}, makeCtx([{ provider: "openai-codex", id: "gpt-6-luna" }]));
    expect(mocks.refreshCodexOAuthToken).toHaveBeenCalledTimes(1);
    expect(mocks.refreshCopilotOAuthToken).not.toHaveBeenCalled();
  });

  it("recaptures and re-resolves after a rejected ChatGPT refresh", async () => {
    writeProjectConfig({ model: "gpt/luna", thinking: "off" });
    const models = [
      { provider: "openai-codex", id: "gpt-6-luna" },
      { provider: "pp-flant-openai", id: "gpt-6-luna" },
    ];
    mocks.refreshCodexOAuthToken.mockImplementationOnce(async () => {
      models.splice(0, 1);
      return null;
    });
    const pi = makePi();
    registerQuickAgent(pi as any, "quick");
    await pi.handlers.get("session_start")!({}, makeCtx(models));
    expect(pi.setModel).toHaveBeenCalledWith({ provider: "pp-flant-openai", id: "gpt-6-luna" });
  });

  it("prints the model and exits without a request when only asked to check", async () => {
    writeProjectConfig({ model: "zai/glm-5-air", thinking: "off" });
    const pi = makePi();
    registerQuickAgent(pi as any, "quick", true);
    await expect(pi.handlers.get("session_start")!({}, makeCtx([{ provider: "zai", id: "glm-5-air" }]))).rejects.toEqual(new Exit(0));
    expect(mocks.writeSync).toHaveBeenCalledWith(1, "zai/glm-5-air\n");
  });

  it("exits non-zero rather than fall back to pi's model when the quick model has nothing to run on", async () => {
    writeProjectConfig({ model: "zai/missing", thinking: "off" });
    const pi = makePi();
    registerQuickAgent(pi as any, "quick");
    await expect(pi.handlers.get("session_start")!({}, makeCtx([{ provider: "zai", id: "glm-5" }]))).rejects.toEqual(new Exit(2));
    expect(stderr).toContain("pi-pi: agents.quick: zai/missing has nothing to run on");
    expect(pi.setModel).not.toHaveBeenCalled();
  });

  it("exits non-zero when pi will not switch to the model", async () => {
    writeProjectConfig({ model: "zai/glm-5-air", thinking: "off" });
    const pi = makePi();
    pi.setModel.mockResolvedValue(false);
    registerQuickAgent(pi as any, "quick");
    await expect(pi.handlers.get("session_start")!({}, makeCtx([{ provider: "zai", id: "glm-5-air" }]))).rejects.toEqual(new Exit(2));
    expect(stderr).toContain("zai/glm-5-air is not usable");
  });

  it("exits non-zero when switching the model throws, instead of carrying on with pi's model", async () => {
    writeProjectConfig({ model: "zai/glm-5-air", thinking: "off" });
    const pi = makePi();
    pi.setModel.mockRejectedValue(new Error("no API key for zai"));
    registerQuickAgent(pi as any, "quick");
    await expect(pi.handlers.get("session_start")!({}, makeCtx([{ provider: "zai", id: "glm-5-air" }]))).rejects.toEqual(new Exit(2));
    expect(stderr).toContain("pi-pi: no API key for zai");
    expect(pi.setActiveTools).not.toHaveBeenCalled();
  });

  it("exits with the provider's error as soon as the request fails, before pi retries it", async () => {
    const pi = makePi();
    registerQuickAgent(pi as any, "quick");
    const messageEnd = pi.handlers.get("message_end")!;
    await messageEnd({ message: { role: "assistant", stopReason: "stop", content: [] } });
    await messageEnd({ message: { role: "user", stopReason: "error" } });
    await expect(messageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "529 overloaded" } })).rejects.toEqual(new Exit(1));
    expect(stderr).toBe("pi-pi: 529 overloaded\n");
  });

  it("refuses roles other than quick, and sessions outside print and json mode", async () => {
    expect(() => registerQuickAgent(makePi() as any, "explore")).toThrow(new Exit(2));
    expect(stderr).toContain('supports only "quick", not "explore"');
    const pi = makePi();
    registerQuickAgent(pi as any, "quick");
    await expect(pi.handlers.get("session_start")!({}, makeCtx([], "tui"))).rejects.toEqual(new Exit(2));
    expect(stderr).toContain("runs only in print mode");
  });

  it("exits non-zero on an invalid config", () => {
    writeProjectConfig({ model: "", thinking: "off" });
    expect(() => registerQuickAgent(makePi() as any, "quick")).toThrow(new Exit(2));
    expect(stderr).toContain("pi-pi: config error: config.agents.quick.model must be a non-empty string");
  });
});
