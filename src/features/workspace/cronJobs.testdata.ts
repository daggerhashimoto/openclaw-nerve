/** Jobs of every kind the gateway keeps, for the tests of the cron form. */

export type Raw = Record<string, unknown>;

export const SEND_LINE = '\n\nSend the result using the message tool (channel=telegram, target=@sam). Keep the message concise. After sending, respond with only: NO_REPLY';

export const agentTurn = (more: Raw = {}): Raw => ({ kind: 'agentTurn', message: 'Look at the inbox.', ...more });
export const JOBS: Record<string, Raw> = {
  'a private run': { sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 3_600_000, anchorMs: 1_700_000_000_000 }, payload: agentTurn({ thinking: 'high', timeoutSeconds: 900, toolsAllow: ['exec'], fallbacks: ['a/b'], lightContext: true }), delivery: { mode: 'none' } },
  'a run in its own conversation': { sessionTarget: 'session:diary', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Europe/Istanbul', staggerMs: 0 }, payload: agentTurn({ model: 'anthropic/claude-opus-5-5@anthropic:default' }), delivery: { mode: 'announce', channel: 'telegram', to: '@sam', accountId: 'bot-2', threadId: 7, bestEffort: true } },
  'a run in the context of a chat': { sessionTarget: 'current', sessionKey: 'agent:linus:main', agentId: 'linus', schedule: { kind: 'at', at: '2027-01-02T03:04:05.678Z' }, payload: agentTurn(), delivery: { mode: 'announce', target: 'owner' }, deleteAfterRun: true },
  'a job that announces wherever the last message came from': { sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 600_000 }, payload: agentTurn(), delivery: { mode: 'announce', channel: 'last' } },
  'a job with a webhook': { sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 600_000 }, payload: agentTurn(), delivery: { mode: 'webhook', to: 'https://example.com/hook' } },
  'a job with a name for people': { displayName: 'Daily digest', sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 600_000 }, payload: agentTurn(), delivery: { mode: 'none' } },
  'a paused job': { enabled: false, sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 600_000 }, payload: agentTurn(), delivery: { mode: 'none' } },
  'a job Nerve once made to send its own result': { sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 600_000 }, payload: agentTurn({ message: `Look at the inbox.${SEND_LINE}` }), delivery: { mode: 'none' } },
  'an event': { sessionTarget: 'main', schedule: { kind: 'cron', expr: '0 9 * * 1' }, payload: { kind: 'systemEvent', text: 'Standup.' } },
  'a command': { sessionTarget: 'isolated', schedule: { kind: 'cron', expr: '*/5 * * * *' }, payload: { kind: 'command', argv: ['node', 'check.mjs'], cwd: '/srv', env: { A: '1' } }, delivery: { mode: 'announce', channel: 'telegram', to: '@sam' } },
  'a script': { sessionTarget: 'isolated', schedule: { kind: 'every', everyMs: 600_000 }, payload: { kind: 'script', script: 'return 1', toolBudget: 5 }, delivery: { mode: 'none' } },
  'a job that waits for a command to end': { sessionTarget: 'isolated', schedule: { kind: 'on-exit', command: ['make'] }, payload: agentTurn(), delivery: { mode: 'none' }, trigger: { script: 'return { fire: true }' } },
  'a job that follows a stream': { sessionTarget: 'isolated', schedule: { kind: 'stream', command: ['tail', '-F', 'x'] }, payload: agentTurn(), delivery: { mode: 'none' } },
};
export const rawJob = (kind: string): Raw => ({ id: 'job-1', name: 'Digest', enabled: true, configRevision: 'r1', ...structuredClone(JOBS[kind]) });
