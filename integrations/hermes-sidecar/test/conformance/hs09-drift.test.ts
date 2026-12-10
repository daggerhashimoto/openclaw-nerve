/**
 * HS-09 drift guard. Drift on either side fails here, not as a broken chat:
 *
 * - **Nerve calls something new.** hs09-drift-scan.ts reads Nerve's browser and server code: every
 *   gateway method, `/tools/invoke` tool and event it uses must be in the manifest (or, for an event
 *   name that is not a gateway event, in the list below, with the reason). A call the scan cannot
 *   read fails too, until this file says why it is fine. The planted examples show what the scan
 *   catches that a name-and-literal search would not.
 * - **OpenClaw publishes a new protocol.** hs09-protocol-diff.ts compares a release with what is
 *   vendored; with `HERMES_SIDECAR_PROTOCOL_SCHEMA` set (hs09-protocol-release.ts --test), the test
 *   below fails on every change the sidecar relies on. A planted change shows the frames of a real
 *   session failing against it.
 * - **Hermes ships a new version.** That guard is the startup check: hs09-probes.test.ts.
 *
 * docs/hs-09.md says what to do when each one fires.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENTS, METHODS, TOOLS } from '../../src/manifest.js';
import { makeTempDir, removeDir, startHarness } from '../helpers/harness.js';
import { readFrameLog, type LoggedFrame } from '../helpers/schema.js';
import { readNerveSources, scanNerve, type ScanResult, type Source } from './hs09-drift-scan.js';
import { describeDiff, diffMatters, diffProtocol, readVendored, type ProtocolSchema } from './hs09-protocol-diff.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const vendored = readVendored();
const published = new Set(Object.keys(vendored.names.methods));

/**
 * Names Nerve compares with an `event` that are not gateway events. A new one fails the test until
 * it is either a manifest event or listed here with where it comes from.
 */
const NOT_GATEWAY_EVENTS: Record<string, string> = {
  'memory.changed': 'Nerve\'s own server-sent events (server/routes/events.ts), not the gateway',
  'file.changed': 'Nerve\'s own server-sent events (server/routes/events.ts), not the gateway',
  ping: 'Nerve\'s own server-sent events keepalive',
  connected: 'Nerve\'s own server-sent events, and the calls stream (src/features/calls/useIncomingCalls.ts)',
  'call.incoming': 'Nerve\'s call operator stream (src/features/calls/useIncomingCalls.ts), not the gateway',
  'call.updated': 'Nerve\'s call operator stream (src/features/calls/useIncomingCalls.ts), not the gateway',
  rename: 'a file watcher event (node:fs watch), not the gateway',
};

/** Call sites whose method or tool the scan cannot read, each with why it is fine. Empty today. */
const UNRESOLVED_OK: Array<{ file: string; via: string; why: string }> = [];

const manifestMethods = new Set(METHODS.map((m) => m.name));
const manifestTools = new Set(TOOLS.map((t) => t.name));
const manifestEvents = new Set(EVENTS.map((e) => e.name));
const where = (sites: Array<{ file: string; line: number }> = []) => sites.slice(0, 3).map((s) => `${s.file}:${s.line}`).join(', ');
const unexplained = (sites: ScanResult['unresolvedMethods']) => sites.filter((site) => !UNRESOLVED_OK.some((ok) => ok.file === site.file && ok.via === site.via));

