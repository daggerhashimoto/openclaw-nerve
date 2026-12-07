/**
 * Firebase Cloud Messaging HTTP v1 sender.
 *
 * Authenticates with the service account's private key: an RS256-signed JWT
 * assertion is exchanged for an OAuth access token (cached until shortly before
 * it expires). No Google SDK dependency; `node:crypto` signs and `fetch` sends.
 *
 * Errors are classified so the caller can drop tokens FCM no longer accepts
 * (`UNREGISTERED`, `SENDER_ID_MISMATCH`, an invalid registration token).
 * One retry: after refreshing the access token on 401, or after a short pause
 * on 429/5xx/network errors. A ringing call can't wait longer than that.
 * @module
 */

import { createSign } from 'node:crypto';
import type { ApnsEnvironment, FcmServiceAccount } from './settings.js';

export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_LIFETIME_SECONDS = 3600;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_DELAY_MS = 2_000;

export type PushPriority = 'high' | 'normal';

export interface PushSendOptions {
  ttlSeconds: number;
  collapseKey?: string;
  priority?: PushPriority;
  /** APNs only: the build environment the device registered from. */
  environment?: ApnsEnvironment;
}

export type PushSendResult =
  | { ok: true; messageId?: string }
  | {
    ok: false;
    /** The token is dead; remove the device. */
    tokenInvalid: boolean;
    /** Short reason for logs and the device list (never includes the token). */
    error: string;
    status?: number;
  };

/** A native push provider. FCM for Android, APNs for iOS. */
export interface NativePushProvider {
  readonly name: 'fcm' | 'apns';
  send(token: string, data: Record<string, string>, options: PushSendOptions): Promise<PushSendResult>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FcmSenderOptions {
  serviceAccount: FcmServiceAccount;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Pause before the single retry; tests pass 0. */
  retryDelayMs?: number;
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/** Build the signed OAuth assertion for the service account. */
export function createServiceAccountAssertion(serviceAccount: FcmServiceAccount, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: serviceAccount.clientEmail,
    scope: FCM_SCOPE,
    aud: serviceAccount.tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + TOKEN_LIFETIME_SECONDS,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  signer.end();
  const signature = signer.sign(serviceAccount.privateKey).toString('base64url');
  return `${header}.${claims}.${signature}`;
}

interface FcmErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ '@type'?: string; errorCode?: string }>;
  };
}

export interface FcmErrorClass {
  code: string;
  tokenInvalid: boolean;
  retryable: boolean;
  authExpired: boolean;
}

/** Classify an FCM v1 error response. */
export function classifyFcmError(status: number, body: unknown): FcmErrorClass {
  const error = (body as FcmErrorBody | null)?.error;
  const fcmCode = error?.details?.find((detail) => detail.errorCode)?.errorCode;
  const code = fcmCode || error?.status || `HTTP_${status}`;
  const message = error?.message ?? '';
  const tokenInvalid = code === 'UNREGISTERED'
    || code === 'SENDER_ID_MISMATCH'
    || (status === 400 && /registration token/i.test(message));
  return {
    code,
    tokenInvalid,
    retryable: !tokenInvalid && (status === 429 || status >= 500),
    authExpired: status === 401,
  };
}

function retryDelay(response: Response | null, fallbackMs: number): number {
  const header = response?.headers.get('retry-after');
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_DELAY_MS, seconds * 1000);
  return Math.min(MAX_RETRY_DELAY_MS, fallbackMs);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class FcmSender implements NativePushProvider {
  readonly name = 'fcm' as const;
  private readonly serviceAccount: FcmServiceAccount;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly retryDelayMs: number;
  private accessToken: { value: string; expiresAt: number } | null = null;
  private tokenRequest: Promise<string> | null = null;

  constructor(options: FcmSenderOptions) {
    this.serviceAccount = options.serviceAccount;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.retryDelayMs = options.retryDelayMs ?? 500;
  }

  get endpoint(): string {
    return `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.serviceAccount.projectId)}/messages:send`;
  }

  /** An access token, from cache unless `force`. Concurrent callers share one request. */
  async getAccessToken(force = false): Promise<string> {
    if (!force && this.accessToken && this.accessToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
      return this.accessToken.value;
    }
    if (!this.tokenRequest) {
      this.tokenRequest = this.requestAccessToken().finally(() => {
        this.tokenRequest = null;
      });
    }
    return this.tokenRequest;
  }

  private async requestAccessToken(): Promise<string> {
    const assertion = createServiceAccountAssertion(this.serviceAccount, Math.floor(this.now() / 1000));
    const response = await this.fetchImpl(this.serviceAccount.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null) as { access_token?: string; expires_in?: number; error?: string } | null;
    if (!response.ok || !body?.access_token) {
      throw new Error(`Google OAuth token request failed (${response.status}${body?.error ? `: ${body.error}` : ''})`);
    }
    const lifetimeMs = (Number(body.expires_in) > 0 ? Number(body.expires_in) : TOKEN_LIFETIME_SECONDS) * 1000;
    this.accessToken = { value: body.access_token, expiresAt: this.now() + lifetimeMs };
    return body.access_token;
  }

  buildMessage(token: string, data: Record<string, string>, options: PushSendOptions): unknown {
    return {
      message: {
        token,
        data,
        android: {
          priority: options.priority === 'normal' ? 'NORMAL' : 'HIGH',
          ttl: `${Math.max(0, Math.floor(options.ttlSeconds))}s`,
          ...(options.collapseKey ? { collapse_key: options.collapseKey } : {}),
        },
      },
    };
  }

  async send(token: string, data: Record<string, string>, options: PushSendOptions): Promise<PushSendResult> {
    const body = JSON.stringify(this.buildMessage(token, data, options));
    let refreshedAuth = false;
    let forceToken = false;
    let retried = false;

    for (;;) {
      let response: Response | null = null;
      try {
        const accessToken = await this.getAccessToken(forceToken);
        forceToken = false;
        response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        if (!retried) {
          retried = true;
          await sleep(retryDelay(null, this.retryDelayMs));
          continue;
        }
        return { ok: false, tokenInvalid: false, error: `FCM request failed: ${(err as Error).message}` };
      }

      if (response.ok) {
        const result = await response.json().catch(() => null) as { name?: string } | null;
        return { ok: true, ...(result?.name ? { messageId: result.name } : {}) };
      }

      const errorBody = await response.json().catch(() => null);
      const classified = classifyFcmError(response.status, errorBody);
      if (classified.authExpired && !refreshedAuth) {
        refreshedAuth = true;
        forceToken = true;
        continue;
      }
      if (classified.retryable && !retried) {
        retried = true;
        await sleep(retryDelay(response, this.retryDelayMs));
        continue;
      }
      return {
        ok: false,
        tokenInvalid: classified.tokenInvalid,
        error: `FCM ${response.status} ${classified.code}`,
        status: response.status,
      };
    }
  }
}
