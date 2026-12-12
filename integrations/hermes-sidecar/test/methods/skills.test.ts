/**
 * `skills.status` (HS-14) through the sidecar, against the fake Hermes and a sample Hermes home
 * (a copy of test/fixtures/skills-hermes-home): when it is advertised, what it answers, in the
 * shape Nerve reads (server/routes/skills.ts `RawSkill`, src/features/workspace/hooks/useSkills.ts
 * `Skill`), and how it refuses.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Logger } from '../../src/log.js';
import { fakeSkills } from '../fake-hermes/skills.js';
import { makeTempDir, removeDir, RpcError, startHarness, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/skills-hermes-home');

/** What Hermes offers for the sample home on Linux: the capture's rows for its four skills (apple-notes is macOS only). */
const OFFERED = ['hermes-agent', 'humanizer', 'arxiv', 'spike'];

let home: string;
let base: string;
let h: Harness | null = null;

beforeEach(async () => {
  base = await fs.realpath(await makeTempDir('skills'));
  home = path.join(base, 'hermes-home');
  await fs.cp(fixture, home, { recursive: true });
});

afterEach(async () => {
  await h?.close();
  h = null;
  await removeDir(base);
});

async function start(env: Record<string, string> = { HERMES_SIDECAR_HERMES_HOME: home }, log?: Logger): Promise<Harness> {
  h = await startHarness({
    env,
    ...(log ? { log } : {}),
    seed: (fake) => {
      const rows = fakeSkills(fake).filter((row) => OFFERED.includes(row.name));
      fakeSkills(fake).splice(0, Infinity, ...rows);
    },
  });
  return h;
}

/** The fields and types Nerve's reader takes (useSkills.ts `Skill`). */
function expectNerveSkill(skill: Record<string, unknown>): void {
  expect(typeof skill.name).toBe('string');
  expect(typeof skill.description).toBe('string');
  expect(typeof skill.emoji).toBe('string');
  expect(typeof skill.eligible).toBe('boolean');
  expect(typeof skill.disabled).toBe('boolean');
  expect(typeof skill.blockedByAllowlist).toBe('boolean');
  expect(typeof skill.source).toBe('string');
  expect(typeof skill.bundled).toBe('boolean');
  const missing = skill.missing as Record<string, unknown>;
  for (const key of ['bins', 'anyBins', 'env', 'config', 'os']) {
    expect(Array.isArray(missing[key]), key).toBe(true);
    expect((missing[key] as unknown[]).every((item) => typeof item === 'string')).toBe(true);
  }
}

function captureLog(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) => lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  return { log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }, lines };
}

