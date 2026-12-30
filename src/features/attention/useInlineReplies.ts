/**
 * Talking to agents from the brief: a message goes into a session with chat.send, and the
 * reply is followed on the gateway's event stream until its final or error. It never touches
 * ChatContext, so the Chat view keeps whatever session it shows.
 *
 * One store per brief, keyed by session key, so a session has at most one reply in flight
 * however many surfaces (the board's box, a card) point at it, and a reply survives its card
 * being remounted as a row when the item changes kind.
 *
 * The gateway's run id is the send's idempotency key (OpenClaw sets clientRunId from it), so
 * the run is known before the ack and frames that beat the ack are not lost. The ack's own run
 * id is accepted too. Frames are matched on session key and run id; heartbeats, channel
 * messages and other runs in the same session are ignored.
 *
 * A send into a session that is already running is steered into that run: the gateway acks
 * with status "ok" and finishes our run id at once with an empty final, and the answer comes
 * in the active run. Then the store follows whichever run of the session speaks next.
 *
 * A reply can finish while the connection is down (a locked phone, a sleeping laptop, a gateway
 * restart), and the gateway does not send again the frames a connection missed. So the frames
 * are not the only way a reply ends: history is read when the connection is back, and when the
 * clock runs out, and a reply it holds for the send ends the run as done. A long tool call sends no
 * frame while it lasts, so a read that says a run is still going starts the clock again. Only a read
 * that holds no reply and reports no run gives the run up as an error. A read that cannot be made
 * settles nothing.
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { readChatHistory } from '@/features/chat/operations/historyPaging';
import { processChatMessages } from '@/features/chat/operations/loadHistory';
import { sendChatMessage } from '@/features/chat/operations/sendMessage';
import {
  classifyStreamEvent,
  extractFinalMessage,
  extractStreamDelta,
} from '@/features/chat/operations/streamEventHandler';
import { extractChartMarkers } from '@/features/charts/extractCharts';
import { extractTTSMarkers } from '@/features/tts/useTTS';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatEventPayload, ChatMessage, GatewayEvent } from '@/types';

/**
 * With no frame for the run in this long, its history is read: a reply there ends the run as done, a
 * run still going gets as long again, and neither gives the run up as an error.
 */
export const REPLY_TIMEOUT_MS = 90_000;
export const TIMEOUT_MESSAGE = 'No word from the agent for 90 seconds.';
export const STOPPED_MESSAGE = 'The run was stopped.';

/** Where a message was sent from: the box of the Desk, an item, or the chat beside, which shows the answer itself. */
export type ReplyOrigin = 'board' | 'item' | 'chat';

export interface InlineReply {
  sessionKey: string;
  origin: ReplyOrigin;
  /** The send's idempotency key: each send is a new reply, even in the same words. */
  id: string;
  /** What the operator sent. */
  prompt: string;
  /** Working until the run's final or error, or until history shows its reply. */
  status: 'working' | 'done' | 'error';
  /** The assistant text so far, markers stripped. */
  text: string;
  error: string | null;
  endedAt?: number;
}

type RpcFn = (method: string, params: Record<string, unknown>) => Promise<unknown>;
type SubscribeFn = (handler: (event: GatewayEvent) => void) => () => void;

interface Gateway {
  rpc: RpcFn;
  subscribe: SubscribeFn;
}

export interface InlineReplies {
  /** The latest reply for a session, until it is dismissed or replaced by the next send. */
  get: (sessionKey: string) => InlineReply | undefined;
  /** The sessions that have a reply. */
  keys: () => string[];
  /** A reply is in flight for the session; a second send is refused. */
  isBusy: (sessionKey: string) => boolean;
  /**
   * Sends `text` into the session. Resolves true once the gateway has taken it, false when nothing
   * was sent (empty or busy) or the gateway turned it down (the reply then shows the error).
   */
  send: (sessionKey: string, text: string, origin: ReplyOrigin) => Promise<boolean>;
  /** Forgets the session's reply. A run still in flight goes on in the session. */
  dismiss: (sessionKey: string) => void;
  /**
   * The connection to the gateway is back. Frames sent while it was down are not sent again, so
   * each reply in flight is read from history, and ends as done when it finished meanwhile.
   */
  recover: () => void;
  /** For useSyncExternalStore. */
  subscribe: (listener: () => void) => () => void;
  /** Points the store at the current gateway functions. */
  setGateway: (gateway: Gateway) => void;
  /**
   * What has to go out before a message to a chat: an answer or an OK for it that still waits for Undo. Null
   * when nothing does. Otherwise it ends with why it did not get through, and then the message is not sent.
   */
  setBefore: (before: (sessionKey: string) => Promise<string | null> | null) => void;
  /** Sends that now, for a caller with more to do before its message. Ends with why it did not get through, or null. */
  settle: (sessionKey: string) => Promise<string | null>;
  /** Stops following every run (the brief unmounted). */
  close: () => void;
}

