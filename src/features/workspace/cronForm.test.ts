/** Tests for what the cron form knows of a job and what a save sends. */
import { describe, expect, it } from 'vitest';
import { cronChanges, cronFormOf, rebaseCronForm, type CronForm } from './cronForm';
import { normalizeCronJob } from './hooks/useCrons';
import { agentTurn, JOBS, rawJob, type Raw } from './cronJobs.testdata';

/**
 * What OpenClaw 2026.12.17 makes of a change (`applyJobPatch`, `mergeCronPayload` and
 * `mergeCronDelivery` in its src/cron/service), for the parts of a job Nerve can send.
 */
function gatewayMerge(job: Raw, patch: Raw): Raw {
  const next = structuredClone(job);
  const was = job.schedule as Raw;
  for (const key of ['name', 'displayName', 'enabled', 'schedule', 'sessionTarget'] as const) if (patch[key] !== undefined) next[key] = patch[key];
  // A new expression without a word about its spread gets the gateway's own: five minutes at the top of an hour.
  const schedule = next.schedule as Raw;
  if (patch.schedule && schedule.kind === 'cron' && schedule.staggerMs === undefined) {
    const staggerMs = was.kind === 'cron' && was.expr === schedule.expr ? was.staggerMs : /^0 \* /.test(String(schedule.expr)) ? 300_000 : undefined;
    next.schedule = { ...schedule, ...(staggerMs === undefined ? {} : { staggerMs }) };
  }
  if (patch.payload) {
    const change = patch.payload as Raw;
    const old = next.payload as Raw;
    const payload: Raw = change.kind === old.kind ? { ...old } : { ...(old.toolsAllow ? { toolsAllow: old.toolsAllow } : {}) };
    for (const [key, value] of Object.entries(change)) {
      if (value === null) delete payload[key];
      else payload[key] = value;
    }
    next.payload = payload;
  }
  if (patch.delivery) {
    const change = patch.delivery as Raw;
    const old = (next.delivery ?? {}) as Raw;
    const delivery: Raw = { ...old };
    if (change.mode && change.mode !== old.mode && old.mode === 'webhook') delete delivery.to;
    for (const [key, value] of Object.entries(change)) {
      if (value === null) delete delivery[key];
      else delivery[key] = value;
    }
    if ('to' in change && delivery.to !== old.to) delete delivery.threadId;
    if ('channel' in change && delivery.channel !== old.channel) delete delivery.accountId;
    next.delivery = delivery;
  }
  if (next.sessionTarget === 'main' && (next.payload as Raw).kind !== 'agentTurn') delete next.delivery;
  return next;
}

/** The job after the operator made `edit` in the form and saved. */
function save(raw: Raw, edit: Partial<CronForm>): { sent: Raw; after: Raw } {
  const job = normalizeCronJob(raw);
  const built = cronChanges(job, { ...cronFormOf(job), ...edit });
  if ('error' in built) throw new Error(built.error);
  return { sent: built.changes, after: gatewayMerge(raw, built.changes) };
}

describe('the form of a job', () => {
  const formOf = (kind: string) => cronFormOf(normalizeCronJob(rawJob(kind)));

  it('shows the name people see, the local minute of a one-shot job, and a model without its account', () => {
    expect(formOf('a job with a name for people').name).toBe('Daily digest');
    expect(formOf('a private run')).toMatchObject({ name: 'Digest', at: '', model: '' });
    const at = new Date('2027-01-02T03:04:05.678Z');
    const minute = new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    expect(formOf('a run in the context of a chat')).toMatchObject({ scheduleKind: 'at', at: minute });
    expect(formOf('a run in its own conversation')).toMatchObject({ scheduleKind: 'cron', expr: '0 9 * * *', tz: 'Europe/Istanbul', model: 'anthropic/claude-opus-5-5' });
  });

  it('has no field for a schedule or a kind of work it cannot edit', () => {
    expect(formOf('a job that waits for a command to end').scheduleKind).toBeNull();
    expect(formOf('a job that follows a stream').scheduleKind).toBeNull();
    expect(formOf('a command').payloadKind).toBeNull();
    expect(formOf('a script').payloadKind).toBeNull();
  });
});

