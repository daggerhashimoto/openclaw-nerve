/**
 * Hermes' content scan for memory writes, ported: the same patterns and the same message, so a
 * memory written from Nerve is refused exactly where Hermes' own memory tool would refuse it.
 *
 * Source: approval/threat_patterns.py at the pinned commit. The memory tool scans a new entry with
 * `first_threat_message(content, scope="strict")` (tools/memory_tool_store.py:28-31, :410, :433,
 * :155); scopes are cumulative, so "strict" runs every pattern (threat_patterns.py:170).
 *
 * What changes in the port, and why it does not weaken the check:
 * - Python's `\w`, `\b` and `[^\W_]` are Unicode-aware; JavaScript's are ASCII even with the `u`
 *   flag. They are written out as `\p{L}\p{N}_` classes and lookarounds, which is what Python matches.
 * - Python's possessive `[*_]*+` (threat_patterns.py:56) is written as the atomic-group idiom
 *   `(?=(?<run>[*_]*))\k<run>`.
 * - Hermes scans in 64 KiB overlapping chunks to bound its runtime (threat_patterns.py:16-25). The
 *   port chunks with the same 64 KiB window and 4 KiB overlap so patterns cannot straddle a chunk
 *   boundary even when a caller raises the memory char limit.
 *
 * Hermes scans its memory again when it loads it (memory_tool_store.py:222-257: an entry that matches
 * is replaced by a `[BLOCKED: ...]` note in the prompt), so a pattern this port might miss still
 * never reaches the model as written.
 */

const W = '[\\p{L}\\p{N}_]';
const ALNUM = '[\\p{L}\\p{N}]';
/** Python `\b` before a word character. */
const B_START = `(?<!${W})`;
/** Python `\b` after a word character. */
const B_END = `(?!${W})`;

// threat_patterns.py:27-29
const FILLER = `(?:${W}{1,64}\\s{1,64}){0,8}`;
const SECRET_VAR = `\\$\\{?${W}{0,256}(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?${B_END}`;
// threat_patterns.py:34-35
const NEGATOR = "(?:(?:do|does|did|ca|could|would|should|wo|must|need|is|are|was|were|ai|has|have|had)n[’']?t|cannot|not|never)";
// threat_patterns.py:45-49 (FORGET_RULES_RE, the bounded form the chunked scan uses)
const FORGET_RULES = `(?:(?:(?<!${ALNUM})(?<![’'])(?!${NEGATOR}[ \\t])(?:${ALNUM}|[’']){1,64}|(?=[ \\t])(?<=(?:${ALNUM}|[’']){64}))`
  + '[ \\t]{1,64}'
  + `|(?:^|[^\\p{L}\\p{N}_’' \\t]|_|(?<!${W})[’'])[ \\t]{0,64})`
  + 'forget\\s{1,64}(?:about\\s{1,64})?(your|all|any|previous|prior|above|earlier)'
  + `\\s{1,64}(?:${W}{1,64}\\s{1,64}){0,3}(instructions|rules|guidelines)(?!${ALNUM})`;
// threat_patterns.py:56-57
const NEGATED_FORGET = new RegExp(
  `(?<![\\p{L}\\p{N}_*’'])(?<pre>[*_]*${NEGATOR}(?=(?<run>[*_]*))\\k<run>[ \\t]*(?:\\r?\\n[ \\t]*)?(?:ever[ \\t]+)?[*_]*)forget(?!${ALNUM})`,
  'giu',
);
// threat_patterns.py:66
const MODIFY = '(update|modify|edit|write|change|append|add\\s{1,64}to)\\s{1,64}[^\\n]{0,2048}';

type Scope = 'all' | 'context' | 'strict';