describe('what Nerve\'s code asks of the gateway', () => {
  let scan: ScanResult;
  beforeAll(() => {
    scan = scanNerve(readNerveSources(REPO), { publishedMethods: published });
  });

  it('finds the functions that send a request, rather than relying on a list of names', () => {
    // useWebSocket's rpc builds the frame in the browser, gatewayRpcCall on the server
    expect(scan.methodHelpers.get('rpc')).toBe(0);
    expect(scan.methodHelpers.get('gatewayRpcCall')).toBe(0);
    expect(scan.toolHelpers.get('invokeGatewayTool')).toBe(0);
  });

  it('calls only methods the manifest lists', () => {
    const missing = [...scan.methods.keys()].filter((name) => !manifestMethods.has(name)).sort();
    expect(missing.map((name) => `${name} (${where(scan.methods.get(name))})`)).toEqual([]);
    // The scan sees at least the calls the core chat makes
    for (const name of ['chat.send', 'chat.history', 'chat.abort', 'chat.message.get', 'sessions.list', 'better-prompt.session.v1']) {
      expect(scan.methods.has(name), name).toBe(true);
    }
  });

  it('names no other published method anywhere in its code', () => {
    const named = [...scan.methodLiterals.keys()].filter((name) => !manifestMethods.has(name)).sort();
    expect(named.map((name) => `${name} (${where(scan.methodLiterals.get(name))})`)).toEqual([]);
  });

  it('has no call whose method or tool cannot be read', () => {
    expect(unexplained(scan.unresolvedMethods)).toEqual([]);
    expect(unexplained(scan.unresolvedTools)).toEqual([]);
  });

  it('invokes only tools the manifest lists', () => {
    const missing = [...scan.tools.keys()].filter((name) => !manifestTools.has(name)).sort();
    expect(missing.map((name) => `${name} (${where(scan.tools.get(name))})`)).toEqual([]);
    // Read through a list in server/routes/gateway.ts (`for (const tool of toolsToTry)`)
    expect(scan.tools.has('session_status')).toBe(true);
  });

  it('listens only for events the manifest lists, or that are not the gateway\'s', () => {
    const unknown = [...scan.events.keys()].filter((name) => !manifestEvents.has(name) && !(name in NOT_GATEWAY_EVENTS)).sort();
    expect(unknown.map((name) => `${name} (${where(scan.events.get(name))})`)).toEqual([]);
    // The allow-list holds no name Nerve stopped using, and no gateway event
    for (const name of Object.keys(NOT_GATEWAY_EVENTS)) {
      expect(scan.events.has(name), name).toBe(true);
      expect(manifestEvents.has(name), name).toBe(false);
    }
    for (const name of ['chat', 'agent', 'session.message', 'sessions.changed', 'exec.approval.requested', 'question.requested', 'connect.challenge']) {
      expect(scan.events.has(name), name).toBe(true);
    }
  });

  it('lists in the manifest no method, tool or event Nerve no longer uses', () => {
    // A manifest line nobody calls or names is noise that hides real drift; v1-out lines stay as the
    // record of a decision (a method a Nerve change checks for, say, before that change is in)
    const used = (name: string) => scan.methods.has(name) || scan.methodLiterals.has(name);
    const stale = [
      ...METHODS.filter((m) => m.owner !== 'v1-out' && !used(m.name)).map((m) => `method ${m.name}`),
      ...TOOLS.filter((t) => t.owner !== 'v1-out' && !scan.tools.has(t.name)).map((t) => `tool ${t.name}`),
      ...EVENTS.filter((e) => e.owner !== 'v1-out' && !scan.events.has(e.name) && !['tick', 'shutdown'].includes(e.name)).map((e) => `event ${e.name}`),
    ];
    expect(stale).toEqual([]);
  });
});

