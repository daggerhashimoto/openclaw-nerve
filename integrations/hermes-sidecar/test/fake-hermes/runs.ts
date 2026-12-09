/**
 * Fake Hermes runs routes (gateway/platforms/api_server_runs.py:323-331).
 *
 * - POST /v1/runs: `Idempotency-Key` must be 1-255 visible ASCII characters (:824); the same key
 *   and body replays the admitted run (202, `replayed: true`), another body is 409
 *   `idempotency_key_conflict`; past `maxConcurrentRuns` it is 429.
 * - GET /v1/runs/{id}/events: SSE, `: open` first, then `id: <seq>` + `data: <json>` frames from
 *   after `Last-Event-ID` (or `last_seq`), keepalive comments, `: stream closed` at the end
 *   (:1294-1380). When the backlog no longer holds the event after the cursor, a
 *   `replay.truncated` frame (no id) comes first (:1346-1354). A run whose stream was forgotten
 *   (swept) is 404.
 * - GET /v1/runs/{id}: pollable status; POST /v1/runs/{id}/stop: `{run_id, status: "stopping"}`, or
 *   the status of a run already over.
 */
import type http from 'node:http';
import type { FakeHermes } from './server.js';
import { sendError, sendJson } from './server.js';
import type { FakeRun, StreamItem } from './store.js';

function statusJson(run: FakeRun): Record<string, unknown> {
  return {
    object: 'hermes.run',
    run_id: run.id,
    status: run.status,
    session_id: run.sessionId,
    created_at: run.createdAt,
    updated_at: run.updatedAt,
    ...(run.output !== null ? { output: run.output } : {}),
    ...(run.error !== null ? { error: run.error } : {}),
    last_event: run.backlog.length > 0 ? run.backlog[run.backlog.length - 1].payload.event : null,
    // The prompts it waits on (captures approvals-once-run-waiting.json, clarify-choice-run-waiting.json)
    pending_controls: run.pending.map((p) => ({ ...p })),
    execution_generation: run.generation,
  };
}

function frameOf(seq: number, payload: Record<string, unknown>): string {
  return `id: ${seq}\ndata: ${JSON.stringify({ ...payload, seq })}\n\n`;
}

