/** Tests for kanban auto-triage: wrapper stripping, rule matching, duplicates, sweep planning. */
import { describe, it, expect } from 'vitest';
import {
  TRIAGE_LABEL,
  duplicateLabel,
  findDuplicateOf,
  matchRule,
  normalizeTitle,
  planSweep,
  stripWrappers,
  triageConfigOf,
  triageTask,
  type KanbanTriageConfig,
  type TriageRule,
} from './kanban-triage.js';
import type { KanbanTask, TaskActor } from './kanban-store.js';

let seq = 0;

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  seq += 1;
  const now = 1_700_000_000_000 + seq;
  return {
    id: `task-${seq}`,
    title: `Task ${seq}`,
    status: 'todo',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: now,
    updatedAt: now,
    version: 1,
    labels: [],
    columnOrder: seq,
    feedback: [],
    ...overrides,
  };
}

const rules: TriageRule[] = [
  { pattern: '\\b(invoice|receipt|payment)\\b', not: ['delivery and receipt|receipt-?less'], assignee: 'agent:ledger', why: 'finance' },
  { pattern: '\\b(calendar|schedule)\\b', assignee: 'agent:chronos' },
  { pattern: 'fix failing ci', assignee: 'agent:forge' },
];

describe('stripWrappers', () => {
  it('removes CI-failure and chronic-cron pipeline prefixes', () => {
    expect(stripWrappers('Fix failing CI on repo#12: fix(cron): grouping'))
      .toBe('fix(cron): grouping');
    expect(stripWrappers('Chronic cron failure after 3 retries: Research Progress Reflection'))
      .toBe('Research Progress Reflection');
  });

  it('leaves plain titles alone', () => {
    expect(stripWrappers('Pay the invoice')).toBe('Pay the invoice');
  });
});

describe('matchRule', () => {
  it('matches the inner topic, not the pipeline wrapper', () => {
    const matched = matchRule(rules, 'Chronic cron failure after 3 retries: Send the invoice to the vendor');
    expect(matched?.assignee).toBe('agent:ledger');
  });

  it('honours not-guards so polysemous words do not route', () => {
    expect(matchRule(rules, 'Fix Twilio group attachment delivery and receipt checks')?.assignee).toBeUndefined();
    expect(matchRule(rules, 'Ledger receipt-less failures look clean')?.assignee).toBeUndefined();
  });

  it('returns the first matching rule in order', () => {
    expect(matchRule(rules, 'Schedule the calendar sync')?.assignee).toBe('agent:chronos');
  });
});

describe('findDuplicateOf', () => {
  it('pairs identical normalized titles and keeps the earliest as canonical', () => {
    const a = task({ title: 'Fix Login Bug', createdAt: 5 });
    const b = task({ title: 'fix login bug!', createdAt: 10 });
    expect(findDuplicateOf(a, [a, b])).toBeUndefined();
    expect(findDuplicateOf(b, [a, b])).toEqual({ id: a.id, title: a.title });
  });

  it('ignores ended and running tasks', () => {
    const a = task({ title: 'Same Title', status: 'done' });
    const b = task({ title: 'same title' });
    expect(findDuplicateOf(b, [a, b])).toBeUndefined();
    const live = task({ title: 'Same Title', createdAt: 1 });
    const running = task({ title: 'same title', run: { sessionKey: 's', startedAt: 2, status: 'running' } });
    expect(findDuplicateOf(running, [live, running])).toBeUndefined();
    expect(findDuplicateOf(live, [live, running])).toBeUndefined();
  });
});

describe('triageTask', () => {
  const config: KanbanTriageConfig = { rules };

  it('suggests an assignee only for unassigned triageable cards', () => {
    const open = task({ title: 'Pay the invoice' });
    expect(triageTask(open, [open], config).assignee).toBe('agent:ledger');
    const owned = task({ title: 'Pay the invoice', assignee: 'agent:ledger' });
    expect(triageTask(owned, [owned], config).assignee).toBeUndefined();
    const parked = task({ title: 'Pay the invoice', status: 'backlog' });
    expect(triageTask(parked, [parked], config).assignee).toBe('agent:ledger');
    const ended = task({ title: 'Pay the invoice', status: 'done' });
    expect(triageTask(ended, [ended], config).assignee).toBeUndefined();
  });

  it('flags duplicates alongside assignment', () => {
    const a = task({ title: 'Fix Login Bug', createdAt: 1 });
    const b = task({ title: 'fix login bug', createdAt: 2 });
    const decision = triageTask(b, [a, b], config);
    expect(decision.duplicateOf).toBe(a.id);
    expect(decision.assignee).toBeUndefined();
  });

  it('can disable duplicate labels by config', () => {
    const a = task({ title: 'Fix Login Bug', createdAt: 1 });
    const b = task({ title: 'fix login bug', createdAt: 2 });
    expect(triageTask(b, [a, b], { rules, duplicateLabels: false }).duplicateOf).toBeUndefined();
  });
});

describe('planSweep', () => {
  it('collects assignments and duplicates, skipping running cards', () => {
    const invoice = task({ title: 'Pay the invoice' });
    const running = task({ title: 'Pay another invoice', run: { sessionKey: 's', startedAt: 1, status: 'running' } });
    const dupA = task({ title: 'Same Thing', createdAt: 1 });
    const dupB = task({ title: 'same thing' });
    const plan = planSweep([invoice, running, dupA, dupB], { rules });
    expect(plan.assignments.map((a) => a.id)).toEqual([invoice.id]);
    expect(plan.assignments[0].to).toBe('agent:ledger');
    expect(plan.skippedRunning).toBe(1);
    expect(plan.duplicates.map((d) => d.id)).toEqual([dupB.id]);
    expect(plan.duplicates[0].of).toBe(dupA.id);
  });

  it('caps assignments per run', () => {
    const many = Array.from({ length: 5 }, () => task({ title: `Pay the invoice ${Math.random()}` }));
    const plan = planSweep(many, { rules, sweepMaxPerRun: 2 });
    expect(plan.assignments).toHaveLength(2);
  });

  it('is a no-op without rules', () => {
    const invoice = task({ title: 'Pay the invoice' });
    const plan = planSweep([invoice], {});
    expect(plan.assignments).toHaveLength(0);
  });
});

describe('triageConfigOf', () => {
  it('reads the triage block and tolerates boards without one', () => {
    expect(triageConfigOf({ triage: { rules } })).toEqual({ rules });
    expect(triageConfigOf({})).toBeUndefined();
    expect(triageConfigOf(null)).toBeUndefined();
  });
});

describe('labels', () => {
  it('exposes the auto and duplicate markers', () => {
    expect(TRIAGE_LABEL).toBe('triage:auto');
    expect(duplicateLabel('fix-login')).toBe('triage:duplicate-of:fix-login');
  });
});

describe('normalizeTitle', () => {
  it('collapses punctuation and case', () => {
    expect(normalizeTitle('Fix  Login-BUG!')).toBe('fix login bug');
  });
});

describe('actor form', () => {
  it('keeps agent assignees in canonical shape', () => {
    const actor: TaskActor = 'agent:ledger';
    expect(actor.startsWith('agent:')).toBe(true);
  });
});
