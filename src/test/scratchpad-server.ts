import type { Note } from '@/features/scratchpad/types';

/**
 * Nerve's note routes in a few lines, for tests. Answers can be held back, lost after the server
 * did the work, or replaced, which is where notes get lost or copied.
 */
export function createTestServer() {
  let notes: Note[] = [];
  let deleted: string[] = [];
  let revision = 0;
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const server = {
    online: true,
    /** The server does the work but the answer never arrives. */
    loseAnswers: false,
    /** Answers every request with this instead. */
    replyWith: null as null | (() => Response),
    requests,
    get notes() { return notes; },
    get revision() { return revision; },
    sent: (method: string) => requests.filter((request) => request.method === method),
    /** A change made on another device, with the event it causes. */
    change(next: Note | { deletedId: string }) {
      revision += 1;
      if ('deletedId' in next) {
        notes = notes.filter((note) => note.id !== next.deletedId);
        deleted.push(next.deletedId);
        return { event: 'scratchpad.changed', data: { revision, deletedId: next.deletedId } };
      }
      notes = [...notes.filter((note) => note.id !== next.id), next];
      return { event: 'scratchpad.changed', data: { revision, note: next } };
    },
    reset(next: Note[]) {
      notes = next;
      deleted = [];
      revision = 0;
    },
    async fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
      const url = new URL(String(input), 'http://nerve.test');
      if (!url.pathname.startsWith('/api/scratchpad/')) return Response.json({});
      if (!server.online) throw new TypeError('Failed to fetch');
      const method = init.method ?? 'GET';
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      requests.push({ method, path: url.pathname, body });
      const response = server.replyWith?.() ?? handle(method, url, body);
      if (server.loseAnswers) throw new TypeError('Connection lost');
      return response;
    },
  };

  function handle(method: string, url: URL, body: Record<string, unknown>): Response {
    if (method === 'GET') return Response.json({ notes, revision });
    const id = method === 'POST' ? String(body.id) : url.pathname.split('/').at(-1)!;
    const note = notes.find((other) => other.id === id);
    if (deleted.includes(id)) return method === 'DELETE' ? Response.json({ ok: true }) : Response.json({ error: 'deleted' }, { status: 410 });
    if (method === 'POST') {
      if (note) return Response.json({ note, revision });
      const created = makeNote({ id, text: String(body.text), createdAt: Number(body.createdAt) });
      notes = [...notes, created];
      revision += 1;
      return Response.json({ note: created, revision }, { status: 201 });
    }
    if (!note) return Response.json({ error: 'not_found' }, { status: 404 });
    const version = method === 'DELETE' ? Number(url.searchParams.get('version')) : body.version;
    const newText = method === 'DELETE' || (body.text !== undefined && body.text !== note.text);
    if (newText && version !== note.version) {
      return Response.json({ error: 'version_conflict', latest: note, revision }, { status: 409 });
    }
    revision += 1;
    if (method === 'DELETE') {
      notes = notes.filter((other) => other !== note);
      deleted.push(id);
      return Response.json({ ok: true });
    }
    const changed: Note = {
      ...note,
      text: String(body.text ?? note.text),
      version: newText ? note.version + 1 : note.version,
      pinned: Boolean(body.pinned ?? note.pinned),
      archivedAt: body.archived === undefined ? note.archivedAt : body.archived ? 1 : null,
    };
    notes = notes.map((other) => (other === note ? changed : other));
    return Response.json({ note: changed, revision });
  }

  return server;
}

let madeNotes = 0;

export function makeNote(note: Partial<Note> = {}): Note {
  madeNotes += 1;
  return { id: `note-${madeNotes}`, text: `Note ${madeNotes}`, pinned: false, archivedAt: null, createdAt: madeNotes, updatedAt: madeNotes, version: 1, ...note };
}