interface Run {
  /** The idempotency key of the send: the gateway records the prompt under it. */
  sendKey: string;
  runIds: Set<string>;
  /** Accumulated raw text, markers included, for the next delta. */
  raw: string;
  /** The run whose text `raw` holds; a joined run starts its own text. */
  rawRunId: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** The ack's status, once it has come. */
  ackStatus?: string;
  /** Our run finished empty before the ack said whether the send was steered. */
  emptyFinal: boolean;
  /** The send was steered into the session's active run; follow any run of the session. */
  followAny: boolean;
}

function cleanText(text: string): string {
  return extractChartMarkers(extractTTSMarkers(text).cleaned).cleaned.trim();
}

function errorOf(payload: ChatEventPayload): string {
  return payload.errorMessage?.trim() || payload.error?.trim() || payload.stopReason?.trim() || 'The run failed.';
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `attention-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The newest entries a history read looks at for the reply (the recovery read of the Chat view takes as many). */
const HISTORY_ROWS = 120;

/** The gateway records a chat.send prompt under its idempotency key, followed by `:user` from 2026.9. */
function recordsSend(row: ChatMsg, sendKey: string): boolean {
  return row.role === 'user' && (row.idempotencyKey === `${sendKey}:user` || row.idempotencyKey === sendKey);
}

/**
 * The reply to a send in the entries of a history read, or null while they hold none: the reply that
 * ended the send's own run, which the gateway marks with the run's id (see terminalRunId). Narration
 * between tool calls is not marked, so a run still going has no reply yet, and a heartbeat or a cron
 * result written after the reply is not taken for it. A send that queued behind a run is recorded
 * before that run's reply, so the first reply after the prompt is not always the one.
 *
 * When no reply carries an id the send knows (the gateway may name a run differently), the reply is
 * the only one that ended a run between the prompt and the next prompt, with no run going. A send
 * steered into a run that was going gets that run's reply, the first after the prompt.
 *
 * The gateway does not mark every ending. For some agents the reply is only the last words read, on
 * which the model stopped (terminalInferred), and so are words before a tool call the read just missed.
 * They count only when the gateway says no run is going, and then the reply is not `certain`.
 */
function replyTo(raw: ChatMessage[], run: Run, sessionKey: string, active: boolean | null): { text: string; certain: boolean } | null {
  const rows = processChatMessages(raw, { sessionKey });
  const endsRun = (row: ChatMsg) => row.role === 'assistant'
    && Boolean(row.terminalRunId)
    && row.terminalPart === undefined
    && (!row.terminalInferred || active === false);
  const replyOf = (row: ChatMsg | undefined) => {
    const text = row?.rawText.trim();
    return row && text ? { text, certain: !row.terminalInferred } : null;
  };
  const own = rows.filter((row) => endsRun(row) && run.runIds.has(row.terminalRunId as string));
  if (own.length > 0) return replyOf(own[own.length - 1]);

  const asked = rows.findIndex((row) => recordsSend(row, run.sendKey));
  if (asked < 0) return null;
  // The copy of the prompt a Claude CLI import adds is part of the same prompt
  const next = rows.findIndex((row, i) => i > asked && row.role === 'user' && !row.importedPromptCopy);
  const endings = rows.slice(asked + 1, next < 0 ? undefined : next).filter(endsRun);
  return replyOf(run.followAny || (active !== true && endings.length === 1) ? endings[0] : undefined);
}

/** The store itself, without React. */
export function createInlineReplies(initialGateway: Gateway): InlineReplies {
  let gateway = initialGateway;
  let before: (sessionKey: string) => Promise<string | null> | null = () => null;
  const replies = new Map<string, InlineReply>();
  const runs = new Map<string, Run>();
  const listeners = new Set<() => void>();
  let unsubscribeGateway: (() => void) | null = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const update = (sessionKey: string, patch: Partial<InlineReply>) => {
    const current = replies.get(sessionKey);
    if (!current) return;
    replies.set(sessionKey, { ...current, ...patch });
    notify();
  };

  const stopIfIdle = () => {
    if (runs.size > 0 || !unsubscribeGateway) return;
    unsubscribeGateway();
    unsubscribeGateway = null;
  };

  const settle = (sessionKey: string, patch: Partial<InlineReply>) => {
    const run = runs.get(sessionKey);
    if (run?.timer) clearTimeout(run.timer);
    runs.delete(sessionKey);
    stopIfIdle();
    update(sessionKey, { ...patch, endedAt: Date.now() });
  };

  const arm = (sessionKey: string, run: Run) => {
    if (run.timer) clearTimeout(run.timer);
    run.timer = setTimeout(() => { void check(sessionKey, run, true); }, REPLY_TIMEOUT_MS);
  };

  /**
   * Reads the session's history for the run's reply. With `expired` (the clock ran out) a read that
   * holds none ends the run as an error, unless the gateway has a run going on the session: then the
   * agent is at work without a word, and the clock runs again. A read after a reconnect only ever
   * ends it as done, since the run may well be going on. A read that cannot be made (the connection
   * is down, or on its way back) says nothing: the clock runs again, and the reconnect reads once more.
   */
  const check = async (sessionKey: string, run: Run, expired: boolean) => {
    const clock = run.timer;
    // A frame, a reconnect or the end of the run while the read was out is newer than the read
    const current = () => runs.get(sessionKey) === run && run.timer === clock;
    const look = async () => {
      const read = await readChatHistory({ rpc: gateway.rpc, sessionKey, limit: HISTORY_ROWS });
      return { active: read.run.active, reply: replyTo(read.raw, run, sessionKey, read.run.active) };
    };
    let reply: ReturnType<typeof replyTo>;
    let active: boolean | null;
    try {
      ({ reply, active } = await look());
      // The gateway reads the transcript before it samples the run state, so a run that finished in between
      // is reported over while its last words are not in the read. A second read sees all it wrote.
      if (reply && !reply.certain && current()) ({ reply, active } = await look());
    } catch {
      if (expired && current()) arm(sessionKey, run);
      return;
    }
    if (!current()) return;
    if (reply) settle(sessionKey, { status: 'done', text: reply.text });
    else if (expired && active === true) arm(sessionKey, run);
    else if (expired) settle(sessionKey, { status: 'error', error: TIMEOUT_MESSAGE });
  };

  const recover = () => {
    for (const [sessionKey, run] of runs) {
      // The silence was the connection's, not the agent's: the run has a whole clock again
      arm(sessionKey, run);
      void check(sessionKey, run, false);
    }
  };

  const onEvent = (event: GatewayEvent) => {
    const classified = classifyStreamEvent(event);
    if (!classified?.sessionKey || !classified.runId) return;
    const { sessionKey, runId } = classified;
    const run = runs.get(sessionKey);
    if (!run) return;
    const own = run.runIds.has(runId);
    if (!own && !run.followAny) return;

    // Any frame of the run (a tool call, a lifecycle phase) shows it is alive.
    arm(sessionKey, run);
    const payload = classified.chatPayload;
    if (!payload) return;

    switch (classified.type) {
      case 'chat_delta': {
        const delta = extractStreamDelta(payload, run.rawRunId === runId ? run.raw : '');
        if (!delta) return;
        run.raw = delta.text;
        run.rawRunId = runId;
        update(sessionKey, { text: delta.cleaned.trim() });
        return;
      }
      case 'chat_final': {
        const final = extractFinalMessage(payload);
        const text = (final ? cleanText(final.text) : '') || replies.get(sessionKey)?.text || '';
        if (!text && own) {
          // Steered: the answer comes in the active run, not in ours.
          if (run.followAny) return;
          // Not known yet whether it was steered; the ack decides.
          if (run.ackStatus === undefined) {
            run.emptyFinal = true;
            return;
          }
        }
        settle(sessionKey, { status: 'done', text });
        return;
      }
      case 'chat_error':
        settle(sessionKey, { status: 'error', error: errorOf(payload) });
        return;
      case 'chat_aborted':
        settle(sessionKey, { status: 'error', error: STOPPED_MESSAGE });
        return;
      default:
        return;
    }
  };

  const send = async (sessionKey: string, text: string, origin: ReplyOrigin): Promise<boolean> => {
    const prompt = text.trim();
    if (!sessionKey || !prompt || runs.has(sessionKey)) return false;

    const idempotencyKey = newIdempotencyKey();
    const run: Run = {
      sendKey: idempotencyKey,
      runIds: new Set([idempotencyKey]),
      raw: '',
      rawRunId: null,
      timer: null,
      emptyFinal: false,
      followAny: false,
    };
    runs.set(sessionKey, run);
    replies.set(sessionKey, { sessionKey, origin, id: idempotencyKey, prompt, status: 'working', text: '', error: null });
    notify();
    if (!unsubscribeGateway) unsubscribeGateway = gateway.subscribe(onEvent);
    arm(sessionKey, run);

    const first = before(sessionKey);
    const why = first === null ? null : await first;
    if (runs.get(sessionKey) !== run) return false;
    if (why !== null) {
      settle(sessionKey, { status: 'error', error: `This was not sent, because what you decided before it did not go through. ${why}` });
      return false;
    }

    try {
      const ack = await sendChatMessage({ rpc: gateway.rpc, sessionKey, text: prompt, idempotencyKey });
      if (ack.runId) run.runIds.add(ack.runId);
      run.ackStatus = ack.status ?? 'unknown';
      if (ack.status === 'ok') run.followAny = true;
      else if (run.emptyFinal && runs.get(sessionKey) === run) settle(sessionKey, { status: 'done', text: '' });
    } catch (err) {
      if (runs.get(sessionKey) === run) {
        const message = err instanceof Error ? err.message : String(err);
        settle(sessionKey, { status: 'error', error: `Could not send: ${message}` });
      }
      return false;
    }
    return true;
  };

  const dismiss = (sessionKey: string) => {
    const run = runs.get(sessionKey);
    if (run?.timer) clearTimeout(run.timer);
    runs.delete(sessionKey);
    stopIfIdle();
    if (replies.delete(sessionKey)) notify();
  };

  const close = () => {
    for (const run of runs.values()) if (run.timer) clearTimeout(run.timer);
    runs.clear();
    stopIfIdle();
  };

  return {
    get: (sessionKey) => replies.get(sessionKey),
    keys: () => [...replies.keys()],
    isBusy: (sessionKey) => runs.has(sessionKey),
    send,
    dismiss,
    recover,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setGateway: (next) => { gateway = next; },
    setBefore: (next) => { before = next; },
    settle: async (sessionKey) => before(sessionKey),
    close,
  };
}

/** One store for the brief, on the app's gateway connection. */
export function useInlineReplies(): InlineReplies {
  const { rpc, subscribe, connectionState } = useGateway();
  const [store] = useState(() => createInlineReplies({ rpc, subscribe }));
  useEffect(() => {
    store.setGateway({ rpc, subscribe });
  }, [store, rpc, subscribe]);
  // Replies that finished while the connection was down left no frames to see.
  useEffect(() => {
    if (connectionState === 'connected') store.recover();
  }, [store, connectionState]);
  useEffect(() => () => store.close(), [store]);
  return store;
}

const noSubscribe = () => () => {};

/** The reply for one session from one origin, re-rendering only the surface that shows it. */
export function useInlineReply(
  store: InlineReplies | undefined,
  sessionKey: string | undefined,
  origin: ReplyOrigin,
): InlineReply | undefined {
  const reply = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    () => (store && sessionKey ? store.get(sessionKey) : undefined),
  );
  return reply?.origin === origin ? reply : undefined;
}

/** A reply to the session is in flight, from any origin. */
export function useReplyBusy(store: InlineReplies | undefined, sessionKey: string | undefined): boolean {
  return useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    () => Boolean(store && sessionKey && store.isBusy(sessionKey)),
  );
}
