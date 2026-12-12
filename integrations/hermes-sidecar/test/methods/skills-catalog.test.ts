/**
 * The pure part of `skills.status` (HS-14): Hermes' skills config block, SKILL.md front matter,
 * the provenance files, the GET /v1/skills body, and how they make one report.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSkillsList } from '../../src/hermes/skills.js';
import {
  buildOfferedReport,
  buildSkillsReport,
  parseBundledManifest,
  parseHubLock,
  parseSkillFile,
  parseSkillsConfig,
  platformMatches,
  skillIdentity,
  yamlFlowList,
  yamlScalar,
  type DiskSkill,
  type ReportInput,
} from '../../src/methods/skillsCatalog.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const sample = (rel: string) => readFileSync(path.join(fixtures, 'hs-14-hermes-home/skills', rel, 'SKILL.md'), 'utf8');

const names = (set: ReadonlySet<string> | undefined) => [...(set ?? [])].sort();

describe('skills config block', () => {
  it('reads a config with no skills block as nothing turned off', () => {
    expect(parseSkillsConfig('model:\n  default: x\n')).toEqual({ disabled: new Set(), apiDisabled: new Set() });
    expect(parseSkillsConfig('')).toEqual({ disabled: new Set(), apiDisabled: new Set() });
  });

  it('reads the block list Hermes writes, with its own indent or none', () => {
    // hermes_cli/skills_config.py:42-53 saves sorted names; the rig's config indents list items
    const indented = parseSkillsConfig('model:\n  default: x\nskills:\n  disabled:\n    - arxiv\n    - spike\n  platform_disabled:\n    telegram:\n      - humanizer\n    api_server:\n      - "creative/humanizer"\nother: 1\n');
    expect(names(indented?.disabled)).toEqual(['arxiv', 'spike']);
    expect(names(indented?.apiDisabled)).toEqual(['creative/humanizer']);
    const flush = parseSkillsConfig('skills:\n  disabled:\n  - arxiv\n  external_dirs: []\n');
    expect(names(flush?.disabled)).toEqual(['arxiv']);
  });

  it('reads a flow list, a JSON-array string, a bare name and null, as Hermes does', () => {
    expect(names(parseSkillsConfig('skills:\n  disabled: [arxiv, \'spike\', "x y"]  # off\n')?.disabled)).toEqual(['arxiv', 'spike', 'x y']);
    // `hermes config set` stores a list as a string (agent/skill_utils.py:296-313)
    expect(names(parseSkillsConfig('skills:\n  disabled: \'["arxiv", "spike"]\'\n')?.disabled)).toEqual(['arxiv', 'spike']);
    expect(names(parseSkillsConfig('skills:\n  disabled: arxiv\n')?.disabled)).toEqual(['arxiv']);
    expect(names(parseSkillsConfig('skills:\n  disabled: null\n')?.disabled)).toEqual([]);
    expect(names(parseSkillsConfig('skills:\n  disabled: []\n  platform_disabled: {}\n')?.apiDisabled)).toEqual([]);
    expect(parseSkillsConfig('skills: {}\n')).toEqual({ disabled: new Set(), apiDisabled: new Set() });
  });

  it('reads only the skills block, and keeps nothing else of the file', () => {
    const config = parseSkillsConfig('providers:\n  openai:\n    api_key: sk-not-for-the-sidecar\nskills:\n  disabled: [arxiv]\n  config:\n    token: also-not\n');
    expect(JSON.stringify({ disabled: [...config!.disabled], api: [...config!.apiDisabled] })).not.toMatch(/sk-not|also-not/);
  });

  it('answers unknown for forms it does not take on', () => {
    for (const text of [
      'skills:\n  disabled: &a [x]\n', // anchor
      'skills:\n  disabled:\n    - x\n    nested: y\n', // not a list
      'skills:\n  disabled: [x\n', // unterminated
      'skills:\n  disabled: [x]\n  disabled: [y]\n', // twice
      'skills:\n  disabled: [x]\nskills:\n  disabled: [y]\n', // block twice
      'skills: {disabled: [x]}\n', // flow mapping
      '"skills":\n  disabled: [x]\n', // a quoted key
      'skills:\n\tdisabled: [x]\n', // tab
      'a: 1\n---\nskills:\n  disabled: [x]\n', // two documents
      'skills:\n  platform_disabled:\n    api_server: *b\n',
    ]) {
      expect(parseSkillsConfig(text), text).toBeNull();
    }
  });

  it('reads scalars and flow lists narrowly', () => {
    expect(yamlScalar("'it''s'")).toBe("it's");
    expect(yamlScalar('"a\\"b" # c')).toBe('a"b');
    expect(yamlScalar('plain # comment')).toBe('plain');
    expect(yamlScalar('*alias')).toBeNull();
    expect(yamlFlowList('[a, "b, c", \'d\']')).toEqual(['a', 'b, c', 'd']);
    expect(yamlFlowList('[a, [b]]')).toBeNull();
    expect(yamlFlowList('[ a , , b ,]')).toEqual(['a', 'b']);
  });

  it('reads a long run of spaces in a flow list in linear time', () => {
    const started = performance.now();
    expect(yamlFlowList(`[a,${' '.repeat(200_000)}[b]]`)).toBeNull();
    expect(yamlFlowList(`[a,${' '.repeat(200_000)}b]`)).toEqual(['a', 'b']);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('SKILL.md', () => {
  it('reads name, description and platforms from a bundled skill', () => {
    // test/fixtures/hs-14-hermes-home/skills/apple/apple-notes/SKILL.md (Hermes' own)
    const { frontMatter, body } = parseSkillFile(sample('apple/apple-notes'));
    expect(frontMatter).toEqual({ name: 'apple-notes', description: 'Manage Apple Notes via memo CLI: create, search, edit.', platforms: ['macos'] });
    expect(body).toMatch(/^# Apple Notes/);
    expect(parseSkillFile(sample('creative/humanizer')).frontMatter.name).toBe('humanizer');
  });

  it('falls back to the directory name and the first body line, as Hermes does', () => {
    // tools/skills_tool.py:352-358
    const { frontMatter, body } = parseSkillFile('---\nversion: 1\n---\n# Title\n\nFirst line.\nSecond.\n');
    expect(skillIdentity(frontMatter, body, 'my-skill')).toEqual({ name: 'my-skill', description: 'First line.' });
    const none = parseSkillFile('# Only a heading\n\nBody text.\n');
    expect(skillIdentity(none.frontMatter, none.body, 'd')).toEqual({ name: 'd', description: 'Body text.' });
  });

  it('reads folded, literal and continued descriptions, and a BOM', () => {
    expect(parseSkillFile('﻿---\nname: a\ndescription: >-\n  one\n  two\n---\n').frontMatter).toEqual({ name: 'a', description: 'one two' });
    expect(parseSkillFile('---\ndescription: |\n  one\n  two\n---\n').frontMatter.description).toBe('one\ntwo');
    expect(parseSkillFile('---\ndescription: one\n  two\n---\n').frontMatter.description).toBe('one two');
  });

  it('keeps what it can read when a line is not YAML it knows', () => {
    const { frontMatter } = parseSkillFile('---\nname: kept\nweird line here\ndescription: also kept\n---\nbody\n');
    expect(frontMatter).toEqual({ name: 'kept', description: 'also kept' });
  });

  it('cuts names at 64 and descriptions at 1024 characters', () => {
    const id = skillIdentity({ name: 'n'.repeat(80), description: 'd'.repeat(2000) }, '', 'x');
    expect(id.name).toHaveLength(64);
    expect(id.description).toHaveLength(1024);
    expect(id.description.endsWith('...')).toBe(true);
  });

  it('matches platforms like Hermes', () => {
    // agent/skill_utils.py:94-106
    expect(platformMatches(undefined, 'linux')).toBe(true);
    expect(platformMatches(['macos'], 'linux')).toBe(false);
    expect(platformMatches(['macos'], 'darwin')).toBe(true);
    expect(platformMatches(['Linux', 'windows'], 'linux')).toBe(true);
    expect(platformMatches(['windows'], 'win32')).toBe(true);
  });
});

describe('provenance files and the API listing', () => {
  it('reads the bundled manifest and the hub lock', () => {
    expect(parseBundledManifest(readFileSync(path.join(fixtures, 'hs-14-hermes-home/skills/.bundled_manifest'), 'utf8')))
      .toEqual(new Set(['apple-notes', 'arxiv', 'hermes-agent', 'humanizer', 'spike']));
    expect(parseBundledManifest('old-style\nnew:abc\n\n')).toEqual(new Set(['old-style', 'new']));
    expect(parseHubLock(JSON.stringify({ version: 1, installed: { 'hub-skill': { source: 'x' } } }))).toEqual(new Set(['hub-skill']));
    expect(parseHubLock('not json')).toEqual(new Set());
    expect(parseHubLock('{"installed": []}')).toEqual(new Set());
  });

  it('reads the captured GET /v1/skills body, and drops what Hermes would not send', () => {
    const body = (JSON.parse(readFileSync(path.join(fixtures, 'hs-14-skills.json'), 'utf8')) as { response: { body: unknown } }).response.body;
    const listed = parseSkillsList(body);
    expect(listed.truncated).toBe(false);
    expect(listed.skills).toHaveLength(39);
    expect(listed.skills[0]).toEqual({ name: 'claude-code', description: 'Delegate coding to Claude Code CLI (features, PRs).', category: 'autonomous-ai-agents' });
    expect(parseSkillsList({ data: [{ name: '' }, { name: 3 }, null, { name: 'ok', description: null, category: null }] }).skills)
      .toEqual([{ name: 'ok', description: '', category: null }]);
    expect(parseSkillsList({ data: Array.from({ length: 2_001 }, (_, i) => ({ name: `s${i}` })) }).truncated).toBe(true);
    expect(parseSkillsList(null)).toEqual({ skills: [], truncated: false });
  });
});

describe('the report', () => {
  const disk: DiskSkill[] = [
    { name: 'spike', description: 'disk text', relativePath: 'software-development/spike', platforms: ['linux', 'macos', 'windows'] },
    { name: 'apple-notes', description: 'Manage Apple Notes', relativePath: 'apple/apple-notes', platforms: ['macos'] },
    { name: 'arxiv', description: 'Search arXiv', relativePath: 'research/arxiv' },
    { name: 'mine', description: 'a user skill', relativePath: 'mine' },
    { name: 'from-hub', description: 'a hub skill', relativePath: 'hub/from-hub' },
  ];
  const input = (over: Partial<ReportInput> = {}): ReportInput => ({
    offered: [
      { name: 'spike', description: 'Throwaway experiments.', category: 'software-development' },
      { name: 'mine', description: 'a user skill', category: null },
      { name: 'from-hub', description: 'a hub skill', category: 'hub' },
      { name: 'elsewhere', description: 'an external dir skill', category: null },
    ],
    disk,
    bundled: new Set(['spike', 'apple-notes', 'arxiv']),
    hub: new Set(['from-hub']),
    config: { disabled: new Set(['arxiv']), apiDisabled: new Set() },
    platform: 'linux',
    maxSkills: 100,
    ...over,
  });

  it('reports offered skills as eligible, with Hermes\' own text and where each came from', () => {
    const report = buildSkillsReport(input());
    expect(report.slice(0, 4).map((s) => [s.name, s.source, s.bundled, s.eligible, s.disabled])).toEqual([
      ['spike', 'hermes-bundled', true, true, false],
      ['mine', 'hermes-user', false, true, false],
      ['from-hub', 'hermes-hub', false, true, false],
      ['elsewhere', 'hermes', false, true, false],
    ]);
    expect(report[0]).toEqual({
      name: 'spike', skillKey: 'spike', description: 'Throwaway experiments.', emoji: '', source: 'hermes-bundled', bundled: true,
      eligible: true, disabled: false, blockedByAllowlist: false, missing: { bins: [], anyBins: [], env: [], config: [], os: [] },
    });
  });

  it('reports a skill on disk Hermes does not offer as not eligible, with the reason it knows', () => {
    const rest = buildSkillsReport(input()).slice(4);
    expect(rest.map((s) => [s.name, s.eligible, s.disabled, s.missing.os])).toEqual([
      ['apple-notes', false, false, ['macos']],
      ['arxiv', false, true, []],
    ]);
  });

  it('says nothing about disabled when the config could not be read', () => {
    const arxiv = buildSkillsReport(input({ config: null })).find((s) => s.name === 'arxiv');
    expect(arxiv).toMatchObject({ eligible: false, disabled: false });
  });

  it('turns off an offered skill the config turns off for the API server only', () => {
    // Hermes' listing applies the global list only (agent/skill_utils.py:288); an API run applies api_server's too
    const spike = buildSkillsReport(input({ config: { disabled: new Set(), apiDisabled: new Set(['spike']) } }))[0];
    expect(spike).toMatchObject({ name: 'spike', eligible: false, disabled: true });
  });

  it('never reports hermes-agent turned off', () => {
    const report = buildSkillsReport(input({
      offered: [],
      disk: [{ name: 'hermes-agent', description: 'x', relativePath: 'a/hermes-agent' }],
      config: { disabled: new Set(['hermes-agent']), apiDisabled: new Set(['hermes-agent']) },
    }));
    expect(report[0]).toMatchObject({ name: 'hermes-agent', disabled: false });
  });

  it('leaves out a shadowed copy, and names two skills of one name by their paths', () => {
    const report = buildSkillsReport(input({
      offered: [{ name: 'a/dup', description: 'first', category: 'a' }],
      disk: [
        { name: 'dup', description: 'first', relativePath: 'a/dup' },
        { name: 'dup', description: 'second', relativePath: 'b/dup' },
      ],
    }));
    expect(report.map((s) => s.name)).toEqual(['a/dup', 'b/dup']);
    const shadowed = buildSkillsReport(input({ disk: [...disk, { name: 'spike', description: 'copy', relativePath: 'old/spike' }] }));
    expect(shadowed.filter((s) => s.name === 'spike' || s.name === 'old/spike')).toHaveLength(1);
  });

  it('reports each name once, and at most maxSkills', () => {
    const many = buildSkillsReport(input({ maxSkills: 3 }));
    expect(many).toHaveLength(3);
    const twice = buildSkillsReport(input({ offered: [{ name: 'x', description: '', category: null }, { name: 'x', description: '', category: null }], disk: [] }));
    expect(twice.map((s) => s.name)).toEqual(['x']);
  });
});

describe('the report from Hermes\' listing alone', () => {
  it('reports each offered skill eligible and on, with nothing claimed about where it came from', () => {
    const report = buildOfferedReport([
      { name: 'spike', description: 'Throwaway experiments.', category: 'software-development' },
      { name: 'spike', description: 'again', category: null },
      { name: 'mine', description: '', category: null },
    ], 100);
    expect(report).toEqual([
      { name: 'spike', skillKey: 'spike', description: 'Throwaway experiments.', emoji: '', source: 'hermes', bundled: false,
        eligible: true, disabled: false, blockedByAllowlist: false, missing: { bins: [], anyBins: [], env: [], config: [], os: [] } },
      expect.objectContaining({ name: 'mine', source: 'hermes', eligible: true }),
    ]);
    expect(buildOfferedReport(Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, description: '', category: null })), 3)).toHaveLength(3);
  });
});
