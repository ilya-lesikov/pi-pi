import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type SkillLayer = "project" | "global" | "bundled";

// "any" marks guidance written to be followed by a subagent as well: it can be
// preloaded into a spawn. Everything else addresses the main agent — it tells
// the reader to delegate, ask the user, or commission reviews, which a worker
// cannot do — and stays out of subagent prompts.
export type SkillAudience = "main" | "any";

/** One skill as found on disk. */
export interface FoundSkill {
  name: string;
  description: string;
  audience: SkillAudience;
  /** Kept out of the catalog; still loadable by name, and usable as an extension. */
  hidden: boolean;
  layer: SkillLayer;
  /** The path it was found at, through any symlink. */
  filePath: string;
  /** The directory the file really lives in: its references resolve against it. */
  dir: string;
  /** The skill folder it was found in. */
  folder: string;
  /** Same-named skills it won over, highest precedence first. */
  shadows: Array<{ layer: SkillLayer; filePath: string }>;
}

/** How the user set one skill up, in one config file. `null` cancels a lower file's entry. */
export interface SkillEntry {
  extends?: string;
  replaces?: string;
  standalone?: boolean;
  enabled?: boolean;
  audience?: SkillAudience;
}

export type SkillEntries = Record<string, SkillEntry | null>;

export interface SkillLayerToggles {
  loadBundled: boolean;
  loadGlobal: boolean;
  loadProject: boolean;
}

export interface SkillInputs {
  cwd: string;
  toggles?: SkillLayerToggles;
  /** pi trusts the project: its skill folders and its config's skill entries apply only then. */
  trusted: boolean;
  entries: { global?: SkillEntries; project?: SkillEntries };
}

export type SkillIssueKind =
  | "reserved-name"
  | "shadowed"
  | "invalid-entry"
  | "disabled-target"
  | "replacement-conflict"
  | "legacy-name"
  | "untrusted"
  | "limit"
  | "unreadable"
  | "invalid-skill";

export interface SkillIssue {
  kind: SkillIssueKind;
  /** The skill it is about, when there is one. */
  skill?: string;
  message: string;
}

/** A skill as the agent sees it: what it is listed as, and what loading it returns. */
export interface ResolvedSkill {
  /** The name it is listed and loaded under. */
  name: string;
  description: string;
  audience: SkillAudience;
  layer: SkillLayer;
  /** The pi-pi skill this one stands in for. */
  replaces?: string;
  /** The skill whose text comes first. */
  base: FoundSkill;
  extensions: FoundSkill[];
  listed: boolean;
}

export interface SkillSet {
  /** Every skill found, enabled or not, by name. */
  found: Map<string, FoundSkill>;
  /** The effective entry per skill name, with the config scope it came from. */
  entries: Map<string, { entry: SkillEntry; scope: "global" | "project" }>;
  /** What the agent can load, keyed by every name that loads it. */
  byName: Map<string, ResolvedSkill>;
  /** Listed in the prompt's catalog, sorted by name. */
  catalog: ResolvedSkill[];
  /** Old bundled names that now load the pp- skill, because no skill of the user's took them. */
  aliases: Map<string, string>;
  issues: SkillIssue[];
}

const LAYERS: readonly SkillLayer[] = ["project", "global", "bundled"];
const VALID_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_PREFIX = "pp-";
// The names pi-pi's skills had before they took the prefix.
export const LEGACY_SKILL_NAMES: Readonly<Record<string, string>> = {
  "bug-work": "pp-bug-work",
  "code-rules": "pp-code-rules",
  "feature-work": "pp-feature-work",
  "git-work": "pp-git-work",
  investigate: "pp-investigate",
  "ops-work": "pp-ops-work",
  review: "pp-review",
  "skill-work": "pp-skill-work",
};
const MAX_DEPTH = 4;
const MAX_SKILLS_PER_FOLDER = 500;
// A link to a big tree ($HOME, /) would otherwise be walked on every prompt.
const MAX_DIRECTORIES_PER_FOLDER = 2000;
const MAX_FILE_BYTES = 256 * 1024;

