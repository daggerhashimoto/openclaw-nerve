/**
 * Crons: seam for HS-03.
 *
 * HS-03 adds `cron.list`, `cron.runs`, `cron.add`, `cron.update`, `cron.remove` and `cron.run`
 * here, backed by Hermes `/api/jobs` only (one scheduler of record; nothing mirrored), through
 * hermes/jobs.ts, and flips their manifest entries. Until then the group advertises nothing and
 * Nerve's Crons tab shows its "unknown method: cron.list" notice.
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'cron',
  handlers: {},
});
