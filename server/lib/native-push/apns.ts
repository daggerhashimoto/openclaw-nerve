/**
 * Apple Push Notification service (APNs) sender for the iOS app.
 *
 * Token auth: an ES256 JWT signed with the Apple `.p8` key is sent as the
 * bearer credential. The token is cached for 50 minutes (Apple asks for a new
 * one every 20-60 minutes). VoIP pushes wake the app in the background so
 * PushKit can report an incoming call to CallKit.
 *
 * One retry: refresh the JWT on 403 ExpiredProviderToken, or pause briefly on
 * 429/5xx/network errors. Errors are classified so the caller can drop tokens
 * APNs no longer accepts (410, BadDeviceToken, Unregistered).
 * @module
 */

import { createPrivateKey, sign } from 'node:crypto';
import { connect, constants, type ClientHttp2Session, type IncomingHttpHeaders } from 'node:http2';
import type { ApnsEnvironment, ApnsSettings } from './settings.js';
import type { NativePushProvider, PushSendOptions, PushSendResult } from './fcm.js';

const PRODUCTION_ORIGIN = 'https://api.push.apple.com';
const SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
const REQUEST_TIMEOUT_MS = 10_000;
const JWT_LIFETIME_SECONDS = 50 * 60;
const JWT_REFRESH_MARGIN_MS = 60_000;
const MAX_RETRY_DELAY_MS = 2_000;

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/** Build the ES256 APNs provider token (JWT). */
export function createApnsJwt(
  settings: Pick<ApnsSettings, 'keyId' | 'teamId' | 'privateKey'>,
  nowSeconds: number,
): string {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: settings.keyId }));
  const claims = base64url(JSON.stringify({ iss: settings.teamId, iat: nowSeconds }));
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key: createPrivateKey(settings.privateKey),
    dsaEncoding: 'ieee-p1363',
  });
  return `${header}.${claims}.${signature.toString('base64url')}`;
}

export interface ApnsHttpRequest {
  origin: string;
  token: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsHttpResponse {
  status: number;
  body: string;
}

/** The HTTP/2 transport, injectable so tests never reach Apple. */
export interface ApnsTransport {
  send(request: ApnsHttpRequest): Promise<ApnsHttpResponse>;
}

/** A small HTTP/2 client that keeps one session per APNs host. */
export class Http2ApnsTransport implements ApnsTransport {
  private sessions = new Map<string, ClientHttp2Session>();

  private sessionFor(origin: string): ClientHttp2Session {
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = connect(origin);
    session.on('error', () => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin);
    });
    session.on('goaway', () => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin);
      session.close();
    });
    this.sessions.set(origin, session);
    return session;
  }

  send(request: ApnsHttpRequest): Promise<ApnsHttpResponse> {
    return new Promise((resolve, reject) => {
      let stream;
      try {
        stream = this.sessionFor(request.origin).request({
          ':method': 'POST',
          ':path': `/3/device/${encodeURIComponent(request.token)}`,
          ...request.headers,
        });
      } catch (err) {
        reject(err);
        return;
      }

      let status = 0;
      let body = '';
      stream.setEncoding('utf8');
      stream.on('response', (headers: IncomingHttpHeaders) => {
        status = Number(headers[':status'] ?? 0);
      });
      stream.on('data', (chunk: string) => { body += chunk; });
      stream.on('end', () => resolve({ status, body }));
      stream.on('error', (err: Error) => reject(err));
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => {
        stream.close(constants.NGHTTP2_CANCEL);
        reject(new Error('APNs request timed out'));
      });
      stream.end(request.body);
    });
  }

  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}

export interface ApnsErrorClass {
  reason: string;
  tokenInvalid: boolean;
  retryable: boolean;
  authExpired: boolean;
}

/** Classify an APNs rejection. */
export function classifyApnsError(status: number, body: string): ApnsErrorClass {
  let reason = '';
  try {
    reason = String((JSON.parse(body) as { reason?: unknown } | null)?.reason ?? '');
  } catch {
    // APNs usually answers JSON, but a proxy may not.
  }
  const tokenInvalid = status === 410
    || (status === 400 && (reason === 'BadDeviceToken' || reason === 'Unregistered' || reason === 'DeviceTokenNotForTopic'));
  const authExpired = status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken');
  return {
    reason: reason || `HTTP_${status}`,
    tokenInvalid,
    authExpired,
    retryable: !tokenInvalid && !authExpired && (status === 429 || status >= 500),
  };
}

