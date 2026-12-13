export type Tier = "stupid" | "regular" | "smart" | "xsmart";
export type ModelSetName = "western" | "chinese";
export type FamilyName = "claude" | "gpt" | "glm" | "kimi" | "minimax";
export type SlotName = "haiku" | "sonnet" | "opus" | "fable" | "luna" | "terra" | "sol" | "astra" | "flagship" | "flash";
export type ProviderName = "claude-sub" | "codex" | "copilot" | "zai" | "kimi-code" | "moonshot" | "minimax" | "llm-api";

export interface SlotDefinition {
  family: FamilyName;
  slot: SlotName;
  tier: Tier;
  label: string;
  pattern: RegExp;
  proVariant?: boolean;
}

export interface FamilyDefinition {
  label: string;
  vendor: string;
  slots: readonly SlotDefinition[];
}

function slot(
  family: FamilyName,
  name: SlotName,
  tier: Tier,
  label: string,
  pattern: RegExp,
  proVariant = false,
): SlotDefinition {
  return { family, slot: name, tier, label, pattern, ...(proVariant ? { proVariant: true } : {}) };
}

const CLAUDE_SLOTS = [
  slot("claude", "haiku", "stupid", "Claude Haiku", /^claude-haiku-([0-9][a-z0-9.-]*)$/),
  slot("claude", "sonnet", "regular", "Claude Sonnet", /^claude-sonnet-([0-9][a-z0-9.-]*)$/),
  slot("claude", "opus", "smart", "Claude Opus", /^claude-opus-([0-9][a-z0-9.-]*)$/),
  slot("claude", "fable", "xsmart", "Claude Fable", /^claude-fable-([0-9][a-z0-9.-]*)$/),
] as const;

const GPT_SLOTS = [
  slot("gpt", "luna", "stupid", "GPT Luna", /^gpt-([0-9.]+)-luna(?:-pro)?$/, true),
  slot("gpt", "terra", "regular", "GPT Terra", /^gpt-([0-9.]+)-terra(?:-pro)?$/, true),
  slot("gpt", "sol", "smart", "GPT Sol", /^gpt-([0-9.]+)-sol(?:-pro)?$/, true),
  slot("gpt", "astra", "xsmart", "GPT Astra", /^gpt-([0-9.]+)-astra(?:-pro)?$/, true),
] as const;

const GLM_SLOTS = [
  slot("glm", "flash", "stupid", "GLM Flash", /^(?:z-ai\/)?glm-([0-9]+(?:\.[0-9]+)*)-flash(?:-official)?$/),
  slot("glm", "flagship", "smart", "GLM Flagship", /^(?:z-ai\/)?glm-([0-9]+(?:\.[0-9]+)*)(?:-official)?$/),
] as const;

const KIMI_SLOTS = [
  slot("kimi", "flagship", "smart", "Kimi Flagship", /^(?:kimi-)?k([0-9]+(?:\.[0-9]+)*(?:-pro)?)$/),
] as const;

const MINIMAX_SLOTS = [
  slot("minimax", "flagship", "smart", "MiniMax Flagship", /^minimax-m([0-9]+(?:\.[0-9]+)*)$/i),
] as const;

export const FAMILY_DEFINITIONS: Record<FamilyName, FamilyDefinition> = {
  claude: { label: "Claude", vendor: "anthropic", slots: CLAUDE_SLOTS },
  gpt: { label: "GPT", vendor: "openai", slots: GPT_SLOTS },
  glm: { label: "GLM", vendor: "zhipu", slots: GLM_SLOTS },
  kimi: { label: "Kimi", vendor: "moonshot", slots: KIMI_SLOTS },
  minimax: { label: "MiniMax", vendor: "minimax", slots: MINIMAX_SLOTS },
};

