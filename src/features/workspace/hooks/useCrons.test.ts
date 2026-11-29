import { describe, expect, it } from 'vitest';
import { normalizeCronJob } from './useCrons';

describe('normalizeCronJob', () => {
  it('preserves explicit root routing fields from the gateway', () => {
    const job = normalizeCronJob({
      id: 'cron-1',
      sessionTarget: 'main',
      sessionKey: 'agent:reviewer:main',
      payload: {
        kind: 'systemEvent',
        text: 'Reminder',
      },
      schedule: {
        kind: 'every',
        everyMs: 300000,
      },
      enabled: true,
    });

    expect(job.sessionTarget).toBe('main');
    expect(job.sessionKey).toBe('agent:reviewer:main');
    expect(job.agentId).toBeUndefined();
    expect(job.payloadKind).toBe('systemEvent');
    expect(job.message).toBe('Reminder');
  });

  it('leaves legacy jobs without a session key unassigned', () => {
    const job = normalizeCronJob({
      id: 'cron-2',
      payload: {
        kind: 'agentTurn',
        message: 'Summarize',
      },
      schedule: {
        kind: 'cron',
        expr: '0 9 * * *',
      },
      enabled: true,
    });

    expect(job.sessionTarget).toBeUndefined();
    expect(job.sessionKey).toBeUndefined();
  });

  it('keeps the agent the gateway runs a job under', () => {
    const job = normalizeCronJob({
      id: 'cron-3',
      agentId: 'linus',
      sessionKey: 'agent:linus:main',
      sessionTarget: 'isolated',
      payload: { kind: 'agentTurn', message: 'Review PRs' },
      schedule: { kind: 'every', everyMs: 3600000 },
      enabled: false,
    });

    expect(job.agentId).toBe('linus');
    expect(job.enabled).toBe(false);
  });
});
