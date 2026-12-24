import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { changesAccess } from '@/lib/interventionAccess';
import type { useGateway } from '@/contexts/GatewayContext';
import type { RosterEvidence } from '@/contexts/SessionContext';
import { getSessionKey, type InterventionRead, type Session } from '@/types';
import {
  actionsFor, inputOutcome, inputRequest, reconcileInputs, validId, writable,
  type InputAction, type PendingInput,
} from './intervention';

type Gateway = ReturnType<typeof useGateway>;
type Rpc = Gateway['rpc'];
type Display = {
  rows: PendingInput[];
  notice?: string;
  busy?: boolean;
  runId?: string;
  stopping?: string;
  active?: boolean;
  exact?: string[];
  snapshotFree?: boolean;
  ready?: boolean;
  more?: number;
  revision: number;
  /** A read of this session has answered since the last invalidation; process access needs no more. */
  listed?: boolean;
};

export interface Intervention {
  rows: PendingInput[];
  notice?: string;
  busy?: boolean;
  canStop: boolean;
  actions: (row: PendingInput) => InputAction[];
  act: (row: PendingInput, action: InputAction) => void;
  refresh: () => void;
  hideNotice: () => void;
  more?: () => void;
  /** Send keys of the messages a reply in progress took (Steer), for as long as the page is open. */
  steered: ReadonlySet<string>;
  processes?: {
    key: string; sessionId: string; canStop: boolean; rpc: Rpc; revision: string;
    current: () => boolean;
  };
}

type Controller = {
  history: Rpc;
  track: (id: string) => void;
  act: (row: PendingInput, action: InputAction) => Promise<void>;
  stop: (id: string) => Promise<void>;
  refresh: (before?: number) => void;
  clear: () => void;
  hideNotice: () => void;
};

const empty: Display = { rows: [], revision: 0 };

/** What an access or incarnation change voided, with the latest list read begun before it. */
type Invalidation = { row: Session; replaced: boolean; epoch: number; before: number };

/**
 * Whether the roster still offers only evidence that the change voided. A replaced incarnation never
 * comes back. Otherwise a list read begun after the change is needed; chat events that patch the row
 * are not one. Without list read evidence (older callers), only a new row object counts.
 */
function voids(stale: Invalidation | undefined, row: Session | undefined, epoch: number, sessionId: string | undefined,
  key: string, roster?: RosterEvidence) {
  if (!stale || !row || stale.epoch !== epoch || getSessionKey(stale.row) !== key) return false;
  if (stale.replaced && stale.row.sessionId === sessionId) return true;
  return roster ? roster.readAt(key) <= stale.before : stale.row === row;
}

function denied(error: unknown) {
  const code = (error as { code?: string })?.code;
  return code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || code === 'MISSING_SCOPE';
}

const UNRESOLVED = 'Outcome unknown. Do not resend.';

function remember(local: Set<string>, runId: string) {
  local.add(runId);
  if (local.size > 50) local.delete(local.values().next().value!);
}

// A room can be Thinking before its first frame. Neither source by itself
// selects a reply; a conflicting snapshot must not look like a missing one.
function stopTarget(row: Session | undefined, display: Display, selected: string | null) {
  const ids = row?.activeRunIds;
  const exact = display.exact;
  // Queue actions have their own busy state; Stop does not wait for them.
  if (!row || !writable(row) || display.ready === false || display.active === false) return;
  let id = selected;
  if (id === null) {
    if (!display.ready || !display.snapshotFree || row.hasActiveRun === false ||
        !Array.isArray(ids) || ids.length !== 1 || exact?.length !== 1 || ids[0] !== exact[0]) return;
    id = ids[0];
  }
  if (!validId(id) || id.startsWith('run-local:') || id === display.stopping) return;
  if (exact && !exact.includes(id)) return;
  if (Array.isArray(ids) ? !ids.includes(id) : id !== display.runId || !display.active) return;
  return id;
}

/** Keep pending projections out of transcript caches. Only current tail reads
 * participate, never cursor pages, prefetch for another room, or old sockets. */
