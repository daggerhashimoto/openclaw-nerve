/**
 * Fake Hermes toolsets: `GET /v1/toolsets` (gateway/platforms/api_server.py:2395), answered with the
 * HS-R0 capture in test/fixtures/toolsets.json. The list lives in `fake.area('toolsets', ...)`, so a
 * test turns clarify on by adding a toolset there (HS-05) without editing this file. Skills
 * (`GET /v1/skills`) go here if a card needs them.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/toolsets.json');
const captured = (JSON.parse(readFileSync(fixture, 'utf8')) as { response: { body: { data: Array<Record<string, unknown>> } } }).response.body.data;

/** The fake's toolsets: a test may change this list. */
export function fakeToolsets(fake: FakeHermes): Array<Record<string, unknown>> {
  return fake.area('toolsets', () => captured.map((toolset) => ({ ...toolset })));
}

export function register(fake: FakeHermes): void {
  fake.route('GET', '/v1/toolsets', (_req, res) => {
    sendJson(res, 200, { object: 'list', platform: 'api_server', data: fakeToolsets(fake) });
  });
}
