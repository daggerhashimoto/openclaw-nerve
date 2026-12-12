/**
 * Hermes skills as OpenClaw skill status (HS-14): the pure part. Reading the files is
 * skillsHome.ts; the method is skills.ts.
 *
 * What Hermes keeps, at commit 2e0157dd:
 *
 * - A skill is a directory holding a SKILL.md: YAML front matter (`name`, `description`,
 *   `platforms`, ...) between `---` fences, then markdown (agent/skill_utils.py:71-91). Its name is
 *   the front matter's `name`, else its directory's name, cut at 64 characters; its description is
 *   the front matter's `description`, else the first body line that is not a heading, cut at 1024
 *   (tools/skills_tool.py:352-358, tools/skills_tool_plugin.py:39-42).
 * - The profile's skills live in `HERMES_HOME/skills/` (tools/skills_tool.py:186-196). Hermes'
 *   bundled skills are copied there and recorded by name in `skills/.bundled_manifest`, one
 *   `name:hash` line each (tools/skills_sync.py:1-7, :116-133); hub installs are recorded under
 *   `installed` in `skills/.hub/lock.json` (tools/skills_hub.py:376-420,
 *   tools/skill_usage.py:159-188). Anything else there was made by the user or the agent.
 * - A skill is off when its name is in `skills.disabled` of config.yaml, or in
 *   `skills.platform_disabled.<platform>` for the platform running it; `hermes-agent` can never
 *   be turned off (agent/skill_utils.py:276-293). A list may also be written as a JSON-array
 *   string, which `hermes config set` stores, or as one bare name (agent/skill_utils.py:296-317).
 * - A skill whose `platforms:` names no platform of this host is not offered
 *   (agent/skill_utils.py:94-118).
 *
 * The config is YAML and the sidecar has no YAML parser (it may take no dependency), so the
 * `skills:` block is read with a narrow reader that understands the forms Hermes writes and the
 * usual hand-written ones, and answers "unknown" (null) for anything else rather than guessing.
 */

/** Never disabled (agent/skill_utils.py:276-278). */
export const ESSENTIAL_SKILLS: ReadonlySet<string> = new Set(['hermes-agent']);

/** Hermes' platform names to Node's `process.platform` prefixes (agent/skill_utils.py:22). */
const PLATFORM_MAP: Readonly<Record<string, string>> = { macos: 'darwin', linux: 'linux', windows: 'win32' };

/** Hermes reads the first 4000 characters of a SKILL.md for the list (tools/skills_tool.py:352). */
export const SKILL_TEXT_CHARS = 4_000;
/** tools/skill_manager_tool.py:106-107. */
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1_024;
/** The platform an API server turn is bound to (`set_session_vars(platform="api_server")`, gateway/platforms/api_server.py:3506-3520). */
export const API_PLATFORM = 'api_server';

// ─── YAML, narrowly ──────────────────────────────────────────────────────────

interface Line {
  indent: number;
  text: string;
}

/** Lines without their comments-only and blank lines; null when a tab indents one (YAML forbids it). */
function meaningfulLines(text: string): Line[] | null {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(raw)) continue;
    const indent = raw.length - raw.trimStart().length;
    if (/^[ ]*\t/.test(raw)) return null;
    lines.push({ indent, text: raw.slice(indent).trimEnd() });
  }
  return lines;
}