export function useIntervention(
  gateway: Gateway, key: string, row: Session | undefined,
  selectedRun: () => string | null, generating: boolean, unavailable: (id: string) => boolean,
  evidence?: RosterEvidence,
) {
  const { rpc, methods, interventionAccess: access, connectionState, connectionEpoch, subscribe } = gateway;
  const sessionId = row?.sessionId;
  const modern = Boolean(access?.guarded || Array.isArray(row?.activeRunIds));
  const legacyStop = !modern && generating && connectionState === 'connected' && Boolean(key) &&
    (!methods || methods.has('chat.abort')) && (!row || writable(row));
  const enabled = connectionState === 'connected' && Boolean(key && validId(sessionId) && (access?.read || access?.stop) && methods);
  const history = enabled && methods?.has('chat.history') && modern;
  const write = enabled && access?.write && row && writable(row);
  const processes = enabled && access?.read && methods?.has('sessions.processes.list');
  const own = enabled && access?.profileId && methods?.has('chat.pendingInputs.own');
  const [revision, setRevision] = useState(0);
  const [steered, setSteered] = useState<ReadonlySet<string>>(() => new Set());
  const scope = useMemo(() => ({ key, sessionId, enabled, history, write, processes, own, modern, connectionState, connectionEpoch,
    profile: access?.profileId, custody: access?.custody, read: access?.read, stop: access?.stop, methods,
    role: row?.sharingRole, invite: row?.invitedAccess, denied: row?.sendDisabledReason, revision }),
  [key, sessionId, enabled, history, write, processes, own, modern, connectionState, connectionEpoch,
    access?.profileId, access?.custody, access?.read, access?.stop, methods, row?.sharingRole, row?.invitedAccess, row?.sendDisabledReason, revision]);
  const [value, publish] = useState<{ scope: object; display: Display }>();
  const display = value?.scope === scope ? value.display : empty;
  const controller = useRef<Controller | null>(null);
  // Keep identifiers only (never text/files) across room switches. A changed
  // socket re-proves ownership via profile evidence, not an earlier login.
  const { submissions, attempts } = useMemo(() => ({ connectionEpoch, profile: access?.profileId,
    submissions: new Map<string, Set<string>>(),
    // Steer and Send now attempts without a final answer, per room, kept like the submissions.
    attempts: new Map<string, Map<string, Pick<PendingInput, 'state' | 'now'>>>() }), [connectionEpoch, access?.profileId]);
  // The set each scope records into. An access change drops a room's set, so a late answer cannot revive it.
  const recordedIn = useRef(new WeakMap<object, Set<string>>());
  const historyRpc: Rpc = useCallback((method, params, options) => {
    const current = controller.current;
    return current && method === 'chat.history' && !params?.cursor && !params?.messageId
      ? current.history(method, params, options) : options ? rpc(method, params, options) : rpc(method, params);
  }, [rpc]);
  const activeIds = row?.activeRunIds;
  const active = (Array.isArray(activeIds) ? activeIds.length > 0 : display.active ?? row?.hasActiveRun === true) &&
    display.exact?.length !== 0;
  const allowed = Boolean(write && display.ready && !display.busy);
  // A fresh history response cannot re-authorize the roster evidence that
  // a permission or incarnation change just invalidated. Kept per session, so a change in one chat
  // does not lift another's.
  const invalidated = useRef(new Map<string, Invalidation>());
  // The same evidence for process Stop, which is drawn from it, as state for rendering.
  const [voided, setVoided] = useState<ReadonlyMap<string, Invalidation>>(() => new Map());
  const rosterVoided = voids(voided.get(key), row, connectionEpoch, sessionId, key, evidence);
  // A list read that lifts an invalidation shows Stop again, also when it changed no row.
  useEffect(() => evidence?.subscribe(() => {
    const lifted = [...invalidated.current].filter(([room, stale]) => !stale.replaced && evidence.readAt(room) > stale.before);
    if (!lifted.length) return;
    for (const [room] of lifted) invalidated.current.delete(room);
    setVoided(new Map(invalidated.current));
  }), [evidence]);
  const [targetRun, setTargetRun] = useState<string>();
  // Re-read live refs both after frames and immediately before dispatch.
  const resolveStop = useCallback((state: Display) => {
    if (!enabled || !access?.stop || !generating || !methods?.has('chat.abort') ||
        !row || row.sessionId !== sessionId || getSessionKey(row) !== key) return;
    if (voids(invalidated.current.get(key), row, connectionEpoch, sessionId, key, evidence)) return;
    const id = stopTarget(row, state, selectedRun());
    return id && !unavailable(id) ? id : undefined;
  }, [enabled, access?.stop, generating, methods, row, sessionId, key, selectedRun, unavailable, connectionEpoch, evidence]);
  const syncTarget = useCallback(() => {
    const next = resolveStop(display);
    if (targetRun !== next) setTargetRun(next);
  }, [resolveStop, display, targetRun]);
  useLayoutEffect(() => { syncTarget(); });
  const canStop = legacyStop || Boolean(targetRun);
  const stopToken = useMemo(() => ({ scope, targetRun, canStop }), [scope, targetRun, canStop]);
  const actions = useCallback((input: PendingInput) => allowed && methods
    ? actionsFor(input, methods, active) : [], [allowed, methods, active]);
  const latest = useRef({ scope, actions, canStop, subscribe, resolveStop, stopToken, row, evidence });
  useLayoutEffect(() => { latest.current = { scope, actions, canStop, subscribe, resolveStop, stopToken, row, evidence }; });

  useLayoutEffect(() => {
    if (!enabled || !sessionId || !methods || (!history && !processes && !own && !access?.stop)) return;
    const id = JSON.stringify([key, sessionId]);
    const local = submissions.get(id) ?? new Set<string>();
    submissions.set(id, local);
    recordedIn.current.set(scope, local);
    // The oldest room goes first, but never one with an attempt still waiting for its answer.
    for (const map of [submissions, attempts] as Map<string, unknown>[]) {
      if (map.size <= 32) continue;
      const spare = [...map.keys()].find(room => room !== id && !attempts.get(room)?.size);
      if (spare) map.delete(spare);
    }
    let live = true;
    let seq = 0;
    // Reads supersede each other, but not the answer of the one action in flight. It also owns `busy`.
    let operation = 0;
    let checked = false;
    let state = empty;
    let timer: ReturnType<typeof setTimeout>;
    let poll: ReturnType<typeof setTimeout>;
    let lastStop: string | undefined;
    let stopAttempt = 0;
    // By submission and the state they were sent for. A failed read or a visit to another chat can
    // clear the rows; neither may make these sendable again.
    const unresolved = attempts.get(id) ?? new Map<string, Pick<PendingInput, 'state' | 'now'>>();
    attempts.set(id, unresolved);
    // The newest read that had begun when a Stop ended without confirmation; only a later one is evidence.
    let stopUnconfirmedAt: number | undefined;
    const current = () => live && latest.current.scope === scope;
    function set(patch: Partial<Display>) {
      if (!current()) return;
      state = { ...state, ...patch };
      publish({ scope, display: state });
    }
    function invalidateStop(replaced: boolean) {
      const roster = latest.current.row;
      if (!roster) return;
      invalidated.current.set(key, { row: roster, replaced, epoch: scope.connectionEpoch, before: latest.current.evidence?.started() ?? 0 });
      setVoided(new Map(invalidated.current));
    }
    function clear() {
      ++seq;
      ++operation;
      clearTimeout(timer);
      clearTimeout(poll);
      set({ ...empty, ready: false, listed: false, busy: false, exact: undefined, snapshotFree: false, runId: undefined, active: false, more: undefined,
        notice: undefined, revision: state.revision + 1 });
    }
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(() => refresh(), 100);
    }
    function receiptIds() {
      // Attempts still waiting for their answer first: they must not fall out of the bounded list.
      return [...new Set([...unresolved.keys(), ...state.rows.map(item => item.runId).filter(validId), ...local])].slice(0, 50);
    }
    function apply(read: InterventionRead, ownOnly: boolean, request: number, before?: number) {
      if (read?.sessionId !== sessionId || (read.sessionKey !== undefined && read.sessionKey !== key)) {
        clear();
        return;
      }
      const info = read.sessionInfo;
      if ((info?.sessionId !== undefined && info.sessionId !== sessionId) ||
          (info?.sessionKey !== undefined && info.sessionKey !== key) ||
          (info?.key !== undefined && info.key !== key)) {
        clear();
        return;
      }
      const exact = info?.activeRunIds;
      const candidate = read.inFlightRun?.runId;
      const runId = validId(candidate) && !candidate.startsWith('run-local:') &&
        (Array.isArray(exact) ? exact.includes(candidate) : info?.hasActiveRun !== false) ? candidate : undefined;
      // A Stop nobody confirmed may be tried again once a read that began after it still shows the reply.
      const retryStop = stopUnconfirmedAt !== undefined && request > stopUnconfirmedAt && !ownOnly && before === undefined && lastStop !== undefined &&
        (Array.isArray(exact) ? exact.includes(lastStop) : runId === lastStop);
      if (retryStop) { lastStop = undefined; stopUnconfirmedAt = undefined; }
      const { rows, confirmed } = access?.read ? reconcileInputs(read, state.rows, new Set([...local, ...unresolved.keys()]), access?.profileId, ownOnly, before !== undefined)
        : { rows: [], confirmed: 0 };
      const next = read.pendingInputs?.nextBefore;
      const more = Number.isSafeInteger(next) && next! > 0 && (!before || next! < before) ? next : undefined;
      // The same receipts reconciliation trusts: the new form, or the compatibility list when it is absent.
      const receipts = Array.isArray(read.inputReceipts) ? read.inputReceipts
        : Array.isArray(read.inputConsumptions) ? read.inputConsumptions.map(receipt => ({ ...receipt, state: 'consumed' })) : [];
      for (const receipt of receipts) {
        if ((receipt?.state === 'consumed' && validId(receipt.consumedByEventId)) || receipt?.cancelled === true) {
          local.delete(receipt.runId);
          unresolved.delete(receipt.runId);
        }
      }
      // Lock rows with an attempt still out; release a lock whose attempt another view of this chat settled.
      const held = rows.map(row => !row.runId ? row
        : unresolved.has(row.runId) ? (row.locked ? row : { ...row, locked: true, note: row.note ?? UNRESOLVED })
        : row.locked && row.note === UNRESOLVED ? { ...row, locked: false, note: undefined } : row);
      const ready = !ownOnly && (!info || writable(info));
      const active = Array.isArray(exact) ? exact.length > 0 : runId ? true : info?.hasActiveRun;
      set({ rows: held, more: access?.read ? more : undefined, ready, listed: true,
        snapshotFree: read.inFlightRun == null && info?.hasActiveRun !== false,
        exact: Array.isArray(exact) ? exact : undefined, runId: lastStop === runId ? undefined : runId, active,
        ...(retryStop ? { stopping: undefined } : {}),
        notice: confirmed ? 'Input consumed by the agent.' : state.notice === 'Could not check pending inputs.' ? undefined : state.notice });
      clearTimeout(poll);
      if (!ownOnly && rows.some(item => item.runId && !['cancelled', 'revoked'].includes(item.state))) {
        poll = setTimeout(() => { if (document.visibilityState !== 'hidden') refresh(); }, 10_000);
      }
    }
    async function readOwn(before?: number) {
      if (!own || !current()) return;
      const request = ++seq;
      try {
        const read = await rpc('chat.pendingInputs.own', { sessionKey: key, ...(before ? { before } : {}) });
        if (current() && seq === request) apply(read as InterventionRead, true, request, before);
      } catch {
        // A failed read of the own inputs says nothing about the session: only the rows go.
        if (current() && seq === request) set({ rows: [], more: undefined, notice: 'Could not check pending inputs.' });
      }
    }
    const observe: Rpc = async (method, params, options) => {
      if (!history || params?.sessionKey !== key || !current()) return options ? rpc(method, params, options) : rpc(method, params);
      checked = true;
      const request = ++seq;
      const ids = access?.read && access.custody ? receiptIds() : [];
      const query = ids.length ? { ...params, inputRunIds: ids } : params;
      try {
        const answer = await (options ? rpc(method, query, options) : rpc(method, query));
        if (current() && seq === request) apply(answer as InterventionRead, false, request, params.pendingBefore as number | undefined);
        return answer;
      } catch (error) {
        if (current() && seq === request) {
          if (denied(error)) { clear(); invalidateStop(false); void readOwn(); }
          // A failed read says nothing against the reply or the actions in flight: only the rows go.
          else set({ rows: [], more: undefined, notice: 'Could not check pending inputs.' });
        }
        throw error;
      }
    };
    function refresh(before?: number) {
      if (!current()) return;
      if (!history) { void readOwn(before); return; }
      if (state.busy) return;
      void observe('chat.history', { sessionKey: key, limit: 20, toolResultMaxChars: 256,
        ...(before ? { pendingBefore: before } : {}) }).catch(() => {});
    }
    function track(runId: string) {
      if (!history || !access?.read || !validId(runId) || runId.length > 256) return;
      remember(local, runId);
      if (current()) schedule();
    }
    async function act(input: PendingInput, action: InputAction) {
      if (!current() || !sessionId || state.busy || !state.ready || !state.rows.includes(input) ||
        !latest.current.actions(input).includes(action)) return;
      const { method, params } = inputRequest(key, sessionId, input, action);
      set({ busy: true, notice: undefined, rows: state.rows.map(row => row === input
        ? { ...row, locked: true, note: 'Checking status…' } : row) });
      const attempt = ++operation;
      ++seq;
      const sent = { state: input.state, now: input.now };
      if (action !== 'dismiss' && input.runId) {
        unresolved.set(input.runId, sent);
        // Its receipt is asked for until it comes, also when no row shows the input any more.
        remember(local, input.runId);
      }
      // A read may have moved the input on meanwhile; the answer then says nothing about it any more.
      const mark = (note: string, locked = true) => set({ rows: state.rows.map(row =>
        row.id === input.id && row.runId === input.runId && row.state === input.state && row.now === input.now
          ? { ...row, note, locked } : row) });
      try {
        const answer = method === 'chat.pendingInputs.dismiss'
          ? await rpc('chat.pendingInputs.dismiss', params)
          : await rpc('chat.steerNow', params);
        // Only an answer that says nothing happened settles the attempt, also after the display moved on.
        // A change in what the runtime can do now says nothing about it.
        const status = (answer as { status?: string })?.status;
        const queued = action !== 'dismiss' && status === 'queued';
        const taken = input.runId;
        if (action === 'steer' && status === 'accepted' && taken) setSteered(before => new Set([...before, taken]));
        const untouched = queued || (action === 'now' && (status === 'blocked' || status === 'unavailable'));
        if (untouched && input.runId && unresolved.get(input.runId) === sent) unresolved.delete(input.runId);
        if (!current() || attempt !== operation) return;
        if (action === 'dismiss') {
          const result = answer as { dismissedIds?: string[]; missingIds?: string[] };
          if (result?.dismissedIds?.includes(input.id) || result?.missingIds?.includes(input.id)) {
            set({ rows: state.rows.filter(row => row.id !== input.id) });
          } else mark('Not dismissed. You can try again.', false);
        } else {
          // A definite refusal says nothing happened, so it locks nothing.
          mark(inputOutcome(action, answer), !untouched);
        }
      } catch (error) {
        if (!current() || attempt !== operation) return;
        if (denied(error)) { invalidateStop(false); clear(); void readOwn(); return; }
        // Dismissing twice does no harm. A steer may have arrived, so it is never sent again.
        if (action === 'dismiss') mark('Not dismissed. You can try again.', false);
        else mark(UNRESOLVED);
      } finally {
        if (current() && attempt === operation) { set({ busy: false }); schedule(); }
      }
    }
    async function stop(runId: string) {
      if (!current() || !latest.current.canStop || lastStop === runId ||
          latest.current.resolveStop(state) !== runId) return;
      lastStop = runId;
      stopUnconfirmedAt = undefined;
      const attempt = ++stopAttempt;
      set({ stopping: runId, notice: 'Requesting stop…' });
      try {
        const result = await rpc('chat.abort', { sessionKey: key, sessionId, runId }) as { aborted?: boolean };
        // The answer to an earlier Stop says nothing about the one asked since.
        if (attempt !== stopAttempt) return;
        if (result?.aborted !== true) stopUnconfirmedAt = seq;
        set({ notice: result?.aborted === true ? 'Stop requested for this reply.' : 'Stop not confirmed.' });
      } catch (error) {
        if (denied(error)) {
          // A refused right holds for every reply, so this applies also when it answers an earlier Stop.
          if (current()) { invalidateStop(false); clear(); }
        } else if (attempt === stopAttempt) {
          stopUnconfirmedAt = seq;
          set({ notice: 'Stop not confirmed.' });
        }
      } finally {
        if (current() && attempt === stopAttempt) schedule();
      }
    }
    controller.current = { history: observe, track, act, stop, refresh, clear, hideNotice: () => set({ notice: undefined }) };
    const off = latest.current.subscribe(msg => {
      if (!current() || msg.event !== 'sessions.changed') return;
      const payload = msg.payload as { sessionKey?: string; sessionId?: string; reason?: string; accessChanged?: boolean };
      const accessLost = changesAccess(payload);
      // What proves ownership goes with any access change. An attempt still waiting for its answer stays
      // until its conversation is replaced or gone, so regained rights cannot send it a second time.
      const gone = (room: string) => /reset|delete/i.test(payload?.reason ?? '') ||
        Boolean(payload?.sessionId && payload.sessionId !== JSON.parse(room)[1]);
      if (payload?.sessionKey && payload.sessionKey !== key) {
        if (accessLost) for (const room of new Set([...submissions.keys(), ...attempts.keys()])) {
          if (JSON.parse(room)[0] !== payload.sessionKey) continue;
          submissions.delete(room);
          if (gone(room)) attempts.delete(room);
        }
        return;
      }
      if ((payload?.sessionId && payload.sessionId !== sessionId) || accessLost) {
        invalidateStop(Boolean(payload?.sessionId && payload.sessionId !== sessionId) ||
          /reset|delete/i.test(payload?.reason ?? ''));
        clear();
        local.clear();
        submissions.delete(id);
        if (gone(id)) attempts.delete(id);
        setRevision(v => v + 1);
      } else if (payload?.reason?.startsWith('agent.input.') || payload?.reason === 'agent.start') schedule();
    });
    const visible = () => {
      if (document.visibilityState !== 'hidden' && (state.rows.length || local.size)) schedule();
    };
    document.addEventListener('visibilitychange', visible);
    // Prefetched history may have opened this chat without a current read.
    timer = setTimeout(() => { if (!checked && (history || own)) refresh(); }, 250);
    return () => {
      live = false;
      controller.current = null;
      clearTimeout(timer);
      clearTimeout(poll);
      off();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [scope, enabled, key, sessionId, methods, access?.custody, access?.read, access?.stop, access?.profileId, history, processes, own, rpc, submissions, attempts, selectedRun]);

  // Keep the ChatState context stable while only stream text changes.
  return useMemo(() => {
    const current = () => scope === latest.current.scope ? controller.current : null;
    const intervention: Intervention | undefined = enabled || legacyStop ? {
      rows: display.rows, busy: display.busy, notice: display.notice, canStop, actions, steered,
      act: (input, action) => { void current()?.act(input, action); },
      refresh: () => current()?.refresh(),
      hideNotice: () => {
        if (legacyStop) publish({ scope, display: empty });
        else current()?.hideNotice();
      },
      more: display.more ? () => current()?.refresh(display.more) : undefined,
      processes: processes && sessionId && display.listed !== false ? {
        key, sessionId, rpc, canStop: Boolean(write && !rosterVoided && methods?.has('sessions.processes.stop')),
        revision: JSON.stringify([connectionEpoch, key, sessionId, revision, display.revision, write, rosterVoided,
          row?.sharingRole, row?.invitedAccess, row?.sendDisabledReason, access?.profileId]),
        current: () => Boolean(current()),
      } : undefined,
    } : undefined;
    return {
      historyRpc, intervention,
      track: (runId: string) => {
        const open = current();
        if (open) { open.track(runId); return; }
        // The operator left the room before the answer: remember it there, if that room still trusts this scope.
        const local = recordedIn.current.get(scope);
        if (local && history && access?.read && validId(runId) && runId.length <= 256 &&
            submissions.get(JSON.stringify([key, sessionId])) === local) remember(local, runId);
      },
      stop: async () => {
        if (!canStop || latest.current.stopToken !== stopToken) return;
        if (legacyStop && latest.current.scope === scope && latest.current.canStop) {
          try { await rpc('chat.abort', { sessionKey: key }); }
          catch {
            if (latest.current.scope === scope) publish({ scope, display: { ...empty, notice: 'Stop not confirmed.' } });
          }
        } else if (targetRun) await current()?.stop(targetRun);
      },
      clear: () => current()?.clear(),
    };
  }, [scope, enabled, legacyStop, display, canStop, actions, steered, processes, sessionId, key, rpc, write, rosterVoided, methods,
    connectionEpoch, revision, row?.sharingRole, row?.invitedAccess, row?.sendDisabledReason, access?.profileId,
    historyRpc, targetRun, stopToken, submissions, history, access?.read]);
}