export function register(fake: FakeHermes): void {
  const { store } = fake;

  fake.route('POST', '/v1/runs', (req, res) => {
    const key = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    if (key && !/^[\x21-\x7e]{1,255}$/.test(key)) {
      sendError(res, 400, 'Idempotency-Key must be 1-255 visible ASCII characters', 'invalid_idempotency_key');
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : null) as { input?: unknown; session_id?: unknown } | null;
    if (!body) {
      sendError(res, 400, 'Invalid JSON');
      return;
    }
    const input = typeof body.input === 'string' ? body.input : '';
    if (!input) {
      sendError(res, 400, "Missing 'input' field");
      return;
    }
    const fingerprint = JSON.stringify(body);
    if (key) {
      const seen = store.idempotency.get(key);
      if (seen) {
        if (seen.fingerprint !== fingerprint) {
          sendError(res, 409, 'Idempotency-Key was already used with a different request payload', 'idempotency_key_conflict');
          return;
        }
        const run = store.runs.get(seen.runId)!;
        sendJson(res, 202, { run_id: run.id, status: run.status, replayed: true }, { 'Idempotency-Replayed': 'true' });
        return;
      }
    }
    if (store.activeRuns() >= store.maxConcurrentRuns) {
      sendError(res, 429, 'Too many concurrent runs', 'rate_limit_exceeded');
      return;
    }
    const sessionId = typeof body.session_id === 'string' && body.session_id ? body.session_id : null;
    if (sessionId !== null && store.fenced.has(sessionId)) {
      // A run addressed to a deleted session (HS-R0 capture runs-start-error-deleted-session.json)
      sendError(res, 409, 'not_found', 'not_found');
      return;
    }
    const run = store.startRun(sessionId, input);
    if (key) store.idempotency.set(key, { fingerprint, runId: run.id });
    sendJson(res, 202, { run_id: run.id, status: 'started', replayed: false });
  });

  fake.route('GET', '/v1/runs/:runId', (req, res) => {
    const run = store.runs.get(req.params.runId);
    if (!run) {
      sendError(res, 404, `Run not found: ${req.params.runId}`, 'run_not_found');
      return;
    }
    sendJson(res, 200, statusJson(run));
  });

  fake.route('POST', '/v1/runs/:runId/stop', (req, res) => {
    const run = store.runs.get(req.params.runId);
    if (!run) {
      sendError(res, 404, `Run not found: ${req.params.runId}`, 'run_not_found');
      return;
    }
    if (run.status !== 'running' && run.status !== 'waiting_for_approval' && run.status !== 'stopping') {
      sendJson(res, 200, statusJson(run));
      return;
    }
    store.stop(run);
    sendJson(res, 200, { run_id: run.id, status: 'stopping' });
  });

  fake.route('GET', '/v1/runs/:runId/events', (req, res) => {
    const run = store.runs.get(req.params.runId);
    if (!run || run.streamForgotten) {
      sendError(res, 404, `Run not found: ${req.params.runId}`, 'run_not_found');
      return;
    }
    const rawLast = req.headers['last-event-id'] ?? req.query.get('last_seq');
    const lastSeq = typeof rawLast === 'string' && /^-?\d+$/.test(rawLast.trim()) ? Math.max(-1, Number(rawLast)) : -1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    stream(res, run, lastSeq, typeof rawLast === 'string');
  });

  function stream(res: http.ServerResponse, run: FakeRun, lastSeq: number, cursorSent: boolean): void {
    // Writes go out one after another; with `chunkFrames` each frame is cut into byte pieces
    // written a few ms apart, so the client sees lines and UTF-8 characters split across reads.
    let chain = Promise.resolve();
    let open = true;
    const write = (text: string) => {
      chain = chain.then(async () => {
        if (!open) return;
        if (!store.chunkFrames) {
          res.write(text);
          return;
        }
        const bytes = Buffer.from(text, 'utf8');
        const cuts = [Math.floor(bytes.length / 3), Math.floor((2 * bytes.length) / 3) + 1];
        let from = 0;
        for (const cut of [...cuts, bytes.length]) {
          if (!open) return;
          res.write(bytes.subarray(from, cut));
          from = cut;
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
      });
    };
    const end = () => {
      chain = chain.then(() => {
        if (open) res.end();
        open = false;
      });
    };
    const keepalive = setInterval(() => write(': keepalive\n\n'), store.keepaliveMs);
    const cleanup = () => {
      open = false;
      clearInterval(keepalive);
      run.subscribers.delete(onItem);
    };
    const onItem = (item: StreamItem) => {
      if (item === 'drop') {
        cleanup();
        res.destroy();
        return;
      }
      if (item === 'end') {
        write(': stream closed\n\n');
        end();
        run.subscribers.delete(onItem);
        clearInterval(keepalive);
        return;
      }
      if (item.seq > lastSeq) write(frameOf(item.seq, item.payload));
    };
    res.on('close', cleanup);
    write(': open\n\n');
    const replay = run.backlog.filter((item) => item.seq > lastSeq);
    if (replay.length > 0 && replay[0].seq > lastSeq + 1) {
      const truncation = {
        event: 'replay.truncated', run_id: run.id, timestamp: Date.now() / 1000,
        oldest_retained_seq: replay[0].seq, ...(cursorSent ? { requested_seq: lastSeq } : {}),
      };
      write(`data: ${JSON.stringify(truncation)}\n\n`);
    }
    for (const item of run.backlog) {
      if (item.seq > lastSeq) write(frameOf(item.seq, item.payload));
    }
    if (run.status !== 'running' && run.status !== 'waiting_for_approval' && run.status !== 'stopping') {
      write(': stream closed\n\n');
      end();
      clearInterval(keepalive);
      return;
    }
    run.subscribers.add(onItem);
  }
}