describe('skills.status', () => {
  it('is advertised with HERMES_SIDECAR_HERMES_HOME, and lists Hermes\' skills as Nerve reads them', async () => {
    await start();
    const client = await h!.client();
    expect((client.hello!.features as { methods: string[] }).methods).toContain('skills.status');
    const params = { agentId: 'hermes' };
    expectValidPayload('skills', 'SkillsStatusParams', params);
    const result = await client.request('skills.status', params) as { agentId: string; skills: Array<Record<string, unknown>> };
    expect(result.agentId).toBe('hermes');
    for (const skill of result.skills) expectNerveSkill(skill);
    expect(result.skills.map((s) => [s.name, s.eligible, s.source])).toEqual([
      ['hermes-agent', true, 'hermes-bundled'],
      ['humanizer', true, 'hermes-bundled'],
      ['arxiv', true, 'hermes-bundled'],
      ['spike', true, 'hermes-bundled'],
      ['apple-notes', false, 'hermes-bundled'],
    ]);
    expect(result.skills[4]).toMatchObject({ disabled: false, missing: { os: process.platform === 'darwin' ? [] : ['macos'] } });
    // Hermes' own description of an offered skill (the capture), not the file's
    expect(result.skills[3].description).toBe('Throwaway experiments to validate an idea before build.');
    // No path of the host goes to the client
    expect(JSON.stringify(result)).not.toContain(base);
  });

  it('shows a skill the config turns off as disabled, and one made by the user', async () => {
    await start();
    await fs.writeFile(path.join(home, 'config.yaml'), 'skills:\n  disabled:\n    - arxiv\n');
    await fs.mkdir(path.join(home, 'skills/mine'));
    await fs.writeFile(path.join(home, 'skills/mine/SKILL.md'), '---\nname: mine\ndescription: my own\n---\n');
    // Hermes now leaves arxiv out of its listing and offers mine
    const rows = fakeSkills(h!.fake);
    rows.splice(rows.findIndex((row) => row.name === 'arxiv'), 1);
    rows.push({ name: 'mine', description: 'my own', category: null });
    const client = await h!.client();
    const { skills } = await client.request('skills.status', {}) as { skills: Array<Record<string, unknown>> };
    expect(skills.find((s) => s.name === 'arxiv')).toMatchObject({ eligible: false, disabled: true, source: 'hermes-bundled' });
    expect(skills.find((s) => s.name === 'mine')).toMatchObject({ eligible: true, disabled: false, source: 'hermes-user', bundled: false });
  });

  it('reads afresh on every request, and shares one read between requests that come together', async () => {
    await start();
    const client = await h!.client();
    const before = h!.fake.requests.filter((r) => r.path === '/v1/skills').length;
    const held = h!.fake.holdNext('GET', '/v1/skills');
    const both = Promise.all([client.request('skills.status', {}), client.request('skills.status', { refresh: true })]);
    await held.reached;
    held.release();
    const [a, b] = await both;
    expect(a).toEqual(b);
    expect(h!.fake.requests.filter((r) => r.path === '/v1/skills').length - before).toBe(1);
    await client.request('skills.status', {});
    expect(h!.fake.requests.filter((r) => r.path === '/v1/skills').length - before).toBe(2);
  });

  it('answers UNAVAILABLE when Hermes cannot list its skills', async () => {
    await start();
    const client = await h!.client();
    h!.fake.failNext('GET', '/v1/skills', 500, { code: 'server_error' });
    const err = await client.request('skills.status', {}).catch((e: unknown) => e) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe('UNAVAILABLE');
  });

  it('refuses another agent, another agent\'s session, and params it does not know', async () => {
    await start();
    const client = await h!.client();
    const refusal = (params: Record<string, unknown>) => client.request('skills.status', params).catch((e: unknown) => e) as Promise<RpcError>;
    expect(await refusal({ agentId: 'other' })).toMatchObject({ code: 'INVALID_REQUEST', message: 'unknown agent id "other"' });
    // Nerve names the default agent `main` when it is given none (agent-workspace.ts normalizeAgentId)
    await expect(client.request('skills.status', { agentId: 'main' })).resolves.toMatchObject({ agentId: 'hermes' });
    await expect(client.request('skills.status', { agentId: 'Hermes' })).resolves.toMatchObject({ agentId: 'hermes' });
    expect(await refusal({ sessionKey: 'agent:main:main' })).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await refusal({ include: 'all' })).toMatchObject({ code: 'INVALID_REQUEST', message: 'unexpected property include' });
    expect(await refusal({ refresh: 'yes' })).toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(client.request('skills.status', { sessionKey: 'agent:hermes:main' })).resolves.toBeTruthy();
  });

  it('needs operator.read (or operator.write, which holds it)', async () => {
    await start();
    const client = await h!.client({ scopes: ['operator.approvals'] });
    const err = await client.request('skills.status', {}).catch((e: unknown) => e) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    expect(err.message).not.toBe('unknown method: skills.status');
    const writer = await h!.client({ scopes: ['operator.write'] });
    await expect(writer.request('skills.status', {})).resolves.toBeTruthy();
  });

  it('is not advertised when turned off, and says why', async () => {
    for (const env of [{ HERMES_SIDECAR_SKILLS_STATUS: 'false' }, { HERMES_SIDECAR_HERMES_HOME: home, HERMES_SIDECAR_SKILLS_STATUS: 'false' }] as Array<Record<string, string>>) {
      const { log, lines } = captureLog();
      await start({ ...env }, log);
      const client = await h!.client();
      expect((client.hello!.features as { methods: string[] }).methods).not.toContain('skills.status');
      await expect(client.request('skills.status', {})).rejects.toMatchObject({ message: 'unknown method: skills.status' });
      expect(lines.join('\n')).toMatch(/HERMES_SIDECAR_SKILLS_STATUS is false/);
      await h!.close();
      h = null;
    }
  });

  it('refuses a relative home at startup', async () => {
    await expect(start({ HERMES_SIDECAR_HERMES_HOME: 'relative/home' })).rejects.toThrow(/HERMES_SIDECAR_HERMES_HOME must be an absolute path/);
  });

  it('answers UNAVAILABLE when the home goes away after startup', async () => {
    await start();
    const client = await h!.client();
    await fs.rm(home, { recursive: true });
    await expect(client.request('skills.status', {})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('skills.status from Hermes\' listing alone', () => {
  it('without HERMES_SIDECAR_HERMES_HOME lists the skills Hermes offers, all on, and nothing from the home', async () => {
    const { log, lines } = captureLog();
    await start({}, log);
    expect(lines.join('\n')).toMatch(/lists only the skills Hermes offers: HERMES_SIDECAR_HERMES_HOME is not set/);
    const client = await h!.client();
    expect((client.hello!.features as { methods: string[] }).methods).toContain('skills.status');
    // A user skill in the home is not seen: the sidecar does not know where the home is
    await fs.mkdir(path.join(home, 'skills/mine'));
    await fs.writeFile(path.join(home, 'skills/mine/SKILL.md'), '---\nname: mine\n---\n');
    const result = await client.request('skills.status', { agentId: 'hermes' }) as { agentId: string; skills: Array<Record<string, unknown>> };
    for (const skill of result.skills) expectNerveSkill(skill);
    expect(result.skills.map((s) => [s.name, s.eligible, s.disabled, s.source, s.bundled])).toEqual(
      OFFERED.map((name) => [name, true, false, 'hermes', false]),
    );
    expect(result.skills[3].description).toBe('Throwaway experiments to validate an idea before build.');
  });

  it('lists the full capture: every skill Hermes offers, in its order', async () => {
    h = await startHarness({ env: {} });
    const client = await h.client();
    const { skills } = await client.request('skills.status', {}) as { skills: Array<{ name: string; eligible: boolean }> };
    expect(skills.map((s) => s.name)).toEqual(fakeSkills(h.fake).map((row) => row.name));
    expect(skills).toHaveLength(39);
    expect(skills.every((s) => s.eligible)).toBe(true);
  });

  it('falls back to the listing alone when the home is set but not usable, and says why without the path', async () => {
    for (const [env, why] of [
      [{ HERMES_SIDECAR_HERMES_HOME: path.join(base, 'missing') }, /does not exist or cannot be reached/],
      [{ HERMES_SIDECAR_HERMES_HOME: base }, /not a Hermes home/],
    ] as const) {
      const { log, lines } = captureLog();
      await start({ ...env }, log);
      expect(lines.join('\n')).toMatch(why);
      expect(lines.join('\n')).toMatch(/lists only the skills Hermes offers/);
      expect(lines.join('\n')).not.toContain(base);
      const client = await h!.client();
      const { skills } = await client.request('skills.status', {}) as { skills: Array<{ name: string; source: string }> };
      expect(skills.map((s) => s.name)).toEqual(OFFERED);
      expect(skills.every((s) => s.source === 'hermes')).toBe(true);
      await h!.close();
      h = null;
    }
  });

  it('answers UNAVAILABLE when Hermes cannot list its skills', async () => {
    await start({});
    const client = await h!.client();
    h!.fake.failNext('GET', '/v1/skills', 503, { code: 'server_error' });
    await expect(client.request('skills.status', {})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(client.request('skills.status', {})).resolves.toMatchObject({ agentId: 'hermes' });
  });

  it('refuses another agent in this mode too', async () => {
    await start({});
    const client = await h!.client();
    await expect(client.request('skills.status', { agentId: 'other' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'unknown agent id "other"' });
    await expect(client.request('skills.status', { agentId: 'main' })).resolves.toMatchObject({ agentId: 'hermes' });
  });
});