export const FAMILIES = Object.freeze(Object.keys(FAMILY_DEFINITIONS) as FamilyName[]);
export const SLOTS = Object.freeze(FAMILIES.flatMap((family) => FAMILY_DEFINITIONS[family].slots));
export const FAMILY_LABEL = Object.freeze(Object.fromEntries(FAMILIES.map((family) => [family, FAMILY_DEFINITIONS[family].label])) as Record<FamilyName, string>);
export const FAMILY_SLOTS = Object.freeze(Object.fromEntries(FAMILIES.map((family) => [family, FAMILY_DEFINITIONS[family].slots.map((entry) => entry.slot)])) as unknown as Record<FamilyName, readonly SlotName[]>);

export function slotsOf(family: FamilyName): SlotDefinition[] {
  return [...FAMILY_DEFINITIONS[family].slots];
}

export function slotDefinition(family: FamilyName, name: SlotName): SlotDefinition | undefined {
  return FAMILY_DEFINITIONS[family].slots.find((entry) => entry.slot === name);
}

export function slotOfModelId(id: string): { definition: SlotDefinition; version: string } | null {
  for (const definition of SLOTS) {
    const match = definition.pattern.exec(id);
    if (match) return { definition, version: match[1].replace(/\./g, "-").toLowerCase() };
  }
  return null;
}

export function canonicalSlotVersion(definition: SlotDefinition, id: string): string {
  const lower = id.toLowerCase();
  const match = definition.pattern.exec(lower);
  if (match?.[1]) return match[1].replace(/\./g, "-");

  const normalized = lower.replace(/\./g, "-");
  switch (definition.family) {
    case "claude":
      return normalized.replace(new RegExp(`^claude-${definition.slot}-`), "");
    case "gpt":
      return normalized.replace(/^gpt-/, "").replace(new RegExp(`-${definition.slot}(?:-pro)?$`), "");
    case "glm":
      return normalized.replace(/^(?:z-ai\/)?glm-/, "").replace(new RegExp(`-${definition.slot}(?:-official)?$`), "").replace(/-official$/, "");
    case "kimi":
      return normalized.replace(/^(?:kimi-)?k/, "");
    case "minimax":
      return normalized.replace(/^minimax-m/, "");
  }
}

export interface ProviderDefinition {
  label: string;
  concrete: readonly string[];
  accountScoped: boolean;
  families: readonly FamilyName[] | "all";
  serves: string;
}

export const PROVIDER_DEFINITIONS: Record<ProviderName, ProviderDefinition> = {
  "claude-sub": { label: "Claude subscription", concrete: ["pp-flant-anthropic-sub", "pp-claude-sub"], accountScoped: true, families: ["claude"], serves: "Claude" },
  codex: { label: "ChatGPT subscription", concrete: ["openai", "openai-codex"], accountScoped: true, families: ["gpt"], serves: "GPT" },
  copilot: { label: "GitHub Copilot", concrete: ["github-copilot"], accountScoped: false, families: ["claude", "gpt"], serves: "Claude, GPT" },
  zai: { label: "Z.ai Coding Plan", concrete: ["zai", "zai-coding-cn"], accountScoped: true, families: ["glm"], serves: "GLM" },
  "kimi-code": { label: "Kimi Code", concrete: ["kimi-coding"], accountScoped: true, families: ["kimi"], serves: "Kimi" },
  moonshot: { label: "Moonshot API", concrete: ["moonshotai", "moonshotai-cn"], accountScoped: true, families: ["kimi"], serves: "Kimi" },
  minimax: { label: "MiniMax Coding Plan", concrete: ["minimax", "minimax-cn"], accountScoped: true, families: ["minimax"], serves: "MiniMax" },
  "llm-api": { label: "LLM API", concrete: ["pp-flant-openai"], accountScoped: false, families: "all", serves: "all families and overrides" },
};

export const PROVIDER_NAMES = Object.freeze(Object.keys(PROVIDER_DEFINITIONS) as ProviderName[]);
export const DEFAULT_PROVIDER_ORDER: readonly ProviderName[] = ["claude-sub", "codex", "copilot", "zai", "kimi-code", "moonshot", "minimax", "llm-api"];
export const PROVIDER_LABEL = Object.freeze(Object.fromEntries(PROVIDER_NAMES.map((provider) => [provider, PROVIDER_DEFINITIONS[provider].label])) as Record<ProviderName, string>);
