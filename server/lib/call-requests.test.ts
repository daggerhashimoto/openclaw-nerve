/** Tests for the agent → operator call request store (ring window, policy, persistence). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addCallRequestNotifier,
  buildCallDeepLink,
  buildCallPolicy,
  CallRequestStore,
  isWithinQuietHours,
  parseQuietHours,
  type CallPolicy,
  type CallRequestNotifier,
} from './call-requests.js';

const NOON_UTC = Date.UTC(2026, 10, 28, 12, 0, 0);
const LATE_UTC = Date.UTC(2026, 10, 28, 23, 30, 0);

function policy(overrides: Partial<CallPolicy> = {}): CallPolicy {
  return {
    ringMs: 45_000,
    maxPerHour: 3,
    quietHours: parseQuietHours('23:00-08:00'),
    timeZone: 'UTC',
    ...overrides,
  };
}

const CALL = { agentId: 'linus', sessionKey: 'agent:linus:main', reason: 'The deploy is blocked on a decision.' };

describe('CallRequestStore', () => {
  let stores: CallRequestStore[] = [];
  let unregister: Array<() => void> = [];
  let tmpDir: string | null = null;

  function makeStore(options: { dataDir?: string; policy?: CallPolicy } = {}) {
    const store = new CallRequestStore({ dataDir: options.dataDir, policy: options.policy ?? policy() });
    stores.push(store);
    return store;
  }

  function spyNotifier() {
    const notifier = {
      onIncomingCall: vi.fn(),
      onCallRequestEnded: vi.fn(),
      onCallRequestUpdated: vi.fn(),
    } satisfies CallRequestNotifier;
    unregister.push(addCallRequestNotifier(notifier));
    return notifier;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOON_UTC });
  });

  afterEach(() => {
    for (const store of stores) store.dispose();
    stores = [];
    for (const fn of unregister) fn();
    unregister = [];
    vi.useRealTimers();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it('rings, then becomes missed after the ring window', async () => {
    const notifier = spyNotifier();
    const store = makeStore();

    const result = store.create(CALL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { request } = result;
    expect(request).toMatchObject({
      agentId: 'linus',
      sessionKey: 'agent:linus:main',
      state: 'ringing',
      urgency: 'normal',
      createdAt: NOON_UTC,
      ringUntil: NOON_UTC + 45_000,
    });
    expect(request.id).toMatch(/^call_[A-Za-z0-9_-]+$/);
    expect(notifier.onIncomingCall).toHaveBeenCalledTimes(1);
    expect(store.getActive()?.id).toBe(request.id);

    const waiting = store.waitForResolution(request.id, 60_000);
    vi.advanceTimersByTime(44_999);
    expect(store.get(request.id)?.state).toBe('ringing');
    vi.advanceTimersByTime(1);

    const resolved = await waiting;
    expect(resolved?.state).toBe('missed');
    expect(resolved?.endedAt).toBe(NOON_UTC + 45_000);
    expect(store.getActive()).toBeNull();
    expect(notifier.onCallRequestEnded).toHaveBeenCalledTimes(1);
    expect(notifier.onCallRequestEnded.mock.calls[0][0]).toMatchObject({ id: request.id, state: 'missed' });
    expect(store.listMissed().map((entry) => entry.id)).toEqual([request.id]);
    expect(store.unseenMissedCount()).toBe(1);
  });

  it('answers a ringing call once and stops the ring timer', async () => {
    const notifier = spyNotifier();
    const store = makeStore();
    const created = store.create(CALL);
    if (!created.ok) throw new Error('expected a request');

    const waiting = store.waitForResolution(created.request.id, 60_000);
    vi.advanceTimersByTime(10_000);
    const answered = store.answer(created.request.id);
    expect(answered).toMatchObject({ ok: true, request: { state: 'answered', endedAt: NOON_UTC + 10_000 } });
    expect((await waiting)?.state).toBe('answered');

    vi.advanceTimersByTime(60_000);
    expect(store.get(created.request.id)?.state).toBe('answered');
    expect(notifier.onCallRequestEnded).toHaveBeenCalledTimes(1);

    expect(store.decline(created.request.id)).toMatchObject({ ok: false, code: 'not_ringing' });
    expect(store.answer('call_unknownunknown')).toEqual({ ok: false, code: 'not_found' });
    expect(store.listMissed()).toEqual([]);
  });

  it('declines and cancels only while ringing', () => {
    const store = makeStore({ policy: policy({ maxPerHour: 10 }) });
    const first = store.create(CALL);
    if (!first.ok) throw new Error('expected a request');
    expect(store.decline(first.request.id)).toMatchObject({ ok: true, request: { state: 'declined' } });
    expect(store.cancel(first.request.id)).toMatchObject({ ok: false, code: 'not_ringing' });

    const second = store.create(CALL);
    if (!second.ok) throw new Error('expected a request');
    expect(store.cancel(second.request.id)).toMatchObject({ ok: true, request: { state: 'cancelled' } });
    expect(store.listMissed()).toEqual([]);
  });

  it('allows one ringing request at a time', () => {
    const store = makeStore();
    const first = store.create(CALL);
    if (!first.ok) throw new Error('expected a request');

    const other = store.create({ agentId: 'tess', sessionKey: 'agent:tess:main', reason: 'Another thing' });
    expect(other).toMatchObject({ ok: false, code: 'busy', active: { id: first.request.id } });

    const again = store.create(CALL);
    expect(again).toMatchObject({ ok: false, code: 'busy' });
    if (!again.ok) expect(again.message).toMatch(/still ringing/);

    store.decline(first.request.id);
    expect(store.create({ agentId: 'tess', sessionKey: 'agent:tess:main', reason: 'Another thing' }).ok).toBe(true);
  });

  it('rate-limits each agent over a rolling hour', () => {
    const store = makeStore();
    for (let i = 0; i < 3; i += 1) {
      const result = store.create(CALL);
      if (!result.ok) throw new Error(`call ${i} refused: ${result.code}`);
      store.decline(result.request.id);
      vi.advanceTimersByTime(60_000);
    }

    const limited = store.create(CALL);
    expect(limited).toMatchObject({ ok: false, code: 'rate_limited' });
    if (!limited.ok) expect(limited.retryAfterMs).toBe(60 * 60_000 - 3 * 60_000);

    // Another agent has its own allowance.
    const other = store.create({ agentId: 'tess', sessionKey: 'agent:tess:main', reason: 'Hi' });
    expect(other.ok).toBe(true);
    if (other.ok) store.cancel(other.request.id);

    vi.advanceTimersByTime(57 * 60_000 + 1);
    expect(store.create(CALL).ok).toBe(true);
  });

  it('keeps counting accepted calls after the display history is pruned', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-calls-'));
    const limit = 205;
    const open = policy({ maxPerHour: limit, quietHours: null });
    const store = makeStore({ dataDir: tmpDir, policy: open });
    for (let i = 0; i < limit; i += 1) {
      const result = store.create(CALL);
      if (!result.ok) throw new Error(`call ${i} refused: ${result.code}`);
      store.cancel(result.request.id);
      vi.advanceTimersByTime(1_000);
    }
    expect(store.create(CALL)).toMatchObject({ ok: false, code: 'rate_limited' });

    // The limit also holds across a restart.
    await store.flush();
    const restarted = makeStore({ dataDir: tmpDir, policy: open });
    expect(restarted.create(CALL)).toMatchObject({ ok: false, code: 'rate_limited' });
  });

  it('ends an overdue request as missed instead of accepting a late answer', () => {
    const notifier = spyNotifier();
    const store = makeStore();
    const created = store.create(CALL);
    if (!created.ok) throw new Error('expected a request');
    // The ring timer has not fired (a stalled event loop), but the window is over.
    const late = NOON_UTC + 45_000 + 1_000;

    expect(store.answer(created.request.id, late)).toMatchObject({
      ok: false,
      code: 'not_ringing',
      request: { state: 'missed' },
    });
    expect(store.get(created.request.id)?.state).toBe('missed');
    expect(notifier.onCallRequestEnded).toHaveBeenCalledTimes(1);
    expect(notifier.onCallRequestEnded).toHaveBeenCalledWith(expect.objectContaining({ state: 'missed' }));
    expect(store.listMissed(late).map((entry) => entry.id)).toEqual([created.request.id]);
  });

  it('accepts an answer received before the deadline', () => {
    const store = makeStore();
    const created = store.create(CALL);
    if (!created.ok) throw new Error('expected a request');
    expect(store.answer(created.request.id, NOON_UTC + 44_999)).toMatchObject({
      ok: true,
      request: { state: 'answered' },
    });
  });

  it('stops reporting an overdue request as the active call', () => {
    const store = makeStore();
    const created = store.create(CALL);
    if (!created.ok) throw new Error('expected a request');
    // Move the clock past the window without running the ring timer.
    vi.setSystemTime(NOON_UTC + 50_000);

    expect(store.getActive()).toBeNull();
    expect(store.get(created.request.id)?.state).toBe('missed');
    expect(store.create({ agentId: 'tess', sessionKey: 'agent:tess:main', reason: 'Hi' }).ok).toBe(true);
  });

  it('refuses normal calls in quiet hours but lets critical ones ring', () => {
    vi.setSystemTime(LATE_UTC);
    const store = makeStore();

    const normal = store.create(CALL);
    expect(normal).toMatchObject({ ok: false, code: 'quiet_hours' });
    expect(store.getActive()).toBeNull();

    const critical = store.create({ ...CALL, urgency: 'critical' });
    expect(critical).toMatchObject({ ok: true, request: { urgency: 'critical', state: 'ringing' } });
  });

  it('evaluates quiet hours in the configured time zone', () => {
    const quiet = parseQuietHours('23:00-08:00');
    expect(isWithinQuietHours(Date.UTC(2026, 10, 28, 7, 59), quiet, 'UTC')).toBe(true);
    expect(isWithinQuietHours(Date.UTC(2026, 10, 28, 8, 0), quiet, 'UTC')).toBe(false);
    expect(isWithinQuietHours(Date.UTC(2026, 10, 28, 22, 59), quiet, 'UTC')).toBe(false);
    expect(isWithinQuietHours(Date.UTC(2026, 10, 28, 23, 0), quiet, 'UTC')).toBe(true);
    // 12:00 UTC is 21:00 in Tokyo (outside), 04:00 in Los Angeles (inside).
    expect(isWithinQuietHours(NOON_UTC, quiet, 'Asia/Tokyo')).toBe(false);
    expect(isWithinQuietHours(NOON_UTC, quiet, 'America/Los_Angeles')).toBe(true);

    const lunch = parseQuietHours('12:00-13:30');
    expect(isWithinQuietHours(NOON_UTC, lunch, 'UTC')).toBe(true);
    expect(isWithinQuietHours(Date.UTC(2026, 10, 28, 13, 30), lunch, 'UTC')).toBe(false);
    expect(isWithinQuietHours(NOON_UTC, null, 'UTC')).toBe(false);
  });

  it('parses quiet hours and clamps the policy', () => {
    expect(parseQuietHours('off')).toBeNull();
    expect(parseQuietHours('')).toBeNull();
    expect(parseQuietHours('9-5')).toBeNull();
    expect(parseQuietHours('25:00-08:00')).toBeNull();
    expect(parseQuietHours('08:00-08:00')).toBeNull();
    expect(parseQuietHours('22:30 - 07:15')).toEqual({ start: 22 * 60 + 30, end: 7 * 60 + 15 });

    const built = buildCallPolicy({ ringSeconds: 2, maxPerHour: 0, quietHours: 'off', timeZone: 'Not/AZone' });
    expect(built.ringMs).toBe(10_000);
    expect(built.maxPerHour).toBe(3);
    expect(built.quietHours).toBeNull();
    expect(typeof built.timeZone).toBe('string');
    expect(buildCallPolicy({ ringSeconds: 999 }).ringMs).toBe(120_000);
    expect(buildCallPolicy({}).quietHours).toEqual({ start: 23 * 60, end: 8 * 60 });
  });

  it('tracks missed-call bookkeeping', () => {
    const notifier = spyNotifier();
    const store = makeStore();
    const created = store.create(CALL);
    if (!created.ok) throw new Error('expected a request');
    vi.advanceTimersByTime(45_000);

    expect(store.unseenMissedCount()).toBe(1);
    expect(store.markMissedSeen().map((entry) => entry.id)).toEqual([created.request.id]);
    expect(store.unseenMissedCount()).toBe(0);
    expect(store.listMissed()).toHaveLength(1);
    expect(store.markMissedSeen()).toEqual([]);

    expect(store.dismiss(created.request.id)).toMatchObject({ ok: true });
    expect(store.listMissed()).toEqual([]);
    expect(notifier.onCallRequestUpdated).toHaveBeenCalledTimes(2);

    const ringing = store.create(CALL);
    if (!ringing.ok) throw new Error('expected a request');
    expect(store.dismiss(ringing.request.id)).toMatchObject({ ok: false, code: 'not_ringing' });
  });

  describe('a call whose ring window closed before its timer ran', () => {
    // The caller passes the time, as a route does: the fake clock has not moved, so the ring timer has not fired.
    const PAST_WINDOW = NOON_UTC + 45_001;

    it('can be dismissed as the missed call it is', () => {
      const store = makeStore();
      const created = store.create(CALL);
      if (!created.ok) throw new Error('expected a request');

      expect(store.dismiss(created.request.id, PAST_WINDOW)).toMatchObject({
        ok: true,
        request: { state: 'missed', dismissedAt: PAST_WINDOW },
      });
      expect(store.listMissed(PAST_WINDOW)).toEqual([]);
    });

    it('is marked seen with the other missed calls', () => {
      const store = makeStore();
      const created = store.create(CALL);
      if (!created.ok) throw new Error('expected a request');

      expect(store.markMissedSeen(PAST_WINDOW).map((entry) => entry.id)).toEqual([created.request.id]);
      expect(store.unseenMissedCount(PAST_WINDOW)).toBe(0);
    });

    it('still refuses to dismiss a call that is inside its window', () => {
      const store = makeStore();
      const created = store.create(CALL);
      if (!created.ok) throw new Error('expected a request');

      expect(store.dismiss(created.request.id, NOON_UTC + 44_000)).toMatchObject({ ok: false, code: 'not_ringing' });
      expect(store.markMissedSeen(NOON_UTC + 44_000)).toEqual([]);
    });
  });

  it('keeps working when a notifier throws', () => {
    unregister.push(addCallRequestNotifier({
      onIncomingCall: () => { throw new Error('push down'); },
      onCallRequestEnded: () => Promise.reject(new Error('push down')),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = makeStore();
    const created = store.create(CALL);
    expect(created.ok).toBe(true);
    if (created.ok) expect(store.answer(created.request.id).ok).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  it('persists requests and expires a call that rang across a restart', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-calls-'));
    const first = makeStore({ dataDir: tmpDir });
    const missed = first.create(CALL);
    if (!missed.ok) throw new Error('expected a request');
    vi.advanceTimersByTime(45_000);
    const ringing = first.create(CALL);
    if (!ringing.ok) throw new Error('expected a request');
    await first.flush();
    first.dispose();

    const file = JSON.parse(fs.readFileSync(path.join(tmpDir, 'requests.json'), 'utf-8'));
    expect(file.version).toBe(1);
    expect(file.requests.map((entry: { state: string }) => entry.state)).toEqual(['missed', 'ringing']);

    // Restart inside the ring window: the call keeps ringing and is re-armed.
    vi.advanceTimersByTime(20_000);
    const second = makeStore({ dataDir: tmpDir });
    expect(second.getActive()?.id).toBe(ringing.request.id);
    vi.advanceTimersByTime(25_000);
    expect(second.get(ringing.request.id)?.state).toBe('missed');
    // The earlier call still counts toward the hourly limit after a restart.
    expect(second.create(CALL).ok).toBe(true);
    await second.flush();
    second.dispose();

    // Restart after the window: the ringing call is expired, not missed.
    vi.advanceTimersByTime(10 * 60_000);
    const notifier = spyNotifier();
    const third = makeStore({ dataDir: tmpDir });
    expect(third.getActive()).toBeNull();
    const states = third.listMissed().map((entry) => entry.state);
    expect(states).toEqual(['expired', 'missed', 'missed']);
    expect(notifier.onCallRequestEnded).toHaveBeenCalledWith(expect.objectContaining({ state: 'expired' }));
    expect(third.create(CALL)).toMatchObject({ ok: false, code: 'rate_limited' });
  });

  it('builds the deep link a push notification opens', () => {
    expect(buildCallDeepLink('call_abc12345', 'answer')).toBe('/?call=call_abc12345&action=answer');
    expect(buildCallDeepLink('call_abc12345', 'decline')).toBe('/?call=call_abc12345&action=decline');
  });

  it('logs a warning for malformed quiet hours and cancels waitForResolution when signal aborts', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warnSpy.mockClear();
    expect(parseQuietHours('24:00-08:00')).toBeNull();
    expect(parseQuietHours('11pm-8am')).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();

    const store = makeStore();
    const created = store.create(CALL);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const controller = new AbortController();
    const pending = store.waitForResolution(created.request.id, 30_000, controller.signal);
    controller.abort();
    const result = await pending;
    expect(result?.id).toBe(created.request.id);
    expect(result?.state).toBe('ringing');
  });
});