export interface ApnsSenderOptions {
  settings: ApnsSettings;
  now?: () => number;
  /** Pause before the single retry; tests pass 0. */
  retryDelayMs?: number;
  /** Transport factory; tests pass a fake. */
  transportFactory?: (origin: string) => ApnsTransport;
}

function retryDelayMs(response: ApnsHttpResponse | null, fallbackMs: number): number {
  // APNs can send `Retry-After` on 429, but it is not exposed by the minimal
  // transport; a short pause is enough for one ringing call.
  void response;
  return Math.min(MAX_RETRY_DELAY_MS, fallbackMs);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ApnsSender implements NativePushProvider {
  readonly name = 'apns' as const;
  private readonly settings: ApnsSettings;
  private readonly now: () => number;
  private readonly retryDelayMs: number;
  private readonly transportFactory: (origin: string) => ApnsTransport;
  private readonly transports = new Map<string, ApnsTransport>();
  private token: { value: string; expiresAt: number } | null = null;

  constructor(options: ApnsSenderOptions) {
    this.settings = options.settings;
    this.now = options.now ?? Date.now;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.transportFactory = options.transportFactory ?? (() => new Http2ApnsTransport());
  }

  /** The current provider token, reused until shortly before it expires. */
  getJwt(force = false): string {
    if (!force && this.token && this.token.expiresAt - JWT_REFRESH_MARGIN_MS > this.now()) {
      return this.token.value;
    }
    const value = createApnsJwt(this.settings, Math.floor(this.now() / 1000));
    this.token = { value, expiresAt: this.now() + JWT_LIFETIME_SECONDS * 1000 };
    return value;
  }

  private transportFor(origin: string): ApnsTransport {
    let transport = this.transports.get(origin);
    if (!transport) {
      transport = this.transportFactory(origin);
      this.transports.set(origin, transport);
    }
    return transport;
  }

  /** The APNs host for a device build: production for TestFlight and the App Store. */
  originFor(environment: ApnsEnvironment | undefined): string {
    return (environment ?? this.settings.environment) === 'sandbox' ? SANDBOX_ORIGIN : PRODUCTION_ORIGIN;
  }

  buildHeaders(options: PushSendOptions, jwt: string): Record<string, string> {
    const expiration = Math.floor(this.now() / 1000) + Math.max(0, Math.floor(options.ttlSeconds));
    return {
      authorization: `bearer ${jwt}`,
      'apns-topic': this.settings.topic,
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-expiration': String(expiration),
      'content-type': 'application/json',
      ...(options.collapseKey ? { 'apns-collapse-id': options.collapseKey.slice(0, 64) } : {}),
    };
  }

  async send(token: string, data: Record<string, string>, options: PushSendOptions): Promise<PushSendResult> {
    const origin = this.originFor(options.environment);
    const body = JSON.stringify({ aps: { 'content-available': 1 }, ...data });
    let refreshedAuth = false;
    let retried = false;
    let forceJwt = false;

    for (;;) {
      let response: ApnsHttpResponse | null = null;
      try {
        const jwt = this.getJwt(forceJwt);
        forceJwt = false;
        response = await this.transportFor(origin).send({
          origin,
          token,
          headers: this.buildHeaders(options, jwt),
          body,
        });
      } catch (err) {
        this.transports.delete(origin);
        if (!retried) {
          retried = true;
          await sleep(retryDelayMs(null, this.retryDelayMs));
          continue;
        }
        return { ok: false, tokenInvalid: false, error: `APNs request failed: ${(err as Error).message}` };
      }

      if (response.status === 200) return { ok: true };

      const classified = classifyApnsError(response.status, response.body);
      if (classified.authExpired && !refreshedAuth) {
        refreshedAuth = true;
        forceJwt = true;
        continue;
      }
      if (classified.retryable && !retried) {
        retried = true;
        await sleep(retryDelayMs(response, this.retryDelayMs));
        continue;
      }
      return {
        ok: false,
        tokenInvalid: classified.tokenInvalid,
        error: `APNs ${response.status} ${classified.reason}`,
        status: response.status,
      };
    }
  }

  close(): void {
    for (const transport of this.transports.values()) {
      if (transport instanceof Http2ApnsTransport) transport.close();
    }
    this.transports.clear();
  }
}
