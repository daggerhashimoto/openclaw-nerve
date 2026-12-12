/**
 * Operator-side state for agent call requests.
 *
 * Keeps the ringing request, a short "ended" flash after it stops ringing,
 * and the missed-call list in sync with the server: an initial GET, the
 * `call.incoming` / `call.updated` SSE events, and a re-sync whenever the SSE
 * stream reconnects. Also runs deep-link and service-worker actions
 * (`/?call=<id>&action=answer|decline`).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { CallsApiError, callsApi } from './api';
import { subscribeToAndroidAnswers, subscribeToCallActionMessages, takeCallDeepLink } from './deepLink';
import type { CallDeepLink, CallRequest, CallsSnapshot } from './types';

/** How long a call that stopped ringing stays on screen before the sheet closes. */
export const ENDED_FLASH_MS = 1_600;

/**
 * Waits before each retry of a failed call list. The stream stays connected
 * when only the list request fails, so nothing else would load it again, and
 * a notification or deep-link action is queued until it has loaded.
 */
export const REFRESH_RETRY_DELAYS_MS = [1_000, 3_000, 8_000] as const;

/** Extra lookups of one request when an update for another call overtakes the first. */
const SUPERSEDED_LOOKUP_RETRIES = 2;

export interface ServerEventLike {
  event: string;
  data: unknown;
}

export interface IncomingCallView {
  request: CallRequest;
  /** Set while an Answer/Decline from this window is in flight. */
  pending: 'answer' | 'decline' | null;
  /** Shown once the request ends while on screen. */
  notice: string | null;
}

export interface UseIncomingCallsOptions {
  /** Start the voice call for a request this window answered. */
  onAnswered: (request: CallRequest) => void;
  enabled?: boolean;
}

export interface UseIncomingCallsResult {
  incoming: IncomingCallView | null;
  missed: CallRequest[];
  unseenMissed: number;
  answer: (id: string) => Promise<void>;
  decline: (id: string) => Promise<void>;
  markMissedSeen: () => Promise<void>;
  dismissMissed: (id: string) => Promise<void>;
  /** Feed every SSE event here (see useDashboardData's onServerEvent). */
  handleServerEvent: (event: ServerEventLike) => void;
  refresh: () => Promise<void>;
}

export function endedNotice(request: CallRequest, answeredHere: boolean): string {
  switch (request.state) {
    case 'missed':
      return 'Missed call';
    case 'cancelled':
      return 'Call cancelled';
    case 'declined':
      return answeredHere ? 'Declined' : 'Declined on another device';
    case 'answered':
      return answeredHere ? 'Connecting…' : 'Answered on another device';
    case 'expired':
      return 'Call expired';
    default:
      return '';
  }
}

function readRequest(data: unknown): CallRequest | null {
  if (!data || typeof data !== 'object') return null;
  const request = (data as { request?: unknown }).request;
  if (!request || typeof request !== 'object') return null;
  const record = request as Partial<CallRequest>;
  return typeof record.id === 'string' && typeof record.state === 'string' ? request as CallRequest : null;
}

