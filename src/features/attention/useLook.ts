/**
 * One look at the Desk: when it began, what the last one saw, and when the order of the board may change.
 *
 * A look starts when the Desk comes on screen, and again after half an hour away. Until every source has
 * answered since then, the board keeps its old order (the gate); then a new epoch begins, in which nothing
 * is new. What comes later in the same look is an arrival.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { readLastLook, writeLastLook } from './attentionStorage';
import { AWAY_MS } from './sinceLine';
import type { SourceStatus } from './types';

export type Polled = 'tasks' | 'proposals' | 'crons';
export type PolledStatuses = Record<Polled, SourceStatus>;
export const POLLED: Polled[] = ['tasks', 'proposals', 'crons'];

const TICK_MS = 5 * 60_000;

interface Gate {
  armed: boolean;
  baseline: PolledStatuses | null;
  awaitSessions: boolean;
}

const OPEN: Gate = { armed: false, baseline: null, awaitSessions: false };
const OPEN_BUT_SESSIONS: Gate = { armed: false, baseline: null, awaitSessions: true };

function hasAnswered(status: SourceStatus, before: SourceStatus | undefined): boolean {
  if (status.state === 'off') return true;
  if (status.state === 'loading') return false;
  return status !== before;
}

/** Since when the line is down, once it has been up or a first try has failed. A page that is still connecting has lost nothing. */
export function useLostSince(): number | null {
  const { connectionState } = useGateway();
  const [link, setLink] = useState<{ seen: 'none' | 'attempted' | 'connected'; lostAt: number | null }>(
    () => ({ seen: connectionState === 'connected' ? 'connected' : 'none', lostAt: null }),
  );
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the moment the line dropped is when this is told of it
    setLink((prev) => {
      if (connectionState === 'connected') return prev.seen === 'connected' && prev.lostAt === null ? prev : { seen: 'connected', lostAt: null };
      if (connectionState === 'connecting' && prev.seen === 'none') return { seen: 'attempted', lostAt: null };
      const failed = prev.seen === 'connected' || (prev.seen === 'attempted' && connectionState === 'disconnected');
      return failed && prev.lostAt === null ? { ...prev, lostAt: Date.now() } : prev;
    });
  }, [connectionState]);
  return link.lostAt;
}

interface LookInput {
  active: boolean;
  polled: PolledStatuses;
  sessionsLoading: boolean;
  connected: boolean;
  /** The Desk was left in a hidden tab for half an hour or more: ask everything again. */
  onReturn: () => void;
}

export function useLook({ active, polled, sessionsLoading, connected, onReturn }: LookInput) {
  const [prevActive, setPrevActive] = useState(active);
  const [inactiveAt, setInactiveAt] = useState<number | null>(() => (active ? null : Date.now()));
  const [gate, setGate] = useState<Gate>(() => ({ armed: active, baseline: null, awaitSessions: false }));
  const [epoch, setEpoch] = useState(0);
  const [lastLook, setLastLook] = useState(() => readLastLook());
  const [lookStart, setLookStart] = useState(() => Date.now());
  const [sinceDone, setSinceDone] = useState(false);
  const [tick, setTick] = useState(() => Date.now());

  let currentGate = gate;
  let currentLastLook = lastLook;
  let currentLookStart = lookStart;
  let currentTick = tick;
  let currentSinceDone = sinceDone;
  if (active !== prevActive) {
    setPrevActive(active);
    if (active) {
      // eslint-disable-next-line react-hooks/purity -- the look begins with this very render, once per change of `active`
      const now = Date.now();
      currentGate = { armed: true, baseline: polled, awaitSessions: false };
      currentTick = now;
      setTick(now);
      const awaySince = inactiveAt ?? readLastLook();
      setInactiveAt(null);
      if (awaySince !== null && now - awaySince >= AWAY_MS) {
        currentLastLook = awaySince;
        currentLookStart = now;
        currentSinceDone = false;
        setLastLook(awaySince);
        setLookStart(now);
        setSinceDone(false);
      }
    } else {
      // eslint-disable-next-line react-hooks/purity -- the look ends with this very render, once per change of `active`
      setInactiveAt(Date.now());
    }
  }

  const sessionsAnswered = !sessionsLoading || !connected;
  let currentEpoch = epoch;
  if (currentGate.armed && sessionsAnswered && POLLED.every((source) => hasAnswered(polled[source], currentGate.baseline?.[source]))) {
    currentGate = sessionsLoading ? OPEN_BUT_SESSIONS : OPEN;
    currentEpoch = epoch + 1;
  } else if (currentGate.awaitSessions && !sessionsLoading) {
    currentGate = OPEN;
    currentEpoch = epoch + 1;
  }
  if (currentGate !== gate) setGate(currentGate);
  if (currentEpoch !== epoch) setEpoch(currentEpoch);

  // The gate closes again: the sources are asked, and the order stands until they have answered
  const ask = useCallback((baseline: PolledStatuses) => setGate({ armed: true, baseline, awaitSessions: false }), []);

  const back = useRef(() => {});
  useEffect(() => {
    back.current = () => {
      const now = Date.now();
      setLastLook(readLastLook());
      setLookStart(now);
      setTick(now);
      setSinceDone(false);
      ask(polled);
      onReturn();
    };
  });
  const hiddenAt = useRef<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt.current = Date.now();
        writeLastLook(hiddenAt.current);
        return;
      }
      const away = hiddenAt.current === null ? 0 : Date.now() - hiddenAt.current;
      hiddenAt.current = null;
      if (away >= AWAY_MS) back.current();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      writeLastLook(Date.now());
    };
  }, [active]);

  return {
    /** The sources are being asked, and the order stands. */
    waiting: currentGate.armed,
    /** Nothing counts as new yet. */
    settling: currentGate.armed || currentGate.awaitSessions,
    epoch: currentEpoch,
    lastLook: currentLastLook,
    lookStart: currentLookStart,
    away: currentLastLook !== null && currentLookStart - currentLastLook >= AWAY_MS,
    sourcesReady: sessionsAnswered && POLLED.every((source) => polled[source].state !== 'loading'),
    sinceDone: currentSinceDone,
    setSinceDone,
    tick: currentTick,
    setTick,
    ask,
  };
}

/** Moves the board's clock every five minutes, and at the next moment that changes something. It rests while the tab is hidden. */
export function useBoardClock(active: boolean, nextBoundary: number, setTick: (now: number) => void) {
  useEffect(() => {
    if (!active) return;
    let interval: ReturnType<typeof setInterval> | null = null;
    let boundary: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (interval !== null) clearInterval(interval);
      if (boundary !== null) clearTimeout(boundary);
      interval = null;
      boundary = null;
    };
    const schedule = () => {
      if (boundary !== null) return;
      const delay = Math.min(Math.max(0, nextBoundary - Date.now()) + 25, 2_147_000_000);
      boundary = setTimeout(() => {
        boundary = null;
        const now = Date.now();
        if (now < nextBoundary) schedule();
        else setTick(now);
      }, delay);
    };
    const start = () => {
      interval ??= setInterval(() => setTick(Date.now()), TICK_MS);
      schedule();
    };
    const visible = () => document.visibilityState !== 'hidden';
    if (visible()) start();
    const onVisibility = () => {
      if (!visible()) {
        stop();
        return;
      }
      setTick(Date.now());
      start();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [active, nextBoundary, setTick]);
}