export const EXTENSION_PREAMBLE = "Added by the user to the skill above. Where these skill sections disagree, this one wins over the ones before it. It does not override higher-priority instructions or tool/role limits.";

export function bundledSkillsDir(): string {
  return fileURLToPath(new URL("./skills/", import.meta.url));
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return homedir() + path.slice(1);
  return path;
}

// pi reads Markdown files directly in a folder as skills only in its own
// folders; in an .agents folder only <dir>/SKILL.md counts.
function readsRootFiles(folder: string): boolean {
  return basename(dirname(folder)) !== ".agents";
}

/** The skill folders of a layer, highest precedence first. */
export function skillFolders(layer: SkillLayer, cwd: string): string[] {
  if (layer === "bundled") return [bundledSkillsDir()];
  if (layer === "global") {
    const configured = process.env.PI_SKILLS_DIR;
    if (configured) return [expandHome(configured)];
    return [join(getAgentDir(), "skills"), join(homedir(), ".agents", "skills"), join(homedir(), ".pi", "skills")];
  }
  const folders = [join(cwd, ".pi", "skills")];
  for (const dir of ancestorsToRepoRoot(cwd)) folders.push(join(dir, ".agents", "skills"));
  // Working in the home directory, ~/.agents/skills and ~/.pi/skills are still the user's, not a project's.
  const home = [join(homedir(), ".agents", "skills"), join(homedir(), ".pi", "skills")];
  return folders.filter((folder) => !home.includes(folder));
}

/** Where pi-pi looked before it read pi's folders: a skill there with an old name used to replace pi-pi's. */
function legacyFolders(cwd: string): string[] {
  return [process.env.PI_SKILLS_DIR ? expandHome(process.env.PI_SKILLS_DIR) : join(homedir(), ".pi", "skills"), join(cwd, ".pi", "skills")];
}

// The working directory and its parents up to the repository's root; outside a
// repository, the working directory alone: pi's own walk to / would read any
// .agents folder on the way, in a home directory or a shared mount.
function ancestorsToRepoRoot(cwd: string): string[] {
  const chain: string[] = [];
  let dir = cwd;
  for (;;) {
    chain.push(dir);
    if (existsSync(join(dir, ".git"))) return chain;
    const parent = dirname(dir);
    if (parent === dir) return [cwd];
    dir = parent;
  }
}

// A link may point anywhere, a device included; only a regular file is read.
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function realpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * The skill files under one folder, by pi's rules: a directory holding a
 * SKILL.md is a skill and is not searched further; Markdown files directly in
 * the folder are skills too; hidden directories and node_modules are skipped.
 * Symlinks are followed, each real directory once, so a link back up cannot loop.
 */
function skillFiles(folder: string, issues: SkillIssue[]): string[] {
  const files: string[] = [];
  const visited = new Set<string>();
  const rootFiles = readsRootFiles(folder);
  let limited = false;
  const walk = (dir: string, depth: number) => {
    const real = realpath(dir);
    if (!real || visited.has(real)) return;
    if (visited.size >= MAX_DIRECTORIES_PER_FOLDER) {
      limited = true;
      return;
    }
    visited.add(real);
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    if (entries.includes("SKILL.md") && isRegularFile(join(dir, "SKILL.md"))) {
      files.push(join(dir, "SKILL.md"));
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SKILLS_PER_FOLDER) {
        limited = true;
        return;
      }
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const path = join(dir, entry);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (depth >= MAX_DEPTH) limited = true;
        else walk(path, depth + 1);
      } else if (depth === 0 && rootFiles && stat.isFile() && entry.toLowerCase().endsWith(".md")) {
        files.push(path);
      }
    }
  };
  walk(folder, 0);
  if (limited) issues.push({ kind: "limit", message: `Stopped searching part of ${folder}: past ${MAX_SKILLS_PER_FOLDER} skills, ${MAX_DIRECTORIES_PER_FOLDER} folders, or ${MAX_DEPTH} folders deep.` });
  return files;
}

