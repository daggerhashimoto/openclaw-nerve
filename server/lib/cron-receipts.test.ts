import { describe, expect, it, vi } from 'vitest';
import { readCronReceipts } from './cron-receipts.js';

const rows = Array.from({ length: 12 }, (_, index) => ({
  jobId: 'j', runId: String(12 - index), ts: 112 - index, status: index === 11 ? 'error' : 'ok',
}));
const head = { entries: rows.slice(0, 10), hasMore: true, nextOffset: 10, total: 12 };
const tail = { entries: rows.slice(10), hasMore: false, nextOffset: null, total: 12 };

describe('bounded cron receipt index', () => {
  it('reaches an early failure and rechecks the head without reading more scopes', async () => {
    const read = vi.fn(async ({ offset = 0 }) => offset ? tail : head);
    const { result } = await readCronReceipts('j', 101, read, []);
    expect(read.mock.calls.map(([params]) => params)).toEqual([
      { id: 'j', limit: 100 }, { id: 'j', limit: 100, offset: 10 }, { id: 'j', limit: 100 },
    ]);
    expect(result.partial).toBe(false);
    expect(result.entries).toEqual(rows);
  });

  it('stops after crossing, not merely touching, the inclusive boundary', async () => {
    const read = vi.fn(async () => head);
    expect((await readCronReceipts('j', 104, read, [])).result).toMatchObject({ partial: false, hasMore: true });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('merges a changed head, deduplicates overlaps and warns about instability', async () => {
    const read = vi.fn().mockResolvedValueOnce(head)
      .mockResolvedValueOnce({ ...tail, entries: rows.slice(9), total: 13 })
      .mockResolvedValueOnce({ ...head, entries: [{ ...rows[0], ts: 113, runId: '13' }, ...rows.slice(0, 9)] });
    const { result } = await readCronReceipts('j', 101, read, []);
    expect(result.entries).toHaveLength(13);
    expect(result.entries[0].runId).toBe('13');
    expect(result.partial).toBe(true);
    expect(result.gaps).toContain('history changed');
  });

  it('keeps one receipt for a session whose delivery facts left it before the recheck', async () => {
    const run = { ts: 110, runAtMs: 105, sessionId: 's', status: 'ok' };
    const older = { ts: 50, runAtMs: 45, sessionId: 's', status: 'ok' };
    const read = vi.fn()
      .mockResolvedValueOnce({ entries: [{ ...run, deliveryStatus: 'not-delivered' }], hasMore: true, nextOffset: 1, total: 2 })
      .mockResolvedValueOnce({ entries: [older], hasMore: false, total: 2 })
      .mockResolvedValueOnce({ entries: [{ ts: 120, runAtMs: 115, sessionId: 'new', status: 'ok' }, run], hasMore: true, nextOffset: 2, total: 3 });
    const { result } = await readCronReceipts('j', 40, read, []);
    expect(result.entries.map((row) => [row.sessionId, row.ts])).toEqual([['new', 120], ['s', 110], ['s', 50]]);
    expect(result.entries[1]).not.toHaveProperty('deliveryStatus');
  });

  it('keeps earlier pages after failure or an unverifiable head', async () => {
    for (const read of [
      vi.fn().mockResolvedValueOnce(head).mockRejectedValueOnce(new Error('gone')),
      vi.fn().mockResolvedValueOnce(head).mockResolvedValueOnce(tail).mockRejectedValueOnce(new Error('gone')),
    ]) {
      const { result, failure } = await readCronReceipts('j', 101, read, []);
      expect(result.entries.slice(0, 10)).toEqual(head.entries);
      expect(result.partial).toBe(true);
      expect(failure).toEqual(new Error('gone'));
    }
  });

  it('does not recheck the head of a single page: only older rows are missing when the next one fails', async () => {
    const read = vi.fn().mockResolvedValueOnce(head).mockRejectedValue(new Error('Run window expired'));
    const { result, failure } = await readCronReceipts('j', 101, read, []);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.gaps).toEqual(['history unavailable']);
    expect(result.entries).toEqual(head.entries);
    expect(failure).toEqual(new Error('Run window expired'));
  });

  it('marks legacy and Hermes partials and rejects non-advancing cursors', async () => {
    for (const page of [rows, { entries: head.entries, hasMore: false }, { ...head, nextOffset: 0 },
      { details: { runs: rows, partial: true, hasMore: false } }]) {
      const read = vi.fn(async () => page);
      const { result } = await readCronReceipts('j', 101, read, []);
      expect(result.partial).toBe(true);
      expect(result.entries.length).toBeGreaterThanOrEqual(10);
      expect(read).toHaveBeenCalledTimes(1);
    }
  });

  it('caps an endless feed and rechecks the head', async () => {
    const read = vi.fn(async ({ offset = 0 }) => ({ entries: [{ ts: 500 - offset }], nextOffset: offset + 1, hasMore: true }));
    const { result } = await readCronReceipts('j', 1, read, []);
    expect(read).toHaveBeenCalledTimes(11);
    expect(result.gaps).toContain('page limit');
  });

  it('collapses duplicate manual spawns without swallowing scheduler runs or distinct legacy sessions', async () => {
    const manual = { ...rows[0], action: 'spawned' };
    const old = { ts: 111, sessionId: 'a' };
    const { result } = await readCronReceipts('j', 100, async () => ({
      entries: [rows[0], old, { ...old, sessionId: 'b' }, { ...rows[0], jobId: 'other' }], hasMore: false,
    }), [manual, manual, old, old]);
    expect(result.entries).toHaveLength(5);
    expect(result.entries.filter(row => row.manual)).toHaveLength(2);
    expect(result.entries.some(row => row.jobId === 'other')).toBe(false);
    expect(result.partial).toBe(true);
  });
});
