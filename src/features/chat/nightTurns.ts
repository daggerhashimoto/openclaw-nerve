import { touchedPaths } from './edit-blocks';
import { isBlankAssistantRow, type ChatMsg } from './types';

export function isWorkStep(row: ChatMsg): boolean {
  if (row.agentMessage) return false;
  return row.role === 'tool' || row.role === 'toolResult'
    || (row.role === 'assistant' && !!(row.isThinking || row.intermediate) && !row.delivered && !row.questionSummary);
}

export function canPin(row: ChatMsg): boolean {
  return (row.role === 'user' || row.role === 'assistant')
    && !isWorkStep(row) && !row.streaming && !row.pending && !row.questionSummary && !row.isSystemNotification && !isBlankAssistantRow(row);
}

// Keep text out of storage. Prefer ids that survive reconciliation of live and persisted rows.
export function messageKey(row: ChatMsg): string {
  if (row.terminalRunId && row.terminalPart !== undefined) {
    return 'assistant-part/' + row.terminalPart + '/' + row.terminalRunId;
  }
  const id = row.role === 'user'
    ? row.tempId || row.idempotencyKey?.replace(/:user$/, '')
    : row.terminalRunId || row.liveFinal?.runId || row.idempotencyKey || row.tempId;
  if (id) return row.role + '/' + id;
  if (row.msgId?.startsWith('h-')) return row.msgId;
  let hash = 0;
  for (const ch of row.rawText.slice(0, 512)) hash = Math.imul(hash, 31) + ch.charCodeAt(0) | 0;
  return [row.role, row.timestamp.getTime(), hash].join('/');
}

export function summarizeSteps(rows: ChatMsg[], includeFiles = true) {
  const names = new Map<string, number>();
  const files = new Set<string>();
  let calls = 0;
  let failed = 0;
  for (const row of rows) {
    if (row.role !== 'tool' && row.role !== 'toolResult') continue;
    for (const entry of row.toolGroup ?? [{ rawText: row.rawText, error: row.toolError }]) {
      const name = /^\*\*tool:\*\*\s*`([^`\n]+)`/.exec(entry.rawText)?.[1];
      if (entry.error) failed++;
      if (!name && (row.role === 'toolResult' || entry.rawText.startsWith('**tool result:**'))) continue;
      calls++;
      if (!name) continue;
      names.set(name, (names.get(name) ?? 0) + 1);
      if (!includeFiles || entry.error || !/^(edit|write|apply_patch)$/i.test(name)) continue;
      for (const path of touchedPaths(entry.rawText)) files.add(path);
    }
  }
  return { names, files: [...files], calls, failed };
}

export interface TurnSummary extends ReturnType<typeof summarizeSteps> {
  elapsed: string | null;
}

/** Count only tool calls in this turn. A delivery or a second answer ends attribution. */
export function completedTurns(rows: ChatMsg[]) {
  const turns = new Map<number, TurnSummary>();
  let start: number | undefined;
  let steps: ChatMsg[] = [];
  for (const [i, row] of rows.entries()) {
    if (row.role === 'user') {
      steps = [];
      start = row.timestamp.getTime();
    } else if (isWorkStep(row) || row.role === 'tool') {
      steps.push(row);
    } else if (row.role === 'assistant' && !row.streaming && !row.questionSummary && !isBlankAssistantRow(row)) {
      if (!row.delivered && (start !== undefined || steps.length)) {
        const duration = start === undefined ? 0 : row.timestamp.getTime() - start;
        const seconds = Math.round(duration / 1000);
        const elapsed = duration <= 0 || !Number.isFinite(seconds) ? null
          : seconds < 1 ? '<1s' : seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
        const stats = summarizeSteps(steps);
        if (elapsed || stats.calls || stats.failed) turns.set(i, { ...stats, elapsed });
      }
      start = undefined;
      steps = [];
    }
  }
  return turns;
}
