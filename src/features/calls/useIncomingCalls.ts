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
import { subscribeToCallActionMessages, takeCallDeepLink } from './deepLink';
import type { CallDeepLink, CallRequest, CallsSnapshot } from './types';

/** How long a call that stopped ringing stays on screen before the sheet closes. */
export const ENDED_FLASH_MS = 1_600;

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

function upsertMissed(list: CallRequest[], request: CallRequest): CallRequest[] {
  const isMissed = (request.state === 'missed' || request.state === 'expired') && !request.dismissedAt;
  const without = list.filter((entry) => entry.id !== request.id);
  if (!isMissed) return without;
  return [request, ...without].sort((a, b) => b.createdAt - a.createdAt);
}

export function useIncomingCalls({ onAnswered, enabled = true }: UseIncomingCallsOptions): UseIncomingCallsResult {
  const [incoming, setIncoming] = useState<IncomingCallView | null>(null);
  const [missed, setMissed] = useState<CallRequest[]>([]);
  // Mirrors `incoming`; every write goes through both so callbacks read the latest view.
  const incomingRef = useRef<IncomingCallView | null>(null);
  const onAnsweredRef = useRef(onAnswered);
  useEffect(() => {
    onAnsweredRef.current = onAnswered;
  }, [onAnswered]);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actedHereRef = useRef(new Set<string>());
  const pendingLinkRef = useRef<CallDeepLink | null>(null);
  const loadedRef = useRef(false);

  const clearFlash = useCallback(() => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = null;
  }, []);

  /** Show how a request ended for a moment, then close the sheet. */
  const flashEnded = useCallback((request: CallRequest) => {
    const next: IncomingCallView = {
      request,
      pending: null,
      notice: endedNotice(request, actedHereRef.current.has(request.id)),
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
  }, [clearFlash]);

  /** Apply any server copy of a request to local state. */
  const applyRequest = useCallback((request: CallRequest) => {
    setMissed((list) => upsertMissed(list, request));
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
    if (current?.request.id !== request.id) return;
    if (request.state === 'answered' && actedHereRef.current.has(request.id)) {
      // Answered here: the call screen takes over at once.
      clearFlash();
      incomingRef.current = null;
      setIncoming(null);
      return;
    }
    if (current.notice && current.request.state === request.state) return;
    flashEnded(request);
  }, [clearFlash, flashEnded]);

  const applySnapshot = useCallback((snapshot: CallsSnapshot) => {
    setMissed(Array.isArray(snapshot.missed) ? snapshot.missed : []);
    const current = incomingRef.current;
    if (snapshot.active) {
      applyRequest(snapshot.active);
    } else if (current && current.request.state === 'ringing' && !current.pending) {
      // It stopped ringing while we were disconnected.
      const ended = snapshot.missed.find((entry) => entry.id === current.request.id);
      applyRequest(ended ?? { ...current.request, state: 'missed' });
    }
  }, [applyRequest]);

  const act = useCallback(async (id: string, action: 'answer' | 'decline') => {
    const current = incomingRef.current;
    if (current?.request.id === id) {
      if (current.pending || current.request.state !== 'ringing') return;
      const next = { ...current, pending: action };
      incomingRef.current = next;
      setIncoming(next);
    }
    actedHereRef.current.add(id);
    try {
      const result = action === 'answer' ? await callsApi.answer(id) : await callsApi.decline(id);
      applyRequest(result.request);
      if (action === 'answer') onAnsweredRef.current(result.request);
    } catch (error) {
      actedHereRef.current.delete(id);
      if (error instanceof CallsApiError && error.request) {
        applyRequest(error.request);
        // A deep link for a call that already ended still gets a visible answer.
        if (incomingRef.current?.request.id !== id) flashEnded(error.request);
        return;
      }
      console.warn(`[calls] ${action} failed:`, error);
      const latest = incomingRef.current;
      if (latest?.request.id === id) {
        const next = { ...latest, pending: null };
        incomingRef.current = next;
        setIncoming(next);
      }
    }
  }, [applyRequest, flashEnded]);

  const answer = useCallback((id: string) => act(id, 'answer'), [act]);
  const decline = useCallback((id: string) => act(id, 'decline'), [act]);

  const refresh = useCallback(async () => {
    try {
      const snapshot = await callsApi.list();
      applySnapshot(snapshot);
      loadedRef.current = true;
      const link = pendingLinkRef.current;
      if (link) {
        pendingLinkRef.current = null;
        await act(link.callId, link.action);
      }
    } catch (error) {
      console.warn('[calls] could not load call requests:', error);
    }
  }, [act, applySnapshot]);

  const markMissedSeen = useCallback(async () => {
    setMissed((list) => list.map((entry) => (entry.seenAt ? entry : { ...entry, seenAt: Date.now() })));
    try {
      await callsApi.markSeen();
    } catch (error) {
      console.warn('[calls] could not mark missed calls seen:', error);
    }
  }, []);

  const dismissMissed = useCallback(async (id: string) => {
    setMissed((list) => list.filter((entry) => entry.id !== id));
    try {
      await callsApi.dismiss(id);
    } catch (error) {
      console.warn('[calls] could not dismiss missed call:', error);
    }
  }, []);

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
    if (loadedRef.current) {
      void act(link.callId, link.action);
    } else {
      pendingLinkRef.current = link;
    }
  }, [act]);

  // Initial load, plus a deep link this page was opened with.
  useEffect(() => {
    if (!enabled) return;
    const link = takeCallDeepLink();
    if (link) pendingLinkRef.current = link;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the initial fetch sets state only after the request resolves
    void refresh();
  }, [enabled, refresh]);

  // The service worker may hand an action to an already-open window.
  useEffect(() => {
    if (!enabled) return;
    return subscribeToCallActionMessages(runLink);
  }, [enabled, runLink]);

  useEffect(() => clearFlash, [clearFlash]);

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
