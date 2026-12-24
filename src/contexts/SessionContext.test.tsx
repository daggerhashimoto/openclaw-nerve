import { StrictMode, useEffect, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { render, renderHook, screen, waitFor, act, cleanup } from '@testing-library/react';
import { SessionProvider, useSessionContext, type RosterEvidence } from './SessionContext';
import { getSessionKey, type GatewayEvent } from '@/types';
import { getChatRoomNames, getSessionDisplayLabel } from '@/features/sessions/sessionKeys';
import { SESSIONS_STALE_MESSAGE } from '@/features/sessions/staleSessions';
import { getListedWorkspaceAgentId } from '@/features/workspace/workspaceScope';
import { replyIndex } from '@/features/sessions/replyMarkers';
import type { ChatMsg } from '@/features/chat/types';
import { sessionPaneState } from '@/lib/paneState';
import { fleetCounts } from '@/lib/paneState';
import { failingRun } from '@/test/fixtures/failingRun';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { PINNED_SESSIONS_STORAGE_KEY, resetPinnedSessionsCache } from '@/features/sessions/pinnedSessions';

const mockUseGateway = vi.fn();
const mockUseSettings = vi.fn();
const playPingMock = vi.fn();
let rpcMock: ReturnType<typeof vi.fn>;
let subscribeMock: ReturnType<typeof vi.fn>;
let connectionStateValue: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' = 'connected';
let subscribedHandler: ((msg: GatewayEvent) => void) | null = null;
let soundEnabledValue = true;

vi.mock('./GatewayContext', () => ({
  useGateway: () => mockUseGateway(),
}));

vi.mock('./SettingsContext', () => ({
  useSettings: () => mockUseSettings(),
}));

vi.mock('@/features/voice/audio-feedback', () => ({
  playPing: (...args: unknown[]) => playPingMock(...args),
  // The session state now reads run snapshots, which brings in the TTS module and its unlock on a click.
  ensureAudioContext: vi.fn(),
}));

function jsonResponse(data: unknown): Response {
  return {
    ok: true,
    json: async () => data,
  } as Response;
}

function SessionLabels() {
  const { sessions, currentSession } = useSessionContext();

  return (
    <div>
      <div data-testid="current-session">{currentSession}</div>
      {sessions.map((session) => (
        <div key={getSessionKey(session)}>{session.label || session.displayName || getSessionKey(session)}</div>
      ))}
    </div>
  );
}

function SessionDisplayLabels() {
  const { sessions, agentName } = useSessionContext();

  return (
    <div>
      {sessions.map((session) => (
        <div key={getSessionKey(session)}>{getSessionDisplayLabel(session, agentName)}</div>
      ))}
    </div>
  );
}

function SessionRefreshProbe() {
  const { refreshSessions } = useSessionContext();

  return (
    <button data-testid="refresh-sessions" onClick={() => void refreshSessions()}>
      Refresh sessions
    </button>
  );
}

function SessionUnreadProbe() {
  const { currentSession, unreadSessions, setCurrentSession, resetRunsRef, replyMarkers, noteReply, markSessionRead } = useSessionContext();
  const key = 'agent:reviewer:main';
  const marker = replyMarkers?.get(key);

  return (
    <div>
      <div data-testid="current-session">{currentSession}</div>
      <div data-testid="reviewer-unread">{String(Boolean(unreadSessions['agent:reviewer:main']))}</div>
      <div data-testid="reviewer-marker" data-run={marker?.runId} data-start={marker?.earliestReplyAt}>{marker?.preview}</div>
      <button data-testid="reviewer-final" onClick={() => noteReply?.(key, 'chat-id', 'Report ready', 43000)}>Final</button>
      <button data-testid="reviewer-read" onClick={() => markSessionRead(key, marker)}>Read</button>
      <button data-testid="select-main" onClick={() => setCurrentSession('agent:main:main')}>Main</button>
      <button data-testid="reset-reviewer" onClick={() => resetRunsRef?.current.set('reset', 'agent:reviewer:main')}>Reset</button>
      <button data-testid="select-reviewer" onClick={() => setCurrentSession('agent:reviewer:main')}>
        Select reviewer
      </button>
    </div>
  );
}

function SessionStatusProbe() {
  const { agentStatus } = useSessionContext();
  return <div data-testid="reviewer-status">{agentStatus['agent:reviewer:main']?.status ?? 'NONE'}</div>;
}

describe('SessionContext', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // The open chat is remembered per tab; each test starts in a new one
    sessionStorage.clear();
    subscribedHandler = null;
    soundEnabledValue = true;
    connectionStateValue = 'connected';

    rpcMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'sessions.list') {
        const filtered = params && Object.prototype.hasOwnProperty.call(params, 'activeMinutes');
        return {
          sessions: filtered
            ? [
                { sessionKey: 'agent:main:main', label: 'Main' },
                { sessionKey: 'agent:main:cron:daily-digest', label: 'Cron: Daily Digest' },
              ]
            : [
                { sessionKey: 'agent:main:main', label: 'Main' },
                { sessionKey: 'agent:designer:main', label: 'Designer', updatedAt: 1774099479671 },
                { sessionKey: 'agent:main:cron:daily-digest', label: 'Cron: Daily Digest' },
              ],
        };
      }
      return {};
    });

    subscribeMock = vi.fn((handler: (msg: GatewayEvent) => void) => {
      subscribedHandler = handler;
      return () => {};
    });

    mockUseGateway.mockImplementation(() => ({
      connectionState: connectionStateValue,
      rpc: rpcMock,
      subscribe: subscribeMock,
    }));

    mockUseSettings.mockImplementation(() => ({
      soundEnabled: soundEnabledValue,
    }));

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;
  });

  describe('native roster', () => {
    const key = 'agent:main:main';
    const row = { key, sessionId: 'instance', activeRunIds: ['run'], hasActiveRun: true };
    const page = (main: object) => ({
      sessions: [main, { key: 'agent:main:subagent:child', spawnedBy: key }],
      count: 2, totalCount: 2, hasMore: false,
    });
    const methods = new Set(['sessions.list', 'sessions.subscribe', 'chat.history']);
    const calls = (name: string) => rpcMock.mock.calls.filter(([method, params]) => method === name && !params.spawnedBy);
    const change: GatewayEvent = { type: 'event', event: 'sessions.changed' };
    const tick = async (ms = 100) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    function Facts() {
      const { sessions, sessionsReady } = useSessionContext();
      return <div data-testid="facts" data-count={sessions.length}>{sessionsReady && JSON.stringify(sessions[0])}</div>;
    }
    const view = () => <SessionProvider><Facts /></SessionProvider>;
    const facts = () => JSON.parse(screen.getByTestId('facts').textContent!);
    beforeEach(() => {
      vi.useFakeTimers();
      // Model GatewayContext fan-out, keeping captured old handlers tied to
      // their own connection for late-delivery tests.
      const listeners = new Set<(msg: GatewayEvent) => void>();
      subscribeMock.mockImplementation((handler: (msg: GatewayEvent) => void) => {
        listeners.add(handler);
        const snapshot = [...listeners];
        subscribedHandler = msg => snapshot.forEach(listener => listener(msg));
        return () => { listeners.delete(handler); };
      });
      mockUseGateway.mockImplementation(() => ({ connectionState: connectionStateValue, rpc: rpcMock, subscribe: subscribeMock, methods }));
      rpcMock.mockImplementation(async (method, params) => {
        if (method === 'sessions.subscribe') return { subscribed: true, list: page(row) };
        if (method === 'sessions.list') return params.spawnedBy ? { sessions: [] } : page(row);
        return {};
      });
    });
    afterEach(() => { Reflect.deleteProperty(document, 'visibilityState'); });

    it('moves roster read evidence only with list reads that land, unchanged ones too, never with chat events', async () => {
      const seen: { evidence?: RosterEvidence; row?: object } = {};
      function Probe() {
        const { roster, sessions } = useSessionContext();
        const main = sessions.find(item => getSessionKey(item) === key);
        useEffect(() => { seen.evidence = roster; seen.row = main; });
        return null;
      }
      render(<SessionProvider><Probe /></SessionProvider>);
      await tick();
      const evidence = seen.evidence!;
      const first = evidence.readAt(key);
      expect(first).toBeGreaterThan(0);
      expect(evidence.readAt('agent:main:unknown')).toBe(0);
      const heard = vi.fn();
      const off = evidence.subscribe(heard);
      // A chat event patches the row into a new object; that is no list read.
      const unpatched = seen.row;
      act(() => subscribedHandler!({ type: 'event', event: 'chat', payload: { sessionKey: key, runId: 'run', state: 'delta' } }));
      expect(seen.row).not.toBe(unpatched);
      expect(seen.row).toMatchObject({ state: 'delta' });
      expect(evidence.readAt(key)).toBe(first);
      const started = evidence.started();
      act(() => subscribedHandler!(change));
      await tick();
      expect(evidence.readAt(key)).toBeGreaterThan(started);
      expect(heard).toHaveBeenCalled();
      off();
    });

    it('hands out a new row once a list read that began after an access change lands, though no field moved', async () => {
      const seen: object[] = [];
      function Rows() {
        const { sessions } = useSessionContext();
        const main = sessions.find(item => getSessionKey(item) === key);
        if (main && seen.at(-1) !== main) seen.push(main);
        return null;
      }
      render(<SessionProvider><Rows /></SessionProvider>);
      await tick();
      const before = seen.at(-1);
      expect(before).toMatchObject(row);
      act(() => subscribedHandler!(change));
      await tick();
      expect(seen.at(-1)).toBe(before);
      act(() => subscribedHandler!({ ...change, payload: { sessionKey: key, reason: 'members' } }));
      await tick();
      const after = seen.at(-1);
      expect(after).not.toBe(before);
      expect(after).toMatchObject(row);
      act(() => subscribedHandler!(change));
      await tick();
      expect(seen.at(-1)).toBe(after);
    });

    it('loads one subscription snapshot, replaces exact facts on poll and retains the visible 30s fallback', async () => {
      render(view());
      await tick();
      expect(calls('sessions.subscribe')).toEqual([['sessions.subscribe', { limit: 1000, includeMessageBodies: false }]]);
      expect(calls('sessions.list')).toHaveLength(0);
      expect(facts()).toMatchObject(row);
      const agentStatus = { note: 'Review', attention: 'flag', expiresAt: 1900000000000 };
      for (const next of [{ ...row, activeRunIds: [] }, { key, sessionId: 'instance', hasActiveRun: true },
        { key, sessionId: 'instance', hasActiveRun: true, agentStatus },
        { key, sessionId: 'replacement', hasActiveRun: true, agentStatus }]) {
        rpcMock.mockImplementation(async method => method === 'sessions.list' ? page(next) : {});
        await tick(30_000);
        expect(facts()).toEqual({ ...next, identityName: 'Jen' });
      }
      expect(calls('sessions.list')).toHaveLength(4);
      expect(calls('sessions.subscribe')).toHaveLength(1);
    });

    it('uses one fewer bootstrap request than the same list-only roster and waits for a visible tab', async () => {
      const legacy = new Set(['sessions.list']);
      mockUseGateway.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe: subscribeMock, methods: legacy });
      const first = render(view());
      await tick();
      await tick(30_000);
      expect(calls('sessions.list').map(([, params]) => params.limit)).toEqual([16, 1000, 1000]);
      expect(calls('sessions.subscribe')).toHaveLength(0);
      first.unmount();
      rpcMock.mockClear();
      mockUseGateway.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe: subscribeMock, methods });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      render(view());
      await tick(30_100);
      expect(calls('sessions.subscribe')).toHaveLength(0);
      expect(calls('sessions.list')).toHaveLength(0);
      Reflect.deleteProperty(document, 'visibilityState');
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      await tick();
      await tick(30_000);
      expect(calls('sessions.subscribe')).toHaveLength(1);
      expect(calls('sessions.list').map(([, params]) => params.limit)).toEqual([1000]);
    });

    it('listens before subscribing and coalesces early invalidations into one repair', async () => {
      let listening = false;
      rpcMock.mockImplementation(async (method, params) => {
        if (method === 'sessions.subscribe') {
          listening = Boolean(subscribedHandler);
          subscribedHandler?.(change);
          subscribedHandler?.(change);
          return { subscribed: true, list: page({ ...row, sessionId: 'old' }) };
        }
        if (method === 'sessions.list') return params.spawnedBy ? { sessions: [] } : page(row);
        return {};
      });
      render(view());
      await tick();
      expect(listening).toBe(true);
      expect(calls('sessions.list')).toEqual([['sessions.list', { limit: 1000 }]]);
      expect(facts()).toMatchObject(row);
    });

    it.each(['ack', 'refused'])('falls back after %s without retrying subscribe on every poll', async mode => {
      rpcMock.mockImplementation(async (method, params) => {
        if (method === 'sessions.subscribe' && mode === 'refused') {
          if ('includeMessageBodies' in params) throw new Error('unknown property includeMessageBodies');
          return { subscribed: true, list: page({ ...row, sessionId: 'unsafe' }) };
        }
        return method === 'sessions.list' ? page(row) : { subscribed: true };
      });
      render(view());
      await tick();
      expect(facts()).toMatchObject(row);
      await tick(30_000);
      expect(calls('sessions.subscribe')).toEqual([['sessions.subscribe', { limit: 1000, includeMessageBodies: false }]]);
      expect(calls('sessions.list')).toEqual([
        ['sessions.list', { limit: 1000 }], ['sessions.list', { limit: 1000 }],
      ]);
    });

    it('repairs connection sequence gaps, pausing while hidden until one visible catch-up', async () => {
      render(view());
      await tick();
      rpcMock.mockClear();
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'tick', seq: 1 });
        subscribedHandler?.({ type: 'event', event: 'tick', seq: 3 });
      });
      await tick();
      expect(calls('sessions.list')).toHaveLength(1);
      const visibility = (value: string) => act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      visibility('hidden');
      act(() => { subscribedHandler?.(change); subscribedHandler?.(change); });
      await tick(60_000);
      expect(calls('sessions.list')).toHaveLength(1);
      visibility('visible');
      await tick();
      expect(calls('sessions.list')).toHaveLength(2);
      expect(calls('sessions.subscribe')).toHaveLength(0);
    });

    it('subscribes once under StrictMode and batches live bursts without per-root fanout', async () => {
      render(<StrictMode>{view()}</StrictMode>);
      await tick();
      expect(calls('sessions.subscribe')).toHaveLength(1);
      expect(calls('sessions.list')).toHaveLength(0);
      act(() => {
        for (let i = 0; i < 20; ++i) subscribedHandler?.({
          ...change, payload: { sessionKey: key, session: { ...row, sessionId: 'retired', activeRunIds: [] } },
        });
      });
      await tick();
      expect(facts()).toMatchObject(row);
      expect(rpcMock.mock.calls.filter(([m]) => m === 'sessions.list')).toHaveLength(1);
    });

    it('resubscribes across batched connection switches even with the same methods and key', async () => {
      let connectionEpoch = 1;
      mockUseGateway.mockImplementation(() => ({
        connectionState: 'connected', connectionEpoch, rpc: rpcMock, subscribe: subscribeMock, methods,
      }));
      const { rerender } = render(view());
      await tick();
      expect(facts()).toMatchObject(row);
      const old = subscribedHandler;
      connectionEpoch++;
      rpcMock.mockImplementation(async () => { throw new GatewayRequestError('access denied', 'FORBIDDEN'); });
      rerender(view());
      await tick();
      expect(calls('sessions.subscribe')).toHaveLength(2);
      expect(screen.getByTestId('facts').textContent).toBe('');
      expect(screen.getByTestId('facts')).toHaveAttribute('data-count', '0');
      connectionEpoch++;
      rpcMock.mockImplementation(async method => method === 'sessions.subscribe'
        ? { subscribed: true, list: page({ ...row, sessionId: 'new' }) } : {});
      rerender(view());
      await tick();
      act(() => old?.(change));
      await tick();
      expect(facts().sessionId).toBe('new');
      expect(calls('sessions.subscribe')).toHaveLength(3);
      expect(calls('sessions.list')).toHaveLength(1);
    });

    it('does not retain native rows on a switch to a list-only gateway that fails', async () => {
      const { rerender } = render(view());
      await tick();
      expect(facts()).toMatchObject(row);
      mockUseGateway.mockReturnValue({
        connectionState: 'connected', connectionEpoch: 2, rpc: rpcMock, subscribe: subscribeMock, methods: new Set(['sessions.list']),
      });
      rpcMock.mockImplementation(async () => ({}));
      rerender(view());
      await tick();
      expect(calls('sessions.subscribe')).toHaveLength(1);
      expect(screen.getByTestId('facts').textContent).toBe('');
      expect(screen.getByTestId('facts')).toHaveAttribute('data-count', '0');
    });

    it('clears facts from a list-only viewer before a failed native bootstrap', async () => {
      mockUseGateway.mockReturnValue({
        connectionState: 'connected', connectionEpoch: 1, rpc: rpcMock, subscribe: subscribeMock,
        methods: new Set(['sessions.list']),
      });
      const { rerender } = render(view());
      await tick();
      expect(facts()).toMatchObject(row);
      mockUseGateway.mockReturnValue({
        connectionState: 'connected', connectionEpoch: 2, rpc: rpcMock, subscribe: subscribeMock, methods,
      });
      rpcMock.mockImplementation(async () => ({}));
      rerender(view());
      await tick();
      expect(calls('sessions.subscribe')).toHaveLength(1);
      expect(screen.getByTestId('facts').textContent).toBe('');
      expect(screen.getByTestId('facts')).toHaveAttribute('data-count', '0');
    });

    describe('over a dropped line', () => {
      const BEN = 'agent:ben:main';
      const ben = {
        key: BEN, sessionId: 'ben-1', label: 'Ben', sharingRole: 'owner', invitedAccess: 'send', sendDisabledReason: 'muted',
        totalTokens: 100, status: 'running', hasActiveRun: true, activeRunIds: ['run-ben'], startedAt: 1,
      };
      const ada = { key, sessionId: 'ada-1', label: 'Ada', status: 'done', hasActiveRun: false, activeRunIds: [] };
      const list = (...rows: object[]) => ({ sessions: rows, count: rows.length, totalCount: rows.length, hasMore: false });
      let gateway: { connectionState: typeof connectionStateValue; connectionEpoch: number; viewerEpoch: number };
      let ctx: ReturnType<typeof useSessionContext>;
      let shown: object[];
      // Everything the shell works out from the list for Ben's open chat, on every commit.
      function Shell() {
        const session = useSessionContext();
        useLayoutEffect(() => {
          const { sessions, currentSession, agentName, identityNames, defaultSessionKey, agentStatus, busyState, unreadSessions } = session;
          ctx = session;
          shown.push({
            rows: sessions.length,
            name: getChatRoomNames(BEN, sessions, agentName, identityNames).agentName,
            workspace: getListedWorkspaceAgentId(currentSession, sessions, defaultSessionKey),
            fleet: fleetCounts({ sessions, busyState, unreadSessions, agentStatus, currentSessionKey: currentSession }),
            tokens: sessions.find(item => getSessionKey(item) === BEN)?.totalTokens,
            status: agentStatus[BEN]?.status, tool: agentStatus[BEN]?.toolName,
          });
        });
        return null;
      }
      const shell = () => <SessionProvider><Shell /></SessionProvider>;
      let rerender: (ui: React.ReactElement) => void;
      const set = async (next: Partial<typeof gateway>, ms = 0) => {
        Object.assign(gateway, next);
        rerender(shell());
        await tick(ms);
      };
      const back = (ms = 0) => set({ connectionState: 'connected', connectionEpoch: gateway.connectionEpoch + 1 }, ms);
      let answers: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>;
      const holdAnswers = () => {
        answers = [];
        rpcMock.mockImplementation((method: string, params?: Record<string, unknown>) => (method === 'sessions.subscribe' || method === 'sessions.list') && !params?.spawnedBy
          ? new Promise((resolve, reject) => { answers.push({ resolve, reject }); })
          : Promise.resolve(method === 'agents.list' ? { defaultId: 'main', agents: [{ id: 'main' }, { id: 'ben' }] } : { sessions: [] }));
      };
      const actions: Array<[string, () => Promise<unknown>]> = [
        ['delete', () => ctx.deleteSession(BEN)],
        ['remove', () => ctx.removeAgent('ben', { deleteFiles: false })],
        ['rename', () => ctx.renameSession(BEN, 'New')],
        ['spawn an agent', () => ctx.spawnSession({ kind: 'root', task: 'go', agentName: 'Cleo' })],
        ['spawn a subagent', () => ctx.spawnSession({ kind: 'subagent', task: 'go', parentSessionKey: BEN })],
      ];

      beforeEach(async () => {
        gateway = { connectionState: 'connected', connectionEpoch: 1, viewerEpoch: 1 };
        shown = [];
        sessionStorage.setItem('nerve:openSession', BEN);
        mockUseGateway.mockImplementation(() => ({ ...gateway, rpc: rpcMock, subscribe: subscribeMock, methods }));
        rpcMock.mockImplementation(async (method: string) => {
          if (method === 'sessions.subscribe') return { subscribed: true, list: list(ada, ben) };
          if (method === 'sessions.list') return { sessions: [] };
          return method === 'agents.list' ? { defaultId: 'main', agents: [{ id: 'main' }, { id: 'ben' }] } : {};
        });
        ({ rerender } = render(shell()));
        await tick();
        expect(ctx.currentSession).toBe(BEN);
        act(() => subscribedHandler?.({
          type: 'event', event: 'agent',
          payload: { sessionKey: BEN, runId: 'run-ben', stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 't1' } },
        }));
      });
      afterEach(() => { sessionStorage.clear(); });

      it.each([300, 5_000, 60_000])('changes nothing on screen in a drop of %i ms, until the first list', async (ms) => {
        const before = shown.at(-1);
        expect(before).toMatchObject({ rows: 2, name: 'Ben', workspace: 'ben', status: 'THINKING', tool: 'exec' });
        shown = [];
        await set({ connectionState: 'reconnecting' }, ms);
        holdAnswers();
        await back(400);
        expect(ctx.sessionsStale).toBe(true);
        expect(ctx.sessionsReady).toBe(false);
        for (const frame of shown) expect(frame).toEqual(before);

        await act(async () => answers[0].resolve({ subscribed: true, list: list(ada, ben) }));
        await tick();
        expect(ctx.sessionsStale).toBe(false);
        expect(ctx.sessionsReady).toBe(true);
      });

      it('drops what the gateway said of this viewer with the line, and takes the first list as it is', async () => {
        await set({ connectionState: 'reconnecting' });
        const kept = ctx.sessions.find(item => getSessionKey(item) === BEN)!;
        expect(kept).toMatchObject({ sessionId: 'ben-1', label: 'Ben' });
        for (const field of ['sharingRole', 'invitedAccess', 'sendDisabledReason']) expect(kept).not.toHaveProperty(field);

        holdAnswers();
        await back();
        // Another viewer's list, as long as the old one: other rights, and fields the refresh does not compare.
        const kin = { ...ada, participants: [{ identity: { id: 'someone' } }] };
        await act(async () => answers[0].resolve({ subscribed: true, list: list(kin, { ...ben, sharingRole: 'viewer', lastRunError: 'boom' }) }));
        await tick();
        expect(ctx.sessions[0]).toMatchObject({ participants: kin.participants });
        expect(ctx.sessions[1]).toMatchObject({ sharingRole: 'viewer', lastRunError: 'boom' });
      });

      it.each([
        ['disconnected', { connectionState: 'disconnected' }],
        ['connecting to another address', { connectionState: 'connecting', viewerEpoch: 2 }],
        ['refused by the gateway', { viewerEpoch: 2 }],
      ] as const)('empties the list at once when %s', async (_name, next) => {
        await set({ connectionState: 'reconnecting' });
        expect(ctx.sessions).toHaveLength(2);
        shown = [];
        await set(next);
        for (const frame of shown) expect(frame).toMatchObject({ rows: 0, status: undefined });
        expect(ctx.sessionsStale).toBe(false);
      });

      it('never shows the rows on a connection that comes back with other rights', async () => {
        await set({ connectionState: 'reconnecting' });
        holdAnswers();
        shown = [];
        await back();
        expect(shown.at(-1)).toMatchObject({ rows: 2 });
        await set({ connectionState: 'reconnecting' });
        shown = [];
        gateway.viewerEpoch++;
        await back();
        for (const frame of shown) expect(frame).toMatchObject({ rows: 0, status: undefined });
      });

      it('empties the list when the gateway refuses to list, and keeps it when nothing was answered', async () => {
        await set({ connectionState: 'reconnecting' });
        holdAnswers();
        await back();
        // Timed out, then busy: neither says whose rows these are.
        await act(async () => answers[0].reject(new Error('Timeout')));
        await act(async () => answers[1].reject(new Error('Timeout')));
        await tick();
        expect(ctx.sessions).toHaveLength(2);
        expect(ctx.sessionsStale).toBe(true);
        expect(ctx.sessionsError).toBeTruthy();
        await tick(30_000);
        await act(async () => answers.at(-1)!.reject(new GatewayRequestError('busy', 'UNAVAILABLE', undefined, { retryable: true, retryAfterMs: 500 })));
        await tick();
        expect(ctx.sessions).toHaveLength(2);
        await tick(30_000);
        await act(async () => answers.at(-1)!.reject(new GatewayRequestError('missing scope: operator.read', 'FORBIDDEN')));
        await tick();
        expect(ctx.sessions).toHaveLength(0);
        expect(ctx.sessionsStale).toBe(false);
        // What a chat was doing goes with its row, for whoever reads it without one.
        expect(ctx.agentStatus).toEqual({});
        expect(ctx.busyState[BEN] ?? false).toBe(false);
      });

      it.each(actions)('refuses to %s in plain words until the new list is there', async (_name, run) => {
        const fetchMock = vi.fn(globalThis.fetch);
        globalThis.fetch = fetchMock as typeof fetch;
        await set({ connectionState: 'reconnecting' });
        await expect(run()).rejects.toThrow(SESSIONS_STALE_MESSAGE);
        holdAnswers();
        await back();
        rpcMock.mockClear();
        fetchMock.mockClear();
        await expect(run()).rejects.toThrow(SESSIONS_STALE_MESSAGE);
        expect(rpcMock).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('spawn'))).toHaveLength(0);
      });

      it('renames again once the new list is there', async () => {
        await set({ connectionState: 'reconnecting' });
        rpcMock.mockImplementation(async (method: string) => method === 'sessions.subscribe' ? { subscribed: true, list: list(ada, ben) } : {});
        await back(100);
        await act(async () => { await ctx.renameSession(BEN, 'Benjamin'); });
        expect(rpcMock).toHaveBeenCalledWith('sessions.patch', { key: BEN, label: 'Benjamin' });
      });

      it('has every run that ended, started or failed meanwhile right with the first list', async () => {
        await set({ connectionState: 'reconnecting' });
        holdAnswers();
        await back();
        expect(shown.at(-1)).toMatchObject({ status: 'THINKING', tool: 'exec' });
        shown = [];
        await act(async () => answers[0].resolve({ subscribed: true, list: list(
          { ...ada, status: 'running', hasActiveRun: true, activeRunIds: ['run-ada'], startedAt: 5 },
          { ...ben, status: 'failed', hasActiveRun: false, activeRunIds: [], endedAt: 9 },
        ) }));
        await tick();
        const pane = (item: string) => sessionPaneState(ctx.sessions.find(entry => getSessionKey(entry) === item)!, ctx);
        // No frame has the new rows with the old connection's status.
        for (const frame of shown) expect(frame).toMatchObject({ status: undefined, tool: undefined });
        expect(ctx.agentStatus[BEN]).toBeUndefined();
        expect(pane(key)).toBe('live');
        expect(pane(BEN)).not.toBe('live');
      });

      it('keeps a status a frame of the new connection has set', async () => {
        await set({ connectionState: 'reconnecting' });
        holdAnswers();
        await back();
        act(() => subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey: BEN, runId: 'run-ben', stream: 'assistant', data: {} } }));
        await act(async () => answers[0].resolve({ subscribed: true, list: list(ada, ben) }));
        await tick();
        expect(ctx.agentStatus[BEN]?.status).toBe('STREAMING');
      });

      it('takes a list without a session deleted meanwhile in one read', async () => {
        await set({ connectionState: 'reconnecting' });
        rpcMock.mockClear();
        const child = { key: 'agent:ben:subagent:one', spawnedBy: BEN };
        rpcMock.mockImplementation(async (method: string) => method === 'sessions.subscribe' ? { subscribed: true, list: list(ben, child) } : {});
        await back(100);
        expect(ctx.sessions.map(getSessionKey)).toEqual([BEN, child.key]);
        expect(rpcMock.mock.calls.filter(([method]) => method === 'sessions.list')).toHaveLength(0);
      });
    });

    it('discards late A and B bootstrap replies and handlers after reconnecting to A', async () => {
      const pending: Array<(value: unknown) => void> = [];
      rpcMock.mockImplementation(async method => method === 'sessions.subscribe'
        ? new Promise(resolve => pending.push(resolve)) : {});
      const { rerender } = render(view());
      await tick();
      const old = subscribedHandler;
      for (const state of ['reconnecting', 'connected', 'reconnecting', 'connected'] as const) {
        connectionStateValue = state;
        rerender(view());
        await tick();
      }
      expect(pending).toHaveLength(3);
      for (const i of [2, 1, 0]) {
        await act(async () => pending[i]({ subscribed: true, list: page({ ...row, sessionId: String(i) }) }));
        await tick();
      }
      act(() => old?.(change));
      await tick();
      expect(facts().sessionId).toBe('2');
      expect(calls('sessions.list')).toHaveLength(0);
    });
  });

  it('reports a failed first list, recovers on retry and keeps the last good rows on a later failure', async () => {
    let available = false;
    rpcMock.mockImplementation(async (method: string) => {
      if (method !== 'sessions.list') return {};
      return available ? { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] } : {};
    });
    function ListState() {
      const { sessionsReady, sessionsError, sessionsUpdatedAt } = useSessionContext();
      return <div data-testid="list-state">{sessionsError ? (sessionsUpdatedAt ? 'stale' : 'failed') : sessionsReady ? 'ready' : 'loading'}</div>;
    }
    render(<SessionProvider><SessionLabels /><SessionRefreshProbe /><ListState /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('list-state')).toHaveTextContent('failed'));
    available = true;
    screen.getByTestId('refresh-sessions').click();
    await waitFor(() => expect(screen.getByTestId('list-state')).toHaveTextContent('ready'));
    available = false;
    screen.getByTestId('refresh-sessions').click();
    await waitFor(() => expect(screen.getByTestId('list-state')).toHaveTextContent('stale'));
    expect(screen.getByText('Main')).toBeInTheDocument();
  });

  it.each([1, 10])('discovers children of all %i listed roots without a synthetic main agent', async count => {
    const roots = Array.from({ length: count }, (_, i) => ({ key: `agent:ops${i}:main` }));
    const reportSessions = vi.fn();
    mockUseGateway.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe: subscribeMock, reportSessions });
    rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
      if (method !== 'sessions.list') return {};
      const root = params?.spawnedBy;
      return { sessions: root ? [{ key: root.replace(/:main$/, ':subagent:worker') }] : roots };
    });
    render(<SessionProvider><SessionLabels /></SessionProvider>);
    await screen.findByText('agent:ops0:subagent:worker');
    expect(reportSessions.mock.calls.at(-1)?.[0]).toHaveLength(count * 2);
    expect(rpcMock.mock.calls.filter(([method]) => method === 'sessions.list')).toHaveLength(count + 1);
  });

  it('postpones the scheduled read when busy and shares the in-flight refresh', async () => {
    vi.useFakeTimers();
    const isPollDeferred = vi.fn(() => true);
    mockUseGateway.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe: subscribeMock, isPollDeferred });
    rpcMock.mockImplementation((method: string) => method === 'sessions.list' ? new Promise(() => {}) : Promise.resolve({}));
    const fullReads = () => rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && !params.spawnedBy);
    render(<SessionProvider><SessionLabels /></SessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(fullReads()).toHaveLength(0);
    isPollDeferred.mockReturnValue(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fullReads()).toHaveLength(1);
  });

  it('calls agents.create when spawning a root agent', async () => {
    function Spawn() {
      const { spawnSession } = useSessionContext();
      return <button data-testid="spawn" onClick={() => spawnSession({
        kind: 'root', agentName: 'Test', task: 'hi', model: 'anthropic/claude-sonnet-4-5',
      })} />;
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalled());
    screen.getByTestId('spawn').click();
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', expect.objectContaining({ name: 'Test' }));
    });
  });

  it('subagent spawn calls /api/sessions/spawn-subagent, refreshes sessions, and switches to the returned child', async () => {
    let sessionsListCalls = 0;
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        sessionsListCalls += 1;
        return sessionsListCalls >= 2
          ? {
              sessions: [
                { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
                { sessionKey: 'agent:reviewer:subagent:new-child-uuid', label: 'Reviewer child' },
              ],
            }
          : {
              sessions: [
                { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
              ],
            };
      }
      return {};
    });

    const spawnedChildKey = 'agent:reviewer:subagent:new-child-uuid';
    const fetchSpy = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/sessions/spawn-subagent')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ ok: true, sessionKey: spawnedChildKey, mode: 'direct' }),
        } as Response);
      }
      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;
    globalThis.fetch = fetchSpy;

    function SpawnSubagent() {
      const { spawnSession, currentSession } = useSessionContext();
      return (
        <div>
          <div data-testid="current-session">{currentSession}</div>
          <button
            data-testid="spawn-subagent"
            onClick={() => spawnSession({
              kind: 'subagent',
              task: 'do something',
              label: 'my-task',
              cleanup: 'keep',
              parentSessionKey: 'agent:reviewer:main',
            })}
          />
        </div>
      );
    }

    render(<SessionProvider><SpawnSubagent /></SessionProvider>);

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:reviewer:main');
    });

    await act(async () => {
      screen.getByTestId('spawn-subagent').click();
    });

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe(spawnedChildKey);
    });

    const spawnCall = fetchSpy.mock.calls.find(([input]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return url.includes('/api/sessions/spawn-subagent');
    });
    expect(spawnCall).toBeDefined();
    expect(spawnCall?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(JSON.parse(String((spawnCall?.[1] as RequestInit).body))).toEqual({
      parentSessionKey: 'agent:reviewer:main',
      task: 'do something',
      label: 'my-task',
      cleanup: 'keep',
    });
    expect(sessionsListCalls).toBeGreaterThanOrEqual(2);
  });

  it('surfaces route error when subagent spawn fails', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:reviewer:main', label: 'Reviewer' }] };
      }
      return {};
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/sessions/spawn-subagent')) {
        return Promise.resolve({
          ok: false,
          json: async () => ({ ok: false, error: 'Gateway connection failed' }),
        } as Response);
      }
      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    let caughtError: Error | null = null;

    function SpawnSubagentError() {
      const { spawnSession } = useSessionContext();
      return (
        <button
          data-testid="spawn-error"
          onClick={async () => {
            try {
              await spawnSession({
                kind: 'subagent',
                task: 'do something',
                parentSessionKey: 'agent:reviewer:main',
              });
            } catch (err) {
              caughtError = err as Error;
            }
          }}
        />
      );
    }

    render(<SessionProvider><SpawnSubagentError /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalled());

    await act(async () => {
      screen.getByTestId('spawn-error').click();
    });

    await waitFor(() => {
      expect(caughtError).not.toBeNull();
    });

    expect(caughtError!.message).toContain('Gateway connection failed');
  });

  it('root spawn still uses agents.create + chat.send and does not call spawn-subagent route', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] };
      }
      return {};
    });

    const fetchSpy = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;
    globalThis.fetch = fetchSpy;

    function SpawnRoot() {
      const { spawnSession } = useSessionContext();
      return (
        <button
          data-testid="spawn-root"
          onClick={() => spawnSession({ kind: 'root', agentName: 'NewAgent', task: 'hi' })}
        />
      );
    }

    render(<SessionProvider><SpawnRoot /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalled());

    await act(async () => {
      screen.getByTestId('spawn-root').click();
    });

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', expect.objectContaining({ name: 'NewAgent' }));
      expect(rpcMock).toHaveBeenCalledWith('chat.send', expect.objectContaining({ message: 'hi' }));
    });

    const spawnRouteCalled = fetchSpy.mock.calls.some(([input]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return url.includes('/api/sessions/spawn-subagent');
    });
    expect(spawnRouteCalled).toBe(false);
  });

  it('clears the root thinking override when spawnSession is called without an explicit thinking level', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] };
      }
      return {};
    });

    function SpawnRootDefaultThinking() {
      const { spawnSession } = useSessionContext();
      return (
        <button
          data-testid="spawn-root-default-thinking"
          onClick={() => spawnSession({ kind: 'root', agentName: 'DefaultThink', task: 'hi' })}
        />
      );
    }

    render(<SessionProvider><SpawnRootDefaultThinking /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalled());

    await act(async () => {
      screen.getByTestId('spawn-root-default-thinking').click();
    });

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.patch', expect.objectContaining({
        key: 'agent:defaultthink:main',
        label: 'DefaultThink',
        thinkingLevel: null,
      }));
    });
  });

  it.each(['off', 'adaptive'])('preserves explicit %s thinking when spawning a root agent', async (thinking) => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] };
      }
      return {};
    });

    function SpawnRootExplicitThinking() {
      const { spawnSession } = useSessionContext();
      return (
        <button
          data-testid={`spawn-root-${thinking}`}
          onClick={() => spawnSession({ kind: 'root', agentName: `Think ${thinking}`, task: 'hi', thinking })}
        />
      );
    }

    render(<SessionProvider><SpawnRootExplicitThinking /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalled());

    await act(async () => {
      screen.getByTestId(`spawn-root-${thinking}`).click();
    });

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.patch', expect.objectContaining({
        label: `Think ${thinking}`,
        thinkingLevel: thinking,
      }));
    });
  });

  it('uses a unique config name when spawning a duplicate root agent', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:test:main', label: 'Test' },
          ],
        };
      }
      return {};
    });

    function Spawn() {
      const { spawnSession } = useSessionContext();
      return <button data-testid="spawn-duplicate" onClick={() => spawnSession({
        kind: 'root', agentName: 'Test', task: 'hi', model: 'anthropic/claude-sonnet-4-5',
      })} />;
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    screen.getByTestId('spawn-duplicate').click();
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', expect.objectContaining({
        name: 'Test 2',
        workspace: '~/.openclaw/workspace-test-2',
      }));
      expect(rpcMock).toHaveBeenCalledWith('sessions.patch', expect.objectContaining({
        key: 'agent:test-2:main',
        label: 'Test',
      }));
    });
  });

  it('uses the server-provided default workspace root when spawning a root agent', async () => {
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/server-info')) {
        return Promise.resolve(jsonResponse({
          agentName: 'Jen',
          defaultAgentWorkspaceRoot: '/managed/workspaces',
        }));
      }
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    function Spawn() {
      const { spawnSession } = useSessionContext();
      return <button data-testid="spawn-managed" onClick={() => spawnSession({
        kind: 'root', agentName: 'Managed', task: 'hi', model: 'anthropic/claude-sonnet-4-5',
      })} />;
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    screen.getByTestId('spawn-managed').click();
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', expect.objectContaining({
        name: 'Managed',
        workspace: '/managed/workspaces/managed',
      }));
    });
  });

  it('sends a new agent its opening task under the agent id agents.create returns', async () => {
    // Nerve's preview id for this name is `code-reviewer`; the gateway answers with another id, and
    // that answer is the one the new agent's session key must come from.
    let created = false;
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agents.create') {
        created = true;
        return { ok: true, agentId: 'code_reviewer', name: params?.name, workspace: params?.workspace };
      }
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            ...(created ? [{ sessionKey: 'agent:code_reviewer:main', label: 'code_reviewer' }] : []),
          ],
        };
      }
      return {};
    });

    function Spawn() {
      const { spawnSession, currentSession } = useSessionContext();
      return (
        <>
          <div data-testid="current-session">{currentSession}</div>
          <button data-testid="spawn-underscore" onClick={() => spawnSession({
            kind: 'root', agentName: 'Code Reviewer', task: 'review the diff', model: 'anthropic/claude-sonnet-4-5',
          })} />
        </>
      );
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    await act(async () => {
      screen.getByTestId('spawn-underscore').click();
    });

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.patch', expect.objectContaining({
        key: 'agent:code_reviewer:main',
        label: 'Code Reviewer',
      }));
      expect(rpcMock).toHaveBeenCalledWith('chat.send', expect.objectContaining({
        sessionKey: 'agent:code_reviewer:main',
        message: 'review the diff',
      }));
      expect(screen.getByTestId('current-session')).toHaveTextContent('agent:code_reviewer:main');
    });
    const usedSlugKey = rpcMock.mock.calls.some(([, params]) => (
      params?.key === 'agent:code-reviewer:main' || params?.sessionKey === 'agent:code-reviewer:main'
    ));
    expect(usedSlugKey).toBe(false);
  });

  it('keeps an underscore in the default workspace folder of a new agent', async () => {
    function Spawn() {
      const { spawnSession } = useSessionContext();
      return <button data-testid="spawn-code-reviewer" onClick={() => spawnSession({
        kind: 'root', agentName: 'code_reviewer', task: 'hi', model: 'anthropic/claude-sonnet-4-5',
      })} />;
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    await act(async () => {
      screen.getByTestId('spawn-code-reviewer').click();
    });

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', {
        name: 'code_reviewer',
        workspace: '~/.openclaw/workspace-code_reviewer',
      });
    });
  });

  it('names the workspace folder of a new agent after the id OpenClaw derives from its name', async () => {
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/server-info')) {
        return Promise.resolve(jsonResponse({ agentName: 'Jen', defaultAgentWorkspaceRoot: '/managed/workspaces/' }));
      }
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    function Spawn() {
      const { spawnSession } = useSessionContext();
      return (
        <>
          <button data-testid="spawn-underscore" onClick={() => spawnSession({
            kind: 'root', agentName: 'code_reviewer', task: 'hi', model: 'anthropic/claude-sonnet-4-5',
          })} />
          <button data-testid="spawn-spaced" onClick={() => spawnSession({
            kind: 'root', agentName: 'Code Reviewer', task: 'hi', model: 'anthropic/claude-sonnet-4-5',
          })} />
        </>
      );
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    await act(async () => {
      screen.getByTestId('spawn-underscore').click();
    });
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', {
        name: 'code_reviewer',
        workspace: '/managed/workspaces/code_reviewer',
      });
    });
    await act(async () => {
      screen.getByTestId('spawn-spaced').click();
    });
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agents.create', {
        name: 'Code Reviewer',
        workspace: '/managed/workspaces/code-reviewer',
      });
    });
  });

  it('refuses a new agent whose name is already an agent, instead of sending its task to that agent', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'agents.create') throw new Error('agent "writer" already exists');
      if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] };
      return {};
    });

    let caughtError: Error | null = null;
    function Spawn() {
      const { spawnSession } = useSessionContext();
      return (
        <button
          data-testid="spawn-existing"
          onClick={async () => {
            try {
              await spawnSession({ kind: 'root', agentName: 'Writer', task: 'draft the post' });
            } catch (err) {
              caughtError = err as Error;
            }
          }}
        />
      );
    }

    render(<SessionProvider><Spawn /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    await act(async () => {
      screen.getByTestId('spawn-existing').click();
    });

    await waitFor(() => expect(caughtError).not.toBeNull());
    expect(caughtError!.message).toContain('already exists');
    expect(rpcMock).not.toHaveBeenCalledWith('sessions.patch', expect.anything());
    expect(rpcMock).not.toHaveBeenCalledWith('chat.send', expect.anything());
  });

  describe('deleteSession', () => {
    // Gateway stand-in: lists what is still stored and refuses keys the way sessions.delete does.
    function installDeleteGateway(initial: Array<Record<string, unknown>>, refuse: (key: string) => string | null) {
      let stored = [...initial];
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') return { sessions: stored };
        if (method === 'sessions.delete') {
          const key = String(params?.key);
          const refusal = refuse(key);
          if (refusal) throw new Error(refusal);
          stored = stored.filter((session) => session.sessionKey !== key);
          return { ok: true, key, deleted: true, archived: [] };
        }
        return {};
      });
    }

    function deleteCalls() {
      return rpcMock.mock.calls.filter(([method]) => method === 'sessions.delete').map(([, params]) => params.key);
    }

    function listedKeys() {
      return screen.getAllByRole('listitem').map((item) => item.textContent);
    }

    function DeleteProbe({ target, select, onError }: { target: string; select?: string; onError: (err: Error) => void }) {
      const { sessions, currentSession, deleteSession, setCurrentSession } = useSessionContext();
      return (
        <div>
          <div data-testid="current-session">{currentSession}</div>
          <ul>
            {sessions.map((session) => <li key={getSessionKey(session)}>{getSessionKey(session)}</li>)}
          </ul>
          {select && <button data-testid="select" onClick={() => setCurrentSession(select)} />}
          <button data-testid="delete" onClick={() => { deleteSession(target).catch(onError); }} />
        </div>
      );
    }

    it('fences the entire selected tree and never retries a refused delete without its physical ID', async () => {
      const parent = 'agent:ops:subagent:parent';
      const child = 'agent:ops:subagent:child';
      const rows = [{ sessionKey: parent, sessionId: 'parent-id' },
        { sessionKey: child, parentSessionKey: parent, sessionId: 'child-id' }];
      const fail = vi.fn();
      installDeleteGateway(rows, () => 'session-changed');
      render(<SessionProvider><DeleteProbe target={parent} onError={fail} /></SessionProvider>);
      await waitFor(() => expect(listedKeys()).toContain(parent));
      await act(async () => screen.getByTestId('delete').click());
      await waitFor(() => expect(fail).toHaveBeenCalledTimes(1));
      expect(rpcMock.mock.calls.filter(([method]) => method === 'sessions.delete')).toEqual([
        ['sessions.delete', { key: child, expectedSessionId: 'child-id', deleteTranscript: true }],
      ]);
      installDeleteGateway([{ ...rows[0], sessionId: 'replacement' }, rows[1]], () => null);
      await act(async () => screen.getByTestId('delete').click());
      await waitFor(() => expect(fail).toHaveBeenCalledTimes(2));
      expect(deleteCalls()).toEqual([child]);
    });

    it('cleans up a deleted session that a refresh already removed', async () => {
      const target = 'agent:ops:subagent:gone';
      let stored = [{ sessionKey: 'agent:ops:main', sessionId: 'main-id' }, { sessionKey: target, sessionId: 'gone-id' }];
      let finish!: () => void;
      rpcMock.mockImplementation(async (method: string) => {
        if (method === 'sessions.list') return { sessions: stored };
        if (method === 'sessions.delete') {
          await new Promise<void>(resolve => { finish = resolve; });
          return { ok: true, deleted: true };
        }
        return {};
      });
      localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify([target]));
      resetPinnedSessionsCache();
      onTestFinished(() => { localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY); resetPinnedSessionsCache(); });
      const fail = vi.fn();
      render(<SessionProvider><SessionRefreshProbe /><DeleteProbe target={target} onError={fail} /></SessionProvider>);
      await waitFor(() => expect(listedKeys()).toContain(target));
      await act(async () => screen.getByTestId('delete').click());
      await waitFor(() => expect(deleteCalls()).toEqual([target]));
      stored = [stored[0]];
      await act(async () => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(listedKeys()).not.toContain(target));
      await act(async () => { finish(); });
      await waitFor(() => expect(JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) ?? '[]')).not.toContain(target));
      expect(fail).not.toHaveBeenCalled();
    });

    it('refuses an agent main session up front instead of deleting its children first', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
        { sessionKey: 'agent:ops:subagent:worker', label: 'Worker' },
        { sessionKey: 'agent:ops:cron:nightly', label: 'Nightly' },
      ], (key) => (key === 'agent:ops:main' ? 'Cannot delete the main session (agent:ops:main).' : null));
      const onError = vi.fn();

      render(<SessionProvider><DeleteProbe target="agent:ops:main" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:subagent:worker');

      await act(async () => {
        screen.getByTestId('delete').click();
      });

      await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(deleteCalls()).toEqual([]);
      expect(onError.mock.calls[0][0].message).toContain('Nothing was deleted');
      expect(listedKeys()).toEqual(['agent:main:main', 'agent:ops:main', 'agent:ops:subagent:worker', 'agent:ops:cron:nightly']);
    });

    it('drops exactly the sessions that were deleted when a later delete in the tree fails', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
        { sessionKey: 'agent:ops:subagent:lead', label: 'Lead' },
        { sessionKey: 'agent:ops:subagent:helper-a', label: 'Helper A', parentSessionKey: 'agent:ops:subagent:lead' },
        { sessionKey: 'agent:ops:subagent:helper-b', label: 'Helper B', parentSessionKey: 'agent:ops:subagent:lead' },
      ], (key) => (key === 'agent:ops:subagent:helper-b' ? `Session ${key} is still active; try again.` : null));
      const onError = vi.fn();

      render(
        <SessionProvider>
          <DeleteProbe target="agent:ops:subagent:lead" select="agent:ops:subagent:helper-a" onError={onError} />
        </SessionProvider>,
      );
      await screen.findByText('agent:ops:subagent:helper-a');
      act(() => {
        screen.getByTestId('select').click();
      });
      expect(screen.getByTestId('current-session')).toHaveTextContent('agent:ops:subagent:helper-a');

      await act(async () => {
        screen.getByTestId('delete').click();
      });

      await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError.mock.calls[0][0].message).toContain('still active');
      expect(deleteCalls()).toEqual(['agent:ops:subagent:helper-a', 'agent:ops:subagent:helper-b']);
      expect(listedKeys()).toEqual(['agent:main:main', 'agent:ops:main', 'agent:ops:subagent:lead', 'agent:ops:subagent:helper-b']);
      expect(screen.getByTestId('current-session')).toHaveTextContent('agent:ops:main');
      // A reload then opens the chat Nerve moved to, not the deleted one
      expect(sessionStorage.getItem('nerve:openSession')).toBe('agent:ops:main');
    });

    it('drops the pins of exactly the sessions it deleted, also when a later delete in the tree fails', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
        { sessionKey: 'agent:ops:subagent:lead', label: 'Lead' },
        { sessionKey: 'agent:ops:subagent:helper-a', label: 'Helper A', parentSessionKey: 'agent:ops:subagent:lead' },
        { sessionKey: 'agent:ops:subagent:helper-b', label: 'Helper B', parentSessionKey: 'agent:ops:subagent:lead' },
      ], (key) => (key === 'agent:ops:subagent:helper-b' ? `Session ${key} is still active; try again.` : null));
      // Pinned: the target, both children, a session outside the tree, and one the list does not show right now
      localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify([
        'agent:ops:subagent:lead',
        'agent:ops:subagent:helper-a',
        'agent:ops:subagent:helper-b',
        'agent:ops:main',
        'agent:ops:subagent:away',
      ]));
      resetPinnedSessionsCache();
      onTestFinished(() => {
        localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY);
        resetPinnedSessionsCache();
      });
      const onError = vi.fn();

      render(<SessionProvider><DeleteProbe target="agent:ops:subagent:lead" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:subagent:helper-a');

      await act(async () => {
        screen.getByTestId('delete').click();
      });

      await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(deleteCalls()).toEqual(['agent:ops:subagent:helper-a', 'agent:ops:subagent:helper-b']);
      // Only helper A was deleted; the refused child and the target it protected keep their pins
      expect(JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) ?? '[]')).toEqual([
        'agent:ops:subagent:lead',
        'agent:ops:subagent:helper-b',
        'agent:ops:main',
        'agent:ops:subagent:away',
      ]);
    });

    it('deletes children before the target and removes the whole tree when every delete succeeds', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
        { sessionKey: 'agent:ops:cron:nightly', label: 'Nightly' },
        { sessionKey: 'agent:ops:cron:nightly:run:r1', label: 'Run 1' },
      ], () => null);
      const onError = vi.fn();

      render(<SessionProvider><DeleteProbe target="agent:ops:cron:nightly" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:nightly:run:r1');

      await act(async () => {
        screen.getByTestId('delete').click();
      });

      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main', 'agent:ops:main']));
      expect(onError).not.toHaveBeenCalled();
      expect(deleteCalls()).toEqual(['agent:ops:cron:nightly:run:r1', 'agent:ops:cron:nightly']);
    });

    it('stays on a remaining chat of the same agent when the open chat is deleted and no main chat is listed', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:ops:cron:a', label: 'Cron A' },
        { sessionKey: 'agent:ops:cron:b', label: 'Cron B' },
      ], () => null);
      const onError = vi.fn();

      render(<SessionProvider><DeleteProbe target="agent:ops:cron:a" select="agent:ops:cron:a" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:b');
      await act(async () => {
        screen.getByTestId('select').click();
      });
      await waitFor(() => expect(screen.getByTestId('current-session').textContent).toBe('agent:ops:cron:a'));

      await act(async () => {
        screen.getByTestId('delete').click();
      });

      await waitFor(() => expect(listedKeys()).toEqual(['agent:ops:cron:b']));
      expect(onError).not.toHaveBeenCalled();
      expect(screen.getByTestId('current-session').textContent).toBe('agent:ops:cron:b');
    });

    it("opens the default agent's main chat when deleting the open chat empties the list", async () => {
      installDeleteGateway([
        { sessionKey: 'agent:ops:cron:a', label: 'Cron A' },
      ], () => null);
      const onError = vi.fn();

      render(<SessionProvider><DeleteProbe target="agent:ops:cron:a" select="agent:ops:cron:a" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:a');
      await act(async () => {
        screen.getByTestId('select').click();
      });
      await waitFor(() => expect(screen.getByTestId('current-session').textContent).toBe('agent:ops:cron:a'));

      await act(async () => {
        screen.getByTestId('delete').click();
      });

      await waitFor(() => expect(screen.queryAllByRole('listitem')).toHaveLength(0));
      expect(onError).not.toHaveBeenCalled();
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    it('keeps the new name of a session when a refresh that started before the rename lands after it', async () => {
      let label = 'Ops';
      let holdNextList = false;
      let release = () => {};
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.patch') label = String(params?.label);
        if (method !== 'sessions.list' || params?.spawnedBy) return { sessions: [] };
        const answer = { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }, { sessionKey: 'agent:ops:main', label }] };
        if (holdNextList) {
          holdNextList = false;
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return answer;
      });
      const { result } = renderHook(() => useSessionContext(), { wrapper: SessionProvider });
      const nameNow = () => result.current.sessions.find((session) => getSessionKey(session) === 'agent:ops:main')?.label;
      await waitFor(() => expect(nameNow()).toBe('Ops'));

      holdNextList = true;
      let refreshed!: Promise<void>;
      await act(async () => { refreshed = result.current.refreshSessions(); });
      await act(async () => { await result.current.renameSession('agent:ops:main', 'Operations'); });
      expect(nameNow()).toBe('Operations');
      await act(async () => {
        release();
        await refreshed;
      });
      expect(nameNow()).toBe('Operations');

      // A list that was asked for after it has the last word again
      label = 'Renamed elsewhere';
      await act(async () => { await result.current.refreshSessions(); });
      expect(nameNow()).toBe('Renamed elsewhere');
    });

    it('keeps a deleted session gone when a refresh that started before the delete lands after it', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
        { sessionKey: 'agent:ops:subagent:worker', label: 'Worker' },
      ], () => null);
      // Hold one full sessions.list answer, taken before the delete, until after the delete has landed.
      const gateway = rpcMock.getMockImplementation()!;
      let holdNextFullList = false;
      let releaseHeldList = () => {};
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        const answer = await gateway(method, params);
        if (method === 'sessions.list' && !params?.spawnedBy && holdNextFullList) {
          holdNextFullList = false;
          await new Promise<void>((resolve) => { releaseHeldList = resolve; });
        }
        return answer;
      });
      const onError = vi.fn();

      render(
        <SessionProvider>
          <SessionRefreshProbe />
          <DeleteProbe target="agent:ops:subagent:worker" onError={onError} />
        </SessionProvider>,
      );
      await screen.findByText('agent:ops:subagent:worker');

      holdNextFullList = true;
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await act(async () => {
        screen.getByTestId('delete').click();
      });
      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main', 'agent:ops:main']));

      const spawnedByCallsBefore = rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && params?.spawnedBy).length;
      await act(async () => {
        releaseHeldList();
      });
      // The held refresh has finished once it has asked for both roots' children.
      await waitFor(() => {
        expect(rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && params?.spawnedBy)).toHaveLength(spawnedByCallsBefore + 2);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(onError).not.toHaveBeenCalled();
      expect(listedKeys()).toEqual(['agent:main:main', 'agent:ops:main']);
    });

    it('keeps a subagent spawned while a delete lands in the list it switches to', async () => {
      installDeleteGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
        { sessionKey: 'agent:ops:subagent:worker', label: 'Worker' },
      ], () => null);
      const freshKey = 'agent:ops:subagent:fresh';
      // Once the spawn route answers, the gateway lists the new child; the refresh spawnSession
      // starts next is held, its answer taken before the delete, until after the delete has landed.
      const gateway = rpcMock.getMockImplementation()!;
      let spawned = false;
      let holdNextFullList = false;
      let releaseHeldList = () => {};
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        const answer = await gateway(method, params) as { sessions?: Array<Record<string, unknown>> };
        if (method !== 'sessions.list' || params?.spawnedBy) return answer;
        const listedNow = { sessions: spawned ? [...(answer.sessions ?? []), { sessionKey: freshKey, label: 'Fresh' }] : answer.sessions };
        if (holdNextFullList) {
          holdNextFullList = false;
          await new Promise<void>((resolve) => { releaseHeldList = resolve; });
        }
        return listedNow;
      });
      const baseFetch = globalThis.fetch;
      globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/api/sessions/spawn-subagent')) return baseFetch(input, init);
        spawned = true;
        holdNextFullList = true;
        return Promise.resolve(jsonResponse({ ok: true, sessionKey: freshKey, mode: 'direct' }));
      }) as typeof fetch;
      function SpawnProbe() {
        const { spawnSession } = useSessionContext();
        return (
          <button
            data-testid="spawn"
            onClick={() => { void spawnSession({ kind: 'subagent', task: 'go', parentSessionKey: 'agent:ops:main' }); }}
          />
        );
      }
      const onError = vi.fn();

      render(
        <SessionProvider>
          <SpawnProbe />
          <DeleteProbe target="agent:ops:subagent:worker" onError={onError} />
        </SessionProvider>,
      );
      await screen.findByText('agent:ops:subagent:worker');

      await act(async () => {
        screen.getByTestId('spawn').click();
      });
      await act(async () => {
        screen.getByTestId('delete').click();
      });
      await waitFor(() => expect(listedKeys()).not.toContain('agent:ops:subagent:worker'));
      await act(async () => {
        releaseHeldList();
      });

      await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent(freshKey));
      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main', 'agent:ops:main', freshKey]));
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('deleteSessions', () => {
    const CHATS = ['a', 'b', 'c'].map((id) => `agent:ops:subagent:${id}`);
    const row = (sessionKey: string, more: Record<string, unknown> = {}) => ({ sessionKey, sessionId: `id-${sessionKey}`, updatedAt: 1000, ...more });
    let stored: Array<Record<string, unknown>>;
    let refuse: (key: string) => string | null;
    let run: ReturnType<typeof useSessionContext>['deleteSessions'];
    let refresh: () => Promise<void>;

    function Probe() {
      const { sessions, deleteSessions, refreshSessions } = useSessionContext();
      useLayoutEffect(() => { run = deleteSessions; refresh = refreshSessions; });
      return <div data-testid="listed">{sessions.map(getSessionKey).join(' ')}</div>;
    }
    const deletes = () => rpcMock.mock.calls.filter(([method]) => method === 'sessions.delete').map(([, params]) => params);
    async function show() {
      stored = [row('agent:ops:main'), ...CHATS.map((key) => row(key))];
      refuse = () => null;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') return { sessions: stored };
        if (method !== 'sessions.delete') return {};
        const why = refuse(String(params?.key));
        if (why) throw new Error(why);
        stored = stored.filter(({ sessionKey }) => sessionKey !== params?.key);
        return { ok: true };
      });
      render(<SessionProvider><Probe /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('listed')).toHaveTextContent(CHATS[2]));
    }

    it('deletes them in order, each only as the conversation it was, and takes them off the list', async () => {
      await show();
      const onProgress = vi.fn();
      const result = await act(() => run(CHATS, { onProgress }));
      expect(result).toEqual({ deleted: 3, failed: [], isCut: false });
      expect(deletes()).toEqual(CHATS.map((key) => ({ key, deleteTranscript: true, expectedSessionId: `id-${key}` })));
      expect(onProgress.mock.calls).toEqual([[1], [2], [3]]);
      expect(screen.getByTestId('listed')).toHaveTextContent(/^agent:ops:main$/);
    });

    it('goes on after a refusal, and leaves alone what was used again since it was listed', async () => {
      await show();
      refuse = (key) => (key === CHATS[0] ? 'Session is still active; try again.' : null);
      stored = stored.map((session) => (session.sessionKey === CHATS[1] ? { ...session, updatedAt: 2000 } : session));
      const result = await act(() => run(CHATS));
      expect(result).toMatchObject({ deleted: 1, failed: [{ key: CHATS[0], reason: 'Session is still active; try again.' }, { key: CHATS[1], reason: 'It was used again.' }] });
      expect(deletes().map(({ key }) => key)).toEqual([CHATS[0], CHATS[2]]);
      expect(screen.getByTestId('listed')).toHaveTextContent(`${CHATS[0]} ${CHATS[1]}`);
    });

    it('leaves alone what is used again while it is at work, and does not count what somebody else deleted', async () => {
      await show();
      const answer = rpcMock.getMockImplementation()!;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        const reply = await answer(method, params);
        if (method === 'sessions.delete' && params?.key === CHATS[0]) {
          stored = stored.map((session) => (session.sessionKey === CHATS[1] ? { ...session, updatedAt: 3000 } : session));
          await act(refresh);
          return { ok: true, deleted: false };
        }
        return reply;
      });
      // Not inside act: the list has to be drawn while it goes on
      const result = await run(CHATS);
      expect(result).toEqual({ deleted: 1, failed: [{ key: CHATS[1], reason: 'It was used again.' }], isCut: false });
      expect(deletes().map(({ key }) => key)).toEqual([CHATS[0], CHATS[2]]);
    });

    it('keeps a chat when a new one has begun inside it', async () => {
      await show();
      stored = [...stored, row('agent:ops:subagent:new', { parentId: CHATS[0], spawnedBy: CHATS[0] })];
      expect(await act(() => run([CHATS[0]]))).toMatchObject({ deleted: 0, failed: [{ key: CHATS[0], reason: 'A chat inside it stays.' }] });
      expect(deletes()).toEqual([]);
    });

    it('stops when it is told to, after the one it is at', async () => {
      await show();
      const stop = new AbortController();
      expect(await act(() => run(CHATS, { signal: stop.signal, onProgress: () => stop.abort() }))).toMatchObject({ deleted: 1, failed: [] });
      expect(deletes()).toHaveLength(1);
    });

    it('never tries an agent itself', async () => {
      await show();
      await act(async () => { await expect(run([...CHATS, 'agent:ops:main'])).rejects.toThrow('Nothing was deleted'); });
      expect(deletes()).toEqual([]);
    });
  });

  describe('getAgentRemovalInfo', () => {
    function WorkspaceProbe({ agentId, onResult }: { agentId: string; onResult: (result: unknown) => void }) {
      const { getAgentRemovalInfo } = useSessionContext();
      return <button data-testid="workspace" onClick={() => { void getAgentRemovalInfo(agentId).then(onResult); }} />;
    }

    function installAgentsList(answer: () => unknown) {
      const gateway = rpcMock.getMockImplementation()!;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'agents.list') return answer();
        return gateway(method, params);
      });
    }

    async function lookUp(agentId: string) {
      const onResult = vi.fn();
      render(<SessionProvider><WorkspaceProbe agentId={agentId} onResult={onResult} /></SessionProvider>);
      await act(async () => {
        screen.getByTestId('workspace').click();
      });
      await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
      return onResult.mock.calls[0][0];
    }

    const AGENTS = {
      agents: [
        { id: 'main', workspace: '/home/me/.openclaw/workspace' },
        { id: 'ops', workspace: '/home/me/.openclaw/workspace/ops' },
        { id: 'side', workspace: '/home/me/.openclaw/workspace-side' },
      ],
    };

    it('finds an agent workspace and the agent whose workspace holds it', async () => {
      installAgentsList(() => AGENTS);
      expect(await lookUp('ops')).toEqual({
        path: '/home/me/.openclaw/workspace/ops',
        overlap: { agentId: 'main', relation: 'inside' },
        isOnlyAgent: false,
      });
    });

    it('names an agent whose workspace sits inside this one', async () => {
      installAgentsList(() => AGENTS);
      expect(await lookUp('main')).toEqual({
        path: '/home/me/.openclaw/workspace',
        overlap: { agentId: 'ops', relation: 'contains' },
        isOnlyAgent: false,
      });
    });

    it('names an agent that uses the same folder', async () => {
      installAgentsList(() => ({
        agents: [...AGENTS.agents, { id: 'twin', workspace: '/home/me/.openclaw/workspace-side/' }],
      }));
      expect(await lookUp('side')).toEqual({
        path: '/home/me/.openclaw/workspace-side',
        overlap: { agentId: 'twin', relation: 'same' },
        isOnlyAgent: false,
      });
    });

    it('names no holder for a workspace beside the others', async () => {
      installAgentsList(() => AGENTS);
      expect(await lookUp('side')).toEqual({ path: '/home/me/.openclaw/workspace-side', isOnlyAgent: false });
    });

    it('says when the agent is the only one the gateway lists', async () => {
      installAgentsList(() => ({ agents: [{ id: 'main', workspace: '/home/me/.openclaw/workspace' }] }));
      expect(await lookUp('main')).toEqual({ path: '/home/me/.openclaw/workspace', isOnlyAgent: true });
    });

    it('answers null for an agent agents.list does not have', async () => {
      installAgentsList(() => AGENTS);
      expect(await lookUp('ghost')).toBeNull();
    });

    it('answers null when agents.list fails', async () => {
      vi.spyOn(console, 'debug').mockImplementation(() => {});
      installAgentsList(() => { throw new Error('gateway unreachable'); });
      expect(await lookUp('ops')).toBeNull();
    });
  });

  describe('removeAgent', () => {
    const OPS_TREE = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:ops:main', label: 'Ops' },
      { sessionKey: 'agent:ops:subagent:worker', label: 'Worker' },
      { sessionKey: 'agent:ops:cron:nightly', label: 'Nightly' },
    ];

    // Gateway stand-in: agents.delete refuses with the given message, or drops every stored session of the agent.
    function installRemoveGateway(initial: Array<Record<string, unknown>>, refusal: string | null = null) {
      let stored = [...initial];
      const gateway = { add: (session: Record<string, unknown>) => { stored = [...stored, session]; } };
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list') return { sessions: stored };
        if (method === 'agents.delete') {
          if (refusal) throw new Error(refusal);
          const prefix = `agent:${String(params?.agentId)}:`;
          stored = stored.filter((session) => !String(session.sessionKey).startsWith(prefix));
          return { ok: true, agentId: params?.agentId };
        }
        return {};
      });
      return gateway;
    }

    function listedKeys() {
      return screen.getAllByRole('listitem').map((item) => item.textContent);
    }

    function RemoveProbe({ agentId, deleteFiles = false, select, onError }: {
      agentId: string;
      deleteFiles?: boolean;
      select?: string;
      onError: (err: Error) => void;
    }) {
      const { sessions, currentSession, removeAgent, setCurrentSession } = useSessionContext();
      return (
        <div>
          <div data-testid="current-session">{currentSession}</div>
          <ul>
            {sessions.map((session) => <li key={getSessionKey(session)}>{getSessionKey(session)}</li>)}
          </ul>
          {select && <button data-testid="select" onClick={() => setCurrentSession(select)} />}
          <button data-testid="remove" onClick={() => { removeAgent(agentId, { deleteFiles }).catch(onError); }} />
        </div>
      );
    }

    it.each([false, true])('calls agents.delete for the agent with deleteFiles %s and drops all of its sessions', async (deleteFiles) => {
      installRemoveGateway(OPS_TREE);
      const onError = vi.fn();

      render(<SessionProvider><RemoveProbe agentId="ops" deleteFiles={deleteFiles} onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:nightly');

      await act(async () => {
        screen.getByTestId('remove').click();
      });

      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main']));
      expect(onError).not.toHaveBeenCalled();
      expect(rpcMock.mock.calls.filter(([method]) => method === 'agents.delete'))
        .toEqual([['agents.delete', { agentId: 'ops', deleteFiles }]]);
      expect(rpcMock.mock.calls.some(([method]) => method === 'sessions.delete')).toBe(false);
    });

    it('leaves every session in place and rejects with the gateway refusal', async () => {
      const refusal = 'Agent "ops" owns the shared auth store and cannot be deleted.';
      installRemoveGateway(OPS_TREE, refusal);
      const onError = vi.fn();

      render(<SessionProvider><RemoveProbe agentId="ops" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:nightly');

      await act(async () => {
        screen.getByTestId('remove').click();
      });

      await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError.mock.calls[0][0].message).toBe(refusal);
      expect(listedKeys()).toEqual(OPS_TREE.map((session) => session.sessionKey));
    });

    it('switches away from a removed agent session and drops its pins', async () => {
      installRemoveGateway(OPS_TREE);
      localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify([
        'agent:ops:main',
        'agent:ops:subagent:worker',
        'agent:main:main',
      ]));
      resetPinnedSessionsCache();
      onTestFinished(() => {
        localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY);
        resetPinnedSessionsCache();
      });
      const onError = vi.fn();

      render(<SessionProvider><RemoveProbe agentId="ops" select="agent:ops:subagent:worker" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:subagent:worker');
      act(() => {
        screen.getByTestId('select').click();
      });
      expect(screen.getByTestId('current-session')).toHaveTextContent('agent:ops:subagent:worker');

      await act(async () => {
        screen.getByTestId('remove').click();
      });

      await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
      expect(onError).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) ?? '[]')).toEqual(['agent:main:main']);
    });

    it('drops every pin of the removed agent, also of sessions the list does not show', async () => {
      installRemoveGateway(OPS_TREE);
      localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify([
        'agent:ops:subagent:away',
        'agent:ops:acp:abc',
        'agent:ops:main',
        'agent:main:main',
        'agent:opsx:main',
      ]));
      resetPinnedSessionsCache();
      onTestFinished(() => {
        localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY);
        resetPinnedSessionsCache();
      });
      const onError = vi.fn();

      render(<SessionProvider><RemoveProbe agentId="ops" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:nightly');

      await act(async () => {
        screen.getByTestId('remove').click();
      });

      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main']));
      expect(onError).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) ?? '[]')).toEqual(['agent:main:main', 'agent:opsx:main']);
    });

    it('clears the statuses of the removed agent sessions', async () => {
      installRemoveGateway(OPS_TREE);
      function OpsStatus() {
        const { agentStatus, unreadSessions } = useSessionContext();
        return (
          <>
            <div data-testid="ops-status">{agentStatus['agent:ops:main']?.status ?? 'NONE'}</div>
            <div data-testid="gone-status">{agentStatus['agent:ops:subagent:gone']?.status ?? 'NONE'}</div>
            <div data-testid="gone-unread">{String(Boolean(unreadSessions['agent:ops:subagent:gone']))}</div>
          </>
        );
      }
      const onError = vi.fn();

      render(<SessionProvider><OpsStatus /><RemoveProbe agentId="ops" onError={onError} /></SessionProvider>);
      await screen.findByText('agent:ops:cron:nightly');
      await waitFor(() => expect(subscribedHandler).not.toBeNull());
      await act(async () => {
        subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:ops:main', state: 'final' } });
        // A child the list does not show
        subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:ops:subagent:gone', state: 'final' } });
        await Promise.resolve();
      });
      expect(screen.getByTestId('ops-status').textContent).toBe('DONE');
      expect(screen.getByTestId('gone-status').textContent).toBe('DONE');
      expect(screen.getByTestId('gone-unread').textContent).toBe('true');

      await act(async () => {
        screen.getByTestId('remove').click();
      });

      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main']));
      expect(onError).not.toHaveBeenCalled();
      expect(screen.getByTestId('ops-status').textContent).toBe('NONE');
      expect(screen.getByTestId('gone-status').textContent).toBe('NONE');
      expect(screen.getByTestId('gone-unread').textContent).toBe('false');
    });

    it('keeps a child the list never showed out of an older refresh that lands after the removal', async () => {
      const gateway = installRemoveGateway(OPS_TREE);
      // Hold one full sessions.list answer, taken after a new child appeared but before the removal.
      // The removal's own refresh fails, so only the held answer could bring that child in.
      const answer = rpcMock.getMockImplementation()!;
      let holdNextFullList = false;
      let failNextFullList = false;
      let releaseHeldList = () => {};
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list' && !params?.spawnedBy && failNextFullList) {
          failNextFullList = false;
          throw new Error('gateway unreachable');
        }
        const result = await answer(method, params);
        if (method === 'agents.delete') failNextFullList = true;
        if (method === 'sessions.list' && !params?.spawnedBy && holdNextFullList) {
          holdNextFullList = false;
          await new Promise<void>((resolve) => { releaseHeldList = resolve; });
        }
        return result;
      });
      vi.spyOn(console, 'debug').mockImplementation(() => {});
      const onError = vi.fn();

      render(
        <SessionProvider>
          <SessionRefreshProbe />
          <RemoveProbe agentId="ops" onError={onError} />
        </SessionProvider>,
      );
      await screen.findByText('agent:ops:cron:nightly');

      gateway.add({ sessionKey: 'agent:ops:subagent:fresh', label: 'Fresh' });
      holdNextFullList = true;
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await act(async () => {
        screen.getByTestId('remove').click();
      });
      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main']));

      await act(async () => {
        releaseHeldList();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(onError).not.toHaveBeenCalled();
      expect(listedKeys()).toEqual(['agent:main:main']);
    });

    it('reads the identity of an agent re-created with the same id afresh', async () => {
      // No labels on the agent rows, so they show their identity names.
      const gateway = installRemoveGateway([
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:ops:main' },
      ]);
      let identityName = 'Old Ops';
      const baseFetch = globalThis.fetch;
      globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/workspace/identity?agentId=ops')) {
          return Promise.resolve(jsonResponse({ ok: true, content: `# IDENTITY.md\n- Name: ${identityName}\n` }));
        }
        return baseFetch(input, init);
      }) as typeof fetch;
      const onError = vi.fn();

      render(
        <SessionProvider>
          <SessionDisplayLabels />
          <SessionRefreshProbe />
          <RemoveProbe agentId="ops" onError={onError} />
        </SessionProvider>,
      );
      expect(await screen.findByText('Old Ops (ops)')).toBeInTheDocument();

      await act(async () => {
        screen.getByTestId('remove').click();
      });
      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main']));

      identityName = 'New Ops';
      gateway.add({ sessionKey: 'agent:ops:main' });
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });

      expect(await screen.findByText('New Ops (ops)')).toBeInTheDocument();
      expect(onError).not.toHaveBeenCalled();
    });

    it('keeps a removed agent gone when a refresh that started before the removal lands after it', async () => {
      installRemoveGateway(OPS_TREE);
      // Hold one full sessions.list answer, taken before the removal, until after the removal has landed.
      // The removal's own refresh fails, so only the held, older answer could bring the agent's rows back.
      const gateway = rpcMock.getMockImplementation()!;
      let holdNextFullList = false;
      let failNextFullList = false;
      let releaseHeldList = () => {};
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.list' && !params?.spawnedBy && failNextFullList) {
          failNextFullList = false;
          throw new Error('gateway unreachable');
        }
        const answer = await gateway(method, params);
        if (method === 'agents.delete') failNextFullList = true;
        if (method === 'sessions.list' && !params?.spawnedBy && holdNextFullList) {
          holdNextFullList = false;
          await new Promise<void>((resolve) => { releaseHeldList = resolve; });
        }
        return answer;
      });
      vi.spyOn(console, 'debug').mockImplementation(() => {});
      const onError = vi.fn();

      render(
        <SessionProvider>
          <SessionRefreshProbe />
          <RemoveProbe agentId="ops" onError={onError} />
        </SessionProvider>,
      );
      await screen.findByText('agent:ops:cron:nightly');

      holdNextFullList = true;
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await act(async () => {
        screen.getByTestId('remove').click();
      });
      await waitFor(() => expect(listedKeys()).toEqual(['agent:main:main']));

      const spawnedByCallsBefore = rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && params?.spawnedBy).length;
      await act(async () => {
        releaseHeldList();
      });
      // The held refresh has finished once it has asked for both roots' children.
      await waitFor(() => {
        expect(rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && params?.spawnedBy)).toHaveLength(spawnedByCallsBefore + 2);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(onError).not.toHaveBeenCalled();
      expect(listedKeys()).toEqual(['agent:main:main']);
    });
  });

  it('lets an older refresh land when a newer one failed to reach the gateway', async () => {
    let listed = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:main:subagent:worker', label: 'Worker' },
    ];
    let nextFullList: 'answer' | 'hold' | 'fail' = 'answer';
    let releaseHeldList = () => {};
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'sessions.list') return {};
      if (params?.spawnedBy) return { sessions: [] };
      const mode = nextFullList;
      nextFullList = 'answer';
      if (mode === 'fail') throw new Error('gateway timeout');
      const answer = { sessions: listed };
      if (mode === 'hold') await new Promise<void>((resolve) => { releaseHeldList = resolve; });
      return answer;
    });

    render(
      <SessionProvider>
        <SessionRefreshProbe />
        <SessionLabels />
      </SessionProvider>,
    );
    await screen.findByText('Worker');

    listed = [{ sessionKey: 'agent:main:main', label: 'Main' }];
    nextFullList = 'hold';
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    nextFullList = 'fail';
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      releaseHeldList();
    });

    // The only answer the gateway gave since the worker went away must reach the list.
    await waitFor(() => expect(screen.queryByText('Worker')).not.toBeInTheDocument());
  });

  it('applies only the newest of two overlapping refreshes when the older one answers last', async () => {
    let listed = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:main:subagent:worker', label: 'Worker' },
    ];
    let holdNextFullList = false;
    let releaseHeldList = () => {};
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'sessions.list') return {};
      if (params?.spawnedBy) return { sessions: [] };
      const answer = { sessions: listed };
      if (holdNextFullList) {
        holdNextFullList = false;
        await new Promise<void>((resolve) => { releaseHeldList = resolve; });
      }
      return answer;
    });

    render(
      <SessionProvider>
        <SessionRefreshProbe />
        <SessionLabels />
      </SessionProvider>,
    );
    await screen.findByText('Worker');

    holdNextFullList = true;
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    listed = [{ sessionKey: 'agent:main:main', label: 'Main' }];
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    await waitFor(() => expect(screen.queryByText('Worker')).not.toBeInTheDocument());

    await act(async () => {
      releaseHeldList();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByText('Worker')).not.toBeInTheDocument();
  });

  it('carries a change of harness into a listed row whose bare model id stayed the same', async () => {
    let provider = 'anthropic';
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'sessions.list') return {};
      if (params?.spawnedBy) return { sessions: [] };
      return { sessions: [{ sessionKey: 'agent:main:main', model: 'claude-haiku-5-5', modelProvider: provider }] };
    });

    function MainRow() {
      const { sessions } = useSessionContext();
      const row = sessions.find((session) => getSessionKey(session) === 'agent:main:main');
      return <div data-testid="main-row">{row ? `${row.modelProvider}/${row.model}` : 'none'}</div>;
    }

    render(
      <SessionProvider>
        <SessionRefreshProbe />
        <MainRow />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('main-row')).toHaveTextContent('anthropic/claude-haiku-5-5'));

    provider = 'opencode-go';
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    await waitFor(() => expect(screen.getByTestId('main-row')).toHaveTextContent('opencode-go/claude-haiku-5-5'));
  });

  it('carries a status or updatedAt change into a listed row even when nothing else changed', async () => {
    let worker = { status: 'running', updatedAt: 1_000 };
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'sessions.list') return {};
      if (params?.spawnedBy) return { sessions: [] };
      return {
        sessions: [
          { sessionKey: 'agent:main:main', label: 'Main' },
          { sessionKey: 'agent:main:subagent:worker', label: 'Worker', totalTokens: 1_200, ...worker },
        ],
      };
    });

    function WorkerRow() {
      const { sessions } = useSessionContext();
      const row = sessions.find((session) => getSessionKey(session) === 'agent:main:subagent:worker');
      return <div data-testid="worker-row">{row ? `${row.status}@${row.updatedAt}` : 'none'}</div>;
    }

    render(
      <SessionProvider>
        <SessionRefreshProbe />
        <WorkerRow />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('worker-row')).toHaveTextContent('running@1000'));

    // The run failed before it spent a token: only the status moved.
    worker = { status: 'failed', updatedAt: 1_000 };
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    await waitFor(() => expect(screen.getByTestId('worker-row')).toHaveTextContent('failed@1000'));

    worker = { status: 'failed', updatedAt: 2_000 };
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    await waitFor(() => expect(screen.getByTestId('worker-row')).toHaveTextContent('failed@2000'));
  });

  describe('polling a gateway that reports a complete session list', () => {
    const root = 'agent:main:main';
    const child = { key: 'agent:main:subagent:listed', spawnedBy: root };
    const late = { key: 'agent:main:subagent:late', spawnedBy: root };
    const complete = {
      sessions: [{ key: root }, child], count: 2, totalCount: 2, hasMore: false, nextOffset: null,
    };

    function serve(page: object, firstRead?: Promise<void>) {
      const discovery = vi.fn();
      rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
        if (method !== 'sessions.list') return {};
        if (!params?.spawnedBy) {
          await firstRead;
          return page;
        }
        discovery(params.spawnedBy);
        return { sessions: [child, late] };
      });
      render(<SessionProvider><SessionLabels /><SessionRefreshProbe /></SessionProvider>);
      return discovery;
    }

    it('skips duplicate discovery on startup and polls but rechecks on refresh and before dropping a known child', async () => {
      vi.useFakeTimers();
      const discovery = serve(complete);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText(child.key)).toBeInTheDocument();
      expect(discovery).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(rpcMock.mock.calls.filter(([name]) => name === 'sessions.list')).toHaveLength(2);
      expect(discovery).not.toHaveBeenCalled();
      await act(async () => screen.getByTestId('refresh-sessions').click());
      expect(screen.getByText(late.key)).toBeInTheDocument();
      expect(discovery).toHaveBeenCalledExactlyOnceWith(root);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(discovery).toHaveBeenCalledTimes(2);
      expect(screen.getByText(late.key)).toBeInTheDocument();
    });

    it('rechecks a missing child reported while the initial snapshot was in flight', async () => {
      vi.useFakeTimers();
      let finish!: () => void;
      const discovery = serve(complete, new Promise<void>(resolve => { finish = resolve; }));
      for (let i = 0; i < 2; i++) {
        act(() => subscribedHandler?.({
          type: 'event', event: 'chat', payload: { sessionKey: late.key, state: 'started' },
        }));
        await act(() => vi.advanceTimersByTimeAsync(150));
      }
      const lists = () => rpcMock.mock.calls.filter(([name]) => name === 'sessions.list');
      expect(lists()).toHaveLength(1);
      await act(async () => finish());
      expect(discovery).toHaveBeenCalledExactlyOnceWith(root);
      expect(lists()).toHaveLength(3);
      expect(screen.getByText(late.key)).toBeInTheDocument();
    });

    it('uses the next allowed poll to discover a missing child after gateway backoff', async () => {
      vi.useFakeTimers();
      const isPollDeferred = vi.fn(() => false);
      mockUseGateway.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe: subscribeMock, isPollDeferred });
      const discovery = serve(complete);
      await act(() => vi.advanceTimersByTimeAsync(0));
      isPollDeferred.mockReturnValue(true);
      act(() => subscribedHandler?.({
        type: 'event', event: 'chat', payload: { sessionKey: late.key, state: 'started' },
      }));
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(rpcMock.mock.calls.filter(([name]) => name === 'sessions.list')).toHaveLength(1);
      isPollDeferred.mockReturnValue(false);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(discovery).toHaveBeenCalledExactlyOnceWith(root);
      expect(screen.getByText(late.key)).toBeInTheDocument();
    });

    it.each(['full', 'children', 'invalid children'])('retries a failed %s read on the next poll without spinning', async failure => {
      vi.useFakeTimers();
      let reads = 0;
      const discovery = vi.fn();
      rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
        if (method !== 'sessions.list') return {};
        if (!params?.spawnedBy) {
          if (++reads === 2 && failure === 'full') throw new Error('unavailable');
          return complete;
        }
        discovery(params.spawnedBy);
        if (reads === 2 && failure === 'children') throw new Error('unavailable');
        if (reads === 2) return {};
        return { sessions: [late] };
      });
      render(<SessionProvider><SessionLabels /></SessionProvider>);
      await act(() => vi.advanceTimersByTimeAsync(0));
      act(() => subscribedHandler?.({
        type: 'event', event: 'chat', payload: { sessionKey: late.key, state: 'started' },
      }));
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(reads).toBe(2);
      expect(screen.queryByText(late.key)).toBeNull();
      discovery.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(discovery).toHaveBeenCalledExactlyOnceWith(root);
      expect(screen.getByText(late.key)).toBeInTheDocument();
    });

    it.each([
      { hasMore: true },
      { nextOffset: 2 },
      { totalCount: 3 },
      { count: 1 },
      { hasMore: undefined },
      { sessions: [{ key: root }, { key: 'agent:main:other' }] },
      { sessions: [{ key: root }, { key: root, spawnedBy: root }] },
    ])('keeps child discovery for ambiguous pages (%j)', async override => {
      const discovery = serve({ ...complete, ...override });
      expect(await screen.findByText(late.key)).toBeInTheDocument();
      expect(discovery).toHaveBeenCalledWith(root);
    });

    it('checks for a saved chat missing from an otherwise complete list before selecting a fallback', async () => {
      sessionStorage.setItem('nerve:openSession', late.key);
      const discovery = serve(complete);
      await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent(late.key));
      expect(discovery).toHaveBeenCalledExactlyOnceWith(root);
    });
  });

  describe('the chat open in this tab, after a reload', () => {
    /** Every chat the provider has had open, in order, as its consumers saw it. */
    function OpenedSessions({ seen }: { seen: string[] }) {
      const { currentSession, setCurrentSession } = useSessionContext();
      if (seen[seen.length - 1] !== currentSession) seen.push(currentSession);
      return (
        <div>
          <div data-testid="current-session">{currentSession}</div>
          <button data-testid="open-designer" onClick={() => setCurrentSession('agent:designer:main')} />
        </div>
      );
    }

    function holdInitialLists(withHistory = false) {
      const methods = new Set(['sessions.list']);
      if (withHistory) methods.add('chat.history');
      mockUseGateway.mockImplementation(() => ({ connectionState: connectionStateValue, rpc: rpcMock, subscribe: subscribeMock, methods }));
      const pending = new Map<number, (keys: string[]) => void>();
      let failPreview!: () => void;
      rpcMock.mockImplementation(async (method: string, params: { limit?: number; spawnedBy?: string }) => {
        if (method !== 'sessions.list') return {};
        if (params.spawnedBy) return { sessions: [] };
        return new Promise((resolve, reject) => {
          if (params.limit === 16) failPreview = () => reject(new Error('preview failed'));
          pending.set(params.limit!, keys => resolve({ sessions: keys.map(key => ({ key })) }));
        });
      });
      const seen: string[] = [];
      function Ready() {
        const { sessionsReady, finishOpeningHistory } = useSessionContext();
        return <button type="button" onClick={finishOpeningHistory}>{sessionsReady ? 'ready' : 'pending'}</button>;
      }
      const view = <SessionProvider><OpenedSessions seen={seen} /><Ready /></SessionProvider>;
      const { rerender } = render(view);
      expect([...pending.keys()]).toEqual(withHistory ? [16] : [16, 1000]);
      return {
        seen,
        pending,
        fail: () => act(async () => failPreview()),
        answer: (limit: number, keys: string[]) => act(async () => { pending.get(limit)!(keys); }),
        disconnect: () => {
          connectionStateValue = 'disconnected';
          rerender(<SessionProvider><OpenedSessions seen={seen} /><Ready /></SessionProvider>);
        },
      };
    }

    it('lets opening history finish before the full list and still respects a later choice', async () => {
      vi.useFakeTimers();
      const { answer, pending, seen } = holdInitialLists(true);
      await answer(16, ['agent:main:main', 'agent:designer:main']);
      expect(seen).toEqual(['', 'agent:main:main']);
      expect(pending.has(1000)).toBe(false);
      act(() => screen.getByTestId('open-designer').click());
      await act(async () => screen.getByText('pending').click());
      expect(pending.has(1000)).toBe(true);
      await answer(1000, ['agent:main:main', 'agent:designer:main']);
      expect(screen.getByText('ready')).toBeInTheDocument();
      expect(seen).toEqual(['', 'agent:main:main', 'agent:designer:main']);
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(rpcMock.mock.calls.filter(([name, params]) => name === 'sessions.list' && params.limit === 1000)).toHaveLength(1);
    });

    it.each(['success', 'failure'])('releases the sidebar on history %s before the deadline', async outcome => {
      const { ChatProvider } = await import('./ChatContext');
      vi.useFakeTimers();
      const methods = new Set(['sessions.list', 'chat.history']);
      mockUseGateway.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe: subscribeMock, methods });
      let settleHistory!: () => void;
      const history = new Promise((resolve, reject) => {
        settleHistory = () => {
          if (outcome === 'success') resolve({ messages: [] });
          else reject(new Error('History unavailable'));
        };
      });
      const reads: number[] = [];
      rpcMock.mockImplementation(async (method: string, params?: { limit?: number; spawnedBy?: string }) => {
        if (method === 'chat.history') return history;
        if (method !== 'sessions.list' || params?.spawnedBy) return {};
        reads.push(params!.limit!);
        return { sessions: [{ key: 'agent:main:main' }], hasMore: params?.limit === 16 };
      });
      render(<SessionProvider><ChatProvider><SessionLabels /></ChatProvider></SessionProvider>);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(rpcMock).toHaveBeenCalledWith('chat.history', expect.objectContaining({ sessionKey: 'agent:main:main' }));
      expect(reads).toEqual([16]);
      await act(async () => settleHistory());
      expect(reads).toEqual([16, 1000]);
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(reads).toEqual([16, 1000]);
    });

    it('starts the full list after 500 ms if the preview stalls', async () => {
      vi.useFakeTimers();
      const { answer, pending } = holdInitialLists(true);
      await act(() => vi.advanceTimersByTimeAsync(499));
      expect(pending.has(1000)).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(pending.has(1000)).toBe(true);
      await answer(16, ['agent:main:main']);
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(rpcMock.mock.calls.filter(([name, params]) => name === 'sessions.list' && params.limit === 1000)).toHaveLength(1);
      await answer(1000, ['agent:main:main']);
      expect(screen.getByText('ready')).toBeInTheDocument();
    });

    it.each(['settles', 'stalls'])('gives confirmed history up to a second after a slow preview when history %s', async outcome => {
      vi.useFakeTimers();
      const { answer, pending } = holdInitialLists(true);
      await act(() => vi.advanceTimersByTimeAsync(450));
      await answer(16, ['agent:main:main']);
      await act(() => vi.advanceTimersByTimeAsync(outcome === 'settles' ? 750 : 999));
      expect(pending.has(1000)).toBe(false);
      if (outcome === 'settles') await act(async () => screen.getByText('pending').click());
      else await act(() => vi.advanceTimersByTimeAsync(1));
      expect(pending.has(1000)).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(rpcMock.mock.calls.filter(([name, params]) => name === 'sessions.list' && params.limit === 1000)).toHaveLength(1);
      await answer(1000, ['agent:main:main']);
      expect(screen.getByText('ready')).toBeInTheDocument();
    });

    it('cancels the longer history wait when the gateway disconnects', async () => {
      vi.useFakeTimers();
      const { answer, pending, disconnect } = holdInitialLists(true);
      await answer(16, ['agent:main:main']);
      await act(() => vi.advanceTimersByTimeAsync(650));
      disconnect();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(pending.has(1000)).toBe(false);
    });

    it.each(['missing', 'failed'])('does not wait for history when the saved room is %s in the preview', async mode => {
      vi.useFakeTimers();
      sessionStorage.setItem('nerve:openSession', 'agent:older:main');
      const { answer, fail, pending, seen } = holdInitialLists(true);
      if (mode === 'failed') await fail();
      else await answer(16, ['agent:main:main']);
      expect(pending.has(1000)).toBe(true);
      expect(seen).toEqual(['']);
      await answer(1000, ['agent:main:main', 'agent:older:main']);
      expect(seen).toEqual(['', 'agent:older:main']);
    });

    it('does not dispatch the held list to a disconnected gateway', async () => {
      vi.useFakeTimers();
      const { answer, disconnect, pending, seen } = holdInitialLists(true);
      disconnect();
      await answer(16, ['agent:main:main']);
      await act(() => vi.advanceTimersByTimeAsync(501));
      expect(pending.has(1000)).toBe(false);
      expect(seen).toEqual(['']);
    });

    it('opens the confirmed main room early without declaring the session list ready', async () => {
      const { answer, seen } = holdInitialLists();
      await answer(16, ['agent:main:main', 'agent:designer:main']);
      expect(seen).toEqual(['', 'agent:main:main']);
      expect(screen.getByText('pending')).toBeInTheDocument();
      act(() => screen.getByTestId('open-designer').click());
      await answer(1000, ['agent:main:main', 'agent:designer:main', 'agent:older:main']);
      expect(screen.getByText('ready')).toBeInTheDocument();
      expect(seen).toEqual(['', 'agent:main:main', 'agent:designer:main']);
    });

    it('honours a remembered room in recent rows even when another root is listed first', async () => {
      sessionStorage.setItem('nerve:openSession', 'agent:designer:main');
      const { answer, seen } = holdInitialLists();
      await answer(16, ['agent:main:main', 'agent:designer:main']);
      expect(seen).toEqual(['', 'agent:designer:main']);
      await answer(1000, ['agent:main:main', 'agent:designer:main']);
      expect(screen.getByText('ready')).toBeInTheDocument();
    });

    it('does not guess an alternative default from a partial list', async () => {
      const { answer, seen } = holdInitialLists();
      await answer(16, ['agent:designer:main']);
      expect(seen).toEqual(['']);
      await answer(1000, ['agent:designer:main', 'agent:main:main']);
      expect(seen).toEqual(['', 'agent:main:main']);
    });

    it('waits for a remembered chat missing from the recent rows', async () => {
      sessionStorage.setItem('nerve:openSession', 'agent:older:main');
      const { answer, seen } = holdInitialLists();
      await answer(16, ['agent:main:main']);
      expect(seen).toEqual(['']);
      await answer(1000, ['agent:main:main', 'agent:older:main']);
      expect(seen).toEqual(['', 'agent:older:main']);
    });

    it('finishes without a preview and ignores one that arrives after the full list', async () => {
      const { answer, seen } = holdInitialLists();
      await answer(1000, ['agent:designer:main']);
      expect(screen.getByText('ready')).toBeInTheDocument();
      await answer(16, ['agent:main:main']);
      expect(seen).toEqual(['', 'agent:designer:main']);
    });

    it('drops both initial reads on a disconnect', async () => {
      const { answer, disconnect, seen } = holdInitialLists();
      disconnect();
      await answer(16, ['agent:main:main']);
      await answer(1000, ['agent:main:main']);
      expect(seen).toEqual(['']);
    });

    it('lets the initial room request history before any child discovery', async () => {
      const order: string[] = [];
      function ChatProbe() {
        const { currentSession } = useSessionContext();
        useEffect(() => {
          if (currentSession) order.push('chat');
        }, [currentSession]);
        return null;
      }
      rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
        if (method !== 'sessions.list') return {};
        if (params?.spawnedBy) order.push('children');
        return { sessions: [{ key: 'agent:main:main' }] };
      });
      render(<SessionProvider><ChatProbe /></SessionProvider>);
      await waitFor(() => expect(order).toEqual(['chat', 'children']));
    });

    it('opens a confirmed room while the child lists are pending and preserves a later choice', async () => {
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const roots = [{ key: 'agent:main:main' }, { key: 'agent:designer:main' }];
      rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
        if (method !== 'sessions.list') return {};
        if (!params?.spawnedBy) return { sessions: roots };
        await pending;
        return { sessions: [{ key: 'agent:designer:subagent:worker' }] };
      });
      const seen: string[] = [];
      render(<SessionProvider><OpenedSessions seen={seen} /></SessionProvider>);
      await waitFor(() => expect(seen).toEqual(['', 'agent:main:main']));
      act(() => screen.getByTestId('open-designer').click());
      await act(async () => { release(); });
      expect(seen).toEqual(['', 'agent:main:main', 'agent:designer:main']);
    });

    it('waits when only the child list can confirm the previously open room', async () => {
      const key = 'agent:main:subagent:worker';
      sessionStorage.setItem('nerve:openSession', key);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
        if (method !== 'sessions.list') return {};
        if (!params?.spawnedBy) return { sessions: [{ key: 'agent:main:main' }] };
        await pending;
        return { sessions: [{ key }] };
      });
      const seen: string[] = [];
      render(<SessionProvider><OpenedSessions seen={seen} /></SessionProvider>);
      await act(async () => { await Promise.resolve(); });
      expect(seen).toEqual(['']);
      await act(async () => { release(); });
      expect(seen).toEqual(['', key]);
    });

    it('reopens the chat that was open, once the list confirms it is still there', async () => {
      render(<SessionProvider><OpenedSessions seen={[]} /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
      act(() => { screen.getByTestId('open-designer').click(); });
      cleanup();

      const seen: string[] = [];
      render(<SessionProvider><OpenedSessions seen={seen} /></SessionProvider>);

      await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:designer:main'));
      // No other chat was open on the way, and nothing before the list answered
      expect(seen).toEqual(['', 'agent:designer:main']);
    });

    it('opens the default chat as before when the chat that was open is gone, never the gone one', async () => {
      sessionStorage.setItem('nerve:openSession', 'agent:gone:main');
      const seen: string[] = [];

      render(<SessionProvider><OpenedSessions seen={seen} /></SessionProvider>);

      await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
      expect(seen).toEqual(['', 'agent:main:main']);
      expect(sessionStorage.getItem('nerve:openSession')).toBe('agent:main:main');
    });
  });

  it('waits for the gateway default on an empty list instead of opening an unlisted main agent', async () => {
    let finish!: (answer: unknown) => void;
    const roster = new Promise(resolve => { finish = resolve; });
    rpcMock.mockImplementation(async (method: string) => method === 'agents.list' ? roster : { sessions: [] });
    function Probe() {
      const { sessionsReady, currentSession } = useSessionContext();
      return <div>{sessionsReady ? 'ready' : 'pending'}:{currentSession}</div>;
    }
    render(<SessionProvider><Probe /></SessionProvider>);
    await screen.findByText('ready:');
    await act(async () => finish({ defaultId: 'ops', mainKey: 'desk', agents: [{ id: 'ops' }] }));
    expect(screen.getByText('ready:agent:ops:desk')).toBeInTheDocument();
  });

  it('opens the default agent\'s main chat on a new gateway that lists no session yet, so the first message has a chat to go to', async () => {
    rpcMock.mockImplementation(async (method: string) => (method === 'sessions.list' ? { sessions: [] } : {}));

    render(
      <SessionProvider>
        <SessionLabels />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main');
    });
  });

  it('opens the default agent\'s main chat when the list has no agent\'s main chat yet, only a cron run', async () => {
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'sessions.list') return {};
      return { sessions: params?.spawnedBy ? [] : [{ sessionKey: 'agent:main:cron:daily-digest', label: 'Cron: Daily Digest' }] };
    });

    render(
      <SessionProvider>
        <SessionLabels />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Cron: Daily Digest')).toBeInTheDocument();
      expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main');
    });
  });

  it('keeps a listed chat that is open, or was open before a reload, though no agent\'s main chat is listed', async () => {
    sessionStorage.setItem('nerve:openSession', 'agent:main:cron:daily-digest');
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'sessions.list') return {};
      return { sessions: params?.spawnedBy ? [] : [{ sessionKey: 'agent:main:cron:daily-digest', label: 'Cron: Daily Digest' }] };
    });

    render(
      <SessionProvider>
        <SessionLabels />
        <SessionRefreshProbe />
      </SessionProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:cron:daily-digest'));
    await act(async () => {
      screen.getByTestId('refresh-sessions').click();
    });
    expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:cron:daily-digest');
  });

  it('uses the full gateway session list for sidebar refreshes so older agent chats stay visible', async () => {
    render(
      <SessionProvider>
        <SessionLabels />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Designer')).toBeInTheDocument();
    });

    expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    expect(rpcMock).not.toHaveBeenCalledWith('sessions.list', expect.objectContaining({ activeMinutes: expect.any(Number) }));
  });

  it('hydrates root session labels from IDENTITY.md names', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', displayName: 'stale reviewer label' },
          ],
        };
      }
      return {};
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/workspace/identity?agentId=reviewer')) {
        return Promise.resolve(jsonResponse({ ok: true, content: '# IDENTITY.md\n- Name: Reviewer Prime\n- Role: Review agent\n' }));
      }
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    render(
      <SessionProvider>
        <SessionDisplayLabels />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Jen (main)')).toBeInTheDocument();
      expect(screen.getByText('Reviewer Prime (reviewer)')).toBeInTheDocument();
    });
  });

  it('clears stale identity labels when a non-main root has no parseable identity name', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', identityName: 'Reviewer Prime' },
          ],
        };
      }
      return {};
    });

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/workspace/identity?agentId=reviewer')) {
        return Promise.resolve(jsonResponse({ ok: true, content: '# IDENTITY.md\n- Role: Review agent\n' }));
      }
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    render(
      <SessionProvider>
        <SessionDisplayLabels />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Jen (main)')).toBeInTheDocument();
      expect(screen.getByText('reviewer')).toBeInTheDocument();
    });

    expect(screen.queryByText('Reviewer Prime (reviewer)')).not.toBeInTheDocument();
  });

  it('does not refetch identity content for roots whose identity files have no parseable name', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', displayName: 'stale reviewer label' },
          ],
        };
      }
      return {};
    });

    const fetchSpy = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
      if (url.includes('/api/workspace/identity?agentId=reviewer')) {
        return Promise.resolve(jsonResponse({ ok: true, content: '# IDENTITY.md\n- Role: Review agent\n' }));
      }
      if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse({ ok: true, sessions: [] }));
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;
    globalThis.fetch = fetchSpy;

    const { getByTestId } = render(
      <SessionProvider>
        <SessionRefreshProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/workspace/identity?agentId=reviewer',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    const identityCallsBeforeRefresh = fetchSpy.mock.calls.filter(([input]) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      return url.includes('/api/workspace/identity?agentId=reviewer');
    }).length;
    expect(identityCallsBeforeRefresh).toBe(1);

    await act(async () => {
      getByTestId('refresh-sessions').click();
    });

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });

    const identityCallsAfterRefresh = fetchSpy.mock.calls.filter(([input]) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      return url.includes('/api/workspace/identity?agentId=reviewer');
    }).length;
    expect(identityCallsAfterRefresh).toBe(1);
  });

  it('marks a background root unread, and pings, when its reply has arrived and not when its run starts', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    act(() => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'started',
        },
      });
    });

    expect(screen.getByTestId('reviewer-unread').textContent).toBe('false');
    expect(playPingMock).not.toHaveBeenCalled();

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
        },
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('reviewer-unread').textContent).toBe('true');
    expect(playPingMock).toHaveBeenCalledTimes(1);
  });

  it('marks a background root unread but does not ping its completion while sound is off', async () => {
    soundEnabledValue = false;
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    act(() => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: { sessionKey: 'agent:reviewer:main', state: 'started' },
      });
    });

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: { sessionKey: 'agent:reviewer:main', state: 'final' },
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('reviewer-unread').textContent).toBe('true');
    expect(playPingMock).not.toHaveBeenCalled();
  });

  it('dedupes background completion pings when lifecycle and chat terminal events arrive for the same root', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'agent',
        payload: {
          sessionKey: 'agent:reviewer:main',
          stream: 'lifecycle',
          data: { phase: 'end' },
        },
      });
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
        },
      });
      await Promise.resolve();
    });

    expect(playPingMock).toHaveBeenCalledTimes(1);
  });

  it('dedupes background completion pings by run id when lifecycle and chat terminal events agree', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'agent',
        payload: {
          sessionKey: 'agent:reviewer:main',
          stream: 'lifecycle',
          data: { phase: 'end', runId: 'run-1' },
        },
      });
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
          runId: 'run-1',
        },
      });
      await Promise.resolve();
    });

    expect(playPingMock).toHaveBeenCalledTimes(1);
  });

  it('allows separate completion pings for distinct background run ids', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
          runId: 'run-1',
        },
      });
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
          runId: 'run-2',
        },
      });
      await Promise.resolve();
    });

    expect(playPingMock).toHaveBeenCalledTimes(2);
  });

  it('allows another session-level completion ping after the dedupe window expires', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T16:00:00.000Z'));

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
        },
      });
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_001);
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
        },
      });
      await Promise.resolve();
    });

    expect(playPingMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a Workbench Night reply unread while switching to its room', async () => {
    mockUseSettings.mockReturnValue({ soundEnabled: false });
    rpcMock.mockImplementation(async (method: string) => method === 'sessions.list' ? {
      sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey: 'agent:reviewer:main' }],
    } : {});
    render(<SessionProvider><SessionUnreadProbe /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
    const frame = (state: string) => act(() => {
      subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:reviewer:main', state, runId: 'r1' } });
    });
    frame('started');
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('false');
    frame('final');
    act(() => screen.getByTestId('select-reviewer').click());
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('true');
  });

  it.each(['before', 'after'])('keeps a read reply read when its other id is linked %s its notice arrives', async (when) => {
    mockUseSettings.mockReturnValue({ soundEnabled: false });
    const sessionKey = 'agent:reviewer:main';
    rpcMock.mockImplementation(async (method: string) => method === 'sessions.list' ? {
      sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey }],
    } : {});
    render(<SessionProvider><SessionUnreadProbe /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
    const send = (event: string, payload: Record<string, unknown>) => act(async () => {
      subscribedHandler?.({ type: 'event', event, payload: { sessionKey, ...payload } });
    });
    const link = () => send('sessions.changed', { phase: 'end', runId: 'internal', clientRunId: 'chat-id' });
    await send('agent', { runId: 'internal', stream: 'lifecycle', data: { phase: 'start', startedAt: 40000 } });
    if (when === 'before') await link();
    await send('chat', { runId: 'chat-id', state: 'final' });
    act(() => screen.getByTestId('reviewer-final').click());
    expect(screen.getByTestId('reviewer-marker')).toHaveTextContent('Report ready');
    act(() => screen.getByTestId('select-reviewer').click());
    act(() => screen.getByTestId('reviewer-read').click());
    act(() => screen.getByTestId('select-main').click());
    await send('agent', { runId: 'internal', stream: 'lifecycle', data: { phase: 'end', endedAt: 44000 } });
    if (when === 'after') {
      // Until the gateway links the ids, the notice may be a new reply: shown, never hidden.
      expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('true');
      await link();
    }
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('false');
    await send('chat', { runId: 'chat-id', state: 'final' });
    act(() => screen.getByTestId('reviewer-final').click());
    await send('agent', { runId: 'internal', stream: 'lifecycle', data: { phase: 'end', endedAt: 44000 } });
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('false');
    await send('agent', { runId: 'next', stream: 'lifecycle', data: { phase: 'start', startedAt: 50000 } });
    await send('agent', { runId: 'next', stream: 'lifecycle', data: { phase: 'end', endedAt: 52000 } });
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('true');
    expect(screen.getByTestId('reviewer-marker')).toHaveAttribute('data-run', 'next');
    expect(screen.getByTestId('reviewer-marker')).toHaveAttribute('data-start', '50000');
  });

  describe('reply identity', () => {
    const sessionKey = 'agent:reviewer:main';
    let result: { current: ReturnType<typeof useSessionContext> };
    const marker = () => result.current.replyMarkers?.get(sessionKey);
    const unread = () => Boolean(result.current.unreadSessions[sessionKey]);
    const send = (event: string, payload: Record<string, unknown>) => act(() => {
      subscribedHandler?.({ type: 'event', event, payload: { sessionKey, ...payload } });
    });
    const chat = (state: string, runId: string, extra: Record<string, unknown> = {}) => send('chat', { runId, state, ...extra });
    const start = (runId: string, startedAt?: number) =>
      send('agent', { runId, stream: 'lifecycle', data: { phase: 'start', ...(startedAt && { startedAt }) } });
    // A real lifecycle end carries only its end time, or nothing.
    const end = (runId: string, endedAt?: number) =>
      send('agent', { runId, stream: 'lifecycle', data: { phase: 'end', ...(endedAt && { endedAt }) } });
    const link = (runId: string, clientRunId: string) => send('sessions.changed', { phase: 'end', runId, clientRunId });
    const reply = (runId: string, text: string, at: number) => act(() => result.current.noteReply?.(sessionKey, runId, text, at));
    const read = (cleared = true) => {
      act(() => result.current.setCurrentSession(sessionKey));
      act(() => result.current.markSessionRead(sessionKey, marker()));
      act(() => result.current.setCurrentSession('agent:main:main'));
      if (cleared) expect(unread()).toBe(false);
    };
    const row = (id: string | undefined, at = 43000, text = 'Report ready'): ChatMsg =>
      ({ role: 'assistant', rawText: text, html: '', timestamp: new Date(at), terminalRunId: id });

    beforeEach(async () => {
      mockUseSettings.mockReturnValue({ soundEnabled: false });
      rpcMock.mockImplementation(async (method: string) => method === 'sessions.list' ? {
        sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey, updatedAt: 39000 }],
      } : {});
      const hook = renderHook(() => useSessionContext(), { wrapper: SessionProvider });
      result = hook.result;
      await waitFor(() => expect(result.current.currentSession).toBe('agent:main:main'));
    });

    it.each(['end-first', 'final-first'])('keeps a reply read across replays under the same id (%s)', (order) => {
      if (order === 'end-first') end('run', 44000);
      else { chat('final', 'run', { message: { role: 'assistant', content: 'Report ready', timestamp: 43000 } }); reply('run', 'Report ready', 43000); }
      read();
      chat('final', 'run', { message: { role: 'assistant', content: 'Report ready', timestamp: 43000 } });
      reply('run', 'Report ready', 43000);
      end('run', 44000);
      expect(unread()).toBe(false);
      chat('final', 'run');
      reply('run', 'Report ready', 45000);
      expect(unread()).toBe(false);
    });

    it.each(['no link', 'linked'])('surfaces an empty-notice reply once the reply that kept the marker is read (%s)', (variant) => {
      chat('final', 'a-chat', { message: { role: 'assistant', content: 'First', timestamp: 43000 } });
      reply('a-chat', 'First', 43000);
      // A lifecycle-only run: no chat final carries its words.
      start('b-life', 50000);
      end('b-life', 51000);
      if (variant === 'linked') link('b-life', 'b-chat');
      expect(marker()).toMatchObject({ runId: 'a-chat', preview: 'First' });
      act(() => result.current.markSessionRead(sessionKey, marker()));
      expect(unread()).toBe(true);
      expect(marker()?.runIds).toContain('b-life');
      expect(marker()?.earliestReplyAt).toBe(50000);
      read();
      end('b-life', 51000);
      expect(unread()).toBe(false);
    });

    it('shows a reply under an unknown id as unread, even right after reading another (no timing guesses)', () => {
      start('a-life', 40000);
      chat('final', 'a-chat');
      reply('a-chat', 'First', 43000);
      read();
      // The next run's start was missed; its end and final use one id.
      end('b', 49000);
      expect(unread()).toBe(true);
      chat('final', 'b');
      reply('b', 'Second', 48000);
      expect(marker()).toMatchObject({ runId: 'b', preview: 'Second' });
    });

    it('lets a link only clear the reply it names, never another one', () => {
      chat('final', 'a-chat');
      reply('a-chat', 'First', 43000);
      read();
      chat('final', 'b-chat');
      reply('b-chat', 'Second', 48000);
      link('b-life', 'b-chat');
      link('a-life', 'a-chat');
      expect(unread()).toBe(true);
      expect(marker()).toMatchObject({ runId: 'b-chat', preview: 'Second' });
      expect([...marker()!.runIds!].sort()).toEqual(['b-chat', 'b-life']);
    });

    it('keeps the words of an unread reply when an unproven empty notice arrives', () => {
      chat('final', 'b-chat');
      reply('b-chat', 'Second', 48000);
      end('b-life', 49000);
      expect(marker()).toMatchObject({ runId: 'b-chat', preview: 'Second' });
      link('b-life', 'b-chat');
      expect(marker()).toMatchObject({ runId: 'b-chat', preview: 'Second' });
      expect(replyIndex([row('b-life', 48000, 'Second')], marker())).toBe(0);
    });

    it('leaves a newer reply marked when a late notice of an older run arrives', () => {
      end('b', 48000);
      chat('final', 'b', { message: { role: 'assistant', content: 'Second', timestamp: 47000 } });
      expect(marker()?.runId).toBe('b');
      // Without the link, the older run's late notices are told apart by the gateway clock, like with like.
      end('a-life', 44000);
      expect(marker()?.runId).toBe('b');
      reply('a-chat', 'First', 43000);
      expect(marker()?.runId).toBe('b');
      // The gateway links the older run's two ids: one reply, owed once, back after the newer is read.
      link('a-life', 'a-chat');
      read(false);
      expect([...marker()!.runIds!].sort()).toEqual(['a-chat', 'a-life']);
      read();
    });

    it('never loses a reply whose marker gives way when the clocks prove nothing', () => {
      // A bare end, then words of another run timed before it: a reply time says nothing against an end time.
      end('b', 48000);
      reply('a-chat', 'First', 43000);
      expect(marker()).toMatchObject({ runId: 'a-chat', preview: 'First' });
      act(() => result.current.markSessionRead(sessionKey, marker()));
      expect(unread()).toBe(true);
      expect(marker()?.runId).toBe('b');
    });

    it('matches numbered history under any linked id, never another run', () => {
      start('internal', 40000);
      link('internal', 'chat-id');
      chat('final', 'chat-id');
      expect(marker()?.earliestReplyAt).toBe(40000);
      expect(replyIndex([row('internal')], marker())).toBe(0);
      expect(replyIndex([row('chat-id')], marker())).toBe(0);
      expect(replyIndex([row('other')], marker())).toBe(-1);
    });

    it('forgets a reset conversation, so none of its replies comes back', () => {
      reply('a-chat', 'First', 43000);
      reply('b-chat', 'Second', 48000);
      expect(marker()?.runId).toBe('b-chat');
      act(() => result.current.markSessionRead(sessionKey, marker(), { discarded: true }));
      expect(unread()).toBe(false);
      reply('c-chat', 'Third', 60000);
      read();
      expect(unread()).toBe(false);
    });

    it('surfaces a lifecycle-only reply that is found only inside its own run', () => {
      start('a-life', 40000);
      end('a-life', 44000);
      chat('final', 'b-chat', { message: { role: 'assistant', content: 'Second', timestamp: 48000 } });
      reply('b-chat', 'Second', 48000);
      act(() => result.current.markSessionRead(sessionKey, marker()));
      expect(marker()).toMatchObject({ runId: 'a-life', surfaced: true, earliestReplyAt: 40000, endedAt: 44000 });
      const user = (text: string, at: number): ChatMsg => ({ role: 'user', rawText: text, html: '', timestamp: new Date(at) });
      expect(replyIndex([user('Go', 39000), row(undefined, 43000, 'First'), user('Next', 45000), row(undefined, 48000, 'Second')], marker())).toBe(1);
    });

    it('publishes the run start on the marker when a late link proves it', () => {
      start('internal', 40000);
      end('earlier', 44000);
      read();
      chat('final', 'chat-id');
      expect(marker()?.earliestReplyAt).toBe(44001);
      link('internal', 'chat-id');
      expect(marker()?.earliestReplyAt).toBe(40000);
      expect(replyIndex([row(undefined, 43000)], marker())).toBe(0);
    });

    // Every order the gateway can produce for one reply following another. The next reply must show as
    // unread and stay so until read; the previous one, once read, must never come back.
    const ids = { same: ['b', 'b'], linked: ['b-life', 'b-chat'] } as const;
    const cases = [];
    for (const mode of ['same', 'linked-before', 'linked-after'] as const) {
      for (const previous of ['none', 'read', 'unread'] as const) {
        for (const started of [true, false]) {
          for (const order of ['end-first', 'final-first'] as const) {
            for (const endShape of ['endedAt', 'untimed'] as const) cases.push({ mode, previous, started, order, endShape });
          }
        }
      }
    }
    it.each(cases)('next reply unread, previous stays read: %o', ({ mode, previous, started, order, endShape }) => {
      const [life, client] = mode === 'same' ? ids.same : ids.linked;
      const [aLife, aClient] = mode === 'same' ? ['a', 'a'] : ['a-life', 'a-chat'];
      const linked = mode !== 'same';
      if (previous !== 'none') {
        start(aLife, 40000);
        if (linked) link(aLife, aClient);
        chat('final', aClient, { message: { role: 'assistant', content: 'First', timestamp: 43000 } });
        reply(aClient, 'First', 43000);
        end(aLife, endShape === 'endedAt' ? 44000 : undefined);
        if (previous === 'read') read();
      }
      if (started) {
        chat('started', client);
        start(life, 45000);
      }
      if (mode === 'linked-before') link(life, client);
      const finish = () => {
        chat('final', client, { message: { role: 'assistant', content: 'Second', timestamp: 48000 } });
        reply(client, 'Second', 48000);
      };
      const stop = () => end(life, endShape === 'endedAt' ? 49000 : undefined);
      if (order === 'end-first') { stop(); finish(); } else { finish(); stop(); }
      if (mode === 'linked-after') link(life, client);
      expect(unread()).toBe(true);
      expect(marker()).toMatchObject({ runId: client, preview: 'Second' });
      expect(replyIndex([row(life, 48000, 'Second')], marker())).toBe(0);
      read(previous !== 'unread');
      // An unread previous reply whose marker gave way comes back until it is read too.
      if (previous === 'unread') {
        expect(unread()).toBe(true);
        expect(marker()?.runIds).toContain(aClient);
        read();
      }
      // Every replay of either reply, under any of its ids, changes nothing.
      for (const [id, text, at] of [[aClient, 'First', 43000], [client, 'Second', 48000]] as const) {
        // An unread previous reply was never read here: only the read one must stay quiet.
        if (previous !== 'read' && text === 'First') continue;
        chat('final', id);
        reply(id, text, at);
      }
      if (previous === 'read') end(aLife, 44000);
      end(life, 49000);
      expect(unread()).toBe(false);
    });
  });

  it('uses the last known session activity when a delayed start has no gateway timestamp', async () => {
    mockUseSettings.mockReturnValue({ soundEnabled: false });
    const sessionKey = 'agent:reviewer:main';
    const updatedAt = Date.now() - 60000;
    rpcMock.mockImplementation(async (method: string) => method === 'sessions.list' ? {
      sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey, updatedAt }],
    } : {});
    render(<SessionProvider><SessionUnreadProbe /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
    await act(async () => {
      for (const phase of ['start', 'end']) {
        subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey, runId: 'delayed', stream: 'lifecycle', data: { phase } } });
      }
    });
    expect(screen.getByTestId('reviewer-marker')).toHaveAttribute('data-start', String(updatedAt + 1));
  });

  it('ignores late reset frames and clears a plain error notice on entry', async () => {
    mockUseSettings.mockReturnValue({ soundEnabled: false });
    rpcMock.mockImplementation(async (method: string) => method === 'sessions.list' ? {
      sessions: [{ sessionKey: 'agent:main:main' }, { sessionKey: 'agent:reviewer:main' }],
    } : {});
    render(<SessionProvider><SessionUnreadProbe /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('current-session')).toHaveTextContent('agent:main:main'));
    act(() => screen.getByTestId('reset-reviewer').click());
    const frame = (runId: string, state: string) => act(() => {
      subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:reviewer:main', runId, state } });
    });
    frame('reset', 'final');
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('false');
    frame('new', 'error');
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('true');
    act(() => screen.getByTestId('select-reviewer').click());
    expect(screen.getByTestId('reviewer-unread')).toHaveTextContent('false');
  });

  it('does not mark the currently viewed root unread or ping for its own chat events', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    act(() => {
      screen.getByTestId('select-reviewer').click();
    });

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:reviewer:main');
    });

    act(() => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'started',
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('reviewer-unread').textContent).toBe('false');
    });
    expect(playPingMock).not.toHaveBeenCalled();
  });

  it('does not mark unread or ping when a root becomes current in the same act as its chat event', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    render(
      <SessionProvider>
        <SessionUnreadProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:main:main');
    });

    act(() => {
      screen.getByTestId('select-reviewer').click();
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'started',
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('current-session').textContent).toBe('agent:reviewer:main');
    });
    expect(screen.getByTestId('reviewer-unread').textContent).toBe('false');
    expect(playPingMock).not.toHaveBeenCalled();
  });

  it('keeps the DONE-to-IDLE timer alive when sound is toggled mid-response', async () => {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });

    const view = render(
      <SessionProvider>
        <SessionStatusProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(subscribedHandler).not.toBeNull();
    });

    vi.useFakeTimers();

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
        },
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('reviewer-status').textContent).toBe('DONE');

    await act(async () => {
      soundEnabledValue = false;
      view.rerender(
        <SessionProvider>
          <SessionStatusProbe />
        </SessionProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    expect(screen.getByTestId('reviewer-status').textContent).toBe('IDLE');
  });

  it('uses the latest refresh callback for delayed refreshes after gateway changes', async () => {
    const rpcBeforeReconnect = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });
    const rpcAfterReconnect = vi.fn(async () => ({}));
    rpcMock = rpcBeforeReconnect;

    const view = render(
      <SessionProvider>
        <SessionStatusProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(rpcBeforeReconnect).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });

    vi.useFakeTimers();

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:reviewer:main',
          state: 'final',
        },
      });
      await Promise.resolve();
    });

    const preReconnectSessionsListCalls = rpcBeforeReconnect.mock.calls.filter(([method]) => method === 'sessions.list').length;

    await act(async () => {
      connectionStateValue = 'reconnecting';
      rpcMock = rpcAfterReconnect;
      view.rerender(
        <SessionProvider>
          <SessionStatusProbe />
        </SessionProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    expect(rpcBeforeReconnect.mock.calls.filter(([method]) => method === 'sessions.list')).toHaveLength(preReconnectSessionsListCalls);
    expect(rpcAfterReconnect).not.toHaveBeenCalledWith('sessions.list', expect.anything());
  });

  it('catches up once if a slow initial list outlasts both turn-end timers', async () => {
    let release!: () => void;
    const initial = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    rpcMock.mockImplementation(async (method: string, params?: { spawnedBy?: string }) => {
      if (method !== 'sessions.list' || params?.spawnedBy) return {};
      if (++reads === 1) await initial;
      return { sessions: [{ key: 'agent:designer:main', label: reads === 1 ? 'Old' : 'Current' }] };
    });
    render(<SessionProvider><SessionLabels /></SessionProvider>);
    await waitFor(() => expect(reads).toBe(1));
    vi.useFakeTimers();
    await act(async () => {
      subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:designer:main', runId: 'run-1', state: 'final' } });
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(reads).toBe(1);
    await act(async () => { release(); });
    expect(reads).toBe(2);
    expect(screen.getByText('Current')).toBeInTheDocument();
  });

  it('reads the session list once for a turn end, whose lifecycle end and chat final land together, and once more later', async () => {
    function Ready() {
      return useSessionContext().sessionsReady ? <span>Ready</span> : null;
    }
    render(<SessionProvider><Ready /></SessionProvider>);
    await screen.findByText('Ready');
    vi.useFakeTimers();
    const listReads = () => rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && params?.limit === 1000).length;
    const before = listReads();

    await act(async () => {
      subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey: 'agent:designer:main', runId: 'run-1', stream: 'lifecycle', data: { phase: 'end' } } });
      subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:designer:main', runId: 'run-1', state: 'final' } });
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(listReads() - before).toBe(2);
  });

  it('uses the latest refresh callback for missing-session fallback refreshes after gateway changes', async () => {
    const rpcBeforeReconnect = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { sessionKey: 'agent:main:main', label: 'Main' },
            { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
          ],
        };
      }
      return {};
    });
    const rpcAfterReconnect = vi.fn(async () => ({}));
    rpcMock = rpcBeforeReconnect;

    const view = render(
      <SessionProvider>
        <SessionStatusProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(rpcBeforeReconnect).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });

    vi.useFakeTimers();

    await act(async () => {
      subscribedHandler?.({
        type: 'event',
        event: 'chat',
        payload: {
          sessionKey: 'agent:fresh:main',
          state: 'started',
        },
      });
      await Promise.resolve();
    });

    const preReconnectSessionsListCalls = rpcBeforeReconnect.mock.calls.filter(([method]) => method === 'sessions.list').length;

    await act(async () => {
      connectionStateValue = 'reconnecting';
      rpcMock = rpcAfterReconnect;
      view.rerender(
        <SessionProvider>
          <SessionStatusProbe />
        </SessionProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(rpcBeforeReconnect.mock.calls.filter(([method]) => method === 'sessions.list')).toHaveLength(preReconnectSessionsListCalls);
    expect(rpcAfterReconnect).not.toHaveBeenCalledWith('sessions.list', expect.anything());
  });

  it('keeps the main session dark while a heartbeat runs on it', async () => {
    const MAIN = 'agent:main:main';
    function MainPaneProbe() {
      const { agentStatus, busyState } = useSessionContext();
      const pane = sessionPaneState({ sessionKey: MAIN }, { busyState, agentStatus });
      return <div data-testid="main-pane">{`${agentStatus[MAIN]?.status ?? 'NONE'} ${String(Boolean(busyState[MAIN]))} ${pane}`}</div>;
    }
    render(
      <SessionProvider>
        <MainPaneProbe />
      </SessionProvider>,
    );
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });
    const emit = (event: string, payload: Record<string, unknown>) => {
      act(() => {
        subscribedHandler?.({ type: 'event', event, payload });
      });
    };

    // Agent frames of a heartbeat carry isHeartbeat; its chat frames only share the run id.
    const heartbeat = { sessionKey: MAIN, agentId: 'main', runId: 'run-hb', isHeartbeat: true };
    emit('agent', { ...heartbeat, stream: 'lifecycle', data: { phase: 'start' } });
    expect(screen.getByTestId('main-pane')).toHaveTextContent('NONE false off');
    emit('agent', { ...heartbeat, stream: 'item', data: { kind: 'tool', phase: 'start', name: 'read' } });
    emit('chat', { sessionKey: MAIN, runId: 'run-hb', state: 'delta', deltaText: 'Disk' });
    expect(screen.getByTestId('main-pane')).toHaveTextContent('NONE false off');
    emit('agent', { ...heartbeat, stream: 'lifecycle', data: { phase: 'end' } });
    emit('chat', { sessionKey: MAIN, runId: 'run-hb', state: 'final' });
    expect(screen.getByTestId('main-pane')).toHaveTextContent('NONE false off');
    expect(playPingMock).not.toHaveBeenCalled();

    // Any other run on the session lights it as before.
    emit('agent', { sessionKey: MAIN, agentId: 'main', runId: 'run-tg', isHeartbeat: false, stream: 'lifecycle', data: { phase: 'start' } });
    expect(screen.getByTestId('main-pane')).toHaveTextContent('THINKING true live');
  });

  it('counts every tool call, so a second call to the same tool, and its description, reach the row', async () => {
    const KEY = 'agent:main:main';
    function CallProbe() {
      const { agentStatus } = useSessionContext();
      const state = agentStatus[KEY];
      return (
        <div data-testid="call">
          {state ? `${state.status}|${state.toolName ?? '-'}|${state.toolSeq ?? 0}|${state.toolDescription ?? '-'}` : 'NONE'}
        </div>
      );
    }
    render(
      <SessionProvider>
        <CallProbe />
      </SessionProvider>,
    );
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });
    const emit = (event: string, payload: Record<string, unknown>) => {
      act(() => {
        subscribedHandler?.({ type: 'event', event, payload });
      });
    };
    const run = { sessionKey: KEY, agentId: 'main', runId: 'run-1' };
    const toolStart = (path: string) => emit('agent', { ...run, stream: 'tool', data: { phase: 'start', name: 'read', args: { path } } });
    const toolResult = () => emit('agent', { ...run, stream: 'tool', data: { phase: 'result', name: 'read' } });
    const state = () => screen.getByTestId('call').textContent ?? '';

    emit('agent', { ...run, stream: 'lifecycle', data: { phase: 'start' } });
    expect(state()).toBe('THINKING|-|0|-');

    toolStart('src/a.ts');
    expect(state()).toBe('THINKING|read|1|Reading a.ts');
    toolResult();
    expect(state()).toBe('THINKING|-|1|-');

    // The same tool again, with the same arguments: a new call, not a repeat
    toolStart('src/a.ts');
    expect(state()).toBe('THINKING|read|2|Reading a.ts');
    // Two starts with no result between, and the second one's description
    toolStart('src/b.ts');
    expect(state()).toBe('THINKING|read|3|Reading b.ts');
    toolStart('src/b.ts');
    expect(state()).toBe('THINKING|read|4|Reading b.ts');

    // Text after the call keeps the count; the same text again changes nothing
    emit('chat', { sessionKey: KEY, runId: 'run-1', state: 'delta', deltaText: 'Done' });
    expect(state()).toBe('STREAMING|-|4|-');
    emit('chat', { sessionKey: KEY, runId: 'run-1', state: 'delta', deltaText: ' reading' });
    expect(state()).toBe('STREAMING|-|4|-');

    // A new run starts the count over
    emit('chat', { sessionKey: KEY, runId: 'run-2', state: 'started' });
    expect(state()).toBe('THINKING|-|0|-');
    toolStart('src/c.ts');
    expect(state()).toBe('THINKING|read|1|Reading c.ts');

    // A command is told in the words of the chat's live line: what it is for, or the agent's own label
    const exec = (args: Record<string, unknown>) => emit('agent', { ...run, runId: 'run-2', stream: 'tool', data: { phase: 'start', name: 'exec', args } });
    exec({ command: 'cd /srv/app && node scripts/report.mjs' });
    expect(state()).toBe('THINKING|exec|2|Running report.mjs');
    exec({ command: 'cd /srv/app && node scripts/report.mjs', title: 'Read the task board' });
    expect(state()).toBe('THINKING|exec|3|Read the task board');
  });

  it('adds up the text an agent writes as tokens, reported about twice a second, and starts over with each run', async () => {
    const KEY = 'agent:main:main';
    function StreamProbe() {
      const { streamedTokens, sessions } = useSessionContext();
      const total = sessions.find((session) => getSessionKey(session) === KEY)?.totalTokens;
      return <div data-testid="streamed">{`${streamedTokens[KEY] ?? 0}|${total ?? '-'}`}</div>;
    }
    render(
      <SessionProvider>
        <StreamProbe />
      </SessionProvider>,
    );
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
    const emit = (payload: Record<string, unknown>) => {
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: KEY, runId: 'run-1', ...payload } });
      });
    };
    const streamed = () => screen.getByTestId('streamed').textContent;
    // A real stream: a bare delta of 40 characters every 150 ms
    const write = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        vi.setSystemTime(Date.now() + 150);
        emit({ state: 'delta', deltaText: 'x'.repeat(40) });
      }
    };

    emit({ state: 'started' });
    expect(streamed()).toBe('0|-');
    // 160 characters in, the half second is not yet over
    write(4);
    expect(streamed()).toBe('0|-');
    // The fifth frame is the first past it: 200 characters, 50 tokens
    write(1);
    expect(streamed()).toBe('50|-');
    // Four frames later the next report: 160 characters, 40 tokens. The gateway's total is not touched.
    write(4);
    expect(streamed()).toBe('90|-');

    // A snapshot of the reply so far adds only what it holds beyond what was counted (360 characters
    // so far), whether it comes as a replacing delta or as a message
    vi.setSystemTime(Date.now() + 600);
    emit({ state: 'delta', replace: true, deltaText: 'x'.repeat(360 + 80) });
    expect(streamed()).toBe('110|-');
    vi.setSystemTime(Date.now() + 600);
    emit({ state: 'delta', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(360 + 80 + 120) }] } });
    expect(streamed()).toBe('140|-');

    // The turn ends: the estimate stays until a list read lands, and the next run counts from nothing
    emit({ state: 'final' });
    expect(streamed()).toBe('140|-');
    emit({ state: 'started', runId: 'run-2' });
    expect(streamed()).toBe('0|-');
    write(4);
    expect(streamed()).toBe('0|-');
    write(1);
    expect(streamed()).toBe('50|-');
  });

  describe('the streamed estimate and the list reads that bring the real total', () => {
    const MAIN = 'agent:main:main';
    const DESIGNER = 'agent:designer:main';

    // Per session, what its row would show: the gateway's total plus the estimate. Every render is kept,
    // so a dip between two reads cannot pass unseen.
    function RowCounts({ keys, shown }: { keys: string[]; shown: Record<string, number[]> }) {
      const { streamedTokens, sessions, sessionsReady } = useSessionContext();
      const counts = keys.map((key) => {
        const total = sessions.find((session) => getSessionKey(session) === key)?.totalTokens ?? 0;
        const count = total + (streamedTokens[key] ?? 0);
        (shown[key] ??= []).push(count);
        return `${streamedTokens[key] ?? 0}|${total}`;
      });
      return <div data-testid="rows" data-ready={sessionsReady}>{counts.join(' ')}</div>;
    }
    const rows = () => screen.getByTestId('rows').textContent;
    const emit = (key: string, payload: Record<string, unknown>) => {
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: key, runId: `run-${key}`, ...payload } });
      });
    };
    // A first frame, then a long one past the half second: the whole text is counted and reported.
    const write = (key: string, tokens: number) => {
      emit(key, { state: 'delta', deltaText: 'x'.repeat(40) });
      vi.setSystemTime(Date.now() + 600);
      emit(key, { state: 'delta', deltaText: 'x'.repeat(tokens * 4 - 40) });
    };
    const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    it('keeps a finished turn’s estimate when the opening list finishes discovering children late', async () => {
      let finishDiscovery!: () => void;
      const discovery = new Promise<void>(resolve => { finishDiscovery = resolve; });
      let total = 12_000;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method !== 'sessions.list') return {};
        if (params?.spawnedBy) {
          await discovery;
          return { sessions: [] };
        }
        return { sessions: [{ sessionKey: MAIN, totalTokens: total }] };
      });
      const shown: Record<string, number[]> = {};
      render(<SessionProvider><RowCounts keys={[MAIN]} shown={shown} /></SessionProvider>);
      await waitFor(() => expect(rows()).toBe('0|12000'));
      expect(screen.getByTestId('rows')).toHaveAttribute('data-ready', 'false');
      vi.useFakeTimers();
      emit(MAIN, { state: 'started' });
      write(MAIN, 6_000);
      total = 18_000;
      emit(MAIN, { state: 'final' });
      expect(rows()).toBe('6000|12000');
      await act(async () => { finishDiscovery(); });
      expect(screen.getByTestId('rows')).toHaveAttribute('data-ready', 'true');
      expect(rows()).toBe('6000|12000');
      await settle(300);
      expect(rows()).toBe('0|18000');
    });

    it('accepts an updated total from a read already in flight when the turn finishes', async () => {
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      let reads = 0;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method !== 'sessions.list' || params?.limit !== 1000) return { sessions: [] };
        if (++reads > 1) await pending;
        return { sessions: [{ sessionKey: MAIN, totalTokens: reads === 1 ? 12_000 : 18_000 }] };
      });
      render(<SessionProvider><RowCounts keys={[MAIN]} shown={{}} /><SessionRefreshProbe /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('rows')).toHaveAttribute('data-ready', 'true'));
      vi.useFakeTimers();
      emit(MAIN, { state: 'started' });
      write(MAIN, 6_000);
      act(() => { screen.getByTestId('refresh-sessions').click(); });
      expect(reads).toBe(2);
      emit(MAIN, { state: 'final' });
      expect(rows()).toBe('6000|12000');
      await act(async () => { finish(); });
      expect(rows()).toBe('0|18000');
    });

    it('keeps the estimate on the row through a turn end until the list read that brings the new total lands', async () => {
      let total = 12_000;
      let listFails = false;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method !== 'sessions.list') return {};
        if (listFails && params?.limit === 1000) throw new Error('gateway busy');
        return { sessions: [{ sessionKey: MAIN, totalTokens: total }] };
      });
      const shown: Record<string, number[]> = {};
      render(<SessionProvider><RowCounts keys={[MAIN]} shown={shown} /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('rows')).toHaveAttribute('data-ready', 'true'));
      await waitFor(() => expect(rows()).toBe('0|12000'));
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));

      emit(MAIN, { state: 'started' });
      write(MAIN, 6_000);
      expect(rows()).toBe('6000|12000');

      // The turn ends and the gateway moves on, but the read that brings the new total fails
      total = 18_000;
      listFails = true;
      const shownBefore = shown[MAIN].length;
      emit(MAIN, { state: 'final' });
      expect(rows()).toBe('6000|12000');
      await settle(300);
      expect(rows()).toBe('6000|12000');

      // The next read that succeeds brings the total, and the estimate goes with it
      listFails = false;
      await settle(1_500);
      expect(rows()).toBe('0|18000');
      expect(Math.min(...shown[MAIN].slice(shownBefore))).toBe(18_000);
    });

    it('clears the estimate when the turn-end read lands, and a run that started meanwhile keeps its own', async () => {
      let total = 12_000;
      rpcMock.mockImplementation(async (method: string) => (
        method === 'sessions.list' ? { sessions: [{ sessionKey: MAIN, totalTokens: total }] } : {}
      ));
      const shown: Record<string, number[]> = {};
      render(<SessionProvider><RowCounts keys={[MAIN]} shown={shown} /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('rows')).toHaveAttribute('data-ready', 'true'));
      await waitFor(() => expect(rows()).toBe('0|12000'));
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));

      emit(MAIN, { state: 'started' });
      write(MAIN, 6_000);
      total = 18_000;
      const shownBefore = shown[MAIN].length;
      emit(MAIN, { state: 'final' });
      expect(rows()).toBe('6000|12000');
      await settle(300);
      expect(rows()).toBe('0|18000');
      expect(Math.min(...shown[MAIN].slice(shownBefore))).toBe(18_000);

      // The next run's estimate is its own: the 1.5 second read after the last turn's end leaves it alone
      emit(MAIN, { state: 'started', runId: 'run-2' });
      write(MAIN, 100);
      await settle(1_500);
      expect(rows()).toBe('100|18000');
    });

    it('clears the estimate of a session that stopped across a reconnect, and keeps one that still writes', async () => {
      let reconnected = false;
      rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method !== 'sessions.list' || params?.limit !== 1000) return method === 'sessions.list' ? { sessions: [] } : {};
        return reconnected
          // While we were away the main run ended and the designer's went on
          ? { sessions: [{ sessionKey: MAIN, totalTokens: 9_000, status: 'done' }, { sessionKey: DESIGNER, totalTokens: 3_000, status: 'running' }] }
          : { sessions: [{ sessionKey: MAIN, totalTokens: 5_000 }, { sessionKey: DESIGNER, totalTokens: 3_000 }] };
      });
      const shown: Record<string, number[]> = {};
      // A new element each time, so React does not skip the render the mocked gateway context needs
      const tree = () => <SessionProvider><RowCounts keys={[MAIN, DESIGNER]} shown={shown} /></SessionProvider>;
      const view = render(tree());
      await waitFor(() => expect(rows()).toBe('0|5000 0|3000'));
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));

      emit(MAIN, { state: 'started' });
      write(MAIN, 4_000);
      emit(DESIGNER, { state: 'started' });
      write(DESIGNER, 1_000);
      expect(rows()).toBe('4000|5000 1000|3000');

      // The connection drops before either run's last frame: nothing changes while we are away
      connectionStateValue = 'reconnecting';
      await act(async () => { view.rerender(tree()); });
      expect(rows()).toBe('4000|5000 1000|3000');

      // Back online, the list read clears the one that is not writing and leaves the one that is
      reconnected = true;
      connectionStateValue = 'connected';
      await act(async () => { view.rerender(tree()); });
      expect(rows()).toBe('0|9000 1000|3000');

      // The designer's text so far is not counted again: a snapshot of 200 more characters adds 50 tokens
      vi.setSystemTime(Date.now() + 600);
      emit(DESIGNER, { state: 'delta', replace: true, deltaText: 'x'.repeat(1_000 * 4 + 200) });
      expect(rows()).toBe('0|9000 1050|3000');
    });
  });

  it('says of a run in another room that its model fails, until its next real frame', async () => {
    const KEY = 'agent:reviewer:main';
    let status: ReturnType<typeof useSessionContext>['agentStatus'][string] | undefined;
    const seen: Array<string | undefined> = [];
    function Probe() {
      const { agentStatus } = useSessionContext();
      useEffect(() => { status = agentStatus[KEY]; seen.push(status?.status); }, [agentStatus]);
      return null;
    }
    render(<SessionProvider><Probe /></SessionProvider>);
    await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
    const emit = (...frames: GatewayEvent[]) => act(() => { for (const frame of frames) subscribedHandler?.(frame); });
    const run = failingRun(KEY, 'chat-run', 'gateway-run');
    emit(...run.attempt());
    expect(status).toMatchObject({ status: 'THINKING' });
    for (const n of [1, 2]) {
      emit(...run.wait(n, 6_000));
      const retry = { message: `Provider temporarily unavailable. Retrying in 6s (${n}/8).` };
      expect(status?.retry).toMatchObject(retry);
      emit(run.clear());
      expect(status?.retry).toMatchObject(retry);
      // The new attempt says so in a status frame first; that is a real one.
      emit(run.attempt()[0]);
      expect(status?.retry).toBeUndefined();
      emit(...run.attempt());
    }
    expect(new Set(seen)).toEqual(new Set([undefined, 'THINKING']));
    emit(...run.wait(3, 6_000), ...run.write('Here'));
    expect(status).toMatchObject({ status: 'STREAMING' });
    expect(status?.retry).toBeUndefined();
    emit(...run.wait(4, 6_000), ...run.fail('It is down'));
    expect(status).toMatchObject({ status: 'ERROR' });
    expect(status?.retry).toBeUndefined();
  });

  it('drops the granular statuses held across a reconnect once the refreshed snapshot decides', async () => {
    const view = render(
      <SessionProvider>
        <SessionStatusProbe />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 });
    });

    act(() => {
      subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:reviewer:main', state: 'started' } });
    });
    expect(screen.getByTestId('reviewer-status')).toHaveTextContent('THINKING');

    // The gateway drops; the status is kept while we are away
    act(() => {
      connectionStateValue = 'reconnecting';
      view.rerender(
        <SessionProvider>
          <SessionStatusProbe />
        </SessionProvider>,
      );
    });
    expect(screen.getByTestId('reviewer-status')).toHaveTextContent('THINKING');

    // Back online: whatever happened in the gap is unknown until the list, which ends the retained status
    let answer: (value: unknown) => void = () => {};
    rpcMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => method === 'sessions.list' && !params?.spawnedBy
      ? new Promise(resolve => { answer = resolve; }) : { sessions: [] });
    act(() => {
      connectionStateValue = 'connected';
      view.rerender(
        <SessionProvider>
          <SessionStatusProbe />
        </SessionProvider>,
      );
    });
    expect(screen.getByTestId('reviewer-status')).toHaveTextContent('THINKING');
    await act(async () => { answer({ sessions: [{ sessionKey: 'agent:main:main' }] }); });
    await waitFor(() => expect(screen.getByTestId('reviewer-status')).toHaveTextContent('NONE'));
  });

  describe('a session running when the page opens', () => {
    const KEY = 'agent:reviewer:main';
    const CRON = 'agent:main:cron:daily-digest';
    const T0 = Date.now() - 60_000;
    let reviewerRunning = true;
    let historyAnswer: Promise<unknown>;

    function RunProbe() {
      const { agentStatus } = useSessionContext();
      const state = agentStatus[KEY];
      return <div data-testid="run">{state ? `${state.status}|${state.toolName ?? '-'}|${state.toolSeq ?? 0}` : 'NONE'}</div>;
    }
    const tool = (seq: number, phase: string, id: string, name: string) => ({
      runId: 'run-1', seq, stream: 'tool', ts: T0 + seq * 1_000, sessionKey: KEY, data: { phase, name, toolCallId: id, args: { command: 'sleep 25' } },
    });
    const snapshot = {
      messages: [],
      sessionInfo: { hasActiveRun: true },
      inFlightRun: { runId: 'run-1', text: '', startedAt: T0, events: [tool(1, 'start', 'tc-1', 'read'), tool(2, 'result', 'tc-1', 'read'), tool(3, 'start', 'tc-2', 'exec')] },
    };
    const historyCalls = () => rpcMock.mock.calls.filter(([method]) => method === 'chat.history').map(([, params]) => (params as { sessionKey: string }).sessionKey);
    const renderRun = () => render(
      <SessionProvider>
        <RunProbe />
        <SessionRefreshProbe />
      </SessionProvider>,
    );

    beforeEach(() => {
      reviewerRunning = true;
      historyAnswer = Promise.resolve(snapshot);
      rpcMock.mockImplementation(async (method: string) => {
        if (method === 'sessions.list') {
          return {
            sessions: [
              { sessionKey: 'agent:main:main', label: 'Main', status: 'done', hasActiveRun: false },
              { sessionKey: KEY, label: 'Reviewer', ...(reviewerRunning ? { status: 'running', hasActiveRun: true } : { status: 'done', hasActiveRun: false }) },
              { sessionKey: CRON, label: 'Cron: Daily Digest', status: 'running', hasActiveRun: true },
            ],
          };
        }
        if (method === 'chat.history') return historyAnswer;
        return {};
      });
    });

    it('starts from the run the gateway reports, a tool call out included, and reads each running session once', async () => {
      renderRun();
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('THINKING|exec|2'));
      expect(rpcMock).toHaveBeenCalledWith('chat.history', { sessionKey: KEY, limit: 1 });
      // Only the running chat is read: not the idle one, and not the cron, which has no granular status
      expect(historyCalls()).toEqual([KEY]);

      // The next frame takes over, the run's call count carried on
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey: KEY, runId: 'run-1', stream: 'tool', data: { phase: 'result', name: 'exec', toolCallId: 'tc-2' } } });
      });
      expect(screen.getByTestId('run')).toHaveTextContent('THINKING|-|2');
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(rpcMock.mock.calls.filter(([method]) => method === 'sessions.list').length).toBeGreaterThan(1));
      expect(historyCalls()).toEqual([KEY]);
    });

    it('lets a frame that lands during the read win over the snapshot', async () => {
      let answer: (value: unknown) => void = () => {};
      historyAnswer = new Promise((resolve) => { answer = resolve; });
      renderRun();
      await waitFor(() => expect(historyCalls()).toEqual([KEY]));
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'chat', payload: { sessionKey: KEY, runId: 'run-1', state: 'delta', message: { role: 'assistant', content: 'Done' } } });
      });
      await act(async () => { answer(snapshot); await historyAnswer; });
      expect(screen.getByTestId('run')).toHaveTextContent('STREAMING|-|0');
    });

    it('drops a seed that the first heartbeat frame on the session shows to be the heartbeat\'s', async () => {
      renderRun();
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('THINKING|exec|2'));
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey: KEY, runId: 'run-hb', isHeartbeat: true, stream: 'item', data: { kind: 'tool', phase: 'start', name: 'exec' } } });
      });
      expect(screen.getByTestId('run')).toHaveTextContent('NONE');
      // It is not read again while the heartbeat still runs
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(rpcMock.mock.calls.filter(([method]) => method === 'sessions.list').length).toBeGreaterThan(1));
      expect(historyCalls()).toEqual([KEY]);
    });

    it('asks again a little later when the read fails, not on every frame', async () => {
      let fail: (reason: unknown) => void = () => {};
      historyAnswer = new Promise((_resolve, reject) => { fail = reject; });
      renderRun();
      await waitFor(() => expect(historyCalls()).toEqual([KEY]));
      vi.useFakeTimers();
      await act(async () => {
        fail(new Error('gateway busy'));
        await historyAnswer.catch(() => {});
      });
      historyAnswer = Promise.resolve(snapshot);
      // Frames before the retry is due do not ask again
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey: 'agent:main:main', runId: 'run-x', stream: 'lifecycle', data: { phase: 'start' } } });
      });
      expect(historyCalls()).toEqual([KEY]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      vi.useRealTimers();
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('THINKING|exec|2'));
      expect(historyCalls()).toEqual([KEY, KEY]);
    });

    it('drops an answer for a run that ended while it was read, and seeds the next run from its own read', async () => {
      let answerA: (value: unknown) => void = () => {};
      let answerB: (value: unknown) => void = () => {};
      const readA = new Promise((resolve) => { answerA = resolve; });
      const readB = new Promise((resolve) => { answerB = resolve; });
      const listCalls = () => rpcMock.mock.calls.filter(([method]) => method === 'sessions.list').length;
      historyAnswer = readA;
      renderRun();
      await waitFor(() => expect(historyCalls()).toEqual([KEY]));

      // The run ends and the next one starts before the first read answers
      reviewerRunning = false;
      let lists = listCalls();
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(listCalls()).toBeGreaterThan(lists));
      await act(async () => { await Promise.resolve(); });
      historyAnswer = readB;
      reviewerRunning = true;
      lists = listCalls();
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(historyCalls()).toEqual([KEY, KEY]));

      await act(async () => { answerA(snapshot); await readA; });
      expect(screen.getByTestId('run')).toHaveTextContent('NONE');
      await act(async () => {
        answerB({ messages: [], sessionInfo: { hasActiveRun: true }, inFlightRun: { runId: 'run-2', text: '', startedAt: T0, events: [] } });
        await readB;
      });
      expect(screen.getByTestId('run')).toHaveTextContent('THINKING|-|0');
    });

    it('reads a queued session again once the list shows its run started, and not on every refresh', async () => {
      let reviewer: Record<string, unknown> = { status: 'queued', hasActiveRun: false };
      rpcMock.mockImplementation(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: KEY, label: 'Reviewer', ...reviewer }] };
        if (method === 'chat.history') return historyAnswer;
        return {};
      });
      const listCalls = () => rpcMock.mock.calls.filter(([method]) => method === 'sessions.list').length;
      historyAnswer = Promise.resolve({ messages: [], sessionInfo: { hasActiveRun: false } });
      renderRun();
      await waitFor(() => expect(historyCalls()).toEqual([KEY]));
      expect(screen.getByTestId('run')).toHaveTextContent('NONE');

      // The same queued listing again: no new read
      let lists = listCalls();
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(listCalls()).toBeGreaterThan(lists));
      await act(async () => { await Promise.resolve(); });
      expect(historyCalls()).toEqual([KEY]);

      // The run starts and no frame reaches the page: the changed listing reads it again
      reviewer = { status: 'running', hasActiveRun: true, startedAt: T0 };
      historyAnswer = Promise.resolve(snapshot);
      lists = listCalls();
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('THINKING|exec|2'));
      expect(historyCalls()).toEqual([KEY, KEY]);
    });

    it('seeds a run after a reconnect although a heartbeat on the session lost its end in the gap', async () => {
      reviewerRunning = false;
      // A new element each time, so the provider renders again with the new connection state
      const tree = () => (
        <SessionProvider>
          <RunProbe />
          <SessionRefreshProbe />
        </SessionProvider>
      );
      const view = render(tree());
      await waitFor(() => expect(rpcMock).toHaveBeenCalledWith('sessions.list', { limit: 1000 }));
      act(() => {
        subscribedHandler?.({ type: 'event', event: 'agent', payload: { sessionKey: KEY, runId: 'run-hb', isHeartbeat: true, stream: 'item', data: { kind: 'tool', phase: 'start', name: 'read' } } });
      });
      // The gateway drops; the heartbeat ends while we are away and a real run starts
      act(() => {
        connectionStateValue = 'reconnecting';
        view.rerender(tree());
      });
      reviewerRunning = true;
      act(() => {
        connectionStateValue = 'connected';
        view.rerender(tree());
      });
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('THINKING|exec|2'));
    });

    it('drops a seeded status once the gateway lists the run over, when no frame came to end it', async () => {
      renderRun();
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('THINKING|exec|2'));
      reviewerRunning = false;
      act(() => screen.getByTestId('refresh-sessions').click());
      await waitFor(() => expect(screen.getByTestId('run')).toHaveTextContent('NONE'));
    });
  });

  describe('cron sessions from sessions.json', () => {
    function installHiddenAnswer(answer: unknown) {
      const fetchMock = vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
        if (url.includes('/api/sessions/hidden')) return Promise.resolve(jsonResponse(answer));
        return Promise.resolve(jsonResponse({}));
      });
      globalThis.fetch = fetchMock as typeof fetch;
      return () => fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/sessions/hidden')).length;
    }

    const fullListCalls = () => rpcMock.mock.calls.filter(([method, params]) => method === 'sessions.list' && !params?.spawnedBy).length;

    it('pauses asking after the server reports no sessions.json, as on current OpenClaw, and checks again later', async () => {
      const hiddenCalls = installHiddenAnswer({ ok: true, sessions: [], storeMissing: true, remoteWorkspace: true });
      const realNow = performance.now.bind(performance);
      let offsetMs = 0;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + offsetMs);
      onTestFinished(() => nowSpy.mockRestore());
      const refresh = async () => {
        const before = fullListCalls();
        await act(async () => {
          screen.getByTestId('refresh-sessions').click();
        });
        await waitFor(() => expect(fullListCalls()).toBeGreaterThan(before));
      };

      render(<SessionProvider><SessionLabels /><SessionRefreshProbe /></SessionProvider>);
      await screen.findByText('Cron: Daily Digest');
      expect(hiddenCalls()).toBe(1);

      await refresh();
      expect(hiddenCalls()).toBe(1);
      // The gateway's own list still carries the cron session
      expect(screen.getByText('Cron: Daily Digest')).toBeInTheDocument();

      // An older gateway may create the file later, so the pause runs out
      offsetMs = 5 * 60_000 + 1;
      await refresh();
      expect(hiddenCalls()).toBe(2);
    });

    it('lets only the newest answer start the pause, so a late missing answer cannot hide cron rows', async () => {
      const nightly = { ok: true, sessions: [{ sessionKey: 'agent:main:cron:nightly', label: 'Cron: Nightly' }] };
      let releaseLateMissing = () => {};
      let hiddenCount = 0;
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
        if (url.includes('/api/sessions/hidden')) {
          hiddenCount += 1;
          // The second request (refresh A) answers "missing" only after refresh B found the file
          if (hiddenCount === 2) {
            return new Promise<Response>((resolve) => {
              releaseLateMissing = () => resolve(jsonResponse({ ok: true, sessions: [], storeMissing: true }));
            });
          }
          return Promise.resolve(jsonResponse(nightly));
        }
        return Promise.resolve(jsonResponse({}));
      }) as typeof fetch;

      render(<SessionProvider><SessionLabels /><SessionRefreshProbe /></SessionProvider>);
      await screen.findByText('Cron: Nightly');

      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await waitFor(() => expect(hiddenCount).toBe(3));
      await act(async () => {
        releaseLateMissing();
      });

      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await waitFor(() => expect(hiddenCount).toBe(4));
      expect(screen.getByText('Cron: Nightly')).toBeInTheDocument();
    });

    it('keeps asking on every refresh when a file it has read before goes missing', async () => {
      const nightly = { ok: true, sessions: [{ sessionKey: 'agent:main:cron:nightly', label: 'Cron: Nightly' }] };
      const answers = [nightly, { ok: true, sessions: [], storeMissing: true, remoteWorkspace: true }, nightly];
      let hiddenCount = 0;
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
        if (url.includes('/api/sessions/hidden')) {
          const answer = answers[Math.min(hiddenCount, answers.length - 1)];
          hiddenCount += 1;
          return Promise.resolve(jsonResponse(answer));
        }
        return Promise.resolve(jsonResponse({}));
      }) as typeof fetch;

      render(<SessionProvider><SessionLabels /><SessionRefreshProbe /></SessionProvider>);
      await screen.findByText('Cron: Nightly');

      // The gateway is rewriting the file: this refresh finds it missing
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await waitFor(() => expect(hiddenCount).toBe(2));

      // No pause: the next refresh asks again and the cron row is back
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await waitFor(() => expect(hiddenCount).toBe(3));
      expect(await screen.findByText('Cron: Nightly')).toBeInTheDocument();
    });

    it('lifts the pause when an older answer that found the file lands after a newer missing one', async () => {
      const nightly = { ok: true, sessions: [{ sessionKey: 'agent:main:cron:nightly', label: 'Cron: Nightly' }] };
      let releaseLateFound = () => {};
      let hiddenCount = 0;
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/server-info')) return Promise.resolve(jsonResponse({ agentName: 'Jen' }));
        if (url.includes('/api/sessions/hidden')) {
          hiddenCount += 1;
          // The first request (mount) finds the file only after the second one reported it missing
          if (hiddenCount === 1) {
            return new Promise<Response>((resolve) => {
              releaseLateFound = () => resolve(jsonResponse(nightly));
            });
          }
          if (hiddenCount === 2) return Promise.resolve(jsonResponse({ ok: true, sessions: [], storeMissing: true }));
          return Promise.resolve(jsonResponse(nightly));
        }
        return Promise.resolve(jsonResponse({}));
      }) as typeof fetch;

      render(<SessionProvider><SessionLabels /><SessionRefreshProbe /></SessionProvider>);
      await waitFor(() => expect(hiddenCount).toBe(1));
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await waitFor(() => expect(hiddenCount).toBe(2));
      await act(async () => {
        releaseLateFound();
      });

      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });
      await waitFor(() => expect(hiddenCount).toBe(3));
      expect(await screen.findByText('Cron: Nightly')).toBeInTheDocument();
    });

    it('keeps asking and merges its cron sessions when the file exists, as on older gateways', async () => {
      const hiddenCalls = installHiddenAnswer({
        ok: true,
        sessions: [{ sessionKey: 'agent:main:cron:nightly', label: 'Cron: Nightly' }],
      });

      render(<SessionProvider><SessionLabels /><SessionRefreshProbe /></SessionProvider>);
      await screen.findByText('Cron: Nightly');

      const before = hiddenCalls();
      await act(async () => {
        screen.getByTestId('refresh-sessions').click();
      });

      await waitFor(() => expect(hiddenCalls()).toBe(before + 1));
      expect(screen.getByText('Cron: Nightly')).toBeInTheDocument();
    });
  });

  describe('fault tolerance: hidden-tab pause, offline pause, and initial WS outage', () => {
    function SessionLoadingProbe() {
      const { sessionsLoading } = useSessionContext();
      return <div data-testid="sessions-loading">{String(sessionsLoading)}</div>;
    }

    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      Reflect.deleteProperty(navigator, 'onLine');
    });

    it('pauses 30s sessions.list polling while hidden and triggers one catch-up refresh on visible', async () => {
      vi.useFakeTimers();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });

      render(<SessionProvider><SessionLabels /></SessionProvider>);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      const countSessionsList = () => rpcMock.mock.calls.filter(([m]) => m === 'sessions.list').length;
      expect(countSessionsList()).toBeGreaterThan(0);

      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      rpcMock.mockClear();

      await act(async () => { await vi.advanceTimersByTimeAsync(100_000); });
      expect(countSessionsList()).toBe(0);

      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(countSessionsList()).toBeGreaterThan(0);
    });

    it('pauses 30s sessions.list polling while offline and triggers one catch-up refresh on online', async () => {
      vi.useFakeTimers();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });

      render(<SessionProvider><SessionLabels /></SessionProvider>);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      const countSessionsList = () => rpcMock.mock.calls.filter(([m]) => m === 'sessions.list').length;
      expect(countSessionsList()).toBeGreaterThan(0);

      act(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
        window.dispatchEvent(new Event('offline'));
      });
      rpcMock.mockClear();

      await act(async () => { await vi.advanceTimersByTimeAsync(100_000); });
      expect(countSessionsList()).toBe(0);

      act(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
        window.dispatchEvent(new Event('online'));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(countSessionsList()).toBeGreaterThan(0);
    });

    it('clears sessionsLoading when initial WS connection fails (connecting -> disconnected)', async () => {
      connectionStateValue = 'connecting';
      const { rerender } = render(<SessionProvider><SessionLoadingProbe /></SessionProvider>);
      expect(screen.getByTestId('sessions-loading')).toHaveTextContent('true');

      connectionStateValue = 'disconnected';
      rerender(<SessionProvider><SessionLoadingProbe /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('sessions-loading')).toHaveTextContent('false'));
    });
  });

  describe('1.7.0 stability regressions', () => {
    it('does not loop chat.history retries when chat.history is absent or returns a non-retryable refusal', async () => {
      vi.useFakeTimers();
      try {
        mockUseGateway.mockImplementation(() => ({
          connectionState: 'connected',
          connectionEpoch: 1,
          rpc: rpcMock,
          subscribe: subscribeMock,
          methods: new Set(['sessions.list']),
        }));
        rpcMock.mockImplementation(async (method: string) => {
          if (method === 'sessions.list') {
            return {
              sessions: [{ sessionKey: 'agent:ops:main', label: 'Ops', status: 'running', hasActiveRun: true }],
            };
          }
          if (method === 'chat.history') {
            throw new GatewayRequestError('unknown method: chat.history', 'INVALID_REQUEST', { notListed: true });
          }
          return {};
        });

        const { unmount } = render(<SessionProvider><SessionLabels /></SessionProvider>);
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });
        await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
        expect(rpcMock.mock.calls.filter(([m]) => m === 'chat.history')).toHaveLength(0);
        unmount();

        rpcMock.mockClear();
        mockUseGateway.mockImplementation(() => ({
          connectionState: 'connected',
          connectionEpoch: 2,
          rpc: rpcMock,
          subscribe: subscribeMock,
          methods: new Set(['sessions.list', 'chat.history']),
        }));
        rpcMock.mockImplementation(async (method: string) => {
          if (method === 'sessions.list') {
            return {
              sessions: [{ sessionKey: 'agent:ops:main', label: 'Ops', status: 'running', hasActiveRun: true }],
            };
          }
          if (method === 'chat.history') {
            throw new GatewayRequestError('forbidden', 'FORBIDDEN');
          }
          return {};
        });

        render(<SessionProvider><SessionLabels /></SessionProvider>);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
        expect(rpcMock.mock.calls.filter(([m]) => m === 'chat.history')).toHaveLength(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
        expect(rpcMock.mock.calls.filter(([m]) => m === 'chat.history')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the default agent and names through a reconnect, so an open file stays open', async () => {
      let epoch = 1;
      let connectionState = 'connected';
      let dropped = false;
      const answers: Array<() => void> = [];
      mockUseGateway.mockImplementation(() => ({
        connectionState,
        connectionEpoch: epoch,
        rpc: rpcMock,
        subscribe: subscribeMock,
      }));
      rpcMock.mockImplementation(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:ops:main' }] };
        if (method === 'agents.list') {
          if (dropped) throw new Error('WebSocket disconnected');
          if (epoch > 1) await new Promise<void>((resolve) => { answers.push(resolve); });
          return {
            defaultId: 'hermes',
            mainKey: 'main',
            agents: [{ id: 'ops', identity: { name: 'Gateway Ops' } }],
          };
        }
        return {};
      });

      const seen: string[] = [];
      function Probe() {
        const { defaultSessionKey, sessions } = useSessionContext();
        const ops = sessions.find((s) => getSessionKey(s) === 'agent:ops:main');
        const line = `${String(defaultSessionKey)} ${ops?.identityName ?? 'none'}`;
        useEffect(() => { seen.push(line); }, [line]);
        return <div data-testid="line">{line}</div>;
      }

      const { rerender } = render(<SessionProvider><Probe /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('line')).toHaveTextContent('agent:hermes:main Gateway Ops'));
      // The effect that notes a line runs after the line shows
      await waitFor(() => expect(seen.at(-1)).toBe('agent:hermes:main Gateway Ops'));
      seen.length = 0;

      connectionState = 'reconnecting';
      rerender(<SessionProvider><Probe /></SessionProvider>);
      connectionState = 'connected';
      epoch = 2;
      rerender(<SessionProvider><Probe /></SessionProvider>);
      await waitFor(() => expect(answers.length).toBeGreaterThan(0));
      await act(async () => { for (const answer of answers) answer(); });

      expect(seen).toEqual([]);

      epoch = 3;
      dropped = true;
      rerender(<SessionProvider><Probe /></SessionProvider>);
      await act(async () => { await Promise.resolve(); });

      expect(seen).toEqual([]);
      expect(screen.getByTestId('line')).toHaveTextContent('agent:hermes:main Gateway Ops');
    });

    it('resets defaultSessionKey and gateway identities when switching to a gateway without agents.list', async () => {
      let epoch = 1;
      let allowAgentsList = true;
      mockUseGateway.mockImplementation(() => ({
        connectionState: 'connected',
        connectionEpoch: epoch,
        rpc: rpcMock,
        subscribe: subscribeMock,
      }));
      rpcMock.mockImplementation(async (method: string) => {
        if (method === 'sessions.list') {
          return { sessions: [{ sessionKey: 'agent:ops:main' }] };
        }
        if (method === 'agents.list') {
          if (!allowAgentsList) throw new GatewayRequestError('unknown method: agents.list', 'INVALID_REQUEST');
          return {
            defaultId: 'hermes',
            mainKey: 'main',
            agents: [{ id: 'ops', identity: { name: 'Gateway Ops' } }],
          };
        }
        return {};
      });

      function Probe() {
        const { defaultSessionKey, sessions } = useSessionContext();
        const ops = sessions.find((s) => getSessionKey(s) === 'agent:ops:main');
        return (
          <>
            <div data-testid="default-key">{String(defaultSessionKey)}</div>
            <div data-testid="ops-identity">{ops?.identityName ?? 'none'}</div>
          </>
        );
      }

      const { rerender } = render(<SessionProvider><Probe /></SessionProvider>);
      await waitFor(() => {
        expect(screen.getByTestId('default-key')).toHaveTextContent('agent:hermes:main');
        expect(screen.getByTestId('ops-identity')).toHaveTextContent('Gateway Ops');
      });

      epoch = 2;
      allowAgentsList = false;
      rerender(<SessionProvider><Probe /></SessionProvider>);

      await waitFor(() => {
        expect(screen.getByTestId('default-key')).toHaveTextContent('null');
        expect(screen.getByTestId('ops-identity')).toHaveTextContent('none');
      });
    });

    it('bumps identityRevision after agents.create so agents.list refreshes immediately', async () => {
      rpcMock.mockImplementation(async (method: string) => {
        if (method === 'sessions.list') return { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] };
        if (method === 'agents.list') return { agents: [{ id: 'main', identity: { name: 'Main' } }] };
        if (method === 'agents.create') return { ok: true, agentId: 'scout' };
        return {};
      });

      function Spawn() {
        const { spawnSession } = useSessionContext();
        return (
          <button
            type="button"
            data-testid="spawn-scout"
            onClick={() => void spawnSession({ kind: 'root', agentName: 'Scout', task: 'hello' })}
          />
        );
      }

      render(<SessionProvider><Spawn /></SessionProvider>);
      await waitFor(() => {
        expect(rpcMock.mock.calls.filter(([m]) => m === 'agents.list')).toHaveLength(1);
      });

      await act(async () => {
        screen.getByTestId('spawn-scout').click();
      });

      await waitFor(() => {
        expect(rpcMock.mock.calls.filter(([m]) => m === 'agents.list').length).toBeGreaterThanOrEqual(2);
      });
    });

    it('coalesces agent lifecycle error refreshes through scheduleTurnEndRefresh', async () => {
      vi.useFakeTimers();
      try {
        rpcMock.mockImplementation(async (method: string) => {
          if (method === 'sessions.list') {
            return { sessions: [{ sessionKey: 'agent:main:main', label: 'Main' }] };
          }
          return {};
        });

        render(<SessionProvider><SessionLabels /></SessionProvider>);
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });
        rpcMock.mockClear();

        act(() => {
          subscribedHandler?.({
            type: 'event',
            event: 'agent',
            payload: { sessionKey: 'agent:main:main', runId: 'r1', stream: 'lifecycle', data: { phase: 'error' } },
          });
          subscribedHandler?.({
            type: 'event',
            event: 'agent',
            payload: { sessionKey: 'agent:main:main', runId: 'r2', stream: 'lifecycle', data: { phase: 'error' } },
          });
        });

        // Not fired synchronously on every error frame; coalesced into a single scheduled refresh.
        const fullListCalls = () => rpcMock.mock.calls.filter(
          ([m, params]) => m === 'sessions.list' && !(params as { spawnedBy?: string } | undefined)?.spawnedBy,
        );
        expect(fullListCalls()).toHaveLength(0);

        await act(async () => { await vi.advanceTimersByTimeAsync(400); });
        expect(fullListCalls()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