describe('planted drift in Nerve\'s code', () => {
  const plant = (files: Record<string, string>): ScanResult => scanNerve(
    Object.entries(files).map(([file, text]): Source => ({ file, text })),
    { publishedMethods: published },
  );
  // Nerve's two senders, as they build their frames
  const senders = {
    'src/hooks/useWebSocket.ts': 'export function useWebSocket() { const rpc = useCallback((method: string, params) => new Promise((resolve) => { ws.send(JSON.stringify({ type: \'req\', id, method, params })); }), []); return { rpc }; }',
    'server/lib/gateway-rpc.ts': 'export async function gatewayRpcCall(method: string, params: unknown) { wsSend(JSON.stringify({ type: \'req\', id: reqId, method, params })); }',
    'server/lib/gateway-client.ts': 'export async function invokeGatewayTool(tool: string, args: unknown) { return fetch(`${GATEWAY_URL}/tools/invoke`, { body: JSON.stringify({ tool, args }) }); }',
  };

  it('a method in a lower-case constant, an object of constants, a ternary, or a generic call', () => {
    const scan = plant({
      ...senders,
      'src/a.ts': 'const method = \'node.list\'; export async function a(rpc: RpcFn) { await rpc(method, {}); }\ntype RpcFn = (method: string, params: object) => Promise<unknown>;',
      'src/b.ts': 'const M = { list: \'wizard.start\' } as const; export function b() { const { rpc } = useGateway(); return rpc(M.list, {}); }',
      'src/c.ts': 'export function c(flag: boolean) { const { rpc } = useGateway(); return rpc(flag ? \'logs.tail\' : \'system.info\', {}); }',
      'server/d.ts': 'export async function d() { return gatewayRpcCall<Foo>(\'models.authStatus\', {}); }',
    });
    expect([...scan.methods.keys()].sort()).toEqual(['logs.tail', 'models.authStatus', 'node.list', 'system.info', 'wizard.start']);
  });

  it('a new helper that passes its parameter on, and the calls of that helper elsewhere', () => {
    const scan = plant({
      ...senders,
      'server/lib/skills.ts': 'export async function askGateway(name: string, params = {}) { return gatewayRpcCall(name, params); }\nexport const loadSkills = (what: string) => askGateway(what);',
      'server/routes/skills.ts': 'import { loadSkills } from \'../lib/skills.js\'; export const route = () => loadSkills(\'skills.status\');',
    });
    expect(scan.methodHelpers.get('askGateway')).toBe(0);
    expect(scan.methodHelpers.get('loadSkills')).toBe(0);
    expect([...scan.methods.keys()]).toEqual(['skills.status']);
  });

  it('an alias of the client\'s rpc, through a ref, under another name', () => {
    const scan = plant({
      ...senders,
      'src/e.ts': 'export function E() { const { rpc: ask } = useGateway(); const rpcRef = useRef(ask); const send = rpcRef.current; useEffect(() => { void send(\'voicewake.get\', {}); }); }',
    });
    expect([...scan.methods.keys()]).toEqual(['voicewake.get']);
  });

  it('a method that is built at run time, or read from data, cannot pass unexplained', () => {
    const scan = plant({
      ...senders,
      'src/f.ts': 'export function f(verb: string) { const { rpc } = useGateway(); return rpc(`sessions.${verb}`, {}); }',
      'src/g.ts': 'export function g(items: Array<{ method: string }>) { const { rpc } = useGateway(); return items.map((item) => rpc(item.method, {})); }',
    });
    expect(scan.unresolvedMethods.map((site) => `${site.file} ${site.arg}`)).toEqual(['src/f.ts `sessions.${verb}`', 'src/g.ts item.method']);
    expect(unexplained(scan.unresolvedMethods)).toHaveLength(2);
  });

  it('a method named only as data, passed to a helper the scan cannot see', () => {
    const scan = plant({ 'src/h.ts': 'export const PANELS = [{ title: \'Doctor\', call: \'doctor.memory.status\' }]; export function h(x: Transport) { return x.send(PANELS[0].call); }' });
    expect(scan.methods.size).toBe(0);
    expect([...scan.methodLiterals.keys()]).toEqual(['doctor.memory.status']);
  });

  it('a tool read from a list, server side, and an event listened for, client side', () => {
    const scan = plant({
      ...senders,
      'server/routes/x.ts': 'const toolsToTry = [\'session_status\', \'cron_status\']; export async function x() { for (const tool of toolsToTry) await invokeGatewayTool(tool, {}); }',
      'src/y.ts': 'export function y(msg: { event: string }) { if (msg.event === \'node.pair.requested\') return 1; switch (msg.event) { case \'device.pair.requested\': return 2; } return [\'presence\', \'heartbeat\'].includes(msg.event) ? 3 : 0; }',
    });
    expect([...scan.tools.keys()].sort()).toEqual(['cron_status', 'session_status']);
    expect([...scan.events.keys()].sort()).toEqual(['device.pair.requested', 'heartbeat', 'node.pair.requested', 'presence']);
  });

  it('a check of the advertised list names a method too, and a predicate over a method name is no RPC', () => {
    const scan = plant({
      ...senders,
      'src/features/settings/x.tsx': 'export function X() { const restartAbsent = useGatewayLacks("gateway.restart.request"); return restartAbsent; }',
      'server/lib/support.ts': 'interface Probe { known: (method: string) => boolean } let probe: Probe | null = null; export function knownToLack(method: string) { return probe ? probe.known(method) : false; }\nexport const x = knownToLack("tools.invoke");',
    });
    expect(scan.methods.size).toBe(0);
    expect(scan.methodHelpers.has('knownToLack')).toBe(false);
    expect(scan.unresolvedMethods).toEqual([]);
    expect([...scan.methodLiterals.keys()].sort()).toEqual(['gateway.restart.request', 'tools.invoke']);
  });

  it('a call of a non-gateway function that happens to be named `call` is not taken for one', () => {
    const scan = plant({ ...senders, 'src/features/calls/api.ts': 'async function call<T>(method: \'GET\' | \'POST\', path: string): Promise<T> { return fetch(path, { method }) as never; }\nexport const list = () => call(\'GET\', \'\');' });
    expect(scan.methods.size).toBe(0);
    expect(scan.unresolvedMethods).toEqual([]);
  });
});

