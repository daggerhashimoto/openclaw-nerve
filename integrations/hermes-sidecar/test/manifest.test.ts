/**
 * The manifest is the declared truth: what hello-ok advertises must be exactly what it marks
 * implemented, every scope must be the published schema's, and every gateway method Nerve's code
 * calls must be listed (a new call in Nerve fails this test until the manifest says what the
 * sidecar does with it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EVENTS, implementedEvents, implementedMethods, METHODS, methodScope, TOOLS } from '../src/manifest.js';
import type { SidecarContext } from '../src/methods/context.js';
import { METHOD_GROUPS } from '../src/methods/index.js';
import { PROTOCOL_EVENTS } from '../src/protocol/endpoint.js';
import { MethodRegistry } from '../src/protocol/registry.js';
import { TOOL_HANDLERS } from '../src/tools/invoke.js';
import { schema } from './helpers/schema.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workboard = JSON.parse(fs.readFileSync(new URL('./fixtures/workboard-contract.json', import.meta.url), 'utf8')) as { methods: Record<string, { scope: string }>; events: Record<string, { scope: string }> };

/**
 * Gateway methods named as the first argument of an RPC call in some source text: a string literal,
 * or a constant set to one (`rpc(BETTER_METHOD, …)`, with or without a type annotation). A call
 * whose constant the scan cannot resolve is reported, so the completeness check cannot pass by
 * missing it.
 */
export function scanRpcCalls(sources: readonly string[]): { found: Set<string>; unresolved: Set<string> } {
  const constants = new Map<string, string>();
  for (const source of sources) {
    for (const match of source.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::\s*[^=;\n]+?)?\s*=\s*['"`]([a-z][\w.-]*)['"`]/g)) constants.set(match[1], match[2]);
  }
  const found = new Set<string>();
  const unresolved = new Set<string>();
  // `call` only as a function of its own: `Object.prototype.hasOwnProperty.call(X, …)` is not an RPC
  const call = /(?:\b(?:rpc|gatewayRpcCall|currentRpc)|(?<![\w.])call|\brpcRef\.current)\(\s*(?:['"`]([a-z][\w.-]*)['"`]|([A-Z][A-Z0-9_]*)\b)/g;
  for (const source of sources) {
    for (const match of source.matchAll(call)) {
      const method = match[1] ?? constants.get(match[2]);
      if (method) found.add(method);
      else unresolved.add(match[2]);
    }
  }
  return { found, unresolved };
}

/** The RPC calls in Nerve's browser and server code. */
function nerveRpcCalls(): { found: Set<string>; unresolved: Set<string> } {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'test') walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(path.join(repo, 'src'));
  walk(path.join(repo, 'server'));
  return scanRpcCalls(files.map((file) => fs.readFileSync(file, 'utf8')));
}

describe('manifest', () => {
  const registry = new MethodRegistry<SidecarContext>(METHOD_GROUPS, methodScope, PROTOCOL_EVENTS);

  it('advertises exactly the methods it marks implemented', () => {
    expect(registry.methods()).toEqual(implementedMethods());
    // The chat core's methods are always there; each group adds its own through the manifest
    expect(implementedMethods()).toEqual(expect.arrayContaining(['agents.list', 'chat.abort', 'chat.history', 'chat.message.get', 'chat.send', 'sessions.list']));
  });

  it('advertises exactly the events it marks implemented', () => {
    expect(registry.events()).toEqual(implementedEvents());
  });

  it('has a handler for exactly the tools it marks implemented', () => {
    expect(Object.keys(TOOL_HANDLERS).sort()).toEqual(TOOLS.filter((t) => t.status === 'implemented').map((t) => t.name).sort());
  });

  it('lists each method once, with a reason for each unsupported one', () => {
    const names = METHODS.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    for (const entry of [...METHODS, ...TOOLS, ...EVENTS]) {
      if (entry.status === 'unsupported') expect(entry.reason, entry.name).toBeTruthy();
    }
  });

  it('gives each method the scope the published schema gives it', () => {
    for (const entry of METHODS) {
      const plugin = workboard.methods[entry.name];
      if (plugin) {
        expect(schema.methods[entry.name], entry.name).toBeUndefined();
        expect(entry).toMatchObject({ scope: plugin.scope, status: 'unsupported', owner: 'v1-out' });
        expect(implementedMethods()).not.toContain(entry.name);
        continue;
      }
      const published = schema.methods[entry.name]?.scope;
      // The pinned 2026.12.2 release predates viewer-only recovery. Pin its
      // newer scope explicitly and still compare any schema that includes it.
      if (entry.name === 'chat.pendingInputs.own') {
        expect(entry).toMatchObject({ status: 'unsupported', owner: 'v1-out', scope: 'operator.sessions.read' });
        expect(implementedMethods()).not.toContain(entry.name);
        if (!Object.hasOwn(schema.methods, entry.name)) continue;
      }
      if (entry.name === 'better-prompt.session.v1') {
        expect(published).toBeUndefined();
        continue;
      }
      // The pinned plugin contract holds the board's reads only. The methods Nerve's
      // Workboard controls call are registered by the same plugin, not by the core schema.
      if (entry.name.startsWith('workboard.')) {
        expect(published, entry.name).toBeUndefined();
        expect(entry).toMatchObject({ status: 'unsupported', owner: 'v1-out' });
        expect(implementedMethods()).not.toContain(entry.name);
        continue;
      }
      expect(entry.scope, entry.name).toBe(published);
    }
  });

  it('keeps Workboard plugin events unsupported and unadvertised', () => {
    for (const name of Object.keys(workboard.events)) {
      expect(EVENTS.find((entry) => entry.name === name)).toMatchObject({ status: 'unsupported', owner: 'v1-out' });
      expect(implementedEvents()).not.toContain(name);
    }
  });

  it('covers every gateway method Nerve\'s code calls', () => {
    const { found, unresolved } = nerveRpcCalls();
    // Better calls its method through a constant (src/features/chat/better/contract.ts BETTER_METHOD)
    expect(found.has('better-prompt.session.v1')).toBe(true);
    expect([...unresolved]).toEqual([]);
    const listed = new Set(METHODS.map((m) => m.name));
    const missing = [...found].filter((name) => !listed.has(name)).sort();
    expect(missing).toEqual([]);
  });

  it('records which methods checked by partial-gateway support are implemented', () => {
    // Nerve checks these in hello-ok's method list (ConnectionSettings.tsx,
    // routes/gateway.ts, routes/skills.ts, lib/gateway-client.ts)
    expect(METHODS.find((m) => m.name === 'skills.status')).toMatchObject({ status: 'implemented', owner: 'skills' });
    for (const name of ['gateway.restart.request', 'tools.invoke']) {
      expect(METHODS.find((m) => m.name === name), name).toMatchObject({ status: 'unsupported', owner: 'v1-out', reason: expect.any(String) });
    }
  });

  it('finds a call through a typed constant, and reports one it cannot resolve', () => {
    expect(scanRpcCalls(["const METHOD = 'models.get'; rpc(METHOD, {})"]).found).toEqual(new Set(['models.get']));
    expect(scanRpcCalls(["const METHOD: string = 'models.get'; rpc(METHOD, {})"]).found).toEqual(new Set(['models.get']));
    expect(scanRpcCalls(["import { METHOD } from './x'; gatewayRpcCall(METHOD, {})"]).unresolved).toEqual(new Set(['METHOD']));
    expect(scanRpcCalls(['Object.prototype.hasOwnProperty.call(RANKS, key)'])).toEqual({ found: new Set(), unresolved: new Set() });
  });
});
