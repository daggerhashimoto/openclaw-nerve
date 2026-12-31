/** Tests for kanban auto-triage: wrapper stripping, rule matching, duplicates, sweep planning. */
import { describe, it, expect } from 'vitest';
import {
  TRIAGE_LABEL,
  createTriageOf,
  duplicateLabel,
  findDuplicateOf,
  isValidTriagePatterns,
  loadTriageRules,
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

describe('triage hardening regressions', () => {
  it('keeps Unicode letters and numbers when normalizing titles', () => {
    expect(normalizeTitle('更新 invoice')).toBe('更新 invoice');
    expect(normalizeTitle('删除 invoice')).toBe('删除 invoice');
    expect(normalizeTitle('更新 invoice')).not.toBe(normalizeTitle('删除 invoice'));
    expect(normalizeTitle('更新')).toBe('更新');
  });

  it('rejects invalid or unsafe patterns and skips them when matching', () => {
    expect(isValidTriagePatterns('[')).toBe(false);
    expect(isValidTriagePatterns('^(a+)+$')).toBe(false);
    expect(isValidTriagePatterns('(a|a)+')).toBe(false);
    expect(isValidTriagePatterns('\\b(invoice|receipt)\\b')).toBe(true);
    expect(matchRule([{ pattern: '^(a+)+$', assignee: 'agent:ledger' }], 'Pay the invoice')).toBeUndefined();
  });

  it('only triages backlog and todo, never protected or custom statuses', () => {
    const review = task({ title: 'Pay the invoice', status: 'review' });
    expect(triageTask(review, [review], { rules }).assignee).toBeUndefined();
    const custom = task({ title: 'Pay the invoice', status: 'post-triage' });
    expect(triageTask(custom, [custom], { rules }).assignee).toBeUndefined();
    const earlier = task({ title: 'Same Thing', createdAt: 1 });
    const reviewTwin = task({ title: 'same thing', status: 'review', createdAt: 2 });
    expect(findDuplicateOf(reviewTwin, [earlier, reviewTwin])).toBeUndefined();
  });

  it('keeps a running earliest card as the canonical duplicate', () => {
    const a = task({ title: 'Same Title', createdAt: 1, run: { sessionKey: 's', startedAt: 2, status: 'running' } });
    const b = task({ title: 'same title', createdAt: 2 });
    const c = task({ title: 'same title!', createdAt: 3 });
    expect(findDuplicateOf(b, [a, b, c])).toEqual({ id: a.id, title: a.title });
    expect(findDuplicateOf(c, [a, b, c])).toEqual({ id: a.id, title: a.title });
  });

  it('does not spend the sweep budget on cards that already have the label', () => {
    const a = task({ title: 'Same Thing', createdAt: 1 });
    const b = task({ title: 'same thing', createdAt: 2, labels: [duplicateLabel(a.id)] });
    const c = task({ title: 'same thing!', createdAt: 3 });
    const plan = planSweep([a, b, c], { rules, sweepMaxPerRun: 1 });
    expect(plan.duplicates.map((d) => d.id)).toEqual([c.id]);
  });
});

describe('rule pattern bounds', () => {
  const longest = 'a'.repeat(500);

  it('rejects a closing group with nothing open instead of throwing', () => {
    for (const pattern of [')', 'a)', 'a+)', '(a)b+)', 'a|b)', 'a)(b', 'a?)+']) {
      expect(isValidTriagePatterns(pattern), pattern).toBe(false);
      expect(isValidTriagePatterns('invoice', [pattern]), pattern).toBe(false);
      expect(matchRule([{ pattern, assignee: 'agent:ledger' }, rules[0]], 'Pay the invoice'), pattern).toBe(rules[0]);
    }
  });

  it('rejects flat patterns whose choices multiply', () => {
    for (const pattern of [
      '.*.*!',
      '.*.*.*.*!',
      'a*?a*?!',
      'a{0,200}a{0,200}!',
      `${'a?'.repeat(30)}!`,
      `${'(a|a)'.repeat(30)}!`,
      `${'(a|ab)'.repeat(30)}!`,
      `(?=${'(?:a|a)'.repeat(30)}!)`,
      `(?<=!${'(a|a)'.repeat(30)})`,
      '(.*)\\1!',
    ]) {
      expect(isValidTriagePatterns(pattern), pattern).toBe(false);
    }
  });

  it('keeps the patterns operators write', () => {
    for (const pattern of [
      'deploy.*prod',
      '^deploy.*prod.*fail',
      '\\b(fix|pay)\\b.*\\b(invoice|receipt)\\b',
      '^(?=.*invoice)(?=.*overdue)',
      '(?<!re)deploy',
      'e-?mail|sign-?in|log-?in|check-?out',
      '\\d{1,3}\\.\\d{1,3}',
      'deploy.+?(prod|staging)',
      '\\(draft\\)|[()]',
    ]) {
      expect(isValidTriagePatterns(pattern), pattern).toBe(true);
    }
  });

  it('fails fast on the longest title with the dearest shapes it accepts', () => {
    const patterns = ['a.*!', '^a.*a.*!', `${'a?'.repeat(12)}!`, 'a{0,60}a{0,60}!', '(?=.*!)a'];
    for (const pattern of patterns) expect(isValidTriagePatterns(pattern), pattern).toBe(true);
    const started = performance.now();
    expect(matchRule(patterns.map((pattern) => ({ pattern, assignee: 'agent:ledger' })), longest)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('matches no further than the longest title the API accepts', () => {
    expect(matchRule([{ pattern: 'invoice', assignee: 'agent:ledger' }], `${longest} invoice`)).toBeUndefined();
  });
});

describe('triage review regressions', () => {
  it('treats group prefixes as syntax, not repetition', () => {
    expect(isValidTriagePatterns('^invoice(?:s)?$')).toBe(true);
    expect(isValidTriagePatterns('receipt', ['receipt(?:-less)?'])).toBe(true);
    expect(isValidTriagePatterns('(?<kind>invoice)(?:s)?')).toBe(true);
    expect(isValidTriagePatterns('(?:a+)+')).toBe(false);
    expect(isValidTriagePatterns('(?:a|a)+')).toBe(false);
    expect(isValidTriagePatterns('(?=invoice)(a+)+')).toBe(false);
  });

  it('plans stale duplicate-label cleanup when the canonical changes', () => {
    const a = task({ title: 'Same Thing', createdAt: 1, status: 'done' });
    const b = task({ title: 'same thing', createdAt: 2, labels: [duplicateLabel(a.id)] });
    const c = task({ title: 'same thing!', createdAt: 3, labels: [duplicateLabel(a.id)] });
    const plan = planSweep([a, b, c], { rules });
    expect(plan.cleanups).toEqual([{ id: b.id, title: b.title, remove: [duplicateLabel(a.id)] }]);
    expect(plan.duplicates).toEqual([{
      id: c.id,
      title: c.title,
      of: b.id,
      ofTitle: b.title,
      remove: [duplicateLabel(a.id)],
    }]);
  });

  it('plans cleanup for a card whose twin ended', () => {
    const a = task({ title: 'Same Thing', createdAt: 1, status: 'done' });
    const b = task({ title: 'same thing', createdAt: 2, labels: [duplicateLabel(a.id)] });
    const plan = planSweep([a, b], { rules });
    expect(plan.cleanups).toEqual([{ id: b.id, title: b.title, remove: [duplicateLabel(a.id)] }]);
    expect(plan.duplicates).toEqual([]);
  });

  it('does not spend the sweep budget on cards blocked by the 50-label cap', () => {
    const full = task({ title: 'Pay the invoice one', labels: Array.from({ length: 50 }, (_, i) => `l${i}`) });
    const open = task({ title: 'Pay the invoice two' });
    const plan = planSweep([full, open], { rules, sweepMaxPerRun: 1 });
    expect(plan.assignments.map((a) => a.id)).toEqual([open.id]);
  });

  it('counts the duplicate marker against the 50-label cap after stale removals', () => {
    const a = task({ title: 'Same Thing', createdAt: 1 });
    const removable = task({
      title: 'same thing',
      createdAt: 2,
      labels: [...Array.from({ length: 49 }, (_, i) => `l${i}`), duplicateLabel('old')],
    });
    const blocked = task({
      title: 'same thing!',
      createdAt: 3,
      labels: Array.from({ length: 50 }, (_, i) => `l${i}`),
    });
    const plan = planSweep([a, removable, blocked], { rules });
    expect(plan.duplicates.map((d) => d.id)).toEqual([removable.id]);
  });

  it('counts a planned assignment label against the 50-label cap before planning a duplicate marker', () => {
    const a = task({ title: 'Pay the invoice', createdAt: 1 });
    const atCap = task({
      title: 'pay the invoice',
      createdAt: 2,
      labels: Array.from({ length: 49 }, (_, i) => `l${i}`),
    });
    const withRoom = task({
      title: 'pay the invoice',
      createdAt: 3,
      labels: Array.from({ length: 48 }, (_, i) => `l${i}`),
    });
    const plan = planSweep([a, atCap, withRoom], { rules });
    expect(plan.assignments.map((entry) => entry.id)).toEqual([a.id, atCap.id, withRoom.id]);
    // 49 labels + triage:auto + duplicate marker = 51 -> skipped, no slot used.
    expect(plan.duplicates.map((entry) => entry.id)).toEqual([withRoom.id]);
  });

  it('still plans stale-marker cleanup when the duplicate budget is spent', () => {
    const a = task({ title: 'Same Thing', createdAt: 1 });
    const first = task({ title: 'same thing', createdAt: 2, labels: [duplicateLabel('old')] });
    const second = task({ title: 'same thing!', createdAt: 3, labels: [duplicateLabel('old')] });
    const plan = planSweep([a, first, second], { rules, sweepMaxPerRun: 1 });
    expect(plan.duplicates.map((entry) => entry.id)).toEqual([first.id]);
    expect(plan.cleanups).toEqual([
      { id: second.id, title: second.title, remove: [duplicateLabel('old')], canonicalId: a.id },
    ]);
  });
});

describe('what the operator undid', () => {
  it('is not decided again for one card, at creation or later', () => {
    const cleared = task({ title: 'Pay the invoice', labels: [TRIAGE_LABEL] });
    expect(triageTask(cleared, [cleared], { rules }).assignee).toBeUndefined();
    expect(createTriageOf(cleared, { triage: { rules } })).toBeUndefined();

    const a = task({ title: 'Same Thing', createdAt: 1 });
    const b = task({ title: 'same thing', createdAt: 2, triageLabels: { [duplicateLabel(a.id)]: 'added' } });
    expect(triageTask(b, [a, b], { rules }).duplicateOf).toBeUndefined();
  });

  it('only covers the card it was undone for: another original is a new finding', () => {
    const a = task({ title: 'Same Thing', createdAt: 1, status: 'done' });
    const b = task({ title: 'same thing', createdAt: 2 });
    const c = task({ title: 'same thing!', createdAt: 3, triageLabels: { [duplicateLabel(a.id)]: 'added' } });
    expect(planSweep([a, b, c], { rules }).duplicates.map((entry) => [entry.id, entry.of])).toEqual([[c.id, b.id]]);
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

describe('malformed triage config from disk', () => {
  // Boards are edited by hand and were written by older builds: a stored value
  // of the wrong type must read as "no rules", never throw inside a request.
  const wrongShapes: unknown[] = [{}, 'invoice', 42, [null], ['pattern'], [{ pattern: 1 }], [{ assignee: 'agent:ledger' }]];

  it('loads no rules from a non-array rule list', () => {
    for (const shape of wrongShapes) {
      expect(loadTriageRules({ triage: { rules: shape } })).toEqual([]);
    }
    expect(loadTriageRules({ triage: { rules: { pattern: 'invoice' } } })).toEqual([]);
  });

  it('keeps the well-formed rules of a mixed list', () => {
    const loaded = loadTriageRules({ triage: { rules: [null, { pattern: 'invoice', assignee: 'agent:ledger' }, 'x'] } });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.assignee).toBe('agent:ledger');
  });

  it('skips malformed guards and still matches a later valid rule', () => {
    const valid: TriageRule = { pattern: 'invoice', assignee: 'agent:ledger', not: ['void'] };
    const storedRules = [
      { pattern: 'invoice', assignee: 'agent:wrong', not: {} },
      { pattern: 'invoice', assignee: 'agent:wrong', not: 'void' },
      valid,
    ];
    const loaded = loadTriageRules({ triage: { rules: storedRules } });
    expect(loaded).toEqual([valid]);
    expect(matchRule(loaded, 'Pay the invoice')).toEqual(valid);
    expect(matchRule(loaded, 'Void the invoice')).toBeUndefined();
    expect(matchRule(storedRules as unknown as TriageRule[], 'Pay the invoice')).toEqual(valid);
  });

  it('matches no rule when the list is not an array', () => {
    expect(matchRule({} as unknown as TriageRule[], 'Pay the invoice')).toBeUndefined();
    expect(matchRule(undefined as unknown as TriageRule[], 'Pay the invoice')).toBeUndefined();
  });

  it('plans an empty sweep instead of throwing', () => {
    const board = [task({ title: 'Pay the invoice' }), task({ title: 'Book a calendar slot' })];
    for (const shape of wrongShapes) {
      const plan = planSweep(board, { rules: shape } as unknown as KanbanTriageConfig);
      expect(plan.assignments).toEqual([]);
      expect(plan.duplicates).toEqual([]);
    }
  });

  it('decides nothing for one card instead of throwing', () => {
    const card = task({ title: 'Pay the invoice' });
    for (const shape of wrongShapes) {
      expect(triageTask(card, [card], { rules: shape } as unknown as KanbanTriageConfig)).toEqual({});
    }
    expect(createTriageOf(card, { triage: { rules: 'invoice' } })).toBeUndefined();
  });

  it('falls back to the default sweep budget when the stored one is not a positive integer', () => {
    const board = Array.from({ length: 30 }, (_, i) => task({ title: `Unassigned card ${i}` }));
    const catchAll: TriageRule = { pattern: '.', assignee: 'agent:board-steward' };
    for (const bad of ['25', 0, -3, 2.5, null]) {
      const plan = planSweep(board, { rules: [catchAll], sweepMaxPerRun: bad } as unknown as KanbanTriageConfig);
      expect(plan.assignments).toHaveLength(25);
    }
    const bounded = planSweep(board, { rules: [catchAll], sweepMaxPerRun: 4 });
    expect(bounded.assignments).toHaveLength(4);
  });

  it('rejects a pattern or guard that is not the right type', () => {
    expect(isValidTriagePatterns(undefined)).toBe(false);
    expect(isValidTriagePatterns(7)).toBe(false);
    expect(isValidTriagePatterns('invoice', { 0: 'x' })).toBe(false);
    expect(isValidTriagePatterns('invoice', 'void')).toBe(false);
    expect(isValidTriagePatterns('invoice', [null])).toBe(false);
    expect(isValidTriagePatterns('invoice', null)).toBe(true);
  });
});