// ─── The OpenClaw side ────────────────────────────────────────────────────────

describe('the published protocol', () => {
  it('is the release the vendored files came from, and they agree with each other', () => {
    expect(vendored.names.version).toBe('2026.12.2');
    for (const [name, entry] of Object.entries(vendored.subset.methods)) expect(vendored.names.methods[name], name).toBe(entry.scope ?? null);
  });

  it.runIf(Boolean(process.env.HERMES_SIDECAR_PROTOCOL_SCHEMA))('has not changed what the sidecar relies on (HERMES_SIDECAR_PROTOCOL_SCHEMA)', async () => {
    const { readFileSync } = await import('node:fs');
    const release = JSON.parse(readFileSync(process.env.HERMES_SIDECAR_PROTOCOL_SCHEMA!, 'utf8')) as ProtocolSchema;
    const diff = diffProtocol(vendored, release);
    expect(diffMatters(diff) ? describeDiff(diff) : []).toEqual([]);
  });
});

describe('planted drift in a protocol release', () => {
  let dir = '';
  let frames: LoggedFrame[] = [];

  beforeAll(async () => {
    // One real session's frames: a connect, a streamed run, a history read
    dir = await makeTempDir('hs09-drift');
    const log = path.join(dir, 'frames.jsonl');
    const h = await startHarness({ env: { HERMES_SIDECAR_FRAME_LOG: log } });
    try {
      const c = await h.client();
      h.fake.store.scripts.push([{ tool: 'terminal', preview: 'ls', result: 'a b' }, { delta: 'done' }, { complete: 'done' }]);
      await c.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'drift', idempotencyKey: 'drift-1' });
      await c.waitForRunEnd('drift-1');
      await c.request('chat.history', { sessionKey: 'agent:hermes:main', limit: 10 });
    } finally {
      await h.close();
    }
    frames = readFrameLog(log);
  });

  afterAll(async () => {
    if (dir) await removeDir(dir);
  });

  /** How many frames of the session a schema refuses, by frame kind. */
  function refusals(schema: ProtocolSchema): string[] {
    const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
    ajv.addSchema(schema, 'release');
    const check = (definition: string, value: unknown) => ajv.getSchema(`release#/definitions/${definition}`)!(value);
    const out: string[] = [];
    const methods = new Map<string, string>();
    for (const { dir: way, conn, frame } of frames) {
      if (way === 'in' && frame.type === 'req') {
        methods.set(`${conn}:${String(frame.id)}`, String(frame.method));
        if (frame.method === 'chat.send' && !check('ChatSendParams', frame.params)) out.push('params:chat.send');
      }
      if (way === 'out' && frame.type === 'res' && frame.ok === true && methods.get(`${conn}:${String(frame.id)}`) === 'connect' && !check('HelloOk', frame.payload)) out.push('result:connect');
      if (way === 'out' && frame.type === 'event' && frame.event === 'chat' && !check('ChatEvent', frame.payload)) out.push('event:chat');
    }
    return [...new Set(out)].sort();
  }

  /** What is vendored, as one release: the subset, every card's definitions, every method name. */
  const whole = (): ProtocolSchema => {
    const copy = structuredClone(vendored.subset) as ProtocolSchema;
    copy.definitions = { ...Object.fromEntries(vendored.cards.flatMap((file) => Object.entries(structuredClone(file.definitions ?? {})))), ...copy.definitions };
    copy.methods = Object.fromEntries(Object.entries(vendored.names.methods).map(([name, scope]) => [name, scope === null ? {} : { scope }]));
    return copy;
  };
  const release = (change: (schema: ProtocolSchema) => void): ProtocolSchema => {
    const copy = whole();
    change(copy);
    return copy;
  };

  it('passes the session\'s frames as they are', () => {
    expect(frames.length).toBeGreaterThan(10);
    expect(refusals(whole())).toEqual([]);
    expect(diffMatters(diffProtocol(vendored, whole()))).toBe(false);
  });

  it('a field Nerve sends that becomes required, a hello-ok field added as required, a chat state renamed', () => {
    const planted = release((s) => {
      const send = s.definitions.ChatSendParams as { required: string[] };
      send.required = [...send.required, 'expectedSessionId'];
      const hello = s.definitions.HelloOk as { required: string[]; properties: Record<string, unknown> };
      hello.properties.region = { type: 'string' };
      hello.required = [...hello.required, 'region'];
      const chat = JSON.stringify(s.definitions.ChatEvent).replaceAll('"final"', '"done"');
      s.definitions.ChatEvent = JSON.parse(chat) as unknown;
    });
    expect(refusals(planted)).toEqual(['event:chat', 'params:chat.send', 'result:connect']);
    const diff = diffProtocol(vendored, planted);
    expect(diff.changedDefinitions).toEqual(expect.arrayContaining(['ChatEvent', 'ChatSendParams', 'HelloOk']));
    expect(diffMatters(diff)).toBe(true);
  });

  it('a method the manifest implements dropped, and another\'s scope raised', () => {
    const planted = release((s) => {
      delete s.methods['chat.message.get'];
      s.methods['chat.history'] = { scope: 'operator.admin' };
      s.methods['nodes.brand.new'] = { scope: 'operator.read' };
    });
    const diff = diffProtocol(vendored, planted);
    expect(diff.manifestMissing).toEqual(['chat.message.get']);
    expect(diff.scopeChanges).toEqual([{ method: 'chat.history', from: 'operator.read', to: 'operator.admin' }]);
    expect(diff.addedMethods).toEqual(['nodes.brand.new']);
    expect(diff.removedMethods).toEqual(['chat.message.get']);
    expect(describeDiff(diff)).toEqual(expect.arrayContaining(['method gone: chat.message.get (the manifest lists it)', 'scope changed: chat.history operator.read -> operator.admin']));
    expect(diffMatters(diff)).toBe(true);
  });

  it('a definition of another card\'s payloads changed', () => {
    const card = vendored.cards.find((file) => 'CronJob' in (file.definitions ?? {}));
    expect(card).toBeDefined();
    const planted = release((s) => {
      s.definitions.CronJob = { type: 'object', required: ['id', 'region'], properties: { id: { type: 'string' }, region: { type: 'string' } } };
    });
    expect(diffProtocol(vendored, planted).changedDefinitions).toEqual(['CronJob']);
  });
});
