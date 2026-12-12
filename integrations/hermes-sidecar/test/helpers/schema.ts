/**
 * Validate frames against the published protocol schema: the vendored subset of
 * @openclaw/gateway-protocol 2026.12.2 protocol.schema.json in test/fixtures (see its
 * `x-provenance`), or another full schema named by HERMES_SIDECAR_PROTOCOL_SCHEMA (to check a newer
 * release by hand).
 *
 * One documented exception: the published `AgentEvent` has `additionalProperties: false` and no
 * `sessionKey` or `agentId`, yet Nerve requires `sessionKey` on agent events
 * (src/features/chat/operations/streamEventHandler.ts classifyStreamEvent) and its own gateway
 * simulator sends both (src/test/sim/gatewaySim.ts). Agent events are therefore checked with those
 * two fields taken out, and every other failure counts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';

const SCHEMA_PATH = process.env.HERMES_SIDECAR_PROTOCOL_SCHEMA
  || path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/protocol-subset.schema.json');

export const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as {
  methods: Record<string, { scope?: string }>;
  definitions: Record<string, unknown>;
};

const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
ajv.addSchema(schema, 'protocol');

const cache = new Map<string, ValidateFunction>();
export function validator(definition: string | null): ValidateFunction {
  const key = definition ?? '';
  let fn = cache.get(key);
  if (!fn) {
    fn = ajv.getSchema(definition ? `protocol#/definitions/${definition}` : 'protocol');
    if (!fn) throw new Error(`no schema for ${definition}`);
    cache.set(key, fn);
  }
  return fn;
}

// ─── One group's payloads ───────────────────────────────────────────────────────

const GROUP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/protocol');
const groupAjv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
const groupsLoaded = new Set<string>();

/**
 * The validator of a definition in a group's own schema file (test/fixtures/protocol/<group>.schema.json,
 * written by scripts/extract-group-schemas.mjs from <group>.roots.json), or in the core subset for
 * `core`. With HERMES_SIDECAR_PROTOCOL_SCHEMA set, the full schema it names is used for every group.
 */
export function groupValidator(group: string, definition: string): ValidateFunction {
  if (process.env.HERMES_SIDECAR_PROTOCOL_SCHEMA || group === 'core') return validator(definition);
  if (!/^[a-z][a-z0-9-]*$/.test(group)) throw new Error(`no schema file for group ${group}`);
  const id = `group-${group}`;
  if (!groupsLoaded.has(group)) {
    const file = JSON.parse(readFileSync(path.join(GROUP_DIR, `${group}.schema.json`), 'utf8')) as Record<string, unknown>;
    delete file.$id;
    groupAjv.addSchema(file, id);
    groupsLoaded.add(group);
  }
  const fn = groupAjv.getSchema(`${id}#/definitions/${definition}`);
  if (!fn) throw new Error(`${definition} is not in ${group}.schema.json: add a pattern to ${group}.roots.json and regenerate it`);
  return fn;
}