describe('saving an edit', () => {
  it('does not take blank space around a text for a change', () => {
    const raw = rawJob('a private run');
    const padded = { ...raw, name: ' Digest', payload: { ...(raw.payload as Raw), message: 'Look at the inbox.\n' } };
    expect(save(padded, { name: 'Digest ', message: '  Look at the inbox.' }).sent).toEqual({});
  });

  it.each(Object.keys(JOBS))('sends nothing for %s when nothing was changed', (kind) => {
    expect(save(rawJob(kind), {}).sent).toEqual({});
  });

  it.each(Object.keys(JOBS))('gives %s another name and leaves the rest as it was', (kind) => {
    const { sent, after } = save(rawJob(kind), { name: ' Morning digest ' });
    // The name that the lists show, so that the new one shows too.
    const change = rawJob(kind).displayName ? { displayName: 'Morning digest' } : { name: 'Morning digest' };
    expect(sent).toEqual(change);
    expect(after).toEqual({ ...rawJob(kind), ...change });
  });

  const agentJobs = Object.keys(JOBS).filter((kind) => (JOBS[kind].payload as Raw).kind === 'agentTurn');
  it.each(agentJobs)('changes only the prompt of %s', (kind) => {
    const raw = rawJob(kind);
    const { after } = save(raw, { message: 'Look at the calendar.' });
    const payload = raw.payload as Raw;
    expect(after).toEqual({ ...raw, payload: { ...payload, message: String(payload.message).replace('inbox', 'calendar') } });
  });

  it.each(agentJobs)('changes only the model of %s, also back to the default', (kind) => {
    const raw = rawJob(kind);
    const rest = { ...(raw.payload as Raw) };
    const pin = String(rest.model ?? '').split('@')[1];
    delete rest.model;
    expect(save(raw, { model: 'anthropic/claude-sonnet-5-5' }).after)
      .toEqual({ ...raw, payload: { ...rest, model: `anthropic/claude-sonnet-5-5${pin ? `@${pin}` : ''}` } });
    const pinned = { ...raw, payload: { ...rest, model: 'anthropic/claude-opus-5-5@anthropic:default' } };
    expect(save(pinned, { model: '' }).after).toEqual({ ...raw, payload: rest });
  });

  it.each(Object.keys(JOBS))('changes only the time of %s, where it has fields for it', (kind) => {
    const raw = rawJob(kind);
    if (cronFormOf(normalizeCronJob(raw)).scheduleKind === null) return;
    expect(save(raw, { scheduleKind: 'cron', expr: ' 30 8 * * 1-5 ', tz: 'Asia/Tokyo' }).after)
      .toEqual({ ...raw, schedule: { kind: 'cron', expr: '30 8 * * 1-5', tz: 'Asia/Tokyo', ...('staggerMs' in (raw.schedule as Raw) ? { staggerMs: 0 } : {}) } });
  });

  it('keeps the start of an interval, and the seconds of a time nobody touched', () => {
    expect(save(rawJob('a private run'), { everyMs: '7200000' }).sent)
      .toEqual({ schedule: { kind: 'every', everyMs: 7_200_000, anchorMs: 1_700_000_000_000 } });
    const once = rawJob('a run in the context of a chat');
    expect(save(once, { name: 'Once' }).sent).not.toHaveProperty('schedule');
    expect(save(once, { at: '2027-01-03T10:00' }).sent).toEqual({ schedule: { kind: 'at', at: new Date('2027-01-03T10:00').toISOString() } });
  });

  it('keeps how exact the start of a job is when its time changes', () => {
    const raw = rawJob('a run in its own conversation');
    expect(save(raw, { expr: '0 * * * *' }).after.schedule).toEqual({ kind: 'cron', expr: '0 * * * *', tz: 'Europe/Istanbul', staggerMs: 0 });
  });

  it('gives a job to another agent, and leaves an untouched one where it is', () => {
    const raw = rawJob('a run in the context of a chat');
    expect(save(raw, { agent: 'kim' }).sent).toEqual({ sessionKey: 'agent:kim:main' });
    expect(cronFormOf(normalizeCronJob(raw)).agent).toBe('linus');
    // A job that names nobody runs as the gateway's default, and the form says who that is without pinning it
    expect(save({ ...rawJob('a private run'), effectiveAgentId: 'main' }, { agent: 'main' }).sent).toEqual({});
  });

  it('changes the effort and the time limit alone, and clears them with null', () => {
    const raw = rawJob('a private run');
    expect(save(raw, { thinking: 'low' }).sent).toEqual({ payload: { kind: 'agentTurn', thinking: 'low' } });
    expect(save(raw, { timeout: '1800' }).sent).toEqual({ payload: { kind: 'agentTurn', timeoutSeconds: 1800 } });
    const { thinking, timeoutSeconds, ...rest } = raw.payload as Raw;
    expect([thinking, timeoutSeconds]).toEqual(['high', 900]);
    expect(save(raw, { thinking: '', timeout: '' }).after).toEqual({ ...raw, payload: rest });
  });

  it('keeps the old name when the field was cleared', () => {
    expect(save(rawJob('a private run'), { name: '  ' }).sent).toEqual({});
  });

  it('moves a job to the main chat only when it becomes an event, and back to a private run', () => {
    const raw = rawJob('a run in its own conversation');
    expect(save(raw, { payloadKind: 'systemEvent', message: 'Standup.' }).after).toEqual({
      id: 'job-1', name: 'Digest', enabled: true, configRevision: 'r1',
      schedule: raw.schedule, sessionTarget: 'main', payload: { kind: 'systemEvent', text: 'Standup.' },
    });
    // The same words, now posted instead of sent to an agent
    expect(save(rawJob('a private run'), { payloadKind: 'systemEvent' }).after.payload).toMatchObject({ kind: 'systemEvent', text: 'Look at the inbox.' });
    expect(save(rawJob('an event'), { payloadKind: 'agentTurn', model: 'openai/gpt-6-luna' }).after).toMatchObject({
      sessionTarget: 'isolated', payload: { kind: 'agentTurn', message: 'Standup.', model: 'openai/gpt-6-luna' }, delivery: { mode: 'none' },
    });
    expect(save(rawJob('an event'), { message: 'Standup in five minutes.' }).sent).toEqual({ payload: { kind: 'systemEvent', text: 'Standup in five minutes.' } });
  });

  describe('delivery', () => {
    it('changes the recipient and lets OpenClaw send', () => {
      const raw = rawJob('a run in its own conversation');
      expect(save(raw, { to: ' @kim ' }).after).toEqual({ ...raw, delivery: { mode: 'announce', channel: 'telegram', to: '@kim', accountId: 'bot-2', bestEffort: true } });
      expect(save(raw, { to: '' }).after).toMatchObject({ delivery: { mode: 'announce', channel: 'telegram' } });
      expect((save(raw, { to: '' }).after.delivery as Raw)).not.toHaveProperty('to');
    });

    it('changes the recipient of a job that names no channel, without asking for one', () => {
      const raw = { ...rawJob('a private run'), delivery: { mode: 'announce' } };
      expect(save(raw, { to: '@kim' }).sent).toEqual({ delivery: { mode: 'announce', to: '@kim' } });
    });

    it('gives a job that found its owner by itself an address', () => {
      expect(save(rawJob('a run in the context of a chat'), { channel: 'signal', to: '+90' }).after.delivery).toEqual({ mode: 'announce', channel: 'signal', to: '+90' });
      // The gateway refuses a recipient beside the owner
      expect(save(rawJob('a run in the context of a chat'), { to: '+90' }).after.delivery).toEqual({ mode: 'announce', to: '+90' });
    });

    it('replaces a webhook only when the operator picks something else', () => {
      const raw = rawJob('a job with a webhook');
      expect(cronFormOf(normalizeCronJob(raw))).toMatchObject({ deliveryMode: 'webhook', to: '' });
      const event = { ...rawJob('an event'), delivery: raw.delivery };
      expect(save(event, { payloadKind: 'agentTurn' }).sent).not.toHaveProperty('delivery');
      expect(save(raw, { deliveryMode: 'none' }).after.delivery).toEqual({ mode: 'none' });
      expect(save(raw, { deliveryMode: 'announce', channel: 'slack', to: '#ops' }).after.delivery).toEqual({ mode: 'announce', channel: 'slack', to: '#ops' });
    });

    it('hands a job that sent its own result over to OpenClaw once its delivery changes', () => {
      const raw = rawJob('a job Nerve once made to send its own result');
      expect(cronFormOf(normalizeCronJob(raw))).toMatchObject({ message: 'Look at the inbox.', deliveryMode: 'announce', channel: 'telegram', to: '@sam' });
      expect(save(raw, { to: '@kim' }).sent).toEqual({ delivery: { mode: 'announce', channel: 'telegram', to: '@kim' }, payload: { kind: 'agentTurn', message: 'Look at the inbox.' } });
      expect(save(raw, { deliveryMode: 'none' }).sent).toEqual({ delivery: { mode: 'none' }, payload: { kind: 'agentTurn', message: 'Look at the inbox.' } });
    });

    it.each<[string, string, string, string]>([
      ['a recipient with parentheses', 'Send the result using the message tool (channel=irc, target=#ops(team)). Keep the message concise. After sending, respond with only: NO_REPLY', 'irc', '#ops(team)'],
      ['the first wording', 'After completing the task, send the result using the message tool (channel=whatsapp, target=+905551234567)', 'whatsapp', '+905551234567'],
      ['a shorter wording', 'Send the result using the message tool (channel=slack, target=#daily). Keep the message short.', 'slack', '#daily'],
    ])('knows the send line in %s, and keeps it word for word', (_, line, channel, to) => {
      const raw = { ...rawJob('a private run'), payload: agentTurn({ message: `Look at the inbox.\n\n${line}` }) };
      expect(cronFormOf(normalizeCronJob(raw))).toMatchObject({ message: 'Look at the inbox.', deliveryMode: 'announce', channel, to });
      expect(save(raw, { message: 'Look twice.' }).sent).toEqual({ payload: { kind: 'agentTurn', message: `Look twice.\n\n${line}` } });
    });

    it('leaves a send line it cannot read in the prompt', () => {
      const message = 'Look at the inbox.\n\nSend the result using the message tool to the team chat.';
      expect(cronFormOf(normalizeCronJob({ ...rawJob('a private run'), payload: agentTurn({ message }) }))).toMatchObject({ message, deliveryMode: 'none' });
    });

    it('takes a send line with other words after it for part of the prompt, so nothing hides or goes', () => {
      const message = 'Look at the inbox.\n\nSend the result using the message tool (channel=telegram, target=@sam). Then update the log file.';
      const raw = { ...rawJob('a private run'), payload: agentTurn({ message }) };
      expect(cronFormOf(normalizeCronJob(raw))).toMatchObject({ message, deliveryMode: 'none' });
    });

    it('changes the delivery of a command too', () => {
      const raw = rawJob('a command');
      expect(save(raw, { deliveryMode: 'none' }).after).toEqual({ ...raw, delivery: { mode: 'none', channel: 'telegram', to: '@sam' } });
    });
  });

  it.each<[string, string, Partial<CronForm>, RegExp]>([
    ['an empty prompt', 'a private run', { message: ' ' }, /prompt is required/],
    ['an empty expression', 'a private run', { scheduleKind: 'cron', expr: '' }, /expression required/],
    ['a missing date', 'a private run', { scheduleKind: 'at' }, /Date\/time required/],
    ['a date that is none', 'a private run', { scheduleKind: 'at', at: 'soon' }, /valid date/],
    ['a delivery without a channel', 'a private run', { deliveryMode: 'announce' }, /Select a delivery channel/],
    ['a channel that was taken away', 'a run in its own conversation', { channel: '' }, /Select a delivery channel/],
    ['a model the pinned account does not serve', 'a run in its own conversation', { model: 'openai/gpt-6-luna' }, /pinned to the account/],
  ])('refuses %s', (_, kind, edit, reason) => {
    const job = normalizeCronJob(rawJob(kind));
    expect(cronChanges(job, { ...cronFormOf(job), ...edit })).toEqual({ error: expect.stringMatching(reason) });
  });
});