// Skills are listed for every prompt, load and spawn; a file is parsed again only once it changes.
const metadataCache = new Map<string, { stamp: string; frontmatter: Record<string, unknown> }>();

function readFrontmatter(filePath: string, stamp: string): Record<string, unknown> {
  const cached = metadataCache.get(filePath);
  if (cached?.stamp === stamp) return cached.frontmatter;
  const frontmatter = parseFrontmatter(readFileSync(filePath, "utf8")).frontmatter as Record<string, unknown>;
  metadataCache.set(filePath, { stamp, frontmatter });
  return frontmatter;
}

function readSkill(filePath: string, layer: SkillLayer, folder: string, issues: SkillIssue[]): FoundSkill | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_FILE_BYTES) {
      issues.push({ kind: "limit", message: `Skipped ${filePath}: larger than ${MAX_FILE_BYTES / 1024} KB.` });
      return null;
    }
    const frontmatter = readFrontmatter(filePath, `${stat.mtimeMs}:${stat.size}:${stat.ino}`);
    const fallbackName = basename(filePath, ".md");
    const name = String(frontmatter.name ?? (fallbackName === "SKILL" ? basename(dirname(filePath)) : fallbackName));
    const description = String(frontmatter.description ?? "").trim();
    if (!VALID_NAME.test(name) || !description) {
      // A SKILL.md is meant as a skill; a stray Markdown file is not, as pi has it.
      if (basename(filePath) === "SKILL.md") {
        issues.push({ kind: "invalid-skill", message: `Ignored ${filePath}: ${!description ? "it has no description" : `"${name}" is not a valid skill name (lowercase letters, digits and single hyphens)`}.` });
      }
      return null;
    }
    const real = realpath(filePath) ?? filePath;
    return {
      name,
      description,
      audience: frontmatter.audience === "any" ? "any" : "main",
      hidden: frontmatter["disable-model-invocation"] === true,
      layer,
      filePath,
      dir: dirname(real),
      folder,
      shadows: [],
    };
  } catch (error: any) {
    issues.push({ kind: "unreadable", message: `Could not read ${filePath}: ${String(error?.message ?? error).split("\n")[0]}` });
    return null;
  }
}

let bundledFileSet: Set<string> | undefined;
function bundledFiles(): Set<string> {
  bundledFileSet ??= new Set(skillFiles(bundledSkillsDir(), []).map((file) => realpath(file) ?? file));
  return bundledFileSet;
}

/**
 * Every skill in the enabled layers, by name. Precedence is project > global >
 * bundled, and within a layer the nearest folder first. A layer turned off is
 * left out before names are compared, so it cannot hide another layer's skill.
 */
