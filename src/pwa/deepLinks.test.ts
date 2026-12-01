import { describe, expect, it, afterEach } from 'vitest';
import { parseAppDeepLink, takeAppDeepLink } from './deepLinks';

const originalUrl = window.location.href;

afterEach(() => {
  window.history.replaceState(null, '', originalUrl);
});

describe('app deep links', () => {
  it('reads view, session, task and proposal targets from the query', () => {
    expect(parseAppDeepLink('?view=attention')).toEqual({
      view: 'attention',
      sessionKey: null,
      taskId: null,
      proposalId: null,
    });
    expect(parseAppDeepLink('?session=agent%3Amain%3Amain')).toMatchObject({
      sessionKey: 'agent:main:main',
    });
    expect(parseAppDeepLink('?task=kb-123')).toMatchObject({ taskId: 'kb-123' });
    expect(parseAppDeepLink('?proposal=p-9')).toMatchObject({ proposalId: 'p-9' });
    expect(parseAppDeepLink('?view=tasks')).toMatchObject({ view: 'kanban' });
    expect(parseAppDeepLink('?view=board')).toMatchObject({ view: 'kanban' });
  });

  it('ignores an unknown view and an empty link', () => {
    expect(parseAppDeepLink('?view=nowhere')).toBeNull();
    expect(parseAppDeepLink('?call=call_123&action=answer')).toBeNull();
    expect(parseAppDeepLink('')).toBeNull();
  });

  it('reads extensionless path routes the server already serves the shell for', () => {
    expect(parseAppDeepLink('', '/attention')).toMatchObject({ view: 'attention' });
    expect(parseAppDeepLink('', '/tasks')).toMatchObject({ view: 'kanban' });
    expect(parseAppDeepLink('', '/kanban')).toMatchObject({ view: 'kanban' });
    expect(parseAppDeepLink('', '/session/agent%3Amain%3Amain')).toMatchObject({
      sessionKey: 'agent:main:main',
    });
    expect(parseAppDeepLink('', '/task/kb-123')).toMatchObject({ taskId: 'kb-123' });
    expect(parseAppDeepLink('', '/')).toBeNull();
  });

  it('removes only its own query keys and keeps the call link and hash', () => {
    window.history.replaceState(null, '', '/?session=agent%3Amain%3Amain&call=call_123&action=answer#bottom');

    expect(takeAppDeepLink(window)).toMatchObject({ sessionKey: 'agent:main:main' });
    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('?call=call_123&action=answer');
    expect(window.location.hash).toBe('#bottom');
    // Reading it again cannot replay the navigation.
    expect(takeAppDeepLink(window)).toBeNull();
  });

  it('rewrites a known path route to the root, preserving the hash', () => {
    window.history.replaceState(null, '', '/tasks#today');

    expect(takeAppDeepLink(window)).toMatchObject({ view: 'kanban' });
    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#today');
  });

  it('leaves an unrelated path alone', () => {
    window.history.replaceState(null, '', '/workspace?view=chat');

    expect(takeAppDeepLink(window)).toMatchObject({ view: 'chat' });
    expect(window.location.pathname).toBe('/workspace');
    expect(window.location.search).toBe('');
  });
});
