/**
 * The settings seam (src/settings.ts): owners declare, parse and validate their own environment
 * settings; problems are reported with the core's, and never with a value.
 */
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config.js';
import { loadConfiguration, settingsSpecs } from '../../src/server.js';
import { defineSettings, parseSettings } from '../../src/settings.js';

const SECRET = 'a-value-that-must-never-be-echoed';

const spec = defineSettings('seam-test', (read) => ({
  pollMs: read.integer('HERMES_SIDECAR_TEST_POLL_MS', { default: 2_000, min: 100, max: 60_000 }),
  always: read.oneOf('HERMES_SIDECAR_TEST_ALWAYS', ['never', 'session', 'global'] as const, 'never'),
  on: read.boolean('HERMES_SIDECAR_TEST_ON', { default: true }),
  label: read.string('HERMES_SIDECAR_TEST_LABEL', { maxLength: 8 }),
  devices: read.list('HERMES_SIDECAR_TEST_DEVICES', { maxItems: 3, pattern: /^[a-f0-9]{8}$/, patternHint: 'must hold 8-digit hex device ids' }),
}));

describe('parseSettings', () => {
  it('parses every kind and falls back to defaults', () => {
    const { store, problems } = parseSettings([spec], {
      HERMES_SIDECAR_TEST_POLL_MS: ' 500 ',
      HERMES_SIDECAR_TEST_ALWAYS: 'Session',
      HERMES_SIDECAR_TEST_ON: 'off',
      HERMES_SIDECAR_TEST_DEVICES: 'deadbeef, 0badc0de',
    });
    expect(problems).toEqual([]);
    expect(store.get(spec)).toEqual({ pollMs: 500, always: 'session', on: false, label: undefined, devices: ['deadbeef', '0badc0de'] });
    expect(parseSettings([spec], {}).store.get(spec)).toEqual({ pollMs: 2_000, always: 'never', on: true, label: undefined, devices: [] });
  });

  it('reports every problem by name, and never a value', () => {
    const { store, problems } = parseSettings([spec], {
      HERMES_SIDECAR_TEST_POLL_MS: SECRET,
      HERMES_SIDECAR_TEST_ALWAYS: SECRET,
      HERMES_SIDECAR_TEST_ON: SECRET,
      HERMES_SIDECAR_TEST_LABEL: SECRET,
      HERMES_SIDECAR_TEST_DEVICES: SECRET,
    });
    expect(problems).toEqual([
      'HERMES_SIDECAR_TEST_POLL_MS must be an integer from 100 to 60000',
      'HERMES_SIDECAR_TEST_ALWAYS must be one of never, session, global',
      'HERMES_SIDECAR_TEST_ON must be one of 1, 0, true, false, yes, no, on, off',
      'HERMES_SIDECAR_TEST_LABEL must be at most 8 characters',
      'HERMES_SIDECAR_TEST_DEVICES must hold 8-digit hex device ids',
    ]);
    expect(problems.join('\n')).not.toContain(SECRET);
    // The defaults stand in for what was refused
    expect(store.get(spec).pollMs).toBe(2_000);
  });

  it('refuses a name two owners both read, a core name, and a name outside the prefix', () => {
    const a = defineSettings('seam-test-a', (read) => read.integer('HERMES_SIDECAR_SHARED_MS', { default: 1, min: 0, max: 9 }));
    const b = defineSettings('seam-test-b', (read) => read.integer('HERMES_SIDECAR_SHARED_MS', { default: 1, min: 0, max: 9 }));
    const core = defineSettings('seam-test-core', (read) => read.string('HERMES_SIDECAR_PORT'));
    const outside = defineSettings('seam-test-outside', (read) => read.string('MY_SETTING'));
    const custom = defineSettings('seam-test-custom', (read) => {
      read.problem('a probe needs HERMES_SIDECAR_SEAMTEST_X when Y is set');
      return null;
    });
    const thrower = defineSettings('seam-test-thrower', () => {
      throw new Error(SECRET);
    });
    const { problems } = parseSettings([a, b, core, outside, custom, thrower], {});
    expect(problems).toEqual([
      'HERMES_SIDECAR_SHARED_MS is declared by both seam-test-a and seam-test-b',
      'seam-test-core declares HERMES_SIDECAR_PORT, which the core already reads',
      'seam-test-outside declares the setting MY_SETTING, which is not of the form HERMES_SIDECAR_<NAME>',
      'seam-test-custom: a probe needs HERMES_SIDECAR_SEAMTEST_X when Y is set',
      'seam-test-thrower: its settings could not be read (Error)',
    ]);
  });

  it('answers only for declared specs', () => {
    const { store } = parseSettings([spec], {});
    expect(() => store.get(defineSettings('seam-test-other', () => 1))).toThrow(/were not declared/);
  });
});

describe('loadConfiguration', () => {
  it('reports the core\'s problems and every owner\'s together', () => {
    let thrown: unknown = null;
    try {
      loadConfiguration({ HERMES_API_KEY: SECRET });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).problems).toEqual([expect.stringMatching(/^HERMES_SIDECAR_TOKEN is required/)]);
    expect((thrown as Error).message).not.toContain(SECRET);
  });

  it('parses every owner the sidecar has: each group, the tools, the hardening, the probes', () => {
    const { config, settings } = loadConfiguration({ HERMES_API_KEY: 'k'.repeat(20), HERMES_SIDECAR_TOKEN: 't'.repeat(20) });
    expect(config.port).toBe(18791);
    for (const each of settingsSpecs()) expect(settings.has(each)).toBe(true);
    expect(settingsSpecs().map((s) => s.owner)).toEqual(expect.arrayContaining(['tools', 'hardening', 'probes']));
  });
});