function discover(inputs: SkillInputs, issues: SkillIssue[]): Map<string, FoundSkill> {
  const toggles = inputs.toggles;
  const enabled = (layer: SkillLayer) => !toggles
    || (layer === "bundled" ? toggles.loadBundled : layer === "global" ? toggles.loadGlobal : toggles.loadProject);
  const found = new Map<string, FoundSkill>();
  let seenFiles = new Set<string>();
  let seenFolders = new Set<string>();
  for (const layer of LAYERS) {
    if (!enabled(layer)) continue;
    // pi-pi's own folder is read whole whatever the user's folders link to.
    if (layer === "bundled") {
      seenFiles = new Set();
      seenFolders = new Set();
    }
    const folders = skillFolders(layer, inputs.cwd).filter((folder) => existsSync(folder));
    if (layer === "project" && !inputs.trusted) {
      if (folders.length > 0) issues.push({ kind: "untrusted", message: `pi does not trust this project, so its skills (${folders.join(", ")}) are not loaded.` });
      continue;
    }
    for (const folder of folders) {
      // One folder reached twice, through a link (~/.pi/skills → ~/.agents/skills), is read once.
      const realFolder = realpath(folder);
      if (!realFolder || seenFolders.has(realFolder)) continue;
      seenFolders.add(realFolder);
      for (const filePath of skillFiles(folder, issues)) {
        const real = realpath(filePath) ?? filePath;
        if (seenFiles.has(real)) continue;
        // pi-pi's own files reached through a user's link are left to the bundled pass, without a word.
        if (layer !== "bundled" && bundledFiles().has(real)) continue;
        seenFiles.add(real);
        const skill = readSkill(filePath, layer, folder, issues);
        if (!skill) continue;
        if (layer !== "bundled" && skill.name.startsWith(RESERVED_PREFIX)) {
          issues.push({ kind: "reserved-name", skill: skill.name, message: `Ignored ${filePath}: names starting with "${RESERVED_PREFIX}" belong to pi-pi's own skills.` });
          continue;
        }
        const existing = found.get(skill.name);
        if (existing) existing.shadows.push({ layer, filePath });
        else found.set(skill.name, skill);
      }
    }
  }
  for (const skill of found.values()) {
    if (skill.shadows.length > 0) {
      issues.push({ kind: "shadowed", skill: skill.name, message: `${skill.name}: ${skill.filePath} is used; also found at ${skill.shadows.map((shadow) => shadow.filePath).join(", ")}.` });
    }
  }
  return found;
}

/** A project's entry for a skill replaces the global one whole; `null` there cancels it. */
function effectiveEntries(inputs: SkillInputs, issues: SkillIssue[]): Map<string, { entry: SkillEntry; scope: "global" | "project" }> {
  const result = new Map<string, { entry: SkillEntry; scope: "global" | "project" }>();
  for (const [name, entry] of Object.entries(inputs.entries.global ?? {})) {
    if (entry) result.set(name, { entry, scope: "global" });
  }
  const project = inputs.entries.project ?? {};
  if (!inputs.trusted) {
    if (Object.keys(project).length > 0) issues.push({ kind: "untrusted", message: "pi does not trust this project, so the skill settings in its .pp/config.json are not applied." });
    return result;
  }
  for (const [name, entry] of Object.entries(project)) {
    if (entry) result.set(name, { entry, scope: "project" });
    else result.delete(name);
  }
  return result;
}

const escapeAttribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * What each name the agent may load resolves to, from the skills found and the
 * user's settings. Only the user's own skills extend or replace, and only
 * pi-pi's: no chains, and no pi-pi skill can vanish while the others still
 * tell the agent to load it.
 */
