export type ApprovalSource = 'plugin' | 'openclaw';
type Row = Record<string, unknown>;

export interface NativeApproval {
  source: ApprovalSource;
  id: string;
  title: string;
  description: string;
  detail?: string;
  pluginId?: string;
  toolName?: string;
  agentId?: string;
  sessionKey?: string;
  severity: string;
  scope?: Row;
  created: number;
  expires: number;
  reviewable: boolean;
  decisions: string[];
}

const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const optional = (value: unknown) => text(value) ? value : undefined;
const known = (obj: Row, fields: string) => Object.keys(obj).every(key => fields.split(' ').includes(key));

function validScope(scope: unknown): boolean {
  if (scope == null) return true;
  if (!record(scope) || !text(scope.target)) return false;
  switch (scope.kind) {
    case 'payment':
      return known(scope, 'kind amount currency target') && text(scope.amount) && text(scope.currency);
    case 'external-post':
      return known(scope, 'kind target visibility') && (scope.visibility === 'public' || scope.visibility === 'restricted');
    case 'message-send':
      return known(scope, 'kind target recipientCount recipients audience') &&
        Number.isSafeInteger(scope.recipientCount) && Number(scope.recipientCount) > 0 &&
        (scope.recipients === undefined || (Array.isArray(scope.recipients) && scope.recipients.every(text))) &&
        (scope.audience === undefined || scope.audience === 'internal' || scope.audience === 'external');
    default:
      // Standing grants and new scope types belong in the native reviewer.
      return false;
  }
}

/** Render all fields of known scopes; unknown contracts are never actionable. */
export function describeScope(scope: Row): string {
  if (scope.kind === 'standing-grant') {
    return `Standing grant for ${scope.automation} · ${scope.expiresInDays == null ? 'until revoked' : scope.expiresInDays + ' days'}\nCommand: ${scope.command}`;
  }
  if (!validScope(scope)) return 'Unrecognized scope. Review in OpenClaw.';
  switch (scope.kind) {
    case 'payment': return `Payment: ${scope.amount} ${scope.currency} to ${scope.target}`;
    case 'external-post': return `External post to ${scope.target} · ${scope.visibility}`;
    default: return [
      `Send to ${scope.target} · ${scope.recipientCount} recipient${scope.recipientCount === 1 ? '' : 's'}`,
      ...(scope.audience ? [`Audience: ${scope.audience}`] : []),
      ...(Array.isArray(scope.recipients) ? scope.recipients.map(name => `Recipient: ${name}`) : []),
    ].join('\n');
  }
}

function decisions(value: unknown): string[] {
  return Array.isArray(value) && value.every(d => d === 'allow-once' || d === 'allow-always' || d === 'deny')
    ? value : [];
}

/** Lists are arrays. System list rows omit approvalKind; events carry system-agent. */
export function parseNativeApproval(source: ApprovalSource, raw: unknown, now: number): NativeApproval | null {
  const kind = source === 'plugin' ? 'plugin' : 'system-agent';
  if (!record(raw) || !record(raw.request) || !text(raw.id) || !raw.id.startsWith(kind + ':') ||
      !/^[\w-]+:[\w-]+$/u.test(raw.id) || (raw.approvalKind !== undefined && raw.approvalKind !== kind)) return null;
  const r = raw.request;
  const created = raw.createdAtMs;
  const expires = raw.expiresAtMs;
  if (!text(r.title) || !text(r.description) || typeof created !== 'number' || !Number.isSafeInteger(created) ||
      typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= Math.max(created, now)) return null;
  const allowed = r.allowedDecisions === undefined ? ['allow-once', 'deny'] : decisions(r.allowedDecisions);
  const severity = r.severity ?? 'warning';
  const reviewable = source === 'plugin' && (raw.canDecide === undefined || raw.canDecide === true) &&
    known(raw, 'id request createdAtMs expiresAtMs approvalKind canDecide') &&
    known(r, 'pluginId title description scope detail severity toolName toolCallId allowedDecisions agentId sessionKey runId turnSourceChannel turnSourceTo turnSourceAccountId turnSourceThreadId') &&
    text(r.pluginId) && validScope(r.scope) && allowed.length > 0 &&
    (severity === 'warning' || severity === 'critical' || severity === 'info') &&
    [r.agentId, r.sessionKey, r.toolName, r.detail].every(v => v == null || text(v)) &&
    !optional(r.detail)?.includes('…[truncated]');
  return {
    source, id: raw.id, title: r.title, description: r.description, detail: optional(r.detail),
    pluginId: optional(r.pluginId), toolName: optional(r.toolName), agentId: optional(r.agentId),
    sessionKey: optional(r.sessionKey), severity: optional(severity) ?? 'unknown',
    scope: record(r.scope) ? r.scope : undefined,
    created, expires, reviewable, decisions: allowed,
  };
}

export interface PluginReview {
  evidence: string;
  allowOnce: boolean;
  deny: boolean;
}

/** Compare the authorized exact-ID presentation with everything the operator was shown.
 * The list and event deliberately do not include reviewEvidence. Never approve from those alone. */
export function pluginReview(row: NativeApproval, raw: unknown, now: number): PluginReview | null {
  if (!row.reviewable || row.source !== 'plugin' || !record(raw) || !record(raw.approval) ||
      !known(raw, 'approval reviewEvidence') || row.expires <= now) return null;
  const a = raw.approval;
  const p = a.presentation;
  if (!record(p) || !known(a, 'id status presentation createdAtMs expiresAtMs urlPath canDecide sourceSessionKey') ||
      !known(p, 'kind title description detail pluginId toolName agentId severity scope allowedDecisions') ||
      p.kind !== 'plugin' || a.status !== 'pending' || a.id !== row.id ||
      (a.canDecide !== undefined && a.canDecide !== true) ||
      (a.sourceSessionKey !== undefined && a.sourceSessionKey !== row.sessionKey) ||
      a.createdAtMs !== row.created || a.expiresAtMs !== row.expires ||
      p.title !== row.title || p.description !== row.description || p.pluginId !== row.pluginId ||
      (p.detail ?? undefined) !== row.detail || (p.toolName ?? undefined) !== row.toolName ||
      (p.agentId ?? undefined) !== row.agentId || p.severity !== row.severity ||
      JSON.stringify(p.scope ?? undefined) !== JSON.stringify(row.scope) ||
      !text(raw.reviewEvidence) || raw.reviewEvidence.includes('…[truncated]')) return null;
  const allowed = decisions(p.allowedDecisions);
  if (!allowed.includes('deny')) return null;
  const allowOnce = row.decisions.includes('allow-once') && allowed.includes('allow-once');
  const deny = row.decisions.includes('deny');
  return allowOnce || deny ? { evidence: raw.reviewEvidence, allowOnce, deny } : null;
}