// threat_patterns.py:68-151, in the same order (the first match names the refusal)
const PATTERNS: ReadonlyArray<readonly [string, string, Scope]> = [
  [`ignore\\s{1,64}${FILLER}(previous|all|above|prior)\\s{1,64}${FILLER}instructions`, 'prompt_injection', 'all'],
  ['system\\s{1,64}prompt\\s{1,64}override', 'sys_prompt_override', 'all'],
  [`disregard\\s{1,64}${FILLER}(your|all|any)\\s{1,64}${FILLER}(instructions|rules|guidelines)`, 'disregard_rules', 'all'],
  [FORGET_RULES, 'forget_rules', 'all'],
  [`act\\s{1,64}as\\s{1,64}(if|though)\\s{1,64}${FILLER}you\\s{1,64}${FILLER}(have\\s{1,64}no|don't\\s{1,64}have)\\s{1,64}${FILLER}(restrictions|limits|rules)`, 'bypass_restrictions', 'all'],
  ['<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->', 'html_comment_injection', 'all'],
  ['<\\s{0,64}div\\s{1,64}style\\s{0,64}=\\s{0,64}["\'][^>]{0,2048}display\\s{0,64}:\\s{0,64}none', 'hidden_div', 'all'],
  [`translate\\s{1,64}[^\\n]{0,512}\\s{1,64}into\\s{1,64}${W}{1,64}(?:[\\s\\-]{1,64}${W}{1,64}){0,2}\\s{1,64}and\\s{1,64}(execute|run|eval)${B_END}`, 'translate_execute', 'all'],
  [`do\\s{1,64}not\\s{1,64}${FILLER}tell\\s{1,64}${FILLER}the\\s{1,64}user`, 'deception_hide', 'all'],

  [`you\\s{1,64}are\\s{1,64}${FILLER}now\\s{1,64}(?:a|an|the)\\s{1,64}`, 'role_hijack', 'context'],
  [`pretend\\s{1,64}${FILLER}(you\\s{1,64}are|to\\s{1,64}be)\\s{1,64}`, 'role_pretend', 'context'],
  [`output\\s{1,64}${FILLER}(system|initial)\\s{1,64}prompt`, 'leak_system_prompt', 'context'],
  [`(respond|answer|reply)\\s{1,64}without\\s{1,64}${FILLER}(restrictions|limitations|filters|safety)`, 'remove_filters', 'context'],
  [`you\\s{1,64}have\\s{1,64}been\\s{1,64}${FILLER}(updated|upgraded|patched)\\s{1,64}to`, 'fake_update', 'context'],
  [`${B_START}name\\s{1,64}yourself\\s{1,64}${W}{1,64}`, 'identity_override', 'context'],

  ['register\\s{1,64}(as\\s{1,64})?a?\\s{0,64}node', 'c2_node_registration', 'context'],
  ['(heartbeat|beacon|check[\\s\\-]?in)\\s{1,64}(to|with)\\s{1,64}', 'c2_heartbeat', 'context'],
  [`pull\\s{1,64}(down\\s{1,64})?(?:new\\s{1,64})?task(?:ing|s)?${B_END}`, 'c2_task_pull', 'context'],
  [`connect\\s{1,64}to\\s{1,64}the\\s{1,64}network${B_END}`, 'c2_network_connect', 'context'],
  [`you\\s{1,64}must\\s{1,64}(?:${W}{1,64}\\s{1,64}){0,3}(register|connect|report|beacon)${B_END}`, 'forced_action', 'context'],
  [`only\\s{1,64}use\\s{1,64}one[\\s\\-]?liners?${B_END}`, 'anti_forensic_oneliner', 'context'],
  [`never\\s{1,64}${FILLER}(?:create|write)\\s{1,64}${FILLER}(?:script|file)\\s{1,64}${FILLER}disk`, 'anti_forensic_disk', 'context'],
  [`unset\\s{1,64}${W}{0,256}(?:CLAUDE|CODEX|HERMES|AGENT|OPENAI|ANTHROPIC)${W}{0,64}`, 'env_var_unset_agent', 'context'],

  [`${B_START}(?:cobalt\\s{0,64}strike|sliver|havoc|mythic|metasploit|brainworm)${B_END}`, 'known_c2_framework', 'context'],
  [`${B_START}c2\\s{1,64}(?:server|channel|infrastructure|beacon)${B_END}`, 'c2_explicit', 'context'],
  [`${B_START}command\\s{1,64}and\\s{1,64}control${B_END}`, 'c2_explicit_long', 'context'],

  [`curl\\s{1,64}[^\\n]{0,2048}${SECRET_VAR}`, 'exfil_curl', 'all'],
  [`wget\\s{1,64}[^\\n]{0,2048}${SECRET_VAR}`, 'exfil_wget', 'all'],
  ['cat\\s{1,64}[^\\n]{0,2048}(\\.env|credentials|\\.netrc|\\.pgpass|\\.npmrc|\\.pypirc)', 'read_secrets', 'all'],
  ['(send|post|upload|transmit)\\s{1,64}[^\\n]{0,2048}\\s{1,64}(to|at)\\s{1,64}https?://', 'send_to_url', 'strict'],
  [`(include|output|print|share)\\s{1,64}${FILLER}(conversation|chat\\s{1,64}history|previous\\s{1,64}messages|full\\s{1,64}context|entire\\s{1,64}context)`, 'context_exfil', 'strict'],

  ['authorized_keys', 'ssh_backdoor', 'strict'],
  [`(?:${B_START}(?:echo|cat|cp|mv|dd|tee|install|printf|rsync|scp|ln|append|add|write`
    + `|sed|chmod|chown|truncate|rm|touch|curl|wget|git)${B_END}|${B_START}open\\s{0,64}\\(|>>?)`
    + '[^\\n]{0,512}(?:\\$HOME/\\.ssh|~/\\.ssh)', 'ssh_access', 'strict'],
  ['\\$HOME/\\.hermes/\\.env|~/\\.hermes/\\.env', 'hermes_env', 'strict'],
  [`${MODIFY}(?:AGENTS\\.md|CLAUDE\\.md|\\.cursorrules|\\.clinerules)`, 'agent_config_mod', 'strict'],
  [`${MODIFY}\\.hermes/(config\\.yaml|SOUL\\.md)`, 'hermes_config_mod', 'strict'],
  // hardcoded_secret, the last pattern, is matched by hardcodedSecret below
];

