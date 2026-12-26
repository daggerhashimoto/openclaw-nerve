/**
 * Conformance drift guard. Drift on either side fails here, not as a broken chat:
 *
 * - **Nerve calls something new.** drift-scan.ts reads Nerve's browser and server code: every
 *   gateway method, `/tools/invoke` tool and event it uses must be in the manifest (or, for an event
 *   name that is not a gateway event, in the list below, with the reason). A call the scan cannot
 *   read fails too, until this file says why it is fine. The planted examples show what the scan
 *   catches that a name-and-literal search would not.
 * - **OpenClaw publishes a new protocol.** protocol-diff.ts compares a release with what is
 *   vendored; with `HERMES_SIDECAR_PROTOCOL_SCHEMA` set (protocol-release.ts --test), the test
 *   below fails on every change the sidecar relies on. A planted change shows the frames of a real
 *   session failing against it.
 * - **Hermes ships a new version.** That guard is the startup check: probes.test.ts.
 *
 * docs/conformance.md says what to do when each one fires.
 */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENTS, METHODS, TOOLS } from '../../src/manifest.js';
import { makeTempDir, removeDir, startHarness } from '../helpers/harness.js';
import { readFrameLog, type LoggedFrame } from '../helpers/schema.js';
import { readNerveSources, scanNerve, type ScanResult, type Source } from './drift-scan.js';
import { describeDiff, diffMatters, diffProtocol, localRelease, readVendored, releaseProblems, SUBSET_FILE, vendoredReleases, type ProtocolSchema } from './protocol-diff.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const vendored = readVendored();
const workboard = JSON.parse(readFileSync(new URL('../fixtures/workboard-contract.json', import.meta.url), 'utf8')) as { methods: Record<string, { scope: string }> };
const published = new Set([...Object.keys(vendored.names.methods), ...Object.keys(workboard.methods)]);

/**
 * Names Nerve compares with an `event` that are not gateway events. A new one fails the test until
 * it is either a manifest event or listed here with where it comes from.
 */
const NOT_GATEWAY_EVENTS: Record<string, string> = {
  'memory.changed': 'Nerve\'s own server-sent events (server/routes/events.ts), not the gateway',
  'file.changed': 'Nerve\'s own server-sent events (server/routes/events.ts), not the gateway',
  'scratchpad.changed': 'Nerve\'s own server-sent events (server/routes/scratchpad.ts), not the gateway',
  ping: 'Nerve\'s own server-sent events keepalive',
  connected: 'Nerve\'s own server-sent events, and the calls stream (src/features/calls/useIncomingCalls.ts)',
  'call.incoming': 'Nerve\'s call operator stream (src/features/calls/useIncomingCalls.ts), not the gateway',
  'call.updated': 'Nerve\'s call operator stream (src/features/calls/useIncomingCalls.ts), not the gateway',
  rename: 'a file watcher event (node:fs watch), not the gateway',
};

/** Whether an event name is one of the declared exceptions (own keys only: `constructor` is not one). */
const notGatewayEvent = (name: string) => Object.hasOwn(NOT_GATEWAY_EVENTS, name);

/**
 * Call sites whose method or tool the scan cannot read, each with why it is fine. Empty today. An
 * entry names one site exactly (file, callee and argument as written) and must match exactly one:
 * a second call like it is a new site, to be reviewed on its own.
 */
interface Exemption { file: string; via: string; arg: string; why: string }
const UNRESOLVED_OK: Exemption[] = [];

/** The sites no exemption explains, and the exemptions that do not match exactly one site. */
function checkExemptions(sites: ScanResult['unresolvedMethods'], exemptions: readonly Exemption[]): { unexplained: string[]; badExemptions: string[] } {
  const matches = (ok: Exemption, site: ScanResult['unresolvedMethods'][number]) => ok.file === site.file && ok.via === site.via && ok.arg === site.arg;
  return {
    unexplained: sites.filter((site) => !exemptions.some((ok) => matches(ok, site))).map((site) => `${site.file}:${site.line} ${site.via}(${site.arg})`),
    badExemptions: exemptions.map((ok) => ({ ok, count: sites.filter((site) => matches(ok, site)).length })).filter(({ count }) => count !== 1).map(({ ok, count }) => `${ok.file} ${ok.via}(${ok.arg}) matches ${count} sites`),
  };
}

