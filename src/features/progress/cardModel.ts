export type StepState = 'pending' | 'in_progress' | 'completed';

export interface ProgressStep {
  step: string;
  status: StepState;
}

interface Measure {
  label: string;
  value: number;
  max: number;
}

export interface ProgressCard {
  revision: number;
  updatedAt?: number;
  expiresAt?: number;
  steps: ProgressStep[];
  note: string;
  measure?: Measure;
}

export function progressTarget(sessionKey: string, agentId?: string | null) {
  if (/^agent:[^:]+:.+/i.test(sessionKey) || !agentId) {
    return { key: sessionKey, params: { sessionKey } };
  }
  return { key: 'agent:' + agentId + ':' + sessionKey, params: { sessionKey, agentId } };
}

// OpenClaw allows one measured progress element at the start of an otherwise Markdown note.
// Only the label and numeric values cross into the UI. No agent-authored HTML is mounted.
function parseNote(markdown: string): Pick<ProgressCard, 'measure' | 'note'> {
  const tag = /^<progress\b((?:"[^"]*"|'[^']*'|[^<>"'])*)>\s*<\/progress>/i.exec(markdown);
  if (!tag) return { note: markdown };
  const note = markdown.slice(tag[0].length).trim();
  const attrs = new Map<string, string>();
  for (const match of tag[1].matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g)) {
    attrs.set(match[1].toLowerCase(), (match[2] ?? match[3] ?? match[4]).trim());
  }
  const value = Number(attrs.get('value'));
  const max = Number(attrs.get('max'));
  if (!attrs.get('value') || !Number.isFinite(value) || !Number.isFinite(max) || max <= 0 || value < 0 || value > max) {
    return { note };
  }
  const label = attrs.get('aria-label') || 'Progress';
  return { note, measure: { label, value, max } };
}

export function parseProgressCard(value: unknown, key: string): ProgressCard | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const { sessionKey, revision, updatedAt, expiresAt, markdown } = row;
  if (sessionKey !== key || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (expiresAt != null && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= Date.now())) return null;

  const steps: ProgressStep[] = [];
  if (row.steps != null) {
    if (!Array.isArray(row.steps) || row.steps.length > 50) return null;
    for (const item of row.steps) {
      const step = typeof item?.step === 'string' ? item.step.trim() : '';
      const status = item?.status;
      if (!step || step.length > 512 || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return null;
      steps.push({ step, status });
    }
  }
  const { note, measure } = parseNote(typeof markdown === 'string' ? markdown.slice(0, 8192).trim() : '');
  if (!steps.length && !note && !measure) return null;
  return {
    revision,
    updatedAt: typeof updatedAt === 'number' && updatedAt > 0 && updatedAt <= 8.64e15 ? updatedAt : undefined,
    expiresAt: expiresAt ?? undefined,
    steps, note, measure,
  };
}

function noteHeadline(note: string, measure?: Measure) {
  if (measure) {
    const count = measure.value + '/' + measure.max;
    return measure.label.includes(count) ? measure.label : measure.label + ' · ' + count;
  }
  const text = note.replace(/<[^<>]*>/g, '')
    .replace(/!?\[([^[\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/, '').replace(/\*\*|__|~~|\x60/g, '').trim();
  return text.split('\n')[0] || 'Progress updated';
}

export function summarizeProgress({ steps, note, measure }: ProgressCard) {
  const done = steps.filter(item => item.status === 'completed').length;
  const current = steps.find(item => item.status === 'in_progress') ?? steps.find(item => item.status === 'pending');
  const complete = steps.length > 0 && done === steps.length;
  const headline = current?.step ?? (complete ? 'All steps complete' : noteHeadline(note, measure));
  return { done, current, complete, headline };
}