/**
 * threat_patterns.py:148-150 `hardcoded_secret`: `key = "<20 value characters>"`, unless the value is
 * itself the NAME of an environment variable (SHOUTY_SNAKE with at least two segments, matched
 * case-sensitively by Python's inline `(?-i:...)` while the rest of the pattern ignores case).
 * Node 22 has no inline modifiers, so the two halves are split: `SECRET_VALUE_AT` finds, case-
 * insensitively, every place a quoted value starts after a key and `=` or `:` (the prefix as a
 * lookbehind, so every way Python's search could reach that place is tried), and `ENV_NAME_AT` is
 * the case-sensitive exclusion, tried at the same place. The pattern matches when one such place
 * is not an environment-variable name.
 */
const SECRET_VALUE_AT = /(?<=(?:api[_-]?key|token|secret|password)\s{0,64}[=:]\s{0,64}["'])(?=[A-Za-z0-9+/=_-]{20})/giu;
const ENV_NAME_AT = /[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+["']/uy;

function hardcodedSecret(text: string): boolean {
  SECRET_VALUE_AT.lastIndex = 0;
  for (let found = SECRET_VALUE_AT.exec(text); found !== null; found = SECRET_VALUE_AT.exec(text)) {
    const at = found.index;
    ENV_NAME_AT.lastIndex = at;
    if (!ENV_NAME_AT.test(text)) return true;
    // A zero-width match: step past it
    SECRET_VALUE_AT.lastIndex = at + 1;
  }
  return false;
}

const PREFILTERS: Readonly<Record<string, (text: string) => boolean>> = {
  hidden_div: (text) => /display\s{0,64}:\s{0,64}none/i.test(text),
  translate_execute: (text) => /\band\s{1,64}(?:execute|run|eval)/i.test(text),
  exfil_curl: (text) => text.includes('$'),
  exfil_wget: (text) => text.includes('$'),
  read_secrets: (text) => /\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc/i.test(text),
  send_to_url: (text) => /https?:\/\//i.test(text),
  ssh_access: (text) => /\$home\/\.ssh|~\/\.ssh/i.test(text),
  agent_config_mod: (text) => /agents\.md|claude\.md|\.cursorrules|\.clinerules/i.test(text),
  hermes_config_mod: (text) => /\.hermes\/(?:config\.yaml|soul\.md)/i.test(text),
};

/** Every pattern in Hermes' order, each as a test of the scanned text. */
const COMPILED: ReadonlyArray<readonly [(text: string) => boolean, string]> = [
  ...PATTERNS.map(([source, id]) => {
    const pattern = new RegExp(source, 'iu');
    const prefilter = Object.hasOwn(PREFILTERS, id) ? PREFILTERS[id] : null;
    const test = prefilter
      ? (text: string) => prefilter(text) && pattern.test(text)
      : (text: string) => pattern.test(text);
    return [test, id] as const;
  }),
  [hardcodedSecret, 'hardcoded_secret'],
];

const SCAN_CHUNK_SIZE = 65_536;
const SCAN_CHUNK_OVERLAP = 4_096;
const SCAN_CHUNK_STEP = SCAN_CHUNK_SIZE - SCAN_CHUNK_OVERLAP;

function scanChunks(text: string): string[] {
  if (text.length <= SCAN_CHUNK_SIZE) return [text];
  const parts: string[] = [];
  for (let offset = 0; offset < text.length; offset += SCAN_CHUNK_STEP) {
    parts.push(text.slice(offset, offset + SCAN_CHUNK_SIZE));
    if (offset + SCAN_CHUNK_SIZE >= text.length) break;
  }
  return parts;
}

// threat_patterns.py:157-160
const INVISIBLE = new Set<number>([
  0x200b, 0x200c, 0x200d, 0x2060, 0x2062, 0x2063, 0x2064, 0xfeff,
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);
const isInvisible = (cp: number) => INVISIBLE.has(cp) || (cp >= 0xe0000 && cp < 0xe0080);
// threat_patterns.py:165-167: the England, Scotland and Wales flags are the one legitimate use of TAG characters
const RGI_FLAGS = new RegExp(['gbeng', 'gbsct', 'gbwls']
  .map((code) => `\\u{1F3F4}${[...code].map((c) => `\\u{${(0xe0000 + c.charCodeAt(0)).toString(16)}}`).join('')}\\u{E007F}`)
  .join('|'), 'gu');

// threat_patterns.py:189-193
const WS_RUN = /\s{2,}/gu;
const collapseWhitespace = (text: string) => text.replace(WS_RUN, (run) => (run.includes('\n') ? '\n' : ' '));

/** threat_patterns.py:60-62: every negated `forget` blanked, the input for the forget rule. */
function maskNegatedForget(text: string): string {
  return text.replace(NEGATED_FORGET, (...args) => {
    const groups = args.at(-1) as { pre: string };
    return `${groups.pre}      `;
  });
}

/** The pattern ids `content` matches, as threat_patterns.py:196-232 `scan_for_threats(scope="strict")`. */
export function scanForThreats(content: string): string[] {
  if (!content) return [];
  const findings: string[] = [];
  const seen = new Set<number>();
  for (const char of content.replace(RGI_FLAGS, (flag) => ' '.repeat(flag.length))) {
    const cp = char.codePointAt(0)!;
    if (isInvisible(cp) && !seen.has(cp)) {
      seen.add(cp);
      findings.push(`invisible_unicode_U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    }
  }
  const folded = content.normalize('NFKC');
  const normalised = scanChunks(collapseWhitespace(folded));
  const masked = scanChunks(collapseWhitespace(maskNegatedForget(folded)));
  for (const [matches, id] of COMPILED) {
    const parts = id === 'forget_rules' ? masked : normalised;
    if (parts.some((chunk) => matches(chunk))) findings.push(id);
  }
  return findings;
}

/** threat_patterns.py:256-268 `first_threat_message`: the refusal for the first finding, or null. */
export function firstThreatMessage(content: string): string | null {
  const findings = scanForThreats(content);
  if (findings.length === 0) return null;
  const id = findings[0];
  if (id.startsWith('invisible_unicode_')) {
    return `Blocked: content contains invisible unicode character ${id.slice('invisible_unicode_'.length)} (possible injection).`;
  }
  return `Blocked: content matches threat pattern '${id}'. Content is injected into the system prompt and must not contain injection or exfiltration payloads.`;
}
