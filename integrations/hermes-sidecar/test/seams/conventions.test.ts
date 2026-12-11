/**
 * Conventions two cards share: model references (HS-01, HS-02), and each card's schema file with
 * the payload validator every card uses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatModelRef, parseModelRef } from '../../src/mapping/models.js';
import { METHODS } from '../../src/manifest.js';
import { cardValidator, expectValidPayload, validatePayload } from '../helpers/schema.js';

describe('model references', () => {
  it('are `<provider>/<model>`, split at the first slash only', () => {
    expect(parseModelRef('opencode-go/deepseek-v4.1-flash')).toEqual({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
    expect(parseModelRef('openrouter/anthropic/claude-x')).toEqual({ provider: 'openrouter', model: 'anthropic/claude-x' });
    expect(formatModelRef({ provider: 'opencode-go', model: 'glm-5.3' })).toBe('opencode-go/glm-5.3');
    for (const bad of ['glm-5.3', '/glm', 'opencode-go/', 'a b/c', 'x/y/', 42, null, `p/${'m'.repeat(300)}`]) expect(parseModelRef(bad)).toBeNull();
  });
});

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/protocol');
const cards = readdirSync(dir).filter((f) => f.endsWith('.schema.json')).map((f) => f.slice(0, -'.schema.json'.length)).sort();

describe('each card\'s schema file', () => {
  it('exists for every card, next to the roots it was made from', () => {
    // The ten wave-1 cards, and any card after them (HS-14's skills)
    expect(cards).toEqual(expect.arrayContaining(['hs-01', 'hs-02', 'hs-03', 'hs-04', 'hs-05', 'hs-06', 'hs-07', 'hs-08', 'hs-09', 'hs-10']));
    for (const card of cards) expect(card).toMatch(/^hs-\d{2}$/);
    for (const card of cards) expect(readdirSync(dir)).toContain(`${card}.roots.json`);
  });

  it('compiles every definition it was made for', () => {
    for (const card of cards) {
      const file = JSON.parse(readFileSync(path.join(dir, `${card}.schema.json`), 'utf8')) as { roots: string[] };
      expect(file.roots.length, card).toBeGreaterThan(0);
      for (const name of file.roots) expect(() => cardValidator(card, name), `${card} ${name}`).not.toThrow();
    }
  });

  it('carries the scopes of the methods its card owns', () => {
    for (const card of ['hs-01', 'hs-03', 'hs-05']) {
      const file = JSON.parse(readFileSync(path.join(dir, `${card}.schema.json`), 'utf8')) as { methods: Record<string, { scope: string }> };
      const owned = METHODS.filter((m) => m.owner === card.toUpperCase());
      for (const method of owned) expect(file.methods[method.name]?.scope, method.name).toBe(method.scope);
    }
  });

  it('holds the workspace card\'s file, with the scopes of its methods', () => {
    expect(cards).toContain('hs-13');
    const file = JSON.parse(readFileSync(path.join(dir, 'hs-13.schema.json'), 'utf8')) as { methods: Record<string, { scope: string }> };
    for (const method of METHODS.filter((m) => m.owner === 'HS-13')) expect(file.methods[method.name]?.scope, method.name).toBe(method.scope);
  });

  it('validates a payload by definition name, with readable errors', () => {
    expect(validatePayload('hs-05', 'QuestionListParams', {})).toEqual([]);
    expect(validatePayload('hs-01', 'SessionsDeleteParams', { key: 'agent:hermes:direct:x', surprise: 1 })).toEqual([expect.stringMatching(/additional properties \(surprise\)/)]);
    expect(() => expectValidPayload('hs-08', 'ToolsInvokeParams', { name: 3 })).toThrow(/ToolsInvokeParams \(hs-08\)/);
    expect(validatePayload('core', 'ChatAbortParams', { sessionKey: 'agent:hermes:main' })).toEqual([]);
    // A card file names the roots file to extend; the full schema (HERMES_SIDECAR_PROTOCOL_SCHEMA) only the definition
    expect(() => cardValidator('hs-03', 'NoSuchDefinition')).toThrow(process.env.HERMES_SIDECAR_PROTOCOL_SCHEMA ? /no schema for NoSuchDefinition/ : /hs-03.roots.json/);
    expect(() => cardValidator('hs-99', 'X')).toThrow();
  });
});
