/**
 * Helpers for the tools facade's tests: a `POST /tools/invoke` caller, and a stand-in for the
 * sessions group's lifecycle methods, which the tools call with `ctx.invoke`.
 *
 * The stand-in keeps the chat core's `sessions.list` and adds the extra session fields, in the same
 * shape (its `sessions.list` row, `runOutcome` and `sessions.patch` answer): the parent of a
 * session made with `sessions.create` (`parentSessionKey`, `spawnedBy`), how its latest run ended
 * (`status`, `endedAt`, `abortedLastRun`, `error`), and the model and effort chosen for it.
 * `sessions.create` maps the new key before anything is sent to it, as the real group does.
 */
import http from 'node:http';
import { defineGroup, type Group, type Handler, type SidecarContext } from '../../src/methods/context.js';
import { METHOD_GROUPS } from '../../src/methods/index.js';
import { group as coreSessions } from '../../src/methods/sessions.js';
import { invalidRequest, MethodError, ErrorCodes } from '../../src/protocol/frames.js';
import type { SendRecord } from '../../src/state/store.js';
import { TEST_TOKEN } from '../helpers/harness.js';

export const MAIN = 'agent:hermes:main';

export interface ToolAnswer {
  status: number;
  body: { ok: boolean; result?: { content: Array<{ type: string; text: string }>; details: Record<string, unknown> }; error?: { type: string; message: string } };
  text: string;
  headers: http.IncomingHttpHeaders;
}

/**
 * POST /tools/invoke with a JSON body (or raw text), with the sidecar token unless told otherwise.
 * `chunked` sends the body in two chunks without a declared length.
 */
export function invokeTool(port: number, body: unknown, options: { token?: string | null; raw?: string; method?: string; chunked?: boolean } = {}): Promise<ToolAnswer> {
  const token = options.token === undefined ? TEST_TOKEN : options.token;
  const payload = options.raw ?? JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: options.method ?? 'POST',
      path: '/tools/invoke',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: ToolAnswer['body'];
        try {
          parsed = JSON.parse(text) as ToolAnswer['body'];
        } catch {
          parsed = { ok: false };
        }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (options.method === 'GET') {
      req.end();
    } else if (options.chunked) {
      const half = Math.floor(payload.length / 2);
      req.write(payload.slice(0, half));
      req.end(payload.slice(half));
    } else {
      req.end(payload);
    }
  });
}

/** The details of a 200 answer; fails the test on anything else. */
export function detailsOf(answer: ToolAnswer): Record<string, unknown> {
  if (answer.status !== 200 || !answer.body.ok || !answer.body.result) {
    throw new Error(`tool call failed: ${answer.status} ${answer.text}`);
  }
  return answer.body.result.details;
}

/** The real groups, with these standing in for the groups of the same name. */
export function withGroups(...replacements: Group[]): readonly Group[] {
  const names = new Set(replacements.map((g) => g.name));
  return [...METHOD_GROUPS.filter((g) => !names.has(g.name)), ...replacements];
}

interface Prefs {
  parentSessionKey?: string;
  created?: boolean;
  model?: string;
  thinkingLevel?: string;
  failure?: { runId: string; error: string };
}

export interface SessionsStandIn {
  group: Group;
  prefs: Map<string, Prefs>;
  /** Calls the stand-in answered, by method. */
  calls: Array<{ method: string; params: Record<string, unknown> }>;
}

/** Session runOutcome: how a created session's latest run ended, from its newest send. */
function runOutcome(send: SendRecord | null, prefs: Prefs | undefined): Record<string, unknown> {
  if (!send) return {};
  const ended = send.endedAt !== null ? { endedAt: send.endedAt } : {};
  switch (send.status) {
    case 'completed':
      return { status: 'done', ...ended };
    case 'cancelled':
      return { status: 'killed', abortedLastRun: true, ...ended };
    case 'interrupted':
      return { status: 'interrupted', ...ended };
    case 'failed':
    case 'lost': {
      const error = prefs?.failure?.runId === send.key ? prefs.failure.error : undefined;
      return { status: 'failed', ...ended, ...(error ? { lastRunError: error, error } : {}) };
    }
    default:
      return {};
  }
}

function newestSend(ctx: SidecarContext, key: string): SendRecord | null {
  let newest: SendRecord | null = null;
  for (const send of ctx.state.allSends()) {
    if (send.sessionKey === key && (!newest || send.createdAt > newest.createdAt)) newest = send;
  }
  return newest;
}

/**
 * A `sessions` group standing in for the real group: the chat core's list with extra session fields,
 * and `sessions.create`, `sessions.send` and `sessions.patch` as far as the tools' tests need them.
 * `options.patch: false` leaves `sessions.patch` out (a sidecar without it).
 */