/** A plain scalar without a trailing comment. */
function plain(text: string): string {
  const hash = text.search(/\s#/);
  return (hash === -1 ? text : text.slice(0, hash)).trim();
}

/**
 * A scalar value: quoted (`'..'` with `''`, `".."` as JSON), or plain. Null for what this reader
 * does not take on (anchors, aliases, tags, flow mappings, multi-line quotes).
 */
export function yamlScalar(text: string): string | null {
  const value = text.trim();
  if (value.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(value);
    return match ? match[1].replace(/''/g, "'") : null;
  }
  if (value.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")\s*(#.*)?$/.exec(value);
    if (!match) return null;
    try {
      const parsed: unknown = JSON.parse(match[1]);
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }
  if (/^[&*!{|>@`%]/.test(value)) return null;
  return plain(value);
}

/** `[a, 'b', "c"]` on one line; null for anything nested or unterminated. */
export function yamlFlowList(text: string): string[] | null {
  const value = plain(text);
  if (!value.startsWith('[') || !value.endsWith(']')) return null;
  const inner = value.slice(1, -1).trim();
  if (inner === '') return [];
  const items: string[] = [];
  let rest = inner;
  while (rest.length > 0) {
    // Leading space is dropped first and a bare item is matched greedily to the next comma, so no
    // run of spaces can be split two ways: the match stays linear in the length of the value
    rest = rest.trimStart();
    if (rest.length === 0) break;
    const match = /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")\s*(,|$)/.exec(rest) ?? /^([^,[\]{}'"]*)(,|$)/.exec(rest);
    if (!match || match[0] === '') return null;
    const item = match[1].startsWith("'") || match[1].startsWith('"') ? yamlScalar(match[1]) : match[1].trim();
    if (item === null) return null;
    if (item !== '') items.push(item);
    rest = rest.slice(match[0].length);
    if (match[2] === '' && rest.trim() !== '') return null;
  }
  return items;
}

/**
 * The value of a key that holds a list of names, the way Hermes reads one
 * (agent/skill_utils.py:296-317): a block list on the lines below (indented more than the key,
 * or at its indent with `- `), a flow list, a JSON-array string, null (empty), or one bare name.
 * Returns null when the value is something this reader does not understand.
 */
function nameList(inline: string, below: readonly Line[], keyIndent: number): string[] | null {
  const value = plain(inline);
  if (value === '') {
    const items: string[] = [];
    for (const line of below) {
      if (!line.text.startsWith('- ') && line.text !== '-') return null;
      if (line.indent < keyIndent) return null;
      const item = yamlScalar(line.text.slice(1));
      if (item === null) return null;
      if (item !== '') items.push(item);
    }
    return items;
  }
  if (below.length > 0) return null;
  if (value === 'null' || value === '~') return [];
  if (value.startsWith('[')) return yamlFlowList(value);
  const scalar = yamlScalar(inline);
  if (scalar === null) return null;
  if (scalar.trim().startsWith('[')) {
    // A JSON-array string (`hermes config set` stores lists so); Hermes reads it with literal_eval
    try {
      const parsed: unknown = JSON.parse(scalar);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : null;
    } catch {
      return yamlFlowList(scalar);
    }
  }
  return scalar.trim() === '' ? [] : [scalar];
}

interface Entry {
  key: string;
  inline: string;
  /** The lines under the key (indented more, or a block list at the key's indent). */
  below: Line[];
  indent: number;
}

/**
 * The `key: value` entries of a block mapping at `indent`; null when a line at that indent is not
 * one. `lenient` keeps such a line as an entry with no key instead, for front matter, which Hermes
 * still reads key by key when its YAML does not parse (agent/skill_utils.py:88-91).
 */
function mappingEntries(lines: readonly Line[], indent: number, lenient = false): Entry[] | null {
  const entries: Entry[] = [];
  for (const line of lines) {
    if (line.indent === indent && !line.text.startsWith('- ')) {
      const match = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_.-]+)\s*:(?:\s+(.*))?$/.exec(line.text);
      const key = match ? yamlScalar(match[1]) : null;
      if (key === null) {
        if (!lenient) return null;
        entries.push({ key: '', inline: '', below: [], indent });
        continue;
      }
      entries.push({ key, inline: match![2] ?? '', below: [], indent });
    } else if (line.indent < indent || entries.length === 0) {
      return null;
    } else {
      entries[entries.length - 1].below.push(line);
    }
  }
  return entries;
}

/** The single entry named `key`, null when there are two (YAML would refuse or keep one). */
function only(entries: readonly Entry[], key: string): Entry | null | undefined {
  const found = entries.filter((entry) => entry.key === key);
  if (found.length > 1) return null;
  return found[0];
}

// ─── config.yaml: skills.disabled, skills.platform_disabled.api_server ────────

export interface SkillsConfig {
  /** `skills.disabled`: off everywhere. */
  disabled: ReadonlySet<string>;
  /** `skills.platform_disabled.api_server`: off for runs through the API server. */
  apiDisabled: ReadonlySet<string>;
}

const EMPTY_CONFIG: SkillsConfig = { disabled: new Set(), apiDisabled: new Set() };

/**
 * The skills Hermes' config.yaml turns off, read from its `skills:` block only; nothing else in
 * the file is looked at or kept. Null when the block is in a form this reader does not take on
 * (then whether a skill is turned off in the config is unknown).
 */
export function parseSkillsConfig(text: string): SkillsConfig | null {
  if (/^(---|\.\.\.)\s*$/m.test(text.replace(/^---\s*\n/, ''))) return null; // several documents
  const lines = meaningfulLines(text);
  if (!lines) return null;
  const top = lines.filter((line) => line.indent === 0);
  if (top.some((line) => /^["']skills["']\s*:/.test(line.text))) return null;
  const skillsAt = top.filter((line) => /^skills\s*:/.test(line.text));
  if (skillsAt.length === 0) return EMPTY_CONFIG;
  if (skillsAt.length > 1) return null;
  const start = lines.indexOf(skillsAt[0]);
  const inline = skillsAt[0].text.replace(/^skills\s*:/, '');
  const block: Line[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.indent === 0) break;
    block.push(line);
  }
  const inlineValue = plain(inline);
  if (inlineValue !== '') {
    return block.length === 0 && ['{}', 'null', '~'].includes(inlineValue) ? EMPTY_CONFIG : null;
  }
  if (block.length === 0) return EMPTY_CONFIG;
  const entries = mappingEntries(block, block[0].indent);
  if (!entries) return null;

  const disabledEntry = only(entries, 'disabled');
  if (disabledEntry === null) return null;
  const disabled = disabledEntry ? nameList(disabledEntry.inline, disabledEntry.below, disabledEntry.indent) : [];
  if (!disabled) return null;

  const platformEntry = only(entries, 'platform_disabled');
  if (platformEntry === null) return null;
  let apiDisabled: string[] = [];
  if (platformEntry) {
    const value = plain(platformEntry.inline);
    if (value === '' && platformEntry.below.length > 0) {
      const platforms = mappingEntries(platformEntry.below, platformEntry.below[0].indent);
      if (!platforms) return null;
      const api = only(platforms, API_PLATFORM);
      if (api === null) return null;
      if (api) {
        const list = nameList(api.inline, api.below, api.indent);
        if (!list) return null;
        apiDisabled = list;
      }
    } else if (!(value === '' || ['{}', 'null', '~'].includes(value))) {
      return null;
    }
  }
  const clean = (names: readonly string[]) => new Set(names.map((name) => name.trim()).filter(Boolean));
  return { disabled: clean(disabled), apiDisabled: clean(apiDisabled) };
}

// ─── SKILL.md ────────────────────────────────────────────────────────────────

export interface SkillFrontMatter {
  name?: string;
  description?: string;
  /** `platforms:` as written; undefined when absent (every platform). */
  platforms?: string[];
}

/**
 * A value that goes on below its key: a block scalar (`|` or `>`, with chomping), or a plain
 * scalar continued on more lines (folded with spaces). Null for a quoted one.
 */
function multiLine(inline: string, below: readonly Line[]): string | null {
  const head = plain(inline);
  const texts = below.map((line) => line.text);
  if (/^[|>][+-]?$/.test(head)) return head.startsWith('|') ? texts.join('\n') : texts.join(' ');
  if (head === '' || /^['"&*!{[|>@`%]/.test(head)) return null;
  return [head, ...texts].join(' ');
}

/**
 * The front matter fields the skills list uses, and the body. Front matter is the text between a
 * leading `---` and the next line of `---` (agent/skill_utils.py:77-82). A field this reader cannot
 * take is left out, as Hermes' own fallback would read it differently (:88-91).
 */
export function parseSkillFile(content: string): { frontMatter: SkillFrontMatter; body: string } {
  const text = content.replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) return { frontMatter: {}, body: text };
  const end = /\n---\s*\n/.exec(text.slice(3));
  if (!end) return { frontMatter: {}, body: text };
  const yaml = text.slice(3, end.index + 3);
  const body = text.slice(end.index + 3 + end[0].length);
  const frontMatter: SkillFrontMatter = {};
  const lines = meaningfulLines(yaml);
  const entries = lines && lines.length > 0 ? mappingEntries(lines, 0, true) : null;
  if (!entries) return { frontMatter, body };
  const name = only(entries, 'name');
  if (name && name.below.length === 0) {
    const value = yamlScalar(name.inline);
    if (value) frontMatter.name = value;
  }
  const description = only(entries, 'description');
  if (description) {
    const value = description.below.length > 0 ? multiLine(description.inline, description.below) : yamlScalar(description.inline);
    if (value !== null) frontMatter.description = value.trim();
  }
  const platforms = only(entries, 'platforms');
  if (platforms) {
    const list = nameList(platforms.inline, platforms.below, platforms.indent);
    if (list) frontMatter.platforms = list;
  }
  return { frontMatter, body };
}

/** The name and description Hermes lists a skill under (tools/skills_tool.py:352-358). */
export function skillIdentity(frontMatter: SkillFrontMatter, body: string, dirName: string): { name: string; description: string } {
  const name = (frontMatter.name ?? dirName).slice(0, MAX_NAME_LENGTH);
  let description = frontMatter.description ?? '';
  if (!description) {
    description = body.trim().split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#')) ?? '';
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) description = `${description.slice(0, MAX_DESCRIPTION_LENGTH - 3)}...`;
  return { name, description };
}

/** Whether a `platforms:` list lets a skill run on `current` (`process.platform`; agent/skill_utils.py:94-106). */
export function platformMatches(platforms: readonly string[] | undefined, current: string): boolean {
  if (!platforms || platforms.length === 0) return true;
  return platforms.some((platform) => {
    const normalized = platform.toLowerCase().trim();
    return current.startsWith(PLATFORM_MAP[normalized] ?? normalized);
  });
}

// ─── Provenance files ────────────────────────────────────────────────────────

/** The names in `skills/.bundled_manifest`: `name:hash` lines, or plain names (tools/skills_sync.py:116-133). */
export function parseBundledManifest(text: string): Set<string> {
  const names = new Set<string>();
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const name = line.includes(':') ? line.slice(0, line.indexOf(':')).trim() : line;
    if (name) names.add(name);
  }
  return names;
}

/** The names under `installed` in `skills/.hub/lock.json` (tools/skills_hub.py:376-420). */
export function parseHubLock(text: string): Set<string> {
  try {
    const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    const installed = data && typeof data === 'object' ? (data as { installed?: unknown }).installed : undefined;
    if (!installed || typeof installed !== 'object' || Array.isArray(installed)) return new Set();
    return new Set(Object.keys(installed));
  } catch {
    return new Set();
  }
}

// ─── The report ──────────────────────────────────────────────────────────────

/** A skill found under `HERMES_HOME/skills/`. */
export interface DiskSkill {
  name: string;
  description: string;
  /** Its directory relative to the skills directory, `/`-separated. */
  relativePath: string;
  platforms?: string[];
}

/** Where a skill came from, as `source` says it. */
export type SkillSource = 'hermes-bundled' | 'hermes-hub' | 'hermes-user' | 'hermes';

export interface SkillMissing {
  bins: string[];
  anyBins: string[];
  env: string[];
  config: string[];
  os: string[];
}

/**
 * One skill as OpenClaw's `skills.status` reports it (the fields of its SkillStatusEntry that
 * Nerve reads: server/routes/skills.ts `RawSkill`, src/features/workspace/hooks/useSkills.ts
 * `Skill`), from what Hermes knows.
 */
export interface SkillStatus {
  name: string;
  skillKey: string;
  description: string;
  /** Hermes skills have no emoji. */
  emoji: string;
  source: SkillSource;
  bundled: boolean;
  /** Hermes offers it to API runs. */
  eligible: boolean;
  /** Turned off in Hermes' config (known only when the sidecar could read it). */
  disabled: boolean;
  /** Hermes has no allow-list of bundled skills. */
  blockedByAllowlist: false;
  /** Only what the sidecar can tell: a platform the host is not. Hermes checks the rest when a skill loads. */
  missing: SkillMissing;
}

export interface OfferedSkill {
  name: string;
  description: string;
  category: string | null;
}

export interface ReportInput {
  /** The skills Hermes offers (GET /v1/skills), in its order. */
  offered: readonly OfferedSkill[];
  /** The skills under `HERMES_HOME/skills/`. */
  disk: readonly DiskSkill[];
  bundled: ReadonlySet<string>;
  hub: ReadonlySet<string>;
  /** Null: the config could not be read, so whether a skill is turned off there is unknown. */
  config: SkillsConfig | null;
  /** `process.platform` of the host (the sidecar runs on Hermes' machine). */
  platform: string;
  /** The most skills reported. */
  maxSkills: number;
}

const noneMissing = (os: string[] = []): SkillMissing => ({ bins: [], anyBins: [], env: [], config: [], os });

function sourceOf(name: string, onDisk: boolean, input: ReportInput): SkillSource {
  if (!onDisk) return 'hermes';
  if (input.bundled.has(name)) return 'hermes-bundled';
  if (input.hub.has(name)) return 'hermes-hub';
  return 'hermes-user';
}

/** Whether a config list turns a skill off, by its name or its relative path (agent/skill_utils.py:466-470). */
function listed(list: ReadonlySet<string>, ...names: string[]): boolean {
  return names.some((name) => list.has(name) && !ESSENTIAL_SKILLS.has(name));
}

/**
 * Every skill to report:
 *
 * - Each skill Hermes offers, with its own name and description. It is eligible unless the config
 *   turns it off for the API server: Hermes' listing applies the global `skills.disabled` only,
 *   since a listing request carries no platform (agent/skill_utils.py:288; only a turn is bound
 *   to one), while a run through the API server is bound to `api_server`
 *   (gateway/platforms/api_server.py:3506-3520).
 *   Found on disk, it says where it came from; found elsewhere (another skills root Hermes reads,
 *   such as `skills.external_dirs`), its source is just `hermes`.
 * - Each skill on disk Hermes does not offer, and that no offered skill shadows (one of the same
 *   name), as not eligible: disabled when the config says so, missing its `os` when its platforms
 *   leave this host out, and with no reason otherwise (Hermes hides it for an environment or app
 *   it lacks, or cannot load it). Two of the same name are named by their paths, as Hermes does.
 */
export function buildSkillsReport(input: ReportInput): SkillStatus[] {
  const out: SkillStatus[] = [];
  const used = new Set<string>();
  const covered = new Set<DiskSkill>();
  const byName = new Map<string, DiskSkill[]>();
  for (const skill of input.disk) {
    for (const key of new Set([skill.name, skill.relativePath])) {
      const list = byName.get(key) ?? [];
      list.push(skill);
      byName.set(key, list);
    }
  }
  const push = (entry: SkillStatus) => {
    if (out.length >= input.maxSkills || used.has(entry.name)) return;
    used.add(entry.name);
    out.push(entry);
  };

  for (const offered of input.offered) {
    const candidates = byName.get(offered.name) ?? [];
    const match = candidates.find((skill) => skill.relativePath === offered.name) ?? candidates[0];
    for (const skill of candidates) covered.add(skill);
    const offDisk = match ? [match.name, match.relativePath] : [offered.name];
    const apiOff = input.config !== null && listed(input.config.apiDisabled, offered.name, ...offDisk);
    push({
      name: offered.name,
      skillKey: offered.name,
      description: offered.description,
      emoji: '',
      source: sourceOf(match?.name ?? offered.name, Boolean(match), input),
      bundled: Boolean(match) && input.bundled.has(match!.name),
      eligible: !apiOff,
      disabled: apiOff,
      blockedByAllowlist: false,
      missing: noneMissing(),
    });
  }

  const rest = input.disk.filter((skill) => !covered.has(skill));
  const nameCount = new Map<string, number>();
  for (const skill of input.disk) nameCount.set(skill.name, (nameCount.get(skill.name) ?? 0) + 1);
  const ordered = [...rest].sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  for (const skill of ordered) {
    const name = (nameCount.get(skill.name) ?? 0) > 1 ? skill.relativePath : skill.name;
    const config = input.config;
    const disabled = config !== null && (listed(config.disabled, skill.name, skill.relativePath)
      || listed(config.apiDisabled, skill.name, skill.relativePath));
    const os = platformMatches(skill.platforms, input.platform) ? [] : [...(skill.platforms ?? [])];
    push({
      name,
      skillKey: name,
      description: skill.description,
      emoji: '',
      source: sourceOf(skill.name, true, input),
      bundled: input.bundled.has(skill.name),
      eligible: false,
      disabled,
      blockedByAllowlist: false,
      missing: noneMissing(os),
    });
  }
  return out;
}

/**
 * The report from Hermes' listing alone, for a sidecar that cannot read Hermes' home: each skill
 * Hermes offers, eligible and on, with source `hermes` (where it came from is not known) and
 * `bundled` false. Skills Hermes does not offer are not known, so not reported. A skill turned off
 * only for the API server (`skills.platform_disabled.api_server`) shows as on: Hermes' listing
 * leaves that list out (agent/skill_utils.py:288), and only its config says so.
 */
export function buildOfferedReport(offered: readonly OfferedSkill[], maxSkills: number): SkillStatus[] {
  const out: SkillStatus[] = [];
  const used = new Set<string>();
  for (const skill of offered) {
    if (out.length >= maxSkills) break;
    if (used.has(skill.name)) continue;
    used.add(skill.name);
    out.push({
      name: skill.name,
      skillKey: skill.name,
      description: skill.description,
      emoji: '',
      source: 'hermes',
      bundled: false,
      eligible: true,
      disabled: false,
      blockedByAllowlist: false,
      missing: noneMissing(),
    });
  }
  return out;
}
