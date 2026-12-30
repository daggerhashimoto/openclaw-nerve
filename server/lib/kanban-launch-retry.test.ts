import { describe, expect, it } from 'vitest';
import { launchRetryCandidates } from './kanban-launch-retry.js';
import type { KanbanTask, TaskRunLink } from './kanban-store.js';

const since = 100_000;
const now = 200_000;
const proof: TaskRunLink = {
  status: 'error', sessionKey: 'kanban-root:proof', startedAt: 130_000, endedAt: 140_000,
  error: 'Spawn failed: sessions.create unavailable during gateway startup',
  launchRetry: { phase: 'create-transport-no-send', attempt: 0, taskVersion: 3, notBefore: now },
};
const candidate: KanbanTask = {
  id: 'card', creationId: 'creation-card', title: 'Review a draft', status: 'todo', priority: 'normal',
  createdBy: 'operator', assignee: 'agent:reviewer', createdAt: since, updatedAt: now - 60_000,
  version: 3, labels: [], columnOrder: 0, feedback: [], run: proof,
};

describe('automatic Kanban launch retry eligibility', () => {
  it('requires a free slot and done prerequisites', () => {
    const task = { ...candidate, prerequisiteIds: ['dependency'] };
    const dependency = { ...candidate, id: 'dependency', creationId: 'c-dependency', run: undefined };
    expect(launchRetryCandidates([task], since, now)).toEqual([]);
    expect(launchRetryCandidates([task, dependency], since, now)).toEqual([]);
    const done = { ...dependency, status: 'done' };
    expect(launchRetryCandidates([task, done], since, now)).toEqual([task]);
    expect(launchRetryCandidates([task, done, { ...dependency, id: 'other', status: 'in-progress' }], since, now)).toEqual([]);
  });

  it.each<[string, Partial<KanbanTask>]>([
    ['an unstarted card', { run: undefined }],
    ['a legacy failure with matching error text', { run: { ...proof, launchRetry: undefined } }],
    ['the same attempt after an edit', { version: 4 }],
    ['an explicit manual hold', { labels: ['no-retry'] }],
    ['a moved card', { status: 'backlog' }],
    ['a stopped run', { run: { ...proof, status: 'aborted' } }],
    ['a crash with only an in-flight claim', { run: { ...proof, launchRetry: { phase: 'launching', attempt: 1, taskVersion: 3 } } }],
    ['an uncertain send', { run: { ...proof, launchUnconfirmed: true } }],
    ['a known worker failure', { run: { ...proof, runId: 'run', childSessionKey: 'worker' } }],
    ['an unavailable result', { run: { ...proof, resultUnavailable: true } }],
  ])('leaves %s alone', (_name, fields) => {
    expect(launchRetryCandidates([{ ...candidate, ...fields }], since, now)).toEqual([]);
  });
});
