/**
 * Gateway methods, tools and events used by Nerve. The owner identifies the feature for
 * schema extraction. Unsupported calls answer `unknown method: <name>` and are not advertised.
 * The registry enforces the scopes in @openclaw/gateway-protocol 2026.12.2.
 *
 * A method of a group that is off (`enabled` false, questions without clarify) stays
 * `implemented` here; the startup check allows for it.
 */

export type ManifestStatus = 'implemented' | 'unsupported';
export type ManifestOwner =
  | 'workspace' | 'skills'
  | 'core' | 'sessions' | 'models' | 'cron' | 'approvals' | 'questions' | 'usage' | 'events' | 'tools' | 'security'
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

/** Reason reserved for methods not yet implemented. */
export const NOT_YET = 'not built yet';

export const METHODS: readonly MethodEntry[] = [
  // chat core
  m('chat.send', 'operator.write', 'implemented', 'core'),
  m('chat.history', 'operator.read', 'implemented', 'core'),
  m('chat.abort', 'operator.write', 'implemented', 'core'),
  m('chat.message.get', 'operator.read', 'implemented', 'core'),
  m('sessions.list', 'operator.read', 'implemented', 'core'),
  m('agents.list', 'operator.read', 'implemented', 'core'),

  // sessions lifecycle
  m('sessions.create', 'dynamic', 'implemented', 'sessions'),
  m('sessions.delete', 'dynamic', 'implemented', 'sessions'),
  m('sessions.reset', 'operator.admin', 'implemented', 'sessions'),
  m('sessions.patch', 'dynamic', 'implemented', 'sessions'),
  m('sessions.get', 'operator.read', 'implemented', 'sessions'),
  m('sessions.send', 'operator.write', 'implemented', 'sessions'),

  // roster, models, status
  m('models.list', 'operator.read', 'implemented', 'models'),
  m('status', 'operator.read', 'implemented', 'models'),
  m('agent', 'dynamic', 'implemented', 'models'),

  // crons
  m('cron.list', 'operator.read', 'implemented', 'cron'),
  m('cron.runs', 'operator.read', 'implemented', 'cron'),
  m('cron.add', 'operator.admin', 'implemented', 'cron'),
  m('cron.update', 'operator.admin', 'implemented', 'cron'),
  m('cron.remove', 'operator.admin', 'implemented', 'cron'),
  m('cron.run', 'operator.admin', 'implemented', 'cron'),

  // approvals
  m('exec.approval.list', 'operator.approvals', 'implemented', 'approvals'),
  m('exec.approval.resolve', 'operator.approvals', 'implemented', 'approvals'),

  // questions
  m('question.list', 'operator.questions', 'implemented', 'questions'),
  m('question.resolve', 'operator.questions', 'implemented', 'questions'),

  // usage (sessions.usage.logs feeds Desk activity, server/lib/attention-activity.ts)
  m('sessions.usage', 'operator.read', 'implemented', 'usage'),
  m('sessions.usage.logs', 'operator.read', 'implemented', 'usage'),
  m('usage.status', 'operator.read', 'implemented', 'usage'),

  // session events
  m('sessions.messages.subscribe', 'operator.read', 'implemented', 'events'),
  m('sessions.messages.unsubscribe', 'operator.read', 'implemented', 'events'),

  // workspace files (Hermes' SOUL.md and memory, read from its home on this machine)
  m('agents.files.list', 'operator.read', 'implemented', 'workspace'),
  m('agents.files.get', 'operator.read', 'implemented', 'workspace'),
  m('agents.files.set', 'operator.admin', 'implemented', 'workspace'),

  // skills
  m('skills.status', 'operator.read', 'implemented', 'skills'),

  // Workboard plugin (called by Nerve's server directly; the Hermes sidecar does not proxy it)
  m('workboard.boards.list', 'operator.read', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.bulk', 'operator.write', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.comment', 'operator.write', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.create', 'operator.write', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.list', 'operator.read', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.move', 'operator.write', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.stats', 'operator.read', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),
  m('workboard.cards.update', 'operator.write', 'unsupported', 'v1-out', 'OpenClaw Workboard plugin; Nerve calls the Gateway directly'),

  // Left out of v1
  m('agents.create', 'operator.admin', 'unsupported', 'v1-out', 'Hermes profiles are created with its CLI; one sidecar fronts one profile'),
  m('agents.delete', 'operator.admin', 'unsupported', 'v1-out', 'Hermes profiles are removed with its CLI'),
  m('artifacts.download', 'operator.read', 'unsupported', 'v1-out', 'Hermes inlines media in run output; no artifact store'),
  m('better-prompt.session.v1', 'operator.write', 'unsupported', 'v1-out', 'Better is an OpenClaw plugin; Nerve hides it when unadvertised'),
  m('approval.get', 'operator.approvals', 'unsupported', 'v1-out', 'Hermes exposes exec approvals, not native approval review evidence'),
  m('chat.pendingInputs.dismiss', 'operator.write', 'unsupported', 'v1-out', 'Hermes has no retained cancelled input records'),
  m('chat.pendingInputs.own', 'operator.sessions.read', 'unsupported', 'v1-out', 'Hermes has no viewer-owned pending input recovery'),
  m('chat.steerNow', 'operator.write', 'unsupported', 'v1-out', 'Hermes cannot steer a queued OpenClaw submission by identity'),
  m('openclaw.approval.list', 'operator.approvals', 'unsupported', 'v1-out', 'Hermes has no OpenClaw system approval queue'),
  m('plugin.approval.list', 'operator.approvals', 'unsupported', 'v1-out', 'Hermes has no OpenClaw plugin approval queue'),
  m('plugin.approval.resolve', 'operator.approvals', 'unsupported', 'v1-out', 'Hermes exec decisions cannot resolve OpenClaw plugin approvals'),
  m('config.get', 'operator.read', 'unsupported', 'v1-out', 'the Models view only, which Nerve does not offer without it; Hermes keeps its models in its own config'),
  m('config.patch', 'operator.admin', 'unsupported', 'v1-out', 'the Models view only; Hermes keeps its models in its own config'),
  m('config.schema.lookup', 'operator.read', 'unsupported', 'v1-out', 'the Models view only; Hermes keeps its models in its own config'),
  m('cron.get', 'operator.read', 'unsupported', 'v1-out', 'the Models view only; the Crons tab reads cron.list'),
  m('models.authStatus', 'operator.read', 'unsupported', 'v1-out', 'the Models view only; Hermes has no account profiles to pin a model to'),
  m('progressCard.get', 'operator.read', 'unsupported', 'v1-out', 'Hermes does not store native progress cards'),
  m('progressCard.put', 'operator.write', 'unsupported', 'v1-out', 'Hermes does not store native progress cards'),
  m('progressCard.refresh', 'operator.write', 'unsupported', 'v1-out', 'Hermes does not support agent requests for progress updates'),
  m('sessions.abort', 'operator.write', 'unsupported', 'v1-out', 'Hermes supports chat.abort, not the session abort alias'),
  m('sessions.describe', 'operator.read', 'unsupported', 'v1-out', 'Hermes has no native session description with exact run identities'),
  m('sessions.processes.list', 'operator.read', 'unsupported', 'v1-out', 'Hermes does not expose a background process registry'),
  m('sessions.processes.stop', 'operator.write', 'unsupported', 'v1-out', 'Hermes cannot stop individual background process instances'),
  m('sessions.subscribe', 'operator.read', 'unsupported', 'v1-out', 'Hermes already emits sessions.changed without a roster subscription'),
  m('talk.catalog', 'operator.read', 'unsupported', 'v1-out', 'voice: Hermes reports audio_api:false'),
  m('talk.client.create', 'operator.talk', 'unsupported', 'v1-out', 'voice: Hermes reports realtime_voice:false'),
  m('talk.client.close', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('talk.client.steer', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('talk.client.toolCall', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('talk.client.transcript', 'operator.talk', 'unsupported', 'v1-out', 'voice'),
  m('agent.wait', 'operator.write', 'unsupported', 'v1-out', 'voice calls only'),
  // Read from the method list by Nerve's partial-gateway support: left out, and said so
  m('gateway.restart.request', 'operator.admin', 'unsupported', 'v1-out', 'restarting is for the service manager that runs the sidecar and Hermes, not for a client'),
  m('tools.invoke', 'operator.write', 'unsupported', 'v1-out', 'the gateway method; Nerve calls tools over POST /tools/invoke, which the tools facade serves'),
];

export const TOOLS: readonly ToolEntry[] = [
  { kind: 'tool', name: 'sessions_history', status: 'implemented', owner: 'tools' },
  { kind: 'tool', name: 'subagents', status: 'implemented', owner: 'tools' },
  { kind: 'tool', name: 'sessions_list', status: 'implemented', owner: 'tools' },
  { kind: 'tool', name: 'session_status', status: 'implemented', owner: 'tools' },
  { kind: 'tool', name: 'memory_store', status: 'implemented', owner: 'workspace', reason: 'adds to Hermes\' MEMORY.md on disk, as its memory tool does; answers 503 unless HERMES_SIDECAR_HERMES_HOME is set' },
];

export const EVENTS: readonly EventEntry[] = [
  // core
  { kind: 'event', name: 'connect.challenge', status: 'implemented', owner: 'core' },
  { kind: 'event', name: 'tick', status: 'implemented', owner: 'core' },
  { kind: 'event', name: 'shutdown', status: 'implemented', owner: 'core' },
  { kind: 'event', name: 'chat', status: 'implemented', owner: 'core' },
  { kind: 'event', name: 'agent', status: 'implemented', owner: 'core' },
  { kind: 'event', name: 'sessions.changed', status: 'implemented', owner: 'core', reason: 'Sent at the end of sidecar runs and on changes detected by polling' },

  // session events
  { kind: 'event', name: 'session.message', status: 'implemented', owner: 'events' },

  // approvals
  { kind: 'event', name: 'exec.approval.requested', status: 'implemented', owner: 'approvals' },
  { kind: 'event', name: 'exec.approval.resolved', status: 'implemented', owner: 'approvals' },

  // questions
  { kind: 'event', name: 'question.requested', status: 'implemented', owner: 'questions' },
  { kind: 'event', name: 'question.resolved', status: 'implemented', owner: 'questions' },

  // Left out of v1
  { kind: 'event', name: 'cron', status: 'unsupported', owner: 'v1-out', reason: 'Nerve has no listener for it (only a type in src/types.ts)' },
  { kind: 'event', name: 'openclaw.approval.requested', status: 'unsupported', owner: 'v1-out', reason: 'Hermes has no openclaw approval queue' },
  { kind: 'event', name: 'openclaw.approval.resolved', status: 'unsupported', owner: 'v1-out', reason: 'Hermes has no openclaw approval queue' },
  { kind: 'event', name: 'plugin.approval.requested', status: 'unsupported', owner: 'v1-out', reason: 'Hermes has no plugin approval queue' },
  { kind: 'event', name: 'plugin.approval.resolved', status: 'unsupported', owner: 'v1-out', reason: 'Hermes has no plugin approval queue' },
  { kind: 'event', name: 'progressCard.changed', status: 'unsupported', owner: 'v1-out', reason: 'Hermes does not publish native progress cards' },
  { kind: 'event', name: 'session.tool', status: 'unsupported', owner: 'v1-out', reason: 'Every client that may read sessions already gets a run\'s tool frames as `agent`' },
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