describe('a new job', () => {
  const create = (edit: Partial<CronForm>) => cronChanges(null, { ...cronFormOf(null), ...edit });

  it('is sent whole', () => {
    expect(create({ name: 'Digest', message: ' Look at the inbox. ', model: 'openai/gpt-6-luna', deliveryMode: 'announce', channel: 'telegram', to: '@sam' })).toEqual({ changes: {
      name: 'Digest', schedule: { kind: 'every', everyMs: 3_600_000 }, sessionTarget: 'isolated',
      payload: { kind: 'agentTurn', message: 'Look at the inbox.', model: 'openai/gpt-6-luna' }, delivery: { mode: 'announce', channel: 'telegram', to: '@sam' },
    } });
    expect(create({ message: 'Look.' })).toEqual({ changes: {
      schedule: { kind: 'every', everyMs: 3_600_000 }, sessionTarget: 'isolated', payload: { kind: 'agentTurn', message: 'Look.' }, delivery: { mode: 'none' },
    } });
    expect(create({ message: 'Look.', agent: 'kim', thinking: 'high', timeout: '300' })).toMatchObject({ changes: {
      sessionKey: 'agent:kim:main', payload: { kind: 'agentTurn', message: 'Look.', thinking: 'high', timeoutSeconds: 300 },
    } });
    expect(create({ message: 'Standup.', payloadKind: 'systemEvent', scheduleKind: 'cron' })).toEqual({ changes: {
      schedule: { kind: 'cron', expr: '0 9 * * *' }, sessionTarget: 'main', payload: { kind: 'systemEvent', text: 'Standup.' },
    } });
    expect(create({})).toEqual({ error: 'Message/prompt is required' });
    expect(create({ message: 'Look.', deliveryMode: 'announce' })).toEqual({ error: expect.stringContaining('Select a delivery channel') });
  });
});

