/** Tests for the APNs VoIP sender. */
import { describe, expect, it } from 'vitest';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import {
  ApnsSender,
  classifyApnsError,
  createApnsJwt,
  type ApnsHttpRequest,
  type ApnsHttpResponse,
  type ApnsTransport,
} from './apns.js';

const NOW = 1_795_900_000_000;
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const settings = {
  keyId: 'ABC123DEFG',
  teamId: 'TEAM123456',
  privateKey: privateKeyPem,
  topic: 'io.github.daggerhashimoto.nerve.voip',
  environment: 'production' as const,
};

function fakeTransport(response: ApnsHttpResponse | ((request: ApnsHttpRequest) => ApnsHttpResponse | Promise<ApnsHttpResponse>)): ApnsTransport & { sent: ApnsHttpRequest[] } {
  const sent: ApnsHttpRequest[] = [];
  return {
    sent,
    async send(request) {
      sent.push(request);
      return typeof response === 'function' ? response(request) : response;
    },
  };
}

describe('createApnsJwt', () => {
  it('signs the team id with ES256 and the key id', () => {
    const jwt = createApnsJwt(settings, Math.floor(NOW / 1000));
    const [header, claims, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: 'TEAM123456',
      iat: Math.floor(NOW / 1000),
    });
    const valid = verify(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey(publicKey.export({ type: 'spki', format: 'pem' })), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    );
    expect(valid).toBe(true);
  });
});

describe('classifyApnsError', () => {
  it('classifies dead tokens, expired auth and retryable failures', () => {
    expect(classifyApnsError(410, '{"reason":"Unregistered"}')).toMatchObject({ tokenInvalid: true, retryable: false });
    expect(classifyApnsError(400, '{"reason":"BadDeviceToken"}')).toMatchObject({ tokenInvalid: true });
    expect(classifyApnsError(400, '{"reason":"DeviceTokenNotForTopic"}')).toMatchObject({ tokenInvalid: true });
    expect(classifyApnsError(403, '{"reason":"ExpiredProviderToken"}')).toMatchObject({ authExpired: true });
    expect(classifyApnsError(429, '{}')).toMatchObject({ retryable: true });
    expect(classifyApnsError(503, '{}')).toMatchObject({ retryable: true });
    expect(classifyApnsError(400, '{"reason":"PayloadTooLarge"}')).toMatchObject({ tokenInvalid: false, retryable: false });
  });
});

describe('ApnsSender', () => {
  const data = { nerve: '1', d: 'dev_test', n: 'nonce', c: 'ciphertext' };

  it('sends a VoIP push with the sealed data and a token-authenticated request', async () => {
    const transport = fakeTransport({ status: 200, body: '' });
    const sender = new ApnsSender({ settings, now: () => NOW, transportFactory: () => transport, retryDelayMs: 0 });

    const result = await sender.send('a'.repeat(64), data, {
      ttlSeconds: 45,
      collapseKey: 'call_abcdefgh1234',
      priority: 'high',
      environment: 'production',
    });

    expect(result).toEqual({ ok: true });
    expect(transport.sent).toHaveLength(1);
    const request = transport.sent[0];
    expect(request.origin).toBe('https://api.push.apple.com');
    expect(request.token).toBe('a'.repeat(64));
    expect(request.headers).toMatchObject({
      'apns-topic': 'io.github.daggerhashimoto.nerve.voip',
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(NOW / 1000) + 45),
      'apns-collapse-id': 'call_abcdefgh1234',
    });
    expect(request.headers.authorization).toMatch(/^bearer eyJ/);
    expect(JSON.parse(request.body)).toEqual({ aps: { 'content-available': 1 }, ...data });
    expect(JSON.stringify(request.body)).not.toContain('deploy');
  });

  it('uses the sandbox host for a development build', async () => {
    const transport = fakeTransport({ status: 200, body: '' });
    const sender = new ApnsSender({ settings, now: () => NOW, transportFactory: () => transport, retryDelayMs: 0 });
    await sender.send('b'.repeat(64), data, { ttlSeconds: 20, environment: 'sandbox' });
    expect(transport.sent[0].origin).toBe('https://api.sandbox.push.apple.com');
  });

  it('reports a dead token without retrying', async () => {
    const transport = fakeTransport({ status: 410, body: '{"reason":"Unregistered"}' });
    const sender = new ApnsSender({ settings, now: () => NOW, transportFactory: () => transport, retryDelayMs: 0 });

    const result = await sender.send('c'.repeat(64), data, { ttlSeconds: 45 });
    expect(result).toMatchObject({ ok: false, tokenInvalid: true, status: 410 });
    expect(transport.sent).toHaveLength(1);
  });

  it('refreshes an expired provider token once', async () => {
    let calls = 0;
    const transport = fakeTransport(() => {
      calls += 1;
      return calls === 1
        ? { status: 403, body: '{"reason":"ExpiredProviderToken"}' }
        : { status: 200, body: '' };
    });
    const sender = new ApnsSender({ settings, now: () => NOW, transportFactory: () => transport, retryDelayMs: 0 });

    expect(await sender.send('d'.repeat(64), data, { ttlSeconds: 45 })).toEqual({ ok: true });
    expect(transport.sent).toHaveLength(2);
    expect(transport.sent[1].headers.authorization).not.toBe(transport.sent[0].headers.authorization);
  });

  it('retries a 503 once', async () => {
    let calls = 0;
    const transport = fakeTransport(() => {
      calls += 1;
      return calls === 1
        ? { status: 503, body: '{"reason":"ServiceUnavailable"}' }
        : { status: 200, body: '' };
    });
    const sender = new ApnsSender({ settings, now: () => NOW, transportFactory: () => transport, retryDelayMs: 0 });

    expect(await sender.send('e'.repeat(64), data, { ttlSeconds: 45 })).toEqual({ ok: true });
    expect(transport.sent).toHaveLength(2);
  });

  it('retries one network failure with a fresh transport', async () => {
    const transports: Array<ApnsTransport & { sent: ApnsHttpRequest[] }> = [];
    const sender = new ApnsSender({
      settings,
      now: () => NOW,
      retryDelayMs: 0,
      transportFactory: () => {
        const transport = fakeTransport(() => {
          if (transports.length === 1) throw new Error('socket closed');
          return { status: 200, body: '' };
        });
        transports.push(transport);
        return transport;
      },
    });

    expect(await sender.send('f'.repeat(64), data, { ttlSeconds: 45 })).toEqual({ ok: true });
    expect(transports).toHaveLength(2);
    expect(transports[1].sent).toHaveLength(1);
  });
});