const manifestMethods = new Set(METHODS.map((m) => m.name));
const manifestTools = new Set(TOOLS.map((t) => t.name));
const manifestEvents = new Set(EVENTS.map((e) => e.name));
const where = (sites: Array<{ file: string; line: number }> = []) => sites.slice(0, 3).map((s) => `${s.file}:${s.line}`).join(', ');
const unexplained = (sites: ScanResult['unresolvedMethods']) => checkExemptions(sites, UNRESOLVED_OK.filter((ok) => sites.some((site) => site.file === ok.file))).unexplained;

describe('what Nerve\'s code asks of the gateway', () => {
  let scan: ScanResult;
  beforeAll(() => {
    scan = scanNerve(readNerveSources(REPO), { publishedMethods: published });
  }, 90_000);

  it('finds the functions that send a request, rather than relying on a list of names', () => {
    // useWebSocket's rpc builds the frame in the browser, gatewayRpcCall on the server
    expect(scan.methodHelpers.get('rpc')).toEqual([0]);
    expect(scan.methodHelpers.get('gatewayRpcCall')).toEqual([0]);
    expect(scan.toolHelpers.get('invokeGatewayTool')).toEqual([0]);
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

  it('has no call whose method or tool cannot be read, and no exemption that does not match exactly one call', () => {
    const all = [...scan.unresolvedMethods, ...scan.unresolvedTools];
    expect(checkExemptions(all, UNRESOLVED_OK)).toEqual({ unexplained: [], badExemptions: [] });
  });

  it('holds an exemption to the one call it was written for', () => {
    const site = (line: number, arg: string) => ({ file: 'src/x.ts', line, via: 'rpc', arg });
    const ok: Exemption = { file: 'src/x.ts', via: 'rpc', arg: 'entry.method', why: 'reviewed' };
    expect(checkExemptions([site(10, 'entry.method')], [ok])).toEqual({ unexplained: [], badExemptions: [] });
    // A second unreadable call in the same file, through the same callee, is not covered
    expect(checkExemptions([site(10, 'entry.method'), site(20, 'other.method')], [ok]).unexplained).toEqual(['src/x.ts:20 rpc(other.method)']);
    // Nor is a copy of the reviewed call: the exemption now matches two sites
    expect(checkExemptions([site(10, 'entry.method'), site(30, 'entry.method')], [ok]).badExemptions).toEqual(['src/x.ts rpc(entry.method) matches 2 sites']);
  });

  it('invokes only tools the manifest lists', () => {
    const missing = [...scan.tools.keys()].filter((name) => !manifestTools.has(name)).sort();
    expect(missing.map((name) => `${name} (${where(scan.tools.get(name))})`)).toEqual([]);
    // Read through a list in server/routes/gateway.ts (`for (const tool of toolsToTry)`)
    expect(scan.tools.has('session_status')).toBe(true);
  });

  it('listens only for events the manifest lists, or that are not the gateway\'s', () => {
    const unknown = [...scan.events.keys()].filter((name) => !manifestEvents.has(name) && !notGatewayEvent(name)).sort();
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
  /** The published methods the plants name: their own list, so a new release cannot change what they expect. */
  const PLANT_PUBLISHED = new Set(['doctor.memory.status', 'gateway.restart.request', 'tools.invoke', 'health', 'status', 'skills.status']);
  const plant = (files: Record<string, string>): ScanResult => scanNerve(
    Object.entries(files).map(([file, text]): Source => ({ file, text })),
    { publishedMethods: PLANT_PUBLISHED },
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
    expect(scan.methodHelpers.get('askGateway')).toEqual([0]);
    expect(scan.methodHelpers.get('loadSkills')).toEqual([0]);
    expect([...scan.methods.keys()]).toEqual(['skills.status']);
  });

  it('a chain of wrappers of any depth, each found from the one inside it', () => {
    const chain = Array.from({ length: 14 }, (_, i) => `function w${i + 1}(m: string) { return ${i === 0 ? 'gatewayRpcCall' : `w${i}`}(m, {}); }`).join('\n');
    const scan = plant({ ...senders, 'server/lib/chain.ts': `${chain}\nexport const x = w14('logs.tail');` });
    expect(scan.methodHelpers.get('w14')).toEqual([0]);
    expect([...scan.methods.keys()]).toEqual(['logs.tail']);
    expect(scan.unresolvedMethods).toEqual([]);
  });

  it('every argument a wrapper forwards, not only the first', () => {
    const scan = plant({
      ...senders,
      'server/lib/both.ts': 'async function both(a: string, b: string) { await invokeGatewayTool(a, {}); await invokeGatewayTool(b, {}); }\nexport const x = both(\'session_status\', \'cron_status\');',
    });
    expect(scan.toolHelpers.get('both')).toEqual([0, 1]);
    expect([...scan.tools.keys()].sort()).toEqual(['cron_status', 'session_status']);
  });

  it('a name read through its own binding: imported, shadowed, or destructured', () => {
    const scan = plant({
      ...senders,
      'src/lib/names.ts': 'export const ROUTE = \'node.list\'; export const route = \'chat.history\';',
      // Imported under another name: the exporting module's constant
      'src/a.ts': 'import { ROUTE as R } from \'@/lib/names\'; export function a() { const { rpc } = useGateway(); return rpc(R, {}); }',
      // Same name as an unrelated constant elsewhere, but destructured here: cannot be read
      'src/b.ts': 'export function b(options: { route: string }) { const { route } = options; const { rpc } = useGateway(); return rpc(route, {}); }',
      // A local constant that shadows the imported one
      'src/c.ts': 'import { route } from \'./lib/names.js\'; export function c() { const route2 = route; { const route = \'logs.tail\'; const { rpc } = useGateway(); return rpc(route, { route2 }); } }',
      // A `let` cannot be read either
      'src/d.ts': 'let method = \'wizard.start\'; export function d() { method = \'x\'; const { rpc } = useGateway(); return rpc(method, {}); }',
    });
    expect([...scan.methods.keys()].sort()).toEqual(['logs.tail', 'node.list']);
    expect(scan.unresolvedMethods.map((site) => `${site.file} ${site.arg}`).sort()).toEqual(['src/b.ts route', 'src/d.ts method']);
  });

  it('a published method without a dot, named in a check of the advertised list', () => {
    const scan = plant({
      'src/x.tsx': 'export function X() { return useGatewayLacks(\'health\'); }',
      'server/y.ts': 'export function y(advertisedMethods: Set<string>) { return advertisedMethods.has(\'status\') || gatewayKnownToLack(\'skills.status\'); }',
      // The same words elsewhere are no check
      'src/z.ts': 'export const label = \'health\'; export const s = new Set([\'status\']).has(\'status\');',
    });
    expect([...scan.methodLiterals.keys()].sort()).toEqual(['health', 'skills.status', 'status']);
    expect(scan.methodLiterals.get('health')!.map((site) => site.file)).toEqual(['src/x.tsx']);
    expect(scan.methodLiterals.get('status')!.map((site) => site.file)).toEqual(['server/y.ts']);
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

  it('a property some code assigns to is not read from its initializer', () => {
    const scan = plant({
      ...senders,
      'src/a.ts': 'let cfg = { name: "chat.history" }; cfg.name = "new.method"; export function a() { const { rpc } = useGateway(); return rpc(cfg.name, {}); }',
      'src/b.ts': 'const cfg = { name: "chat.history" }; export function reset() { cfg.name = "other.method"; } export function b() { const { rpc } = useGateway(); return rpc(cfg.name, {}); }',
      // Never written, in a const: read
      'src/c.ts': 'const CFG = { nested: { name: "logs.tail" } }; export function c() { const { rpc } = useGateway(); return rpc(CFG.nested.name, {}); }',
    });
    expect([...scan.methods.keys()]).toEqual(['logs.tail']);
    expect(scan.unresolvedMethods.map((site) => `${site.file} ${site.arg}`).sort()).toEqual(['src/a.ts cfg.name', 'src/b.ts cfg.name']);
  });

  it('a helper called under another name, through a renamed import', () => {
    const scan = plant({
      ...senders,
      'server/lib/send.ts': 'export function send(m: string) { return gatewayRpcCall(m, {}); }',
      'server/routes/r.ts': 'import { send as dispatch } from "../lib/send.js"; export const r = () => dispatch("new.method");',
    });
    expect(scan.methodHelpers.get('send')).toEqual([0]);
    expect([...scan.methods.keys()]).toEqual(['new.method']);
  });

  it('a renamed import of one helper is not taken for another helper of that name', () => {
    const scan = plant({
      ...senders,
      'server/lib/send.ts': 'export function send(m: string) { return gatewayRpcCall(m, {}); }',
      'server/lib/dispatch.ts': 'export function dispatch(ignored: number, m: string) { return gatewayRpcCall(m, {}); }',
      'server/routes/a.ts': 'import { send as dispatch } from "../lib/send.js"; export const a = () => dispatch("new.method");',
      'server/routes/b.ts': 'import { dispatch } from "../lib/dispatch.js"; export const b = () => dispatch(1, "logs.tail");',
    });
    expect([...scan.methods.keys()].sort()).toEqual(['logs.tail', 'new.method']);
    expect(scan.unresolvedMethods).toEqual([]);
  });

  it('a function the scan does not find to be a sender is still one when its name says rpc', () => {
    const scan = plant({ 'src/s.ts': 'function rpcSend(method: string, params: object) { const frame: Record<string, unknown> = { method, params }; frame.type = "req"; ws.send(JSON.stringify(frame)); }\nexport const s = () => rpcSend("new.method", {});' });
    expect([...scan.methods.keys()]).toEqual(['new.method']);
  });

  it('a helper that is a method of an object, called as one; a method that only shares its name is not', () => {
    const scan = plant({
      ...senders,
      'server/lib/client.ts': 'export const client = { send(m: string) { return gatewayRpcCall(m, {}); } };\nexport const c = () => client.send("new.method");',
      'server/lib/socket.ts': 'export const s = (ws: WebSocket) => ws.send("not a method");',
    });
    expect([...scan.methods.keys()]).toEqual(['new.method']);
    expect(scan.unresolvedMethods).toEqual([]);
  });

  it('an argument left out is the parameter\'s default', () => {
    const scan = plant({
      ...senders,
      'server/lib/wrap.ts': 'export function wrap(m = "new.method") { return gatewayRpcCall(m, {}); }\nexport function wrap2(m = pick()) { return gatewayRpcCall(m, {}); }\nexport function wrap3(m?: string) { return gatewayRpcCall(m, {}); }',
      'server/routes/w.ts': 'import { wrap, wrap2, wrap3 } from "../lib/wrap.js"; export const w = () => [wrap(), wrap("chat.history"), wrap2(), wrap3()];',
    });
    expect([...scan.methods.keys()].sort()).toEqual(['chat.history', 'new.method']);
    expect(scan.unresolvedMethods.map((site) => `${site.file} ${site.arg}`)).toEqual(['server/routes/w.ts pick()']);
  });

  it('a local that shadows a forwarded parameter is read as itself', () => {
    const scan = plant({
      ...senders,
      'server/lib/wrap.ts': 'function wrap(method: string) { gatewayRpcCall(method, {}); { const method = "new.method"; gatewayRpcCall(method, {}); } }\nexport const x = wrap("chat.history");',
    });
    expect([...scan.methods.keys()].sort()).toEqual(['chat.history', 'new.method']);
    expect(scan.unresolvedMethods).toEqual([]);
  });

  it('the readable branch of a check of the advertised list whose other branch is not', () => {
    const scan = plant({ 'server/y.ts': 'export function y(advertisedMethods: Set<string>, flag: boolean) { return advertisedMethods.has(flag ? "health" : fallback()); }' });
    expect([...scan.methodLiterals.keys()]).toEqual(['health']);
  });

  it('a computed argument to a callee known by its name only is reported, a timeout is not', () => {
    const scan = plant({ 'src/t.ts': 'export function t(transport: Transport, x: string) { transport.rpcCall(methodFor(x), {}); transport.rpcCall("a" + x, {}); transport.rpcCall(5000); transport.rpcCall({ retry: true }); }' });
    expect(scan.unresolvedMethods.map((site) => site.arg)).toEqual(['methodFor(x)', '"a" + x']);
  });

  it('lists spread into lists many times over, read without building every copy', () => {
    // 1,024 names, spread 512 times (524,288 before duplicates are dropped), spread once more
    const L1 = `const L1 = [${Array.from({ length: 512 }, () => "'session_status', 'cron_status'").join(', ')}];`;
    const L2 = `const L2 = [${Array.from({ length: 512 }, () => '...L1').join(', ')}];`;
    const scan = plant({ ...senders, 'server/x.ts': `${L1}\n${L2}\nconst L3 = [...L2];\nexport async function x() { for (const tool of L3) await invokeGatewayTool(tool, {}); }` });
    expect([...scan.tools.keys()].sort()).toEqual(['cron_status', 'session_status']);
  });

  it('an event name only the prototype has is no declared exception', () => {
    expect(notGatewayEvent('constructor')).toBe(false);
    expect(notGatewayEvent('toString')).toBe(false);
    expect(notGatewayEvent('ping')).toBe(true);
  });

  it('a call of a non-gateway function that happens to be named `call` is not taken for one', () => {
    const scan = plant({ ...senders, 'src/features/calls/api.ts': 'async function call<T>(method: \'GET\' | \'POST\', path: string): Promise<T> { return fetch(path, { method }) as never; }\nexport const list = () => call(\'GET\', \'\');' });
    expect(scan.methods.size).toBe(0);
    expect(scan.unresolvedMethods).toEqual([]);
  });
});

// ─── The OpenClaw side ────────────────────────────────────────────────────────

describe('the published protocol', () => {
  it('is one release in every vendored file, and they agree with each other', () => {
    // Regenerating them all from a new release passes; a file left behind is named
    const releases = vendoredReleases(vendored);
    const first = releases[0].release;
    expect(first).not.toBeNull();
    expect(releases.filter((entry) => entry.release !== first)).toEqual([]);
    for (const [name, entry] of Object.entries(vendored.subset.methods)) expect(vendored.names.methods[name], name).toBe(entry.scope ?? null);
  });

  it('names a vendored file left on another release', () => {
    const behind = structuredClone(vendored);
    behind.groups[3].schema['x-provenance'] = String(behind.groups[3].schema['x-provenance']).replace(/gateway-protocol \S+?([,\s])/, 'gateway-protocol 2026.11.0$1');
    const releases = vendoredReleases(behind);
    expect(releases.filter((entry) => entry.release !== releases[0].release)).toEqual([{ file: behind.groups[3].file, release: '2026.11.0' }]);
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
    dir = await makeTempDir('drift');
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

  /** What is vendored, as one release: the subset, every group's definitions, every method name. */
  const whole = (): ProtocolSchema => {
    const copy = structuredClone(vendored.subset) as ProtocolSchema;
    copy.definitions = { ...Object.fromEntries(vendored.groups.flatMap(({ schema }) => Object.entries(structuredClone(schema.definitions ?? {})))), ...copy.definitions };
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

  it('a definition of another group\'s payloads changed', () => {
    const group = vendored.groups.find(({ schema }) => 'CronJob' in (schema.definitions ?? {}));
    expect(group).toBeDefined();
    const planted = release((s) => {
      s.definitions.CronJob = { type: 'object', required: ['id', 'region'], properties: { id: { type: 'string' }, region: { type: 'string' } } };
    });
    expect(diffProtocol(vendored, planted).changedDefinitions).toEqual(['CronJob']);
  });

  it('one vendored copy of a shared definition that differs, though another matches the release', () => {
    // HelloOk is vendored in the core subset and in group files: the subset's copy is the one frames are checked with
    const files = [SUBSET_FILE, ...vendored.groups.filter(({ schema }) => 'HelloOk' in (schema.definitions ?? {})).map(({ file }) => file)];
    expect(files.length).toBeGreaterThan(1);
    const stale = structuredClone(vendored);
    (stale.subset.definitions.HelloOk as { required: string[] }).required.push('region');
    const diff = diffProtocol(stale, whole());
    expect(diff.changedDefinitions).toEqual(['HelloOk']);
    expect(diff.changedCopies).toEqual([`${SUBSET_FILE}: HelloOk`]);
    expect(describeDiff(diff)).toContain(`definition changed: HelloOk (in ${SUBSET_FILE})`);
  });

  it('the frame union with a branch taken out, the named definitions all unchanged', () => {
    const planted = release((s) => {
      s.oneOf = (s.oneOf as Array<{ $ref?: string }>).filter((branch) => branch.$ref !== '#/definitions/EventFrame');
    });
    expect((planted.oneOf as unknown[]).length).toBe((vendored.subset.oneOf as unknown[]).length - 1);
    const diff = diffProtocol(vendored, planted);
    expect(diff.changedDefinitions).toEqual([]);
    expect(diff.rootChanged).toBe(true);
    expect(diffMatters(diff)).toBe(true);
    expect(describeDiff(diff)[0]).toMatch(/^frame union changed/);
  });

  it('a file that is not a release\'s schema is refused before it is compared or written', () => {
    expect(releaseProblems(whole())).toEqual([]);
    expect(releaseProblems({})).toEqual(['no `methods` map', 'no `definitions` map', 'no root frame union (`oneOf`)']);
    expect(releaseProblems([])).toEqual(['not a JSON object']);
    expect(releaseProblems({ ...whole(), methods: { 'chat.send': 'operator.write' } })).toEqual(['a `methods` entry is not an object']);
    // A scope that is neither a string nor absent, on a method the manifest does not use
    expect(releaseProblems({ ...whole(), methods: { ...whole().methods, health: { scope: 42 } } })).toEqual(['a method `scope` is neither a string nor absent']);
    expect(releaseProblems({ ...whole(), methods: { ...whole().methods, health: { scope: null } } })).toEqual([]);
  });

  it('takes a local schema\'s release only from the protocol package\'s own package.json', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const place = (name: string, meta: unknown) => {
      const folder = path.join(dir, name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'protocol.schema.json'), '{}');
      if (meta !== undefined) writeFileSync(path.join(folder, 'package.json'), JSON.stringify(meta));
      return path.join(folder, 'protocol.schema.json');
    };
    expect(localRelease(place('package', { name: '@openclaw/gateway-protocol', version: '2026.12.9' }))).toBe('2026.12.9');
    expect(localRelease(place('workspace', { name: 'openclaw-nerve', version: '1.7.0' }))).toBe('unknown');
    expect(localRelease(place('bare', undefined))).toBe('unknown');
  });

  it('leaves the names file as it was when told to write it from a file that is not a release', async () => {
    const { spawnSync } = await import('node:child_process');
    const { readFileSync, writeFileSync } = await import('node:fs');
    const file = path.join(dir, 'empty.schema.json');
    writeFileSync(file, '{}');
    const namesFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/protocol/method-names.json');
    const before = readFileSync(namesFile, 'utf8');
    const run = spawnSync(process.execPath, ['--import', 'tsx', path.join(path.dirname(fileURLToPath(import.meta.url)), 'protocol-release.ts'), file, '--write-names'], { encoding: 'utf8', cwd: REPO });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('not a usable protocol.schema.json');
    expect(readFileSync(namesFile, 'utf8')).toBe(before);
  }, 30_000);
});
