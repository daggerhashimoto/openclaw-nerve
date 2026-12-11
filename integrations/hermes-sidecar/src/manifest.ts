/**
 * Every gateway method, tool and event Nerve uses (Nerve master 6f97c7f, checked against its
 * source: src/** `rpc(...)`, server/** `gatewayRpcCall(...)` and `invokeGatewayTool(...)`, and its
 * event listeners), and whether this sidecar implements it.
 *
 * - `implemented`: the method has a handler and hello-ok advertises it. A test asserts the
 *   advertised set equals this set exactly.
 * - `unsupported`: not advertised; a call answers `unknown method: <name>`. `owner` names the card
 *   that will implement it, or `v1-out` for what v1 leaves out, with the reason.
 *
 * `scope` is the operator scope the published schema gives the method (`methods[<name>].scope` in
 * @openclaw/gateway-protocol 2026.12.2 protocol.schema.json); the registry enforces it.
 *
 * When a card implements a method it flips that method's entry here: the one change in shared
 * code its PR needs. Entries are grouped by card, each group set apart by a blank line and a
 * comment, so two cards' changes never touch each other (git merges them without a conflict).
 * A method of a group that is off (`enabled` false, HS-05's questions without clarify) stays
 * `implemented` here; the startup check allows for it.
 */

export type ManifestStatus = 'implemented' | 'unsupported';
export type ManifestOwner =
  | 'HS-00' | 'HS-01' | 'HS-02' | 'HS-03' | 'HS-04' | 'HS-05' | 'HS-06' | 'HS-07' | 'HS-08' | 'HS-10'
  | 'v1-out';

export interface MethodEntry {
  kind: 'method';
  name: string;
  scope: string;
  status: ManifestStatus;
  owner: ManifestOwner;
  reason?: string;
}

export interface ToolEntry {
  kind: 'tool';
  name: string;
  status: ManifestStatus;
  owner: ManifestOwner;
  reason?: string;
}

export interface EventEntry {
  kind: 'event';
  name: string;
  status: ManifestStatus;
  owner: ManifestOwner;
  reason?: string;
}

const m = (name: string, scope: string, status: ManifestStatus, owner: ManifestOwner, reason?: string): MethodEntry =>
  ({ kind: 'method', name, scope, status, owner, ...(reason ? { reason } : {}) });

/** The reason of an entry no card has built yet. Exported, so it stays declared once every card has flipped its lines. */
export const NOT_YET = 'not built yet';

