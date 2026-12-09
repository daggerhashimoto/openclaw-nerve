/**
 * Fake Hermes health and capabilities: `GET /health` (no key, gateway/platforms/api_server.py:2268)
 * and `GET /v1/capabilities`, answered with the live capture in
 * test/fixtures/hermes-v1-capabilities.json.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';

// A path, not a URL object: in a jsdom test realm `URL` is jsdom's, which fs does not take
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/hermes-v1-capabilities.json');
const capabilities = (JSON.parse(readFileSync(fixture, 'utf8')) as { capture: unknown }).capture;

export function register(fake: FakeHermes): void {
  fake.route('GET', '/health', (_req, res) => {
    sendJson(res, 200, { status: 'ok', platform: 'hermes-agent', version: fake.version });
  }, { auth: false });
  fake.route('GET', '/v1/capabilities', (_req, res) => {
    sendJson(res, 200, capabilities);
  });
}
