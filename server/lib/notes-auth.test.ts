/** Tests for /api/notes caller resolution: the notes bearer token vs the session cookie. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { NOTES_TOKEN, CALLS_TOKEN } = vi.hoisted(() => ({
  NOTES_TOKEN: 'notes-token-for-tests-0123456789',
  CALLS_TOKEN: 'calls-token-for-tests-0123456789',
}));

vi.mock('./config.js', () => ({
  config: {
    auth: false,
    sessionSecret: 'test-secret-123',
    notes: { token: NOTES_TOKEN },
    calls: { token: CALLS_TOKEN },
  },
  SESSION_COOKIE_NAME: 'nerve_session_3080',
}));

vi.mock('./session.js', () => ({
  verifySession: vi.fn(),
}));

import { config } from './config.js';
import { verifySession } from './session.js';
import { isNotesApiPath, resolveNotesCaller, verifyNotesToken } from './notes-auth.js';

const mockedConfig = config as unknown as {
  auth: boolean;
  sessionSecret: string;
  notes: { token: string };
};
const mockedVerifySession = verifySession as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockedConfig.auth = false;
  mockedConfig.notes.token = NOTES_TOKEN;
  mockedVerifySession.mockReset();
  mockedVerifySession.mockImplementation((token: string) =>
    token === 'valid-session' ? { exp: Date.now() + 60_000, iat: Date.now() } : null);
});

async function caller(headers: Record<string, string> = {}) {
  const app = new Hono();
  app.get('/api/notes/probe', (c) => c.json({ caller: resolveNotesCaller(c) }));
  const res = await app.request('/api/notes/probe', { headers });
  return ((await res.json()) as { caller: unknown }).caller;
}

describe('isNotesApiPath', () => {
  it('matches only the notes API', () => {
    expect(isNotesApiPath('/api/notes')).toBe(true);
    expect(isNotesApiPath('/api/notes/')).toBe(true);
    expect(isNotesApiPath('/api/notes/search')).toBe(true);
    expect(isNotesApiPath('/api/notes/0b9f6c1e-6f0e-4a55-9d0a-3f2f0f6b7c11')).toBe(true);
    expect(isNotesApiPath('/api/notesx')).toBe(false);
    expect(isNotesApiPath('/api/scratchpad/notes')).toBe(false);
    expect(isNotesApiPath('/api/calls')).toBe(false);
    expect(isNotesApiPath('/api/calls/notes')).toBe(false);
  });
});

describe('verifyNotesToken', () => {
  it('accepts only the configured token', () => {
    expect(verifyNotesToken(NOTES_TOKEN)).toBe(true);
    expect(verifyNotesToken('nope')).toBe(false);
    expect(verifyNotesToken(CALLS_TOKEN)).toBe(false);
    expect(verifyNotesToken('')).toBe(false);
    expect(verifyNotesToken(null)).toBe(false);
  });

  it('refuses every bearer when the token is unset', () => {
    mockedConfig.notes.token = '';
    expect(verifyNotesToken('')).toBe(false);
    expect(verifyNotesToken('anything')).toBe(false);
  });
});

describe('resolveNotesCaller', () => {
  it('treats a local caller without a bearer as the operator when auth is off', async () => {
    expect(await caller()).toBe('operator');
    expect(await caller({ Cookie: 'nerve_session_3080=whatever' })).toBe('operator');
  });

  it('accepts the notes token as an agent, with or without a cookie', async () => {
    expect(await caller({ Authorization: `Bearer ${NOTES_TOKEN}` })).toBe('agent');
    expect(
      await caller({ Authorization: `Bearer ${NOTES_TOKEN}`, Cookie: 'nerve_session_3080=valid-session' }),
    ).toBe('agent');
  });

  it('judges any bearer on the token alone, even when auth is off', async () => {
    expect(await caller({ Authorization: 'Bearer wrong' })).toBe('invalid');
    expect(await caller({ Authorization: `Bearer ${CALLS_TOKEN}` })).toBe('invalid');
    expect(await caller({ Authorization: 'Bearer', Cookie: 'nerve_session_3080=valid-session' })).toBe('operator');
  });

  it('requires a valid session cookie when auth is on and no bearer is sent', async () => {
    mockedConfig.auth = true;
    expect(await caller()).toBeNull();
    expect(await caller({ Cookie: 'nerve_session_3080=forged' })).toBeNull();
    expect(await caller({ Cookie: 'nerve_session_3080=valid-session' })).toBe('operator');
    expect(mockedVerifySession).toHaveBeenCalledWith('valid-session', 'test-secret-123');
  });

  it('accepts a notes bearer without a cookie when auth is on', async () => {
    mockedConfig.auth = true;
    expect(await caller({ Authorization: `Bearer ${NOTES_TOKEN}` })).toBe('agent');
  });

  it('never falls back to the cookie when a wrong bearer is sent', async () => {
    mockedConfig.auth = true;
    expect(
      await caller({ Authorization: 'Bearer wrong', Cookie: 'nerve_session_3080=valid-session' }),
    ).toBe('invalid');
    expect(
      await caller({ Authorization: `Bearer ${CALLS_TOKEN}`, Cookie: 'nerve_session_3080=valid-session' }),
    ).toBe('invalid');
  });

  it('refuses token callers when NERVE_NOTES_TOKEN is unset', async () => {
    mockedConfig.auth = true;
    mockedConfig.notes.token = '';
    expect(await caller({ Authorization: `Bearer ${NOTES_TOKEN}` })).toBe('invalid');
    expect(await caller({ Cookie: 'nerve_session_3080=valid-session' })).toBe('operator');
  });
});
