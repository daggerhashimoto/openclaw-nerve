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

/** Gateway methods named as the first argument of an RPC call in Nerve's browser and server code. */
function methodsNerveCalls(): Set<string> {
  const found = new Set<string>();
  const call = /\b(?:rpc|gatewayRpcCall|currentRpc|call|rpcRef\.current)\(\s*['"`]([a-z][\w.-]*)['"`]/g;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'test') walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
        for (const match of fs.readFileSync(full, 'utf8').matchAll(call)) found.add(match[1]);
      }
    }
  };
  walk(path.join(repo, 'src'));
  walk(path.join(repo, 'server'));
  return found;
}

describe('manifest', () => {
  const registry = new MethodRegistry<SidecarContext>(METHOD_GROUPS, methodScope, PROTOCOL_EVENTS);

  it('advertises exactly the methods it marks implemented', () => {
    expect(registry.methods()).toEqual(implementedMethods());
    expect(implementedMethods()).toEqual(['agents.list', 'chat.abort', 'chat.history', 'chat.message.get', 'chat.send', 'sessions.list']);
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
      const published = schema.methods[entry.name]?.scope;
      if (entry.name === 'better-prompt.session.v1') {
        expect(published).toBeUndefined(); // a plugin method, not in the schema
        continue;
      }
      expect(entry.scope, entry.name).toBe(published);
    }
  });

  it('covers every gateway method Nerve\'s code calls', () => {
    const listed = new Set(METHODS.map((m) => m.name));
    const missing = [...methodsNerveCalls()].filter((name) => !listed.has(name)).sort();
    expect(missing).toEqual([]);
  });
});
