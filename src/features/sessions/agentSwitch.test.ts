/** Tests for Cmd+Up/Down agent switching: which agent opens, and where the key applies. */
import { describe, it, expect } from 'vitest';
import { agentSwitchKeyApplies, getAdjacentAgentSessionKey } from './agentSwitch';
import type { Session } from '@/types';

function session(key: string, extra: Partial<Session> = {}): Session {
  return { sessionKey: key, ...extra };
}

// The Agents panel shows: main, its subagent and cron, then Ava, then Zed.
const sessions = [
  session('agent:zed:main', { displayName: 'Zed' }),
  session('agent:main:cron:daily'),
  session('agent:ava:main', { displayName: 'Ava' }),
  session('agent:main:main'),
  session('agent:main:subagent:abc'),
];

describe('getAdjacentAgentSessionKey', () => {
  it('moves through the agents in the panel order, main first', () => {
    expect(getAdjacentAgentSessionKey(sessions, 'agent:main:main', 1)).toBe('agent:ava:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:ava:main', 1)).toBe('agent:zed:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:zed:main', -1)).toBe('agent:ava:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:ava:main', -1)).toBe('agent:main:main');
  });

  it('wraps at either end', () => {
    expect(getAdjacentAgentSessionKey(sessions, 'agent:zed:main', 1)).toBe('agent:main:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:main:main', -1)).toBe('agent:zed:main');
  });

  it('follows pins: a pinned agent leads, above main', () => {
    const pinned = new Set(['agent:zed:main']);
    expect(getAdjacentAgentSessionKey(sessions, 'agent:zed:main', 1, pinned)).toBe('agent:main:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:main:main', -1, pinned)).toBe('agent:zed:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:ava:main', 1, pinned)).toBe('agent:zed:main');
  });

  it('from a room under an agent, Up opens that agent and Down the next one', () => {
    expect(getAdjacentAgentSessionKey(sessions, 'agent:main:subagent:abc', -1)).toBe('agent:main:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:main:cron:daily', 1)).toBe('agent:ava:main');
  });

  it('opens the first or last agent when the open session is not in the panel', () => {
    expect(getAdjacentAgentSessionKey(sessions, 'agent:gone:main', 1)).toBe('agent:main:main');
    expect(getAdjacentAgentSessionKey(sessions, 'agent:gone:main', -1)).toBe('agent:zed:main');
  });

  it('has nothing to open with one agent and its main chat open', () => {
    const one = [session('agent:main:main'), session('agent:main:subagent:abc')];
    expect(getAdjacentAgentSessionKey(one, 'agent:main:main', 1)).toBeNull();
    expect(getAdjacentAgentSessionKey(one, 'agent:main:main', -1)).toBeNull();
    expect(getAdjacentAgentSessionKey(one, 'agent:main:subagent:abc', -1)).toBe('agent:main:main');
    expect(getAdjacentAgentSessionKey([], 'agent:main:main', 1)).toBeNull();
  });

  it('navigates up and down from a cron-run even though cron rows start collapsed', () => {
    const withCronRun: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:main:cron:nightly', label: 'Nightly' },
      { sessionKey: 'agent:main:cron:nightly:run:r1', label: 'Run 1' },
      { sessionKey: 'agent:ava:main', label: 'Ava' },
      { sessionKey: 'agent:zed:main', label: 'Zed' },
    ];
    expect(getAdjacentAgentSessionKey(withCronRun, 'agent:main:cron:nightly:run:r1', -1)).toBe('agent:main:main');
    expect(getAdjacentAgentSessionKey(withCronRun, 'agent:main:cron:nightly:run:r1', 1)).toBe('agent:ava:main');
  });
});

describe('agentSwitchKeyApplies', () => {
  function keyOn(target: EventTarget, isComposing = false, key: 'ArrowUp' | 'ArrowDown' = 'ArrowDown'): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key, metaKey: true, isComposing });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  }

  it('applies in the chat composer and outside text fields', () => {
    const composer = document.createElement('textarea');
    composer.setAttribute('data-chat-composer', '');
    expect(agentSwitchKeyApplies(keyOn(composer))).toBe(true);
    expect(agentSwitchKeyApplies(keyOn(document.body))).toBe(true);
    expect(agentSwitchKeyApplies(keyOn(document.createElement('button')))).toBe(true);
  });

  it('in a composer with a draft, moves the caret until it is at that edge, then switches', () => {
    const composer = document.createElement('textarea');
    composer.setAttribute('data-chat-composer', '');
    composer.value = 'first line\nsecond line';
    const up = () => agentSwitchKeyApplies(keyOn(composer, false, 'ArrowUp'));
    const down = () => agentSwitchKeyApplies(keyOn(composer, false, 'ArrowDown'));

    // Caret in the middle: both keys move it to the start or the end of the draft
    composer.setSelectionRange(14, 14);
    expect(up()).toBe(false);
    expect(down()).toBe(false);

    // At the very start, Up has nowhere to go and switches; Down still moves the caret
    composer.setSelectionRange(0, 0);
    expect(up()).toBe(true);
    expect(down()).toBe(false);

    // At the very end, the other way round
    composer.setSelectionRange(composer.value.length, composer.value.length);
    expect(up()).toBe(false);
    expect(down()).toBe(true);

    // A selection is collapsed by the key, not switched away from
    composer.setSelectionRange(0, composer.value.length);
    expect(up()).toBe(false);
    expect(down()).toBe(false);
  });

  it('leaves other fields, editors, dialogs and IME composition alone', () => {
    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    // jsdom does not derive isContentEditable from the attribute.
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const button = document.createElement('button');
    dialog.appendChild(button);
    const nativeDialog = document.createElement('dialog');
    const closeButton = document.createElement('button');
    nativeDialog.appendChild(closeButton);
    const composer = document.createElement('textarea');
    composer.setAttribute('data-chat-composer', '');

    expect(agentSwitchKeyApplies(keyOn(closeButton))).toBe(false);
    expect(agentSwitchKeyApplies(keyOn(document.createElement('textarea')))).toBe(false);
    expect(agentSwitchKeyApplies(keyOn(document.createElement('input')))).toBe(false);
    expect(agentSwitchKeyApplies(keyOn(editable))).toBe(false);
    expect(agentSwitchKeyApplies(keyOn(button))).toBe(false);
    expect(agentSwitchKeyApplies(keyOn(composer, true))).toBe(false);
  });
});
