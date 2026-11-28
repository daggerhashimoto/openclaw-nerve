/**
 * Durable push subscription store.
 *
 * One JSON file, `${NERVE_DATA_DIR:-~/.nerve}/push/subscriptions.json`, with
 * mutex-serialised read-modify-write and atomic replace. Subscriptions are
 * deduped by endpoint (a device re-subscribing updates its record), pruned
 * when a push service answers 404/410, and capped so a flood of subscribe
 * calls cannot grow the file without bound.
 * @module
 */

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createMutex } from '../mutex.js';
import { getPushDir, writeFileAtomic } from './paths.js';

export const MAX_SUBSCRIPTIONS = 50;
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_USER_AGENT_LENGTH = 200;

export interface StoredSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expirationTime: number | null;
  /** VAPID public key the browser subscribed with; a rotation orphans it. */
  vapidPublicKey: string;
  userAgent?: string;
  createdAt: number;
  updatedAt: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastFailure?: string;
}

interface SubscriptionFile {
  version: 1;
  subscriptions: StoredSubscription[];
}

const base64url = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+={0,2}$/, 'must be base64url');

/** What the browser's `PushSubscription.toJSON()` produces. */
export const pushSubscriptionSchema = z.object({
  endpoint: z.string().min(1).max(MAX_ENDPOINT_LENGTH),
  expirationTime: z.number().finite().nullable().optional(),
  keys: z.object({ p256dh: base64url, auth: base64url }),
});

export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

const HOSTNAME_BLOCKLIST = /(^|\.)(localhost|local|internal|localdomain|lan|home\.arpa)$/i;

/**
 * Push endpoints are chosen by the client and then POSTed to by the server, so
 * an unchecked endpoint would be a server-side request forgery primitive
 * (notably with `NERVE_AUTH=false`). Real push services are public HTTPS
 * hosts: FCM, Mozilla autopush, Apple, Windows Notification Service.
 *
 * Returns a reason string when the endpoint is unacceptable, else `null`.
 * DNS answers are not checked here; hostnames that resolve to private
 * addresses are an accepted residual risk documented in docs/SECURITY.md.
 */
export function validatePushEndpoint(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 'endpoint is not a valid URL';
  }
  if (url.protocol !== 'https:') return 'endpoint must use https';
  if (url.username || url.password) return 'endpoint must not contain credentials';
  if (url.port && url.port !== '443') return 'endpoint must use the default https port';

  // Drop the root-label dot: `localhost.` and `metadata.internal.` name the
  // same hosts as without it and must not slip past the checks below. Only the
  // validation uses this form; the stored endpoint string is unchanged.
  const host = url.hostname.replace(/\.+$/, '');
  // IPv6 literal (URL keeps the brackets) or any IPv4 literal.
  if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\d+$/.test(host)) {
    return 'endpoint must use a hostname, not an IP address';
  }
  if (!host.includes('.') || HOSTNAME_BLOCKLIST.test(host)) {
    return 'endpoint must be a public hostname';
  }
  return null;
}

function isStoredSubscription(value: unknown): value is StoredSubscription {
  const record = value as Partial<StoredSubscription> | null;
  return (
    !!record &&
    typeof record.endpoint === 'string' &&
    typeof record.keys?.p256dh === 'string' &&
    typeof record.keys?.auth === 'string' &&
    typeof record.vapidPublicKey === 'string' &&
    typeof record.createdAt === 'number'
  );
}

export interface UpsertContext {
  vapidPublicKey: string;
  userAgent?: string;
  now?: number;
}

export interface UpsertResult {
  created: boolean;
  /** Endpoints dropped to stay under {@link MAX_SUBSCRIPTIONS}. */
  evicted: string[];
}

export class PushSubscriptionStore {
  readonly filePath: string;
  private readonly withLock = createMutex();

  constructor(filePath: string = path.join(getPushDir(), 'subscriptions.json')) {
    this.filePath = filePath;
  }

