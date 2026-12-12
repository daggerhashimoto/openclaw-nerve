/**
 * Fake Hermes models routes (HS-02).
 *
 * - `GET /api/model/options` (gateway/platforms/api_server.py:2335) answers with the body of
 *   test/fixtures/models-models-options.json, captured from Hermes v1.0.0: every provider Hermes
 *   knows, only OpenCode Go with credentials (`authenticated: true`, 63 models), and the configured
 *   default `opencode-go` / `deepseek-v4.1-flash`. `include_unconfigured=false` leaves out the rows of
 *   providers without credentials, as Hermes does (hermes_cli/inventory.py:126: those rows are only
 *   added when it is true, its default). The answer lives in `fakeModelOptions(fake)`, so a test
 *   changes the providers or the default there.
 * - `PATCH /api/sessions/{id}` (api_server.py:2633 `_handle_patch_session`; capture
 *   test/fixtures/models-sessions-patch-hidden.json): the six fields Hermes takes (`title`,
 *   `end_reason`, `pinned`, `archived`, `hidden`, `unread`), 400 `unsupported_session_field` for any
 *   other, 400 `invalid_session_field` for a flag that is not a boolean, 404 for an unknown session.
 *   A pin clears `hidden` (persistence/sqlite/conversation/_store/sessions.py:1049). The `agent`
 *   method hides its throwaway sessions with it. If the sessions area registers this route too, its
 *   route answers first and this one is not used.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendError, sendJson } from './server.js';
import type { FakeSession } from './store.js';

interface ProviderRow extends Record<string, unknown> {
  slug: string;
  authenticated?: boolean;
  models?: string[];
}

export interface FakeModelOptions {
  providers: ProviderRow[];
  model: string | null;
  provider: string | null;
}

// A path, not a URL object: in a jsdom test realm `URL` is jsdom's, which fs does not take
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/models-models-options.json');
const captured = (JSON.parse(readFileSync(fixture, 'utf8')) as { response: { body: FakeModelOptions } }).response.body;

/** The fake's model options: a test may change the providers and the default. */
export function fakeModelOptions(fake: FakeHermes): FakeModelOptions {
  return fake.area('models', () => structuredClone(captured));
}

const PATCHABLE = new Set(['title', 'end_reason', 'pinned', 'archived', 'hidden', 'unread']);
const FLAGS = ['pinned', 'archived', 'hidden', 'unread'];
const TRUE = new Set(['1', 'true', 'yes', 'on']);

/** A session row in the shape of the capture (api_server.py:2438 `_session_response`). */
function sessionRow(session: FakeSession): Record<string, unknown> {
  return {
    id: session.id,
    source: session.source,
    user_id: null,
    model: session.model,
    title: session.title,
    started_at: session.startedAt,
    ended_at: null,
    end_reason: null,
    message_count: 0,
    tool_call_count: 0,
    input_tokens: session.inputTokens,
    output_tokens: session.outputTokens,
    last_active: session.lastActive,
    parent_session_id: null,
    pinned: false,
    archived: session.archived,
    hidden: session.hidden,
    has_system_prompt: false,
    has_model_config: false,
    is_internal_child: false,
    ...session.extra,
  };
}

export function register(fake: FakeHermes): void {
  fake.route('GET', '/api/model/options', (req, res) => {
    const options = fakeModelOptions(fake);
    const unconfigured = req.query.get('include_unconfigured');
    const keepUnconfigured = unconfigured === null || TRUE.has(unconfigured.toLowerCase());
    sendJson(res, 200, {
      providers: keepUnconfigured ? options.providers : options.providers.filter((row) => row.authenticated !== false),
      model: options.model,
      provider: options.provider,
    });
  });

  fake.route('PATCH', '/api/sessions/:id', (req, res) => {
    const session = fake.store.sessions.get(req.params.id);
    if (!session) {
      sendError(res, 404, `Session not found: ${req.params.id}`, 'session_not_found');
      return;
    }
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
    const unknown = Object.keys(body).filter((key) => !PATCHABLE.has(key)).sort();
    if (unknown.length > 0) {
      sendError(res, 400, `Unsupported session fields: ${unknown.join(', ')}`, 'unsupported_session_field');
      return;
    }
    for (const flag of FLAGS) {
      if (flag in body && typeof body[flag] !== 'boolean') {
        sendError(res, 400, `'${flag}' must be a boolean`, 'invalid_session_field');
        return;
      }
    }
    if ('title' in body) session.title = body.title === null ? null : String(body.title);
    if (typeof body.archived === 'boolean') session.archived = body.archived;
    if (typeof body.hidden === 'boolean') session.hidden = body.hidden;
    if (typeof body.pinned === 'boolean') {
      session.extra.pinned = body.pinned;
      if (body.pinned) session.hidden = false;
    }
    sendJson(res, 200, { object: 'hermes.session', session: sessionRow(session) });
  });
}