export function resolveSkills(inputs: SkillInputs): SkillSet {
  const issues: SkillIssue[] = [];
  const found = discover(inputs, issues);
  const entries = effectiveEntries(inputs, issues);
  // Any setting for a skill, a cancelling null included, means the user has seen to it.
  const configured = new Set([...Object.keys(inputs.entries.global ?? {}), ...(inputs.trusted ? Object.keys(inputs.entries.project ?? {}) : [])]);
  const enabled = (skill: FoundSkill) => entries.get(skill.name)?.entry.enabled !== false;

  const replacements = new Map<string, Array<{ skill: FoundSkill; scope: "global" | "project" }>>();
  const extensions = new Map<string, Array<{ skill: FoundSkill; scope: "global" | "project" }>>();
  const linked = new Set<string>();
  for (const [name, { entry, scope }] of entries) {
    if (entry.extends === undefined && entry.replaces === undefined) continue;
    const skill = found.get(name);
    const target = entry.extends ?? entry.replaces!;
    const invalid = (why: string) => issues.push({ kind: "invalid-entry", skill: name, message: `${name} (${scope} setting): ${why}; the setting is ignored.` });
    if (!skill) continue; // Not installed here: nothing to apply, and nothing wrong.
    if (entry.extends !== undefined && entry.replaces !== undefined) { invalid("it both extends and replaces"); continue; }
    if (skill.layer === "bundled") { invalid("pi-pi's own skills cannot extend or replace another"); continue; }
    const targetSkill = found.get(target);
    if (!targetSkill && target.startsWith(RESERVED_PREFIX) && inputs.toggles && !inputs.toggles.loadBundled) {
      issues.push({ kind: "disabled-target", skill: name, message: `${name} links to ${target}, but pi-pi's skills are turned off, so it is not used.` });
      linked.add(name);
      continue;
    }
    if (!targetSkill || targetSkill.layer !== "bundled") { invalid(`"${target}" is not one of pi-pi's skills`); continue; }
    if (!enabled(skill)) continue;
    linked.add(name);
    const bucket = entry.extends !== undefined ? extensions : replacements;
    bucket.set(target, [...(bucket.get(target) ?? []), { skill, scope }]);
  }

  // A project's replacement wins over a global one; two in one file leave pi-pi's in place.
  const replacementOf = new Map<string, FoundSkill>();
  for (const [target, candidates] of replacements) {
    const top = candidates.filter((candidate) => candidate.scope === "project").length > 0
      ? candidates.filter((candidate) => candidate.scope === "project")
      : candidates;
    if (top.length > 1) {
      issues.push({ kind: "replacement-conflict", skill: target, message: `${top.map((candidate) => candidate.skill.name).join(" and ")} both replace ${target} in the ${top[0]!.scope} settings, so neither does.` });
      for (const candidate of candidates) linked.delete(candidate.skill.name);
      continue;
    }
    replacementOf.set(target, top[0]!.skill);
    for (const candidate of candidates) {
      if (candidate === top[0]) continue;
      linked.delete(candidate.skill.name);
      issues.push({ kind: "replacement-conflict", skill: candidate.skill.name, message: `${candidate.skill.name} replaces ${target} in the global settings, but this project's ${top[0]!.skill.name} does, so ${candidate.skill.name} is a skill of its own here.` });
    }
  }

  const byName = new Map<string, ResolvedSkill>();
  const catalog: ResolvedSkill[] = [];
  for (const skill of found.values()) {
    if (skill.layer !== "bundled") continue;
    const replacement = replacementOf.get(skill.name);
    if (!enabled(skill)) {
      const linkedHere = [...(extensions.get(skill.name) ?? []).map(({ skill: extension }) => [extension, "extends"] as const), ...(replacement ? [[replacement, "replaces"] as const] : [])];
      for (const [user, how] of linkedHere) {
        issues.push({ kind: "disabled-target", skill: user.name, message: `${user.name} ${how} ${skill.name}, which is turned off, so it is not used.` });
      }
      continue;
    }
    const ordered = [...(extensions.get(skill.name) ?? [])]
      .sort((left, right) => (left.scope === right.scope ? left.skill.name.localeCompare(right.skill.name) : left.scope === "global" ? -1 : 1))
      .map((extension) => extension.skill);
    const base = replacement ?? skill;
    const resolved: ResolvedSkill = {
      name: base.name,
      description: base.description,
      audience: skill.audience,
      layer: base.layer,
      ...(replacement ? { replaces: skill.name } : {}),
      base,
      extensions: ordered,
      listed: !base.hidden,
    };
    byName.set(skill.name, resolved);
    if (replacement) byName.set(replacement.name, resolved);
    for (const extension of ordered) byName.set(extension.name, resolved);
    if (resolved.listed) catalog.push(resolved);
  }
  for (const skill of found.values()) {
    if (skill.layer === "bundled" || linked.has(skill.name) || !enabled(skill)) continue;
    const resolved: ResolvedSkill = {
      name: skill.name,
      description: skill.description,
      audience: entries.get(skill.name)?.entry.audience ?? skill.audience,
      layer: skill.layer,
      base: skill,
      extensions: [],
      listed: !skill.hidden,
    };
    byName.set(skill.name, resolved);
    if (resolved.listed) catalog.push(resolved);
  }

  const aliases = new Map<string, string>();
  for (const [legacy, current] of Object.entries(LEGACY_SKILL_NAMES)) {
    if (!found.has(legacy) && byName.has(current)) aliases.set(legacy, current);
  }
  const legacyRoots = legacyFolders(inputs.cwd).map((folder) => realpath(folder)).filter((folder): folder is string => !!folder);
  for (const [legacy, current] of Object.entries(LEGACY_SKILL_NAMES)) {
    const skill = found.get(legacy);
    if (!skill || configured.has(legacy)) continue;
    const folder = realpath(skill.folder);
    if (!folder || !legacyRoots.includes(folder)) continue;
    issues.push({ kind: "legacy-name", skill: legacy, message: `Your skill "${legacy}" (${skill.layer}) no longer replaces pi-pi's, which is now "${current}"; it is listed as a skill of its own. To keep replacing it, set that in /pp → Skills.` });
  }

  catalog.sort((left, right) => left.name.localeCompare(right.name));
  return { found, entries, byName, catalog, aliases, issues };
}