/** Why a payload does not match a definition of a group's schema; empty when it does. */
export function validatePayload(group: string, definition: string, value: unknown): string[] {
  const fn = groupValidator(group, definition);
  if (fn(value)) return [];
  return (fn.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}${(e.params as { additionalProperty?: string }).additionalProperty ? ` (${(e.params as { additionalProperty: string }).additionalProperty})` : ''}`);
}

/** Throw a readable error unless a payload matches a definition of a group's schema. */
export function expectValidPayload(group: string, definition: string, value: unknown): void {
  const errors = validatePayload(group, definition, value);
  if (errors.length > 0) throw new Error(`${definition} (${group}): ${errors.slice(0, 6).join('; ')}`);
}

export interface LoggedFrame {
  dir: 'in' | 'out';
  conn: string;
  frame: Record<string, unknown>;
}

export interface Failure {
  check: string;
  errors: string;
  frame: unknown;
}

function describe(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? []).slice(0, 4).map((e) => `${e.instancePath || '/'} ${e.message}${(e.params as { additionalProperty?: string }).additionalProperty ? ` (${(e.params as { additionalProperty: string }).additionalProperty})` : ''}`).join('; ');
}

const PARAMS: Record<string, string> = {
  connect: 'ConnectParams',
  'chat.send': 'ChatSendParams',
  'chat.history': 'ChatHistoryParams',
  'chat.abort': 'ChatAbortParams',
  'chat.message.get': 'ChatMessageGetParams',
  'sessions.list': 'SessionsListParams',
  'agents.list': 'AgentsListParams',
};

const RESULTS: Record<string, string> = {
  connect: 'HelloOk',
  'agents.list': 'AgentsListResult',
  'chat.message.get': 'ChatMessageGetResult',
};

const EVENTS: Record<string, string> = {
  chat: 'ChatEvent',
  agent: 'AgentEvent',
  tick: 'TickEvent',
  shutdown: 'ShutdownEvent',
};

export interface ValidationReport {
  tally: Record<string, { ok: number; fail: number }>;
  failures: Failure[];
  /** Agent events that fail only for sessionKey/agentId: the documented exception. */
  agentSessionKeyOnly: number;
}

/**
 * Validate a frame log. Inbound params are checked for the methods the sidecar implements, but
 * outbound frames are what the sidecar is responsible for; `inbound: false` skips the others.
 */
export function validateFrames(frames: readonly LoggedFrame[], options: { inbound?: boolean } = {}): ValidationReport {
  const report: ValidationReport = { tally: {}, failures: [], agentSessionKeyOnly: 0 };
  const bump = (check: string, ok: boolean, errors: ErrorObject[] | null | undefined, frame: unknown) => {
    report.tally[check] ??= { ok: 0, fail: 0 };
    report.tally[check][ok ? 'ok' : 'fail'] += 1;
    if (!ok) report.failures.push({ check, errors: describe(errors), frame });
  };
  const methodOf = new Map<string, string>();
  for (const { dir, conn, frame } of frames) {
    // An inbound frame that did not parse is logged by its reason only; every outbound frame is validated, type or not
    if (dir === 'in' && ('rejected' in frame || 'unparsed' in frame)) continue;
    if (dir === 'in') {
      if (frame.type === 'req' && typeof frame.id === 'string') methodOf.set(`${conn}:${frame.id}`, String(frame.method));
      if (options.inbound === false) continue;
      const root = validator(null);
      bump('frame:in', root(frame), root.errors, frame);
      const def = PARAMS[String(frame.method)];
      if (def) {
        const fn = validator(def);
        bump(`params:${String(frame.method)}`, fn(frame.params ?? {}), fn.errors, frame);
      }
      continue;
    }
    const root = validator(null);
    bump('frame:out', root(frame), root.errors, frame);
    if (frame.type === 'res' && frame.ok === true) {
      const method = methodOf.get(`${conn}:${String(frame.id)}`);
      const def = method ? RESULTS[method] : undefined;
      if (def) {
        const fn = validator(def);
        bump(`result:${method}`, fn(frame.payload), fn.errors, frame);
      }
    }
    if (frame.type === 'event') {
      const def = EVENTS[String(frame.event)];
      if (!def) continue;
      const fn = validator(def);
      if (frame.event === 'agent') {
        // The exception covers fields Nerve needs: an agent event without a sessionKey is a failure
        const key = (frame.payload as { sessionKey?: unknown } | null)?.sessionKey;
        if (typeof key !== 'string' || key.length === 0) {
          bump('event:agent sessionKey', false, [{ instancePath: '/sessionKey', message: 'must be a non-empty string (Nerve requires it)', params: {} } as ErrorObject], frame);
          continue;
        }
        if (!fn(frame.payload)) {
          const rest: Record<string, unknown> = { ...(frame.payload as Record<string, unknown>) };
          delete rest.sessionKey;
          delete rest.agentId;
          const ok = fn(rest);
          if (ok) report.agentSessionKeyOnly += 1;
          bump('event:agent (without sessionKey/agentId)', ok, fn.errors, frame);
          continue;
        }
      }
      bump(`event:${String(frame.event)}`, fn(frame.payload), fn.errors, frame);
    }
  }
  return report;
}

export function readFrameLog(file: string): LoggedFrame[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as LoggedFrame).filter((entry) => entry.frame);
}
