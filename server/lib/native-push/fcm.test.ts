/** Tests for the FCM HTTP v1 sender, against a mocked fetch. */
import { describe, expect, it, vi } from 'vitest';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { classifyFcmError, createServiceAccountAssertion, FCM_SCOPE, FcmSender } from './fcm.js';
import type { FcmServiceAccount } from './settings.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const serviceAccount: FcmServiceAccount = {
  projectId: 'nerve-calls',
  clientEmail: 'nerve@nerve-calls.iam.gserviceaccount.com',
  privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  tokenUri: 'https://oauth2.googleapis.com/token',
};

const SEND_URL = 'https://fcm.googleapis.com/v1/projects/nerve-calls/messages:send';

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function fcmError(status: number, errorCode: string, message = 'error'): Response {
  return json(status, {
    error: {
      code: status,
      message,
      status: 'X',
      details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }],
    },
  });
}

/** A fetch mock: token requests get `token-<n>`, sends get the queued responses. */
function mockFetch(sendResponses: Array<Response | Error>) {
  let tokens = 0;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === serviceAccount.tokenUri) {
      tokens += 1;
      return json(200, { access_token: `token-${tokens}`, expires_in: 3600 });
    }
    const next = sendResponses.shift();
    if (!next) throw new Error('unexpected send');
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetchImpl, calls, tokenCount: () => tokens };
}

describe('createServiceAccountAssertion', () => {
  it('signs an RS256 JWT for the FCM scope', () => {
    const jwt = createServiceAccountAssertion(serviceAccount, 1_800_000_000);
    const [header, claims, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: serviceAccount.clientEmail,
      scope: FCM_SCOPE,
      aud: serviceAccount.tokenUri,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });
});

describe('classifyFcmError', () => {
  it('marks dead tokens', () => {
    expect(classifyFcmError(404, { error: { details: [{ errorCode: 'UNREGISTERED' }] } }).tokenInvalid).toBe(true);
    expect(classifyFcmError(403, { error: { details: [{ errorCode: 'SENDER_ID_MISMATCH' }] } }).tokenInvalid).toBe(true);
    expect(classifyFcmError(400, { error: { message: 'The registration token is not a valid FCM registration token', details: [{ errorCode: 'INVALID_ARGUMENT' }] } }).tokenInvalid).toBe(true);
  });

  it('does not drop a token for a payload error', () => {
    const result = classifyFcmError(400, { error: { message: 'Invalid value at message.android.ttl', details: [{ errorCode: 'INVALID_ARGUMENT' }] } });
    expect(result).toMatchObject({ tokenInvalid: false, retryable: false, code: 'INVALID_ARGUMENT' });
  });

  it('retries throttling and server errors, refreshes on 401', () => {
    expect(classifyFcmError(429, null).retryable).toBe(true);
    expect(classifyFcmError(503, null)).toMatchObject({ retryable: true, code: 'HTTP_503' });
    expect(classifyFcmError(401, null).authExpired).toBe(true);
  });
});

describe('FcmSender', () => {
  it('sends a high-priority data message with TTL and collapse key', async () => {
    const { fetchImpl, calls } = mockFetch([json(200, { name: 'projects/nerve-calls/messages/1' })]);
    const sender = new FcmSender({ serviceAccount, fetchImpl, retryDelayMs: 0 });
    const result = await sender.send('device-token', { nerve: '1', c: 'x' }, { ttlSeconds: 45, collapseKey: 'call_abc' });

    expect(result).toEqual({ ok: true, messageId: 'projects/nerve-calls/messages/1' });
    const tokenCall = calls[0];
    expect(tokenCall.url).toBe(serviceAccount.tokenUri);
    expect(String(tokenCall.init?.body)).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer');

    const send = calls[1];
    expect(send.url).toBe(SEND_URL);
    expect((send.init?.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
    expect(JSON.parse(String(send.init?.body))).toEqual({
      message: {
        token: 'device-token',
        data: { nerve: '1', c: 'x' },
        android: { priority: 'HIGH', ttl: '45s', collapse_key: 'call_abc' },
      },
    });
  });

  it('caches the access token until shortly before expiry', async () => {
    let now = 1_000_000;
    const { fetchImpl, tokenCount } = mockFetch([json(200, {}), json(200, {}), json(200, {})]);
    const sender = new FcmSender({ serviceAccount, fetchImpl, now: () => now, retryDelayMs: 0 });
    await sender.send('t', {}, { ttlSeconds: 10 });
    now += 30 * 60 * 1000;
    await sender.send('t', {}, { ttlSeconds: 10 });
    expect(tokenCount()).toBe(1);
    now += 30 * 60 * 1000;
    await sender.send('t', {}, { ttlSeconds: 10 });
    expect(tokenCount()).toBe(2);
  });

  it('refreshes the access token once on 401', async () => {
    const { fetchImpl, tokenCount } = mockFetch([json(401, { error: { status: 'UNAUTHENTICATED' } }), json(200, {})]);
    const sender = new FcmSender({ serviceAccount, fetchImpl, retryDelayMs: 0 });
    expect(await sender.send('t', {}, { ttlSeconds: 10 })).toEqual({ ok: true });
    expect(tokenCount()).toBe(2);
  });

  it('retries once on 503 or a network error, then gives up', async () => {
    const retried = mockFetch([fcmError(503, 'UNAVAILABLE'), json(200, {})]);
    expect((await new FcmSender({ serviceAccount, fetchImpl: retried.fetchImpl, retryDelayMs: 0 }).send('t', {}, { ttlSeconds: 10 })).ok).toBe(true);

    const network = mockFetch([new Error('socket hang up'), new Error('socket hang up')]);
    const result = await new FcmSender({ serviceAccount, fetchImpl: network.fetchImpl, retryDelayMs: 0 }).send('t', {}, { ttlSeconds: 10 });
    expect(result).toEqual({ ok: false, tokenInvalid: false, error: 'FCM request failed: socket hang up' });

    const twice = mockFetch([fcmError(503, 'UNAVAILABLE'), fcmError(503, 'UNAVAILABLE')]);
    const failed = await new FcmSender({ serviceAccount, fetchImpl: twice.fetchImpl, retryDelayMs: 0 }).send('t', {}, { ttlSeconds: 10 });
    expect(failed).toMatchObject({ ok: false, tokenInvalid: false, status: 503, error: 'FCM 503 UNAVAILABLE' });
  });

  it('reports a dead token without retrying', async () => {
    const { fetchImpl } = mockFetch([fcmError(404, 'UNREGISTERED')]);
    const result = await new FcmSender({ serviceAccount, fetchImpl, retryDelayMs: 0 }).send('t', {}, { ttlSeconds: 10 });
    expect(result).toEqual({ ok: false, tokenInvalid: true, error: 'FCM 404 UNREGISTERED', status: 404 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reports an OAuth failure without leaking the assertion', async () => {
    const fetchImpl = vi.fn(async () => json(400, { error: 'invalid_grant' }));
    const result = await new FcmSender({ serviceAccount, fetchImpl, retryDelayMs: 0 }).send('t', {}, { ttlSeconds: 10 });
    expect(result).toEqual({
      ok: false,
      tokenInvalid: false,
      error: 'FCM request failed: Google OAuth token request failed (400: invalid_grant)',
    });
  });
});