/** An opaque id for this page load, sent with answer and decline so the server can attribute them. */
function newClientId(): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `op_${random}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

function upsertMissed(list: CallRequest[], request: CallRequest): CallRequest[] {
  const isMissed = (request.state === 'missed' || request.state === 'expired') && !request.dismissedAt;
  const without = list.filter((entry) => entry.id !== request.id);
  if (!isMissed) return without;
  return [request, ...without].sort((a, b) => b.createdAt - a.createdAt);
}

export function useIncomingCalls({ onAnswered, enabled = true }: UseIncomingCallsOptions): UseIncomingCallsResult {
  const [incoming, setIncoming] = useState<IncomingCallView | null>(null);
  const [missed, setMissed] = useState<CallRequest[]>([]);
  const [clientId] = useState(newClientId);
  // Mirrors `incoming`; every write goes through both so callbacks read the latest view.
  const incomingRef = useRef<IncomingCallView | null>(null);
  const onAnsweredRef = useRef(onAnswered);
  useEffect(() => {
    onAnsweredRef.current = onAnswered;
  }, [onAnswered]);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actedHereRef = useRef(new Set<string>());
  // Requests whose answer already opened the call screen, so it opens once.
  const answerHandledRef = useRef(new Set<string>());
  // Advances on every change to call state, so a slower snapshot cannot overwrite a newer one.
  const generationRef = useRef(0);
  const pendingLinksRef = useRef(new Map<string, CallDeepLink>());
  // The URL deep link is read once per page load. Reading it again on a
  // re-enable would let a link that waited through a disable act after all in
  // browsers that refuse `replaceState` and keep it in the URL.
  const urlLinkTakenRef = useRef(false);
  const loadedRef = useRef(false);
  const loadingCount = useRef(0);
  // Dismissals the server confirmed (a `dismissedAt` from an event or a list).
  // A dismissal never undoes, so an older copy that arrives later (a slow
  // response) must not put the call back.
  const confirmedDismissalsRef = useRef(new Set<string>());
  // Dismissals this window made and hid at once, before the server answered. If
  // the request fails only these are taken back, never a confirmed one.
  const optimisticDismissalsRef = useRef(new Set<string>());
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disposedRef = useRef(false);
  const enabledRef = useRef(enabled);
  const loadRef = useRef<(attempt: number) => Promise<void>>(async () => undefined);

  const clearFlash = useCallback(() => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = null;
  }, []);

  const isDismissed = useCallback(
    (id: string) => confirmedDismissalsRef.current.has(id) || optimisticDismissalsRef.current.has(id),
    [],
  );

  /**
   * Whether this window answered or declined the request. The server echoes
   * the `clientId` it was sent, so this still holds when the response to our
   * own action was lost. When the server names who resolved it, that wins: two
   * windows can both be mid-request, and only one of them was accepted. Local
   * knowledge is the fallback while the request carries no attribution.
   */
  const actedHere = useCallback(
    (request: CallRequest) => (
      request.resolvedBy ? request.resolvedBy === clientId : actedHereRef.current.has(request.id)
    ),
    [clientId],
  );

  /** Show how a request ended for a moment, then close the sheet. */
  const flashEnded = useCallback((request: CallRequest) => {
    const next: IncomingCallView = {
      request,
      pending: null,
      notice: endedNotice(request, actedHere(request)),
    };
    incomingRef.current = next;
    setIncoming(next);
    clearFlash();
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      if (incomingRef.current?.request.id === request.id) {
        incomingRef.current = null;
        setIncoming(null);
      }
    }, ENDED_FLASH_MS);
  }, [actedHere, clearFlash]);

  /** Apply any server copy of a request to local state. */
  const applyRequest = useCallback((request: CallRequest) => {
    generationRef.current += 1;
    if (request.dismissedAt) confirmedDismissalsRef.current.add(request.id);
    const dismissed = isDismissed(request.id);
    setMissed((list) => (
      dismissed ? list.filter((entry) => entry.id !== request.id) : upsertMissed(list, request)
    ));
    const current = incomingRef.current;
    if (request.state === 'ringing') {
      clearFlash();
      const next: IncomingCallView = {
        request,
        pending: current?.request.id === request.id ? current.pending : null,
        notice: null,
      };
      incomingRef.current = next;
      setIncoming(next);
      return;
    }
    if (request.state === 'answered' && actedHere(request)) {
      // Answered here: the call screen takes over at once, once, whichever of
      // the response, the SSE event or a later lookup reports it first.
      if (current?.request.id === request.id) {
        clearFlash();
        incomingRef.current = null;
        setIncoming(null);
      }
      if (!answerHandledRef.current.has(request.id)) {
        answerHandledRef.current.add(request.id);
        onAnsweredRef.current(request);
      }
      return;
    }
    if (current?.request.id !== request.id) return;
    if (current.notice && current.request.state === request.state) return;
    flashEnded(request);
  }, [actedHere, clearFlash, flashEnded, isDismissed]);

  /**
   * Ask the server for one request. An answer that a call update overtook
   * while it was in flight is stale: it says `superseded` and must be dropped.
   * The generation is shared by every call, so an update for an unrelated call
   * supersedes it too; callers ask again (see `lookUpCurrent`).
   */
  const lookUp = useCallback(async (id: string): Promise<
    { status: 'found'; request: CallRequest } | { status: 'failed' } | { status: 'superseded' }
  > => {
    const generation = generationRef.current;
    try {
      const { request } = await callsApi.get(id);
      return generation === generationRef.current ? { status: 'found', request } : { status: 'superseded' };
    } catch {
      return generation === generationRef.current ? { status: 'failed' } : { status: 'superseded' };
    }
  }, []);

  /**
   * `lookUp`, asked again (a bounded number of times) while an update for
   * another call keeps overtaking it and `stillNeeded` says the answer is
   * still wanted. A dropped lookup that nobody repeats would leave the sheet
   * stuck in the state that made the caller ask.
   */
  const lookUpCurrent = useCallback(async (id: string, stillNeeded: () => boolean) => {
    let result = await lookUp(id);
    for (let retry = 0; retry < SUPERSEDED_LOOKUP_RETRIES && result.status === 'superseded' && stillNeeded(); retry += 1) {
      result = await lookUp(id);
    }
    return result;
  }, [lookUp]);

  /** A ringing sheet whose request is missing from a fresh snapshot: ask the server how it ended. */
  const settleUnknown = useCallback(async (id: string) => {
    const result = await lookUpCurrent(id, () => {
      const shown = incomingRef.current;
      return shown?.request.id === id && shown.request.state === 'ringing' && !shown.pending;
    });
    // A lookup started before the hook was switched off or went away must not
    // settle the sheet afterwards.
    if (disposedRef.current || !enabledRef.current) return;
    if (result.status === 'found') {
      applyRequest(result.request);
    } else if (result.status === 'failed') {
      // Unknown state: close the stale sheet rather than invent a missed call.
      const shown = incomingRef.current;
      if (shown?.request.id === id && shown.request.state === 'ringing' && !shown.pending) {
        clearFlash();
        incomingRef.current = null;
        setIncoming(null);
      }
    }
  }, [applyRequest, clearFlash, lookUpCurrent]);

  const applySnapshot = useCallback((snapshot: CallsSnapshot) => {
    // Every accepted snapshot is a change to call state, empty or not, so a
    // slower one that started earlier cannot overwrite it.
    generationRef.current += 1;
    const missedList = Array.isArray(snapshot.missed) ? snapshot.missed : [];
    for (const entry of missedList) {
      if (entry.dismissedAt) confirmedDismissalsRef.current.add(entry.id);
    }
    setMissed(missedList.filter((entry) => !isDismissed(entry.id)));
    const current = incomingRef.current;
    if (snapshot.active) {
      applyRequest(snapshot.active);
    } else if (current && current.request.state === 'ringing' && !current.pending) {
      // It stopped ringing while we were disconnected.
      const ended = missedList.find((entry) => entry.id === current.request.id);
      if (ended) applyRequest(ended);
      else void settleUnknown(current.request.id);
    }
  }, [applyRequest, isDismissed, settleUnknown]);

  const act = useCallback(async (id: string, action: 'answer' | 'decline') => {
    const current = incomingRef.current;
    if (current?.request.id === id) {
      if (current.pending || current.request.state !== 'ringing') return;
      const next = { ...current, pending: action };
      incomingRef.current = next;
      setIncoming(next);
    }
    actedHereRef.current.add(id);
    /** The server's copy of a request this action found already settled. */
    const applySettled = (request: CallRequest) => {
      const shownBefore = incomingRef.current;
      applyRequest(request);
      // A deep link for a call that already ended still gets a visible answer,
      // but never over another call that is on screen.
      if (!shownBefore && !incomingRef.current && !(request.state === 'answered' && actedHere(request))) {
        flashEnded(request);
      }
    };
    try {
      const result = action === 'answer'
        ? await callsApi.answer(id, clientId)
        : await callsApi.decline(id, clientId);
      // An answer opens the call screen from here (see applyRequest).
      applyRequest(result.request);
    } catch (error) {
      actedHereRef.current.delete(id);
      if (error instanceof CallsApiError && error.request) {
        applySettled(error.request);
        return;
      }
      console.warn(`[calls] ${action} failed:`, error);
      // No answer from the server does not mean it did not act: the request may
      // have been accepted with only the response lost, and the event stream may
      // have been down (or reconnecting) when it said so. Ask before offering a retry.
      // Ask again only while the sheet still shows this call with no ending
      // on it. Once it shows how the call ended, or has closed after showing
      // that, a later lookup would only flash the same ending a second time.
      const result = await lookUpCurrent(id, () => {
        const shown = incomingRef.current;
        return shown?.request.id === id && !shown.notice;
      });
      // The hook can be switched off or go away while the lookup is out; its
      // outcome must not reopen a call after that. The pending marker is still
      // cleared below so a later load starts from a clean sheet.
      if (result.status === 'found' && !disposedRef.current && enabledRef.current) {
        applySettled(result.request);
      }
      const latest = incomingRef.current;
      if (latest?.request.id === id && latest.pending) {
        const next = { ...latest, pending: null };
        incomingRef.current = next;
        setIncoming(next);
      }
    }
  }, [actedHere, applyRequest, clientId, flashEnded, lookUpCurrent]);

  const answer = useCallback((id: string) => act(id, 'answer'), [act]);
  const decline = useCallback((id: string) => act(id, 'decline'), [act]);

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
  }, []);

  /** Load the list. A failure is retried a few times, so a queued link or action still runs. */
  const load = useCallback(async (retry: number) => {
    clearRetry();
    loadingCount.current++;
    // A list that was already out when the hook was switched off or went away
    // must not land: nothing it carries is wanted any more, and a queued link
    // must not act from it.
    const isStopped = () => disposedRef.current || !enabledRef.current;
    try {
      // A call event that lands while the list is loading is newer than the
      // list: fetch again instead of letting the stale copy overwrite it.
      let snapshot: CallsSnapshot | null = null;
      for (let attempt = 0; attempt < 3 && !snapshot; attempt += 1) {
        const generation = generationRef.current;
        const fetched = await callsApi.list();
        // Checked on every response: the hook can be switched off while a
        // retry inside this loop is still out.
        if (isStopped()) return;
        if (generation === generationRef.current) snapshot = fetched;
      }
      if (snapshot) applySnapshot(snapshot);
      loadedRef.current = true;
      if (isStopped()) return;
      const links = Array.from(pendingLinksRef.current.values());
      pendingLinksRef.current.clear();
      await Promise.all(links.map(link => act(link.callId, link.action)));
    } catch (error) {
      console.warn('[calls] could not load call requests:', error);
      const delay = REFRESH_RETRY_DELAYS_MS[retry];
      if (delay !== undefined && !disposedRef.current && enabledRef.current) {
        // Two loads can fail at once (the first load and a reconnect's): keep only the latest timer.
        clearRetry();
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (disposedRef.current || !enabledRef.current) return;
          void loadRef.current(retry + 1);
        }, delay);
      }
    } finally {
      loadingCount.current--;
    }
  }, [act, applySnapshot, clearRetry]);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  const refresh = useCallback(() => load(0), [load]);

  const markMissedSeen = useCallback(async () => {
    generationRef.current += 1;
    setMissed((list) => list.map((entry) => (entry.seenAt ? entry : { ...entry, seenAt: Date.now() })));
    try {
      await callsApi.markSeen();
    } catch (error) {
      console.warn('[calls] could not mark missed calls seen:', error);
      // The server did not take the change: reload so the list matches it.
      await refresh();
    }
  }, [refresh]);

  const dismissMissed = useCallback(async (id: string) => {
    generationRef.current += 1;
    optimisticDismissalsRef.current.add(id);
    setMissed((list) => list.filter((entry) => entry.id !== id));
    try {
      await callsApi.dismiss(id);
      confirmedDismissalsRef.current.add(id);
      optimisticDismissalsRef.current.delete(id);
    } catch (error) {
      console.warn('[calls] could not dismiss missed call:', error);
      // The server did not answer, so take back what this window assumed. A
      // dismissal an event already confirmed (the request may have succeeded
      // with only its response lost) stays.
      optimisticDismissalsRef.current.delete(id);
      await refresh();
    }
  }, [refresh]);

  const handleServerEvent = useCallback((event: ServerEventLike) => {
    if (!enabled) return;
    if (event.event === 'connected') {
      // First connect or a reconnect: anything may have changed meanwhile.
      void refresh();
      return;
    }
    if (event.event !== 'call.incoming' && event.event !== 'call.updated') return;
    const request = readRequest(event.data);
    if (request) applyRequest(request);
  }, [applyRequest, enabled, refresh]);

  const runLink = useCallback((link: CallDeepLink) => {
    if (actedHereRef.current.has(link.callId) || answerHandledRef.current.has(link.callId)) return;
    if (loadedRef.current) {
      void act(link.callId, link.action);
    } else {
      if (!pendingLinksRef.current.has(link.callId)) pendingLinksRef.current.set(link.callId, link);
      if (!loadingCount.current) void loadRef.current(0);
    }
  }, [act]);

  // Initial load, plus the deep link this page was opened with. The URL link
  // is taken once per page load, not again on every re-enable.
  useEffect(() => {
    if (!enabled) return;
    if (!urlLinkTakenRef.current) {
      urlLinkTakenRef.current = true;
      const link = takeCallDeepLink();
      if (link) pendingLinksRef.current.set(link.callId, link);
    }
    void refresh();
  }, [enabled, refresh]);

  // A notification can reach the current document without discarding its drafts.
  useEffect(() => {
    if (!enabled) return;
    const stopWorker = subscribeToCallActionMessages(runLink);
    const stopAndroid = subscribeToAndroidAnswers(runLink);
    return () => { stopWorker(); stopAndroid(); };
  }, [enabled, runLink]);

  useEffect(() => clearFlash, [clearFlash]);

  // Stop retrying a list that failed once the hook goes away or is switched off.
  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      clearRetry();
    };
  }, [clearRetry]);
  // Stop retrying and drop a queued link once the hook is switched off: a link
  // that was waiting for the first list must not act when it is switched back
  // on. Bump the generation too: a call can change while the hook is off and
  // its events are dropped, so a list a load started earlier is stale and must
  // be fetched again instead of applied after re-enable.
  useEffect(() => {
    enabledRef.current = enabled;
    if (enabled) return;
    generationRef.current += 1;
    clearRetry();
    pendingLinksRef.current.clear();
  }, [enabled, clearRetry]);

  const unseenMissed = missed.filter((entry) => !entry.seenAt).length;

  return {
    incoming,
    missed,
    unseenMissed,
    answer,
    decline,
    markMissedSeen,
    dismissMissed,
    handleServerEvent,
    refresh,
  };
}
