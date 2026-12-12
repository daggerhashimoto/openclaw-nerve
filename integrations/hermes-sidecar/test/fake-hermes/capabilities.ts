/**
 * Fake Hermes health and capabilities: `GET /health` (no key, gateway/platforms/api_server.py:2268),
 * `GET /health/detailed` (key, :2273) and `GET /v1/capabilities`, answered with the captures
 * in test/fixtures (health-detailed.json, capabilities.json). HS-09 owns this area file.
 *
 * `fakeHealth(fake)` changes what `/health` says, for the version check: another `version` (a
 * Hermes upgraded under the sidecar), or a whole other body (a Hermes that answers garbage).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';

// A path, not a URL object: in a jsdom test realm `URL` is jsdom's, which fs does not take
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/capabilities.json');
const capabilities = (JSON.parse(readFileSync(fixture, 'utf8')) as { response: { body: unknown } }).response.body;
const detailedFixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/health-detailed.json');
const detailed = (JSON.parse(readFileSync(detailedFixture, 'utf8')) as { response: { body: Record<string, unknown> } }).response.body;

export interface FakeHealth {
  /** The version `/health` and `/health/detailed` report instead of the fake's own; null for its own. */
  version: string | null;
  /** A raw answer for `/health` instead of Hermes' JSON (status, body text, content type); null for none. */
  raw: { status: number; body: string; contentType?: string } | null;
}

/** The health area's switches. */
export function fakeHealth(fake: FakeHermes): FakeHealth {
  return fake.area<FakeHealth>('capabilities', () => ({ version: null, raw: null }));
}

export function register(fake: FakeHermes): void {
  const health = fakeHealth(fake);
  const version = () => health.version ?? fake.version;
  fake.route('GET', '/health', (_req, res) => {
    if (health.raw) {
      res.writeHead(health.raw.status, { 'Content-Type': health.raw.contentType ?? 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(health.raw.body) });
      res.end(health.raw.body);
      return;
    }
    // test/fixtures/hs-09-health.json
    sendJson(res, 200, { status: 'ok', platform: 'hermes-agent', version: version() });
  }, { auth: false });
  fake.route('GET', '/health/detailed', (_req, res) => {
    sendJson(res, 200, { ...detailed, version: version() });
  });
  fake.route('GET', '/v1/capabilities', (_req, res) => {
    sendJson(res, 200, capabilities);
  });
}