  private read(): StoredSubscription[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<SubscriptionFile> | null;
      const list = Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [];
      return list.filter(isStoredSubscription);
    } catch {
      // A corrupt file must not wedge push forever. Keep the bad copy for
      // inspection and start empty; devices re-register from Settings.
      try {
        fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
      } catch {
        // best effort
      }
      return [];
    }
  }

  private write(subscriptions: StoredSubscription[]): void {
    const file: SubscriptionFile = { version: 1, subscriptions };
    writeFileAtomic(this.filePath, `${JSON.stringify(file, null, 2)}\n`);
  }

  async list(): Promise<StoredSubscription[]> {
    return this.withLock(async () => this.read());
  }

  async get(endpoint: string): Promise<StoredSubscription | undefined> {
    return this.withLock(async () => this.read().find((entry) => entry.endpoint === endpoint));
  }

  /** Insert or refresh a subscription, deduped by endpoint. */
  async upsert(input: PushSubscriptionInput, context: UpsertContext): Promise<UpsertResult> {
    const now = context.now ?? Date.now();
    return this.withLock(async () => {
      const subscriptions = this.read();
      const index = subscriptions.findIndex((entry) => entry.endpoint === input.endpoint);
      const existing = index >= 0 ? subscriptions[index] : undefined;

      const record: StoredSubscription = {
        endpoint: input.endpoint,
        keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
        expirationTime: input.expirationTime ?? null,
        vapidPublicKey: context.vapidPublicKey,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      const userAgent = context.userAgent?.slice(0, MAX_USER_AGENT_LENGTH);
      if (userAgent) record.userAgent = userAgent;
      if (existing?.lastSuccessAt) record.lastSuccessAt = existing.lastSuccessAt;

      if (index >= 0) subscriptions[index] = record;
      else subscriptions.push(record);

      const evicted: string[] = [];
      while (subscriptions.length > MAX_SUBSCRIPTIONS) {
        // Drop the least recently refreshed subscription, never the one just written.
        let oldest = -1;
        for (let i = 0; i < subscriptions.length; i += 1) {
          if (subscriptions[i].endpoint === input.endpoint) continue;
          if (oldest < 0 || subscriptions[i].updatedAt < subscriptions[oldest].updatedAt) oldest = i;
        }
        if (oldest < 0) break;
        evicted.push(subscriptions[oldest].endpoint);
        subscriptions.splice(oldest, 1);
      }

      this.write(subscriptions);
      return { created: !existing, evicted };
    });
  }

  /** Remove one subscription. Returns whether it existed. */
  async remove(endpoint: string): Promise<boolean> {
    return (await this.removeMany([endpoint])) > 0;
  }

  /** Remove several subscriptions in one write. Returns how many existed. */
  async removeMany(endpoints: readonly string[]): Promise<number> {
    if (endpoints.length === 0) return 0;
    const doomed = new Set(endpoints);
    return this.withLock(async () => {
      const subscriptions = this.read();
      const kept = subscriptions.filter((entry) => !doomed.has(entry.endpoint));
      const removed = subscriptions.length - kept.length;
      if (removed > 0) this.write(kept);
      return removed;
    });
  }

  /** Record the outcome of a send so operators can see stale devices. */
  async recordResults(
    results: ReadonlyArray<{ endpoint: string; ok: boolean; error?: string }>,
    now: number = Date.now(),
  ): Promise<void> {
    if (results.length === 0) return;
    await this.withLock(async () => {
      const subscriptions = this.read();
      let changed = false;
      for (const result of results) {
        const entry = subscriptions.find((candidate) => candidate.endpoint === result.endpoint);
        if (!entry) continue;
        changed = true;
        if (result.ok) {
          entry.lastSuccessAt = now;
          delete entry.lastFailureAt;
          delete entry.lastFailure;
        } else {
          entry.lastFailureAt = now;
          entry.lastFailure = (result.error ?? 'unknown error').slice(0, 200);
        }
      }
      if (changed) this.write(subscriptions);
    });
  }
}

let defaultStore: PushSubscriptionStore | null = null;
let defaultStorePath = '';

/** Process-wide store for the current data directory. */
export function getSubscriptionStore(): PushSubscriptionStore {
  const filePath = path.join(getPushDir(), 'subscriptions.json');
  if (!defaultStore || defaultStorePath !== filePath) {
    defaultStore = new PushSubscriptionStore(filePath);
    defaultStorePath = filePath;
  }
  return defaultStore;
}
