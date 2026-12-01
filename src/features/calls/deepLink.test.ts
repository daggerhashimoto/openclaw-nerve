/** Tests for call deep links and service-worker call actions. */
import { describe, expect, it, vi } from 'vitest';
import { PUSH_ACTION_MESSAGE_TYPE } from '../../push/contract';
import {
  CALL_ACTION_MESSAGE_TYPE,
  parseCallActionMessage,
  parseCallDeepLink,
  subscribeToCallActionMessages,
  takeCallDeepLink,
} from './deepLink';

const ID = 'call_AbCdEf123456';

describe('parseCallDeepLink', () => {
  it('reads answer and decline links', () => {
    expect(parseCallDeepLink(`?call=${ID}&action=answer`)).toEqual({ callId: ID, action: 'answer' });
    expect(parseCallDeepLink(`?action=decline&call=${ID}`)).toEqual({ callId: ID, action: 'decline' });
  });

  it('ignores anything else', () => {
    expect(parseCallDeepLink('')).toBeNull();
    expect(parseCallDeepLink(`?call=${ID}`)).toBeNull();
    expect(parseCallDeepLink(`?call=${ID}&action=hangup`)).toBeNull();
    expect(parseCallDeepLink('?call=../../etc&action=answer')).toBeNull();
  });
});

describe('takeCallDeepLink', () => {
  it('removes the link from the URL and keeps other parameters', () => {
    window.history.replaceState(null, '', `/?view=kanban&call=${ID}&action=answer#top`);
    expect(takeCallDeepLink()).toEqual({ callId: ID, action: 'answer' });
    expect(window.location.search).toBe('?view=kanban');
    expect(window.location.hash).toBe('#top');
    // A reload does not answer twice.
    expect(takeCallDeepLink()).toBeNull();
  });

  it('strips a malformed link without acting on it', () => {
    window.history.replaceState(null, '', '/?call=bogus&action=answer');
    expect(takeCallDeepLink()).toBeNull();
    expect(window.location.search).toBe('');
  });
});

describe('service worker call actions', () => {
  it('parses the posted message shape, including the push worker message', () => {
    expect(parseCallActionMessage({ type: CALL_ACTION_MESSAGE_TYPE, callId: ID, action: 'answer' }))
      .toEqual({ callId: ID, action: 'answer' });
    // The real worker posts `PushActionMessage`, with the call id and action at the top level.
    expect(parseCallActionMessage({
      type: PUSH_ACTION_MESSAGE_TYPE,
      kind: 'call',
      tag: `call:${ID}`,
      callId: ID,
      action: 'decline',
      url: `/?call=${ID}&action=decline`,
    })).toEqual({ callId: ID, action: 'decline' });
    // A body click carries `default`: open the app, never answer.
    expect(parseCallActionMessage({
      type: PUSH_ACTION_MESSAGE_TYPE,
      kind: 'call',
      tag: `call:${ID}`,
      callId: ID,
      action: 'default',
      url: `/?call=${ID}`,
    })).toBeNull();
    // Only a call push can answer, even if another kind reuses the action id.
    expect(parseCallActionMessage({
      type: PUSH_ACTION_MESSAGE_TYPE,
      kind: 'notice',
      tag: 'notice:1',
      callId: ID,
      action: 'answer',
      url: '/',
    })).toBeNull();
    expect(parseCallActionMessage({ type: 'other', callId: ID, action: 'answer' })).toBeNull();
    expect(parseCallActionMessage({ type: CALL_ACTION_MESSAGE_TYPE, callId: 'x', action: 'answer' })).toBeNull();
    expect(parseCallActionMessage('nope')).toBeNull();
  });

  it('subscribes to the service worker container', () => {
    const target = new EventTarget();
    const handler = vi.fn();
    const unsubscribe = subscribeToCallActionMessages(handler, target as unknown as ServiceWorkerContainer);

    target.dispatchEvent(new MessageEvent('message', { data: { type: CALL_ACTION_MESSAGE_TYPE, callId: ID, action: 'decline' } }));
    target.dispatchEvent(new MessageEvent('message', { data: { type: 'push-other' } }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ callId: ID, action: 'decline' });

    unsubscribe();
    target.dispatchEvent(new MessageEvent('message', { data: { type: CALL_ACTION_MESSAGE_TYPE, callId: ID, action: 'answer' } }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(subscribeToCallActionMessages(handler, undefined)).toBeTypeOf('function');
  });
});