describe('a job that was changed while it was open', () => {
  const opened = normalizeCronJob(rawJob('a run in its own conversation'));
  const latestWith = (change: Raw) => normalizeCronJob({ ...gatewayMerge(rawJob('a run in its own conversation'), change), configRevision: 'r2' });
  const formWith = (edit: Partial<CronForm>) => ({ ...cronFormOf(opened), ...edit });

  it("takes the operator's change on top of what somebody else changed elsewhere", () => {
    const latest = latestWith({ enabled: false, payload: { kind: 'agentTurn', message: 'Theirs.' }, schedule: { kind: 'every', everyMs: 600_000 } });
    const { form, clashes } = rebaseCronForm(opened, latest, formWith({ name: 'Mine' }));
    expect(clashes).toEqual([]);
    expect(form).toMatchObject({ name: 'Mine', message: 'Theirs.', scheduleKind: 'every', everyMs: '600000' });
    expect(cronChanges(latest, form)).toEqual({ changes: { name: 'Mine' } });
  });

  it('names every part that both changed, and keeps what the operator typed', () => {
    const latest = latestWith({ name: 'Theirs', payload: { kind: 'agentTurn', message: 'Theirs.' }, schedule: { kind: 'cron', expr: '0 7 * * *' } });
    const { form, clashes } = rebaseCronForm(opened, latest, formWith({ message: 'Mine.', scheduleKind: 'every', everyMs: '900000' }));
    expect(clashes).toEqual(['schedule', 'prompt']);
    expect(form).toMatchObject({ name: 'Theirs', message: 'Mine.', scheduleKind: 'every', everyMs: '900000' });
  });

  it.each<[string, Raw, Partial<CronForm>, string]>([
    ['the model of a job that is an event now', { payload: { kind: 'systemEvent', text: 'Standup.' }, sessionTarget: 'main' }, { model: 'openai/gpt-6-luna' }, 'model'],
    ['the time limit of a job that is an event now', { payload: { kind: 'systemEvent', text: 'Standup.' }, sessionTarget: 'main' }, { timeout: '60' }, 'time limit'],
    ['the delivery of a job that is an event now', { payload: { kind: 'systemEvent', text: 'Standup.' }, sessionTarget: 'main' }, { to: '@kim' }, 'delivery'],
    ['the prompt of a job that runs a command now', { payload: { kind: 'command', argv: ['make'] } }, { message: 'Mine.' }, 'prompt'],
    ['the time of a job that waits for a command now', { schedule: { kind: 'on-exit', command: 'make' } }, { expr: '0 7 * * *' }, 'schedule'],
  ])('says that %s is gone', (_, change, edit, part) => {
    const latest = latestWith(change);
    const { form, clashes, gone } = rebaseCronForm(opened, latest, formWith({ name: 'Mine', ...edit }));
    expect({ clashes, gone }).toEqual({ clashes: [], gone: [part] });
    expect(cronChanges(latest, form)).toEqual({ changes: { name: 'Mine' } });
  });

  it('has nothing left to ask or to save when both made the same change', () => {
    const latest = latestWith({ delivery: { to: '@kim' } });
    const { form, clashes } = rebaseCronForm(opened, latest, formWith({ to: '@kim' }));
    expect(clashes).toEqual([]);
    expect(cronChanges(latest, form)).toEqual({ changes: {} });
  });
});
