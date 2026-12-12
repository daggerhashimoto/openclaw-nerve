/**
 * HS-01's evidence: the captures (test/fixtures/hs-01-*.json, captured from Hermes v1.0.0 at
 * commit 2e0157dd on 2026-12-09) say what the sidecar relies on, and the fake answers as they do.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { autoTitles, compactTracked, deriveTitle } from '../fake-hermes/sessions.js';

interface Capture {
  provenance: { hermes_version: string; hermes_commit: string };
  request: { method: string; path: string; body: unknown };
  response: { status: number; body: Record<string, unknown> };
}

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

function capture(name: string): Capture {
  const value = JSON.parse(readFileSync(path.join(FIXTURES, `hs-01-${name}.json`), 'utf8')) as Capture;
  expect(value.provenance).toMatchObject({ hermes_version: '1.0.0', hermes_commit: expect.stringMatching(/^2e0157dd/) });
  return value;
}

type Row = { id: number; role: string; content?: unknown };
const rowsOf = (c: Capture) => (c.response.body.data as Row[]);

let fake: FakeHermes | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function call(method: string, urlPath: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${fake!.url}${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${FAKE_API_KEY}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('what the captures show', () => {
  it('in-place compaction keeps the session id and writes the whole active transcript again under new ids', () => {
    const before = capture('compression-inplace-before-messages');
    const after = capture('compression-inplace-after-messages-old-id');
    expect(after.response.body.session_id).toBe(before.response.body.session_id);
    const old = new Set(rowsOf(before).map((r) => r.id));
    expect(rowsOf(after).length).toBeGreaterThan(0);
    expect(rowsOf(after).some((r) => old.has(r.id))).toBe(false);
    // ...and it is the same conversation: the turns held before come first, in order, with their
    // words (the copies lose `internal_notification` and trailing whitespace), and later turns follow
    const turns = (rows: Row[]) => rows.filter((r) => r.role === 'user' || r.role === 'assistant').map((r) => `${r.role}: ${String(r.content).trim()}`);
    const held = turns(rowsOf(before));
    expect(held.length).toBeGreaterThan(0);
    expect(turns(rowsOf(after)).slice(0, held.length)).toEqual(held);
    expect(turns(rowsOf(after)).length).toBeGreaterThan(held.length);
  });

  it('a rotation reads the whole lineage under the live tip\'s id, old rows keeping theirs', () => {
    const before = capture('compression-rotate-before-messages');
    const after = capture('compression-rotate-after-messages-new-id');
    expect(after.response.body.session_id).not.toBe(before.response.body.session_id);
    const kept = new Set(rowsOf(after).map((r) => r.id));
    for (const r of rowsOf(before)) expect(kept.has(r.id)).toBe(true);
  });

  it('PATCH takes only six fields, refuses a taken title, and clears one with null', () => {
    expect(capture('sessions-patch-error-unsupported-field').response).toMatchObject({
      status: 400, body: { error: { code: 'unsupported_session_field', message: 'Unsupported session fields: model' } },
    });
    expect(capture('sessions-patch-error-title-conflict').response).toMatchObject({
      status: 400, body: { error: { code: 'invalid_title', message: expect.stringMatching(/^Title '.+' is already in use by session .+$/) } },
    });
    expect(capture('sessions-patch-title-null').response.body).toMatchObject({ session: { title: null } });
  });
});

describe('Hermes names an untitled session itself', () => {
  it('with the first line of its first prompt, cut at a word boundary (captured)', () => {
    const prompt = (capture('compression-inplace-before-messages').response.body.data as Row[])[0].content as string;
    const title = (capture('compression-inplace-before-get').response.body.session as { title: string }).title;
    expect(deriveTitle(prompt)).toBe(title);
    expect(deriveTitle('short one')).toBe('short one');
  });

  it('in the fake when turned on: never over a title set through the API, again only after a later prompt', async () => {
    fake = await startFakeHermes();
    autoTitles(fake).on = true;
    const plain = fake.store.createSession({ id: 'plain' });
    fake.store.seedTurn(plain.id, 'Run echo and rev, then report', 'done');
    expect(((await call('GET', '/api/sessions/plain')).body.session as { title: string }).title).toBe('Run echo and rev, then report');
    const named = fake.store.createSession({ id: 'named', title: 'Set by the user' });
    fake.store.seedTurn(named.id, 'Something else entirely', 'ok');
    expect(((await call('GET', '/api/sessions/named')).body.session as { title: string }).title).toBe('Set by the user');
    await call('PATCH', '/api/sessions/named', { title: null });
    expect(((await call('GET', '/api/sessions/named')).body.session as { title: string | null }).title).toBeNull();
    // A compaction copies the prompts under new ids: not a turn, so still no title
    compactTracked(fake, named.id);
    expect(((await call('GET', '/api/sessions/named')).body.session as { title: string | null }).title).toBeNull();
    fake.store.seedTurn(named.id, 'A later prompt', 'ok');
    expect(((await call('GET', '/api/sessions/named')).body.session as { title: string }).title).toBe('A later prompt');
    // A new turn with the words of an earlier prompt is a turn all the same
    await call('PATCH', '/api/sessions/named', { title: null });
    fake.store.seedTurn(named.id, 'Something else entirely', 'again');
    expect(((await call('GET', '/api/sessions/named')).body.session as { title: string }).title).toBe('Something else entirely');
  });
});

describe('the fake answers as the captures do', () => {
  it('creates with a title, minting an api_<epoch>_<hex8> id without one', async () => {
    fake = await startFakeHermes();
    const real = capture('sessions-create-autoid');
    const made = await call('POST', '/api/sessions', { title: 'A title' });
    expect(made.status).toBe(real.response.status);
    expect(Object.keys(made.body).sort()).toEqual(Object.keys(real.response.body).sort());
    const session = made.body.session as Record<string, unknown>;
    expect(session.id).toMatch(/^api_\d+_[0-9a-f]{8}$/);
    // Every field Hermes sends (the fake adds `last_active` and `preview`, which Hermes sends on listed rows)
    expect(Object.keys(session)).toEqual(expect.arrayContaining(Object.keys(real.response.body.session as object)));
    // A title is held once
    const again = await call('POST', '/api/sessions', { title: 'A title' });
    expect(again).toMatchObject({ status: 400, body: { error: { code: 'invalid_title' } } });
  });

  it('counts a title\'s length in code points, as Python\'s len does (persistence/conversation/sessions.py:271-273)', async () => {
    fake = await startFakeHermes();
    // 60 emoji: 60 characters to Hermes, 120 UTF-16 units
    expect(await call('POST', '/api/sessions', { title: '🚀'.repeat(60) })).toMatchObject({ status: 201 });
    expect(await call('POST', '/api/sessions', { title: '🦊'.repeat(100) })).toMatchObject({ status: 201 });
    expect(await call('POST', '/api/sessions', { title: '🐙'.repeat(101) })).toMatchObject({
      status: 400, body: { error: { code: 'invalid_title', message: 'Title too long (101 chars, max 100)' } },
    });
    // Invisible characters are dropped before the count, and whitespace runs collapse
    const cleaned = await call('POST', '/api/sessions', { title: `  A\u200b  title\u0007 ${'x'.repeat(91)}` });
    expect((cleaned.body.session as { title: string }).title).toBe(`A title ${'x'.repeat(91)}`);
  });

  it('patches as captured: fields, refusals and envelopes', async () => {
    fake = await startFakeHermes();
    fake.store.createSession({ id: 'one', title: 'One' });
    fake.store.createSession({ id: 'two', title: 'Two' });
    const renamed = await call('PATCH', '/api/sessions/one', { title: 'Renamed' });
    const real = capture('sessions-patch-title');
    expect(renamed.status).toBe(200);
    expect(renamed.body.object).toBe(real.response.body.object);
    expect(Object.keys(renamed.body.session as object)).toEqual(expect.arrayContaining(Object.keys(real.response.body.session as object)));
    expect((renamed.body.session as { title: string }).title).toBe('Renamed');

    const conflict = await call('PATCH', '/api/sessions/one', { title: 'Two' });
    expect(conflict).toEqual({ status: 400, body: { error: { message: "Title 'Two' is already in use by session two", type: 'invalid_request_error', param: null, code: 'invalid_title' } } });
    const unsupported = await call('PATCH', '/api/sessions/one', { model: 'x' });
    expect(unsupported).toEqual({ status: 400, body: capture('sessions-patch-error-unsupported-field').response.body });
    const badType = await call('PATCH', '/api/sessions/one', { pinned: 'yes' });
    expect(badType).toEqual({ status: 400, body: capture('sessions-patch-error-bad-type').response.body });
    const unknown = await call('PATCH', '/api/sessions/hsr0-does-not-exist', { title: 'x' });
    expect(unknown).toEqual({ status: 404, body: capture('sessions-patch-error-unknown').response.body });
    const pinned = await call('PATCH', '/api/sessions/one', { pinned: true, unread: true });
    expect(pinned.body.session).toMatchObject({ pinned: true });
    const cleared = await call('PATCH', '/api/sessions/one', { title: null });
    expect(cleared.body.session).toMatchObject({ title: null });
    const archived = await call('PATCH', '/api/sessions/one', { archived: true });
    expect(archived.body.session).toMatchObject({ archived: true });
  });

  it('deletes as captured, the whole lineage, and fences every id', async () => {
    fake = await startFakeHermes();
    const root = fake.store.createSession({ id: 'api_1796851589_cf46e863' });
    const tip = fake.store.rotate(root.id);
    const gone = await call('DELETE', `/api/sessions/${root.id}`);
    expect(gone).toEqual({ status: 200, body: capture('sessions-delete').response.body });
    expect(fake.store.sessions.has(tip.id)).toBe(false);
    expect(fake.store.fenced.has(tip.id)).toBe(true);
    const again = await call('DELETE', `/api/sessions/${root.id}`);
    expect(again).toEqual({ status: 404, body: capture('sessions-delete-error-unknown').response.body });
  });

  it('a delete takes the archived rows of an in-place compaction with it', async () => {
    fake = await startFakeHermes();
    const session = fake.store.createSession({ id: 'compacted_one' });
    fake.store.seedTurn(session.id, 'q', 'a');
    fake.store.compactInPlace(session.id);
    expect(fake.store.compacted.get(session.rootId)?.length).toBeGreaterThan(0);
    await call('PATCH', '/api/sessions/compacted_one', { unread: true });
    const unread = fake.area('session-unread', () => new Map<string, boolean>());
    expect(unread.has('compacted_one')).toBe(true);
    await call('DELETE', '/api/sessions/compacted_one');
    expect(fake.store.compacted.has(session.rootId)).toBe(false);
    expect(unread.has('compacted_one')).toBe(false);
  });

  it('a delete forgets the copies every compaction of the session wrote, archived ones too', async () => {
    fake = await startFakeHermes();
    const session = fake.store.createSession({ id: 'compacted_twice' });
    fake.store.seedTurn(session.id, 'q', 'a');
    const first = compactTracked(fake, session.id).map((row) => row.id);
    // The second compaction archives the first one's copies
    compactTracked(fake, session.id);
    const { copies } = autoTitles(fake);
    expect(first.every((id) => copies.has(id))).toBe(true);
    expect(fake.store.compacted.get(session.rootId)?.map((row) => row.id)).toEqual(expect.arrayContaining(first));
    await call('DELETE', '/api/sessions/compacted_twice');
    expect(copies.size).toBe(0);
  });
});
