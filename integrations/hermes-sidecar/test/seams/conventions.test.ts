/**
 * Shared conventions: model references and each group's schema file with
 * the payload validator every group uses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatModelRef, parseModelRef } from '../../src/mapping/models.js';
import { METHODS } from '../../src/manifest.js';
import { groupValidator, expectValidPayload, validatePayload } from '../helpers/schema.js';

describe('model references', () => {
  it('are `<provider>/<model>`, split at the first slash only', () => {
    expect(parseModelRef('opencode-go/deepseek-v4.1-flash')).toEqual({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
    expect(parseModelRef('openrouter/anthropic/claude-x')).toEqual({ provider: 'openrouter', model: 'anthropic/claude-x' });
    expect(formatModelRef({ provider: 'opencode-go', model: 'glm-5.3' })).toBe('opencode-go/glm-5.3');
    for (const bad of ['glm-5.3', '/glm', 'opencode-go/', 'a b/c', 'x/y/', 42, null, `p/${'m'.repeat(300)}`]) expect(parseModelRef(bad)).toBeNull();
  });
});

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/protocol');
const groups = readdirSync(dir).filter((f) => f.endsWith('.schema.json')).map((f) => f.slice(0, -'.schema.json'.length)).sort();

describe('each group\'s schema file', () => {
  it('exists for every group, next to the roots it was made from', () => {
    expect(groups).toEqual(expect.arrayContaining(['sessions', 'models', 'cron', 'approvals', 'questions', 'usage', 'events', 'tools', 'conformance', 'security', 'workspace', 'skills']));
    for (const group of groups) expect(group).toMatch(/^[a-z][a-z0-9-]*$/);
    for (const group of groups) expect(readdirSync(dir)).toContain(`${group}.roots.json`);
  });

  it('compiles every definition it was made for', () => {
    for (const group of groups) {
      const file = JSON.parse(readFileSync(path.join(dir, `${group}.schema.json`), 'utf8')) as { roots: string[] };
      expect(file.roots.length, group).toBeGreaterThan(0);
      for (const name of file.roots) expect(() => groupValidator(group, name), `${group} ${name}`).not.toThrow();
    }
  });

  it('carries the scopes of the methods its group owns', () => {
    for (const group of groups) {
      const file = JSON.parse(readFileSync(path.join(dir, `${group}.schema.json`), 'utf8')) as { methods: Record<string, { scope: string }> };
      const owned = METHODS.filter((m) => m.owner === group);
      for (const method of owned) expect(file.methods[method.name]?.scope, method.name).toBe(method.scope);
    }
  });

  it('holds the workspace group\'s file, with the scopes of its methods', () => {
    expect(groups).toContain('workspace');
    const file = JSON.parse(readFileSync(path.join(dir, 'workspace.schema.json'), 'utf8')) as { methods: Record<string, { scope: string }> };
    for (const method of METHODS.filter((m) => m.owner === 'workspace')) expect(file.methods[method.name]?.scope, method.name).toBe(method.scope);
  });

  it('validates a payload by definition name, with readable errors', () => {
    expect(validatePayload('questions', 'QuestionListParams', {})).toEqual([]);
    expect(validatePayload('sessions', 'SessionsDeleteParams', { key: 'agent:hermes:direct:x', surprise: 1 })).toEqual([expect.stringMatching(/additional properties \(surprise\)/)]);
    expect(() => expectValidPayload('tools', 'ToolsInvokeParams', { name: 3 })).toThrow(/ToolsInvokeParams \(tools\)/);
    expect(validatePayload('core', 'ChatAbortParams', { sessionKey: 'agent:hermes:main' })).toEqual([]);
    // A group file names the roots file to extend; the full schema (HERMES_SIDECAR_PROTOCOL_SCHEMA) only the definition
    expect(() => groupValidator('cron', 'NoSuchDefinition')).toThrow(process.env.HERMES_SIDECAR_PROTOCOL_SCHEMA ? /no schema for NoSuchDefinition/ : /cron.roots.json/);
    expect(() => groupValidator('unknown', 'X')).toThrow();
  });
});
