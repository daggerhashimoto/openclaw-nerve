import { describe, expect, it } from 'vitest';
import { deliveryOf, executionOf, normalizeCronRun, parseReceiptPage } from './cronReceipts';

describe('receipt projection', () => {
  it('preserves native fields without inferring success, intent or delivery from silence', () => {
    const raw = { jobId: 'j', runId: 'r', runAtMs: 1, ts: 2, status: 'ok', triggerFired: false,
      result: { outcome: 'no_change' }, completionStatus: 'unknown' };
    const run = normalizeCronRun(raw)!;
    expect(run).toMatchObject({ ...raw, at: 2 });
    expect(deliveryOf(run)).toBe('Unknown');
    expect(deliveryOf({ ...run, delivered: false, deliveryStatus: 'not-requested' })).toBe('Not requested');
    expect(deliveryOf({ ...run, delivered: false })).toBe('Not delivered');
    expect(deliveryOf({ ...run, delivered: true })).toBe('Delivered');
    expect(executionOf({ ...run, status: 'new-status' })).toBe('Unknown');
    expect(executionOf({ ...run, action: 'spawned', manual: true })).toBe('Started');
    expect(executionOf({ ...run, manual: true })).toBe('Unknown');
  });

  it('keeps supported outcomes, ignores arbitrary artifacts, and marks old responses incomplete', () => {
    for (const outcome of ['progress', 'blocked', 'done', 'needs_attention', 'no_change']) {
      const page = parseReceiptPage({ details: { entries: [{ ts: 1, result: { outcome, summary: 'text', artifact: 'private' } }] } }, 'j');
      expect(page.entries[0].result).toEqual({ outcome, summary: 'text' });
      expect(page.partial).toBe(true);
    }
    expect(parseReceiptPage({ entries: [{ jobId: 'k', ts: 1 }, {}, null], partial: false }, 'j'))
      .toMatchObject({ entries: [], partial: true });
  });

  it('says how far back a read that broke off is complete, only when nothing else is uncertain', () => {
    const page = { entries: [{ ts: 30 }, { ts: 20 }, { ts: 5, manual: true }], partial: true, interrupted: true, gaps: ['history unavailable'] };
    expect(parseReceiptPage(page, 'j').completeAfter).toBe(20);
    for (const other of [
      { ...page, gaps: ['history unavailable', 'history changed'] },
      { ...page, gaps: [] },
      { ...page, gaps: undefined },
      { ...page, interrupted: undefined },
      { ...page, truncated: true },
      { ...page, entries: [...page.entries, null] },
      { ...page, entries: [{ ts: 5, manual: true }] },
    ]) expect(parseReceiptPage(other, 'j')).not.toHaveProperty('completeAfter');
  });
});