export function sessionsStandIn(options: { patch?: boolean; list?: Handler } = {}): SessionsStandIn {
  const prefs = new Map<string, Prefs>();
  const calls: SessionsStandIn['calls'] = [];
  const coreList = coreSessions.handlers['sessions.list'];

  const decorate = (ctx: SidecarContext, row: Record<string, unknown>): Record<string, unknown> => {
    const key = row.key as string;
    const p = prefs.get(key);
    const out: Record<string, unknown> = { ...row };
    if (p?.model) {
      const slash = p.model.indexOf('/');
      out.model = p.model.slice(slash + 1);
      out.modelProvider = p.model.slice(0, slash);
    }
    if (p?.thinkingLevel) out.thinkingLevel = p.thinkingLevel;
    if (p?.parentSessionKey) {
      out.parentSessionKey = p.parentSessionKey;
      out.spawnedBy = p.parentSessionKey;
    }
    if (p?.created) out.createdVia = p.parentSessionKey ? 'spawn' : 'operator';
    if (!ctx.runs.isBusy(key) && p?.created) Object.assign(out, runOutcome(newestSend(ctx, key), p));
    return out;
  };

  const list: Handler = options.list ?? (async (params, ctx, call) => {
    calls.push({ method: 'sessions.list', params: { ...params } });
    const { spawnedBy, ...rest } = params as Record<string, unknown>;
    const answer = await coreList(rest, ctx, call) as { ts: number; sessions: Array<Record<string, unknown>> };
    const sessions = answer.sessions.map((row) => decorate(ctx, row)).filter((row) => !spawnedBy || row.spawnedBy === spawnedBy);
    return { ts: answer.ts, count: sessions.length, sessions };
  });

  const create: Handler = async (params, ctx) => {
    calls.push({ method: 'sessions.create', params: { ...params } });
    const key = ctx.keys.check(params.key, 'key');
    const parent = typeof params.parentSessionKey === 'string' ? ctx.keys.check(params.parentSessionKey, 'parentSessionKey') : undefined;
    const session = await ctx.hermes.sessions.create({ title: typeof params.label === 'string' ? params.label : null });
    ctx.state.putSession({
      key,
      sessionId: session.id,
      lineageRootId: session._lineage_root_id ?? session.id,
      hermesSessionKey: null,
      createdBySidecar: true,
      lastBoundRowId: 0,
      updatedAt: Date.now(),
      goneSessionId: null,
    });
    prefs.set(key, { created: true, ...(parent ? { parentSessionKey: parent } : {}) });
    ctx.directory.invalidate();
    return { ok: true, key, sessionId: session.id };
  };

  const send: Handler = async (params, ctx, call) => {
    calls.push({ method: 'sessions.send', params: { ...params } });
    const key = ctx.keys.check(params.key, 'key');
    if (typeof params.message !== 'string' || !params.message.trim()) throw invalidRequest('message is required');
    const idempotencyKey = typeof params.idempotencyKey === 'string' ? params.idempotencyKey : `send-${Date.now()}`;
    const { ack, begin } = await ctx.runs.send({ sessionKey: key, text: params.message, idempotencyKey });
    if (begin) call.afterResponse(begin);
    return ack;
  };

  const patch: Handler = async (params, ctx, call) => {
    calls.push({ method: 'sessions.patch', params: { ...params } });
    const key = ctx.keys.check(params.key, 'key');
    if (params.model !== undefined && params.model !== null && (typeof params.model !== 'string' || !/^[^/]+\/.+/.test(params.model))) {
      throw invalidRequest('model must be a model reference, <provider>/<model>');
    }
    if (!ctx.keys.isMain(key) && !(await ctx.directory.resolve(key))?.sessionId) throw new MethodError(ErrorCodes.NOT_FOUND, `session not found: ${key}`);
    const p = { ...prefs.get(key) };
    if (params.model === null) delete p.model;
    else if (typeof params.model === 'string') p.model = params.model;
    prefs.set(key, p);
    const rows = (await list({}, ctx, call)) as { sessions: Array<Record<string, unknown>> };
    const entry = rows.sessions.find((row) => row.key === key);
    return { ok: true, key, ...(entry ? { entry } : {}) };
  };

  const group = defineGroup({
    name: 'sessions',
    handlers: {
      'sessions.list': list,
      'sessions.create': create,
      'sessions.send': send,
      ...(options.patch === false ? {} : { 'sessions.patch': patch }),
    },
    attach: (ctx) => ctx.runs.onEvent((run, event) => {
      if (event.event !== 'run.failed' || typeof event.error !== 'string') return;
      const p = prefs.get(run.sessionKey);
      if (p?.created) prefs.set(run.sessionKey, { ...p, failure: { runId: run.runId, error: ctx.scrub(event.error) } });
    }),
  });
  return { group, prefs, calls };
}

/** Resolve once `test()` holds, polling; reject after `timeoutMs`. */
export async function until<T>(read: () => Promise<T>, test: (value: T) => boolean, timeoutMs = 5_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (test(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 500)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
