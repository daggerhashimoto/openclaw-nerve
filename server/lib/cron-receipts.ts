/** Read a recent window of a single visible job, without requesting all-jobs scope. */
type Row = Record<string, unknown>;
type FetchPage = (params: { id: string; limit: number; offset?: number }) => Promise<unknown>;

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);

function time(row: Row): number {
  for (const value of [row.ts, row.runAtMs, row.timestamp]) {
    const ms = typeof value === 'string' ? Date.parse(value) : value;
    if (typeof ms === 'number' && Number.isFinite(new Date(ms).getTime())) return ms;
  }
  return NaN;
}

function pageOf(value: unknown) {
  const outer = record(value) ? value : {};
  const inner = record(outer.details) ? outer.details : {};
  const entries = [value, outer.entries, outer.runs, inner.entries, inner.runs].find(Array.isArray);
  if (!entries) throw new Error('Invalid cron run page');
  return { ...outer, ...inner, entries: entries as unknown[] } as Row & { entries: unknown[] };
}

function identity(jobId: string, row: Row) {
  // A spawned manual session isn't proof that a scheduler execution finished.
  // Without a run id, time alone can collapse unrelated sessions or conflicting receipts.
  const id = typeof row.runId === 'string' ? row.runId.trim() : '';
  // Hermes names a run by its session only. Its delivery facts leave the row once a later run
  // exists, so they cannot be part of what makes it the same run. A session can hold several runs.
  const session = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
  if (!id && session) return JSON.stringify([jobId, row.manual === true, session, time(row), row.runAtMs]);
  return JSON.stringify([jobId, row.manual === true, id || [
    time(row), row.runAtMs, row.sessionKey, row.childSessionKey, row.action,
    row.status, row.summary, row.error, row.durationMs, row.completionStatus,
    row.deliveryStatus, row.delivered, row.triggerFired, row.result,
  ]]);
}

export async function readCronReceipts(id: string, since: number | undefined, fetchPage: FetchPage, manual: Row[]) {
  const rows = new Map<string, Row>();
  const gaps = new Set<string>();
  let failure: unknown;
  let head = '';
  let firstTotal: unknown;
  let offset = 0;
  let pages = 0;
  let hasMore = false;
  let previous = Infinity;
  const read = async (start: number) => pageOf(await fetchPage({ id, limit: PAGE_SIZE, ...(start ? { offset: start } : {}) }));
  const collect = (entries: unknown[], source: 'manual' | 'gateway' | 'recheck') => {
    let added = 0;
    for (const value of entries) {
      if (!record(value) || (value.jobId !== undefined && value.jobId !== id) || !Number.isFinite(time(value))) {
        gaps.add('invalid record');
        continue;
      }
      const row = source === 'manual' ? { ...value, manual: true } : value;
      const key = identity(id, row);
      if (source === 'gateway') {
        if (time(row) > previous || rows.has(key)) gaps.add('overlapping or reordered pages');
        previous = time(row);
      }
      if (!rows.has(key)) added++;
      if (!rows.has(key) || source === 'recheck') rows.set(key, row);
    }
    return added;
  };

  for (let index = 0; index < MAX_PAGES; index++) {
    try {
      const page = await read(offset);
      if (!index) {
        head = JSON.stringify(page.entries);
        firstTotal = page.total;
      }
      if (page.entries.length > PAGE_SIZE) {
        gaps.add('oversized page');
        page.entries = page.entries.slice(0, PAGE_SIZE);
      }
      if (page.partial === true || page.truncated === true) gaps.add('source incomplete');
      if (page.total !== firstTotal || (page.offset !== undefined && page.offset !== offset)) gaps.add('history changed');
      const added = collect(page.entries, 'gateway');
      pages++;
      const next = offset + page.entries.length;
      const counted = typeof page.total === 'number' && Number.isSafeInteger(page.total) && page.total >= 0;
      hasMore = page.hasMore === true || (counted && Number(page.total) > next);
      if (counted && (next > Number(page.total) || (typeof page.hasMore === 'boolean' && page.hasMore !== (next < Number(page.total))))) {
        gaps.add('inconsistent pagination');
      }
      if ((typeof page.hasMore !== 'boolean' && !counted) ||
          (!index && !hasMore && page.entries.length === 10 && (!counted || page.limit !== PAGE_SIZE))) {
        gaps.add('legacy history');
      }
      if (!hasMore || (since !== undefined && previous < since)) break;
      if (since === undefined) {
        gaps.add('recent page only');
        break;
      }
      if (!added || page.nextOffset !== next || page.offset !== undefined && page.offset !== offset) {
        gaps.add('invalid pagination');
        break;
      }
      if (index + 1 === MAX_PAGES) {
        gaps.add('page limit');
        break;
      }
      offset = next;
    } catch (err) {
      failure = err;
      gaps.add('history unavailable');
      break;
    }
  }

  // Offset pagination is not a snapshot. Keep newly arrived receipts, but never
  // claim full coverage if the first page moved or cannot be checked again.
  // One page alone is a snapshot and needs no check.
  if (pages > 1) {
    try {
      const check = await read(0);
      if (check.partial === true || check.truncated === true) gaps.add('source incomplete');
      if (JSON.stringify(check.entries) !== head || check.total !== firstTotal) {
        gaps.add('history changed');
        collect(check.entries.slice(0, PAGE_SIZE), 'recheck');
      }
    } catch (err) {
      failure ??= err;
      gaps.add('head not verified');
    }
  }
  collect(manual, 'manual');
  const sorted = [...rows.values()].sort((a, b) => time(b) - time(a));
  const limit = since === undefined ? PAGE_SIZE : PAGE_SIZE * (MAX_PAGES + 1);
  if (sorted.length > limit) gaps.add('record limit');
  const entries = sorted.slice(0, limit);
  return {
    failure,
    result: {
      entries, total: entries.length, offset: 0, limit,
      hasMore: hasMore || sorted.length > limit, nextOffset: null,
      partial: gaps.size > 0, gaps: [...gaps],
    },
  };
}