export const METHODS: readonly MethodEntry[] = [
  // HS-00: chat core
  m('chat.send', 'operator.write', 'implemented', 'HS-00'),
  m('chat.history', 'operator.read', 'implemented', 'HS-00'),
  m('chat.abort', 'operator.write', 'implemented', 'HS-00'),
  m('chat.message.get', 'operator.read', 'implemented', 'HS-00'),
  m('sessions.list', 'operator.read', 'implemented', 'HS-00'),
  m('agents.list', 'operator.read', 'implemented', 'HS-00'),

  // HS-01: sessions lifecycle
  m('sessions.create', 'dynamic', 'unsupported', 'HS-01', NOT_YET),
  m('sessions.delete', 'dynamic', 'unsupported', 'HS-01', NOT_YET),
  m('sessions.reset', 'operator.admin', 'unsupported', 'HS-01', NOT_YET),
  m('sessions.patch', 'dynamic', 'unsupported', 'HS-01', NOT_YET),
  m('sessions.get', 'operator.read', 'unsupported', 'HS-01', NOT_YET),
  m('sessions.send', 'operator.write', 'unsupported', 'HS-01', NOT_YET),

  // HS-02: roster, models, status
  m('models.list', 'operator.read', 'unsupported', 'HS-02', NOT_YET),
  m('status', 'operator.read', 'unsupported', 'HS-02', NOT_YET),
  m('agent', 'dynamic', 'unsupported', 'HS-02', NOT_YET),

  // HS-03: crons
  m('cron.list', 'operator.read', 'unsupported', 'HS-03', NOT_YET),
  m('cron.runs', 'operator.read', 'unsupported', 'HS-03', NOT_YET),
  m('cron.add', 'operator.admin', 'unsupported', 'HS-03', NOT_YET),
  m('cron.update', 'operator.admin', 'unsupported', 'HS-03', NOT_YET),
  m('cron.remove', 'operator.admin', 'unsupported', 'HS-03', NOT_YET),
  m('cron.run', 'operator.admin', 'unsupported', 'HS-03', NOT_YET),

  // HS-04: approvals
  m('exec.approval.list', 'operator.approvals', 'unsupported', 'HS-04', NOT_YET),
  m('exec.approval.resolve', 'operator.approvals', 'unsupported', 'HS-04', NOT_YET),

  // HS-05: questions
  m('question.list', 'operator.questions', 'unsupported', 'HS-05', NOT_YET),
  m('question.resolve', 'operator.questions', 'unsupported', 'HS-05', NOT_YET),

  // HS-06: usage (sessions.usage.logs feeds Desk activity, server/lib/attention-activity.ts)
  m('sessions.usage', 'operator.read', 'unsupported', 'HS-06', NOT_YET),
  m('sessions.usage.logs', 'operator.read', 'unsupported', 'HS-06', NOT_YET),
  m('usage.status', 'operator.read', 'unsupported', 'HS-06', NOT_YET),

  // HS-07: session events
  m('sessions.messages.subscribe', 'operator.read', 'unsupported', 'HS-07', NOT_YET),
  m('sessions.messages.unsubscribe', 'operator.read', 'unsupported', 'HS-07', NOT_YET),

  // Left out of v1
  m('agents.create', 'operator.admin', 'unsupported', 'v1-out', 'Hermes profiles are created with its CLI; one sidecar fronts one profile'),
  m('agents.delete', 'operator.admin', 'unsupported', 'v1-out', 'Hermes profiles are removed with its CLI'),
  m('agents.files.list', 'operator.read', 'unsupported', 'v1-out', 'Hermes has no file API; remote workspace editing is left out'),
  m('agents.files.get', 'operator.read', 'unsupported', 'v1-out', 'Hermes has no file API; remote workspace editing is left out'),
  m('agents.files.set', 'operator.admin', 'unsupported', 'v1-out', 'Hermes has no file API; remote workspace editing is left out'),
  m('artifacts.download', 'operator.read', 'unsupported', 'v1-out', 'Hermes inlines media in run output; no artifact store'),
  m('better-prompt.session.v1', 'operator.write', 'unsupported', 'v1-out', 'Better is an OpenClaw plugin; Nerve hides it when unadvertised'),
  m('talk.catalog', 'operator.read', 'unsupported', 'v1-out', 'voice: Hermes reports audio_api:false'),
  m('talk.client.create', 'operator.talk', 'unsupported', 'v1-out', 'voice: Hermes reports realtime_voice:false'),
  m('talk.client.close', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('talk.client.steer', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('talk.client.toolCall', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('talk.client.transcript', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('agent.wait', 'operator.write', 'unsupported', 'v1-out', 'voice calls only'),
  // Read from the method list by Nerve's partial-gateway support (#584): left out, and said so
  m('gateway.restart.request', 'operator.admin', 'unsupported', 'v1-out', 'restarting is for the service manager that runs the sidecar and Hermes, not for a client'),
  // Implemented by HS-14 (methods/skills.ts). Owner `v1-out` while no Nerve code calls or names it: the
  // drift guard keeps v1-out lines for a method a Nerve change checks for before that change is in
  // (Nerve's skills route reads it once #584 is in); give it its card's owner then
  m('skills.status', 'operator.read', 'implemented', 'v1-out', 'implemented (HS-14); Nerve reads it through its skills route once #584 is in'),
  m('tools.invoke', 'operator.write', 'unsupported', 'v1-out', 'the gateway method; Nerve calls tools over POST /tools/invoke, which the tools facade serves'),
];

export const TOOLS: readonly ToolEntry[] = [
  { kind: 'tool', name: 'sessions_history', status: 'unsupported', owner: 'HS-08', reason: NOT_YET },
  { kind: 'tool', name: 'subagents', status: 'unsupported', owner: 'HS-08', reason: NOT_YET },
  { kind: 'tool', name: 'sessions_list', status: 'unsupported', owner: 'HS-08', reason: NOT_YET },
  { kind: 'tool', name: 'session_status', status: 'unsupported', owner: 'HS-08', reason: NOT_YET },
  { kind: 'tool', name: 'memory_store', status: 'unsupported', owner: 'v1-out', reason: 'Hermes has no memory write API (memory_write_api:false)' },
];

export const EVENTS: readonly EventEntry[] = [
  // HS-00
  { kind: 'event', name: 'connect.challenge', status: 'implemented', owner: 'HS-00' },
  { kind: 'event', name: 'tick', status: 'implemented', owner: 'HS-00' },
  { kind: 'event', name: 'shutdown', status: 'implemented', owner: 'HS-00' },
  { kind: 'event', name: 'chat', status: 'implemented', owner: 'HS-00' },
  { kind: 'event', name: 'agent', status: 'implemented', owner: 'HS-00' },
  { kind: 'event', name: 'sessions.changed', status: 'implemented', owner: 'HS-00', reason: 'HS-00 sends it at the end of runs the sidecar started; HS-07 adds the rest' },

  // HS-07: session events
  { kind: 'event', name: 'session.message', status: 'unsupported', owner: 'HS-07', reason: NOT_YET },

  // HS-04: approvals
  { kind: 'event', name: 'exec.approval.requested', status: 'unsupported', owner: 'HS-04', reason: NOT_YET },
  { kind: 'event', name: 'exec.approval.resolved', status: 'unsupported', owner: 'HS-04', reason: NOT_YET },

  // HS-05: questions
  { kind: 'event', name: 'question.requested', status: 'unsupported', owner: 'HS-05', reason: NOT_YET },
  { kind: 'event', name: 'question.resolved', status: 'unsupported', owner: 'HS-05', reason: NOT_YET },

  // Left out of v1
  { kind: 'event', name: 'cron', status: 'unsupported', owner: 'v1-out', reason: 'Nerve has no listener for it (only a type in src/types.ts)' },
  { kind: 'event', name: 'presence', status: 'unsupported', owner: 'v1-out', reason: 'Nerve has no listener for it (only a type in src/types.ts)' },
];

const METHOD_SCOPES = new Map(METHODS.map((entry) => [entry.name, entry.scope]));

/** The scope a method needs, or null for a method the manifest does not list. */
export function methodScope(name: string): string | null {
  return METHOD_SCOPES.get(name) ?? null;
}

export function implementedMethods(): string[] {
  return METHODS.filter((entry) => entry.status === 'implemented').map((entry) => entry.name).sort();
}

export function implementedEvents(): string[] {
  return EVENTS.filter((entry) => entry.status === 'implemented').map((entry) => entry.name).sort();
}