/** One line for a skill as the agent gets it: name, source, and what it is made of. */
export function describeSkill(skill: ResolvedSkill): string {
  const parts = [`${skill.name} [${skill.layer}]`];
  if (skill.replaces) parts.push(`replaces ${skill.replaces}`);
  if (skill.extensions.length > 0) parts.push(`extended by ${skill.extensions.map((extension) => extension.name).join(", ")}`);
  if (skill.audience === "any") parts.push("subagents");
  if (!skill.listed) parts.push("loaded by name only");
  return parts.join(" · ");
}

export interface LoadedSkill {
  skill: ResolvedSkill;
  document: string;
  /** The old name it was asked for by, when it was. */
  alias?: string;
}

/** What loading `name` returns: the skill's text, then each extension, marked as the user's. */
export function loadSkill(set: SkillSet, name: string): LoadedSkill {
  const current = set.byName.has(name) ? undefined : set.aliases.get(name);
  const skill = set.byName.get(current ?? name);
  if (!skill) {
    const asked = set.found.get(name) ?? set.found.get(LEGACY_SKILL_NAMES[name] ?? "");
    if (asked) {
      const own = set.entries.get(asked.name)?.entry;
      const reason = own?.enabled === false ? "is turned off" : `is not in use: ${set.issues.find((issue) => issue.skill === asked.name)?.message ?? "see /pp → Skills"}`;
      throw new Error(`Skill "${name}" ${reason}${own?.enabled === false ? " in /pp → Skills." : ""}`);
    }
    throw new Error(`Unknown skill "${name}". Available skills: ${set.catalog.map((candidate) => candidate.name).join(", ") || "<none>"}`);
  }
  const body = (found: FoundSkill) => parseFrontmatter(readFileSync(found.filePath, "utf8")).body.trim();
  const replaces = skill.replaces ? ` replaces="${escapeAttribute(skill.replaces)}"` : "";
  // The skill's own directory travels with the document. A skill that keeps
  // detail in references can only name them relatively, and the model never
  // sees the tool's `details`, so without this those paths resolve against the
  // working directory — where they are not.
  const parts = [`<skill name="${escapeAttribute(skill.base.name)}"${replaces} source="${skill.base.layer}" dir="${escapeAttribute(skill.base.dir)}">\n${body(skill.base)}\n</skill>`];
  for (const extension of skill.extensions) {
    parts.push(`<skill-extension name="${escapeAttribute(extension.name)}" source="${extension.layer}" dir="${escapeAttribute(extension.dir)}">\n${EXTENSION_PREAMBLE}\n\n${body(extension)}\n</skill-extension>`);
  }
  return { skill, document: parts.join("\n"), ...(current ? { alias: name } : {}) };
}
