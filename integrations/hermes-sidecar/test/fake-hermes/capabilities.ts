/**
 * Fake Hermes health and capabilities: `GET /health` (no key, gateway/platforms/api_server.py:2268),
 * `GET /health/detailed` (key, :2273) and `GET /v1/capabilities`, answered with the HS-R0 captures
 * in test/fixtures (health-detailed.json, capabilities.json). HS-09 owns this area file.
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

export function register(fake: FakeHermes): void {
  fake.route('GET', '/health', (_req, res) => {
    sendJson(res, 200, { status: 'ok', platform: 'hermes-agent', version: fake.version });
  }, { auth: false });
  fake.route('GET', '/health/detailed', (_req, res) => {
    sendJson(res, 200, { ...detailed, version: fake.version });
  });
  fake.route('GET', '/v1/capabilities', (_req, res) => {
    sendJson(res, 200, capabilities);
  });
}
