import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pp-capture-auth-"));
});

import { getDefaultConfig } from "./config.js";
import { captureAvailableModels } from "./event-handlers.js";
import { configureRouting, resolveSpec } from "./routing.js";

const agentDir = process.env.PI_CODING_AGENT_DIR!;

beforeEach(() => {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
    openai: { type: "oauth", access: "chatgpt", refresh: "refresh", expires: Date.now() + 3_600_000 },
  }), "utf-8");
  configureRouting(getDefaultConfig());
});

afterAll(() => {
  rmSync(agentDir, { recursive: true, force: true });
  delete process.env.PI_CODING_AGENT_DIR;
});

describe("captureAvailableModels OpenAI auth", () => {
  it("keeps API-key OpenAI pins but only adds effective OAuth to the ChatGPT route", () => {
    const models = [
      { provider: "openai", id: "gpt-6.2-astra" },
      { provider: "openai-codex", id: "gpt-6-astra" },
    ];
    const modelRegistry = {
      getAvailable: () => models,
      isUsingOAuth: vi.fn(() => false),
    };
    captureAvailableModels({ modelRegistry });
    expect(resolveSpec("gpt/astra")).toBe("openai-codex/gpt-6-astra");
    expect(resolveSpec("openai/gpt-6.2-astra")).toBe("openai/gpt-6.2-astra");

    modelRegistry.isUsingOAuth.mockReturnValue(true);
    captureAvailableModels({ modelRegistry });
    expect(resolveSpec("gpt/astra")).toBe("openai/gpt-6.2-astra");
  });
});
