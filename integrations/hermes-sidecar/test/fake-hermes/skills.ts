/**
 * Fake Hermes toolsets and skills.
 *
 * - `GET /v1/toolsets` (gateway/platforms/api_server.py:2395), answered with the capture in
 *   test/fixtures/toolsets.json. The list lives in `fake.area('toolsets', ...)`, so a test turns
 *   clarify on by adding a toolset there (HS-05) without editing this file.
 * - `GET /v1/skills` (gateway/platforms/api_server.py:2383-2392), answered with the capture in
 *   test/fixtures/hs-14-skills.json (`{object: "list", data: [{name, description, category}]}`,
 *   sorted by category then name). The list lives in `fake.area('skills', ...)`: a test sets what
 *   Hermes offers there (HS-14).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const captured = (JSON.parse(readFileSync(path.join(fixtures, 'toolsets.json'), 'utf8')) as { response: { body: { data: Array<Record<string, unknown>> } } }).response.body.data;
const capturedSkills = (JSON.parse(readFileSync(path.join(fixtures, 'hs-14-skills.json'), 'utf8')) as { response: { body: { data: FakeSkill[] } } }).response.body.data;

/** One row of GET /v1/skills. */
export interface FakeSkill {
  name: string;
  description: string | null;
  category: string | null;
}

/** The fake's toolsets: a test may change this list. */
export function fakeToolsets(fake: FakeHermes): Array<Record<string, unknown>> {
  return fake.area('toolsets', () => structuredClone(captured));
}

/** The skills the fake offers (the captured 39 to begin with): a test may change this list. */
export function fakeSkills(fake: FakeHermes): FakeSkill[] {
  return fake.area('skills', () => structuredClone(capturedSkills));
}

export function register(fake: FakeHermes): void {
  fake.route('GET', '/v1/toolsets', (_req, res) => {
    sendJson(res, 200, { object: 'list', platform: 'api_server', data: fakeToolsets(fake) });
  });
  fake.route('GET', '/v1/skills', (_req, res) => {
    sendJson(res, 200, { object: 'list', data: fakeSkills(fake) });
  });
}
