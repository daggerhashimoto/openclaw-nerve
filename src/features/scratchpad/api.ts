import type { Note, NotePatch, OutboxNote } from './types';

const NOTES_URL = '/api/scratchpad/notes';
const TIMEOUT_MS = 15_000;

export interface NoteSnapshot {
  note: Note;
  revision: number;
  changed: boolean;
}

/** What became of a request. `retry` means nobody can say it was done, so it has to be asked again. */
export type ApiResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'conflict'; value: NoteSnapshot }
  | { kind: 'deleted' }
  | { kind: 'refused' }
  | { kind: 'unreadable' }
  | { kind: 'retry'; afterMs?: number };

function isNote(value: unknown): value is Note {
  const note = value as Partial<Note> | null;
  return typeof note?.id === 'string' && typeof note.text === 'string' && typeof note.version === 'number';
}

function asSnapshot(note: unknown, revision: unknown, changed: boolean): NoteSnapshot | null {
  return isNote(note) && typeof revision === 'number' ? { note, revision, changed } : null;
}

async function request<T>(
  method: string,
  url: string,
  body: unknown,
  read: (data: Record<string, unknown>, status: number) => T | null,
): Promise<ApiResult<T>> {
  let res: Response;
  let data: Record<string, unknown> | null;
  try {
    res = await fetch(url, {
      method,
      credentials: 'include',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    data = await res.json().catch(() => null) as Record<string, unknown> | null;
  } catch {
    return { kind: 'retry' };
  }
  if (res.ok) {
    // A proxy or a hotel Wi-Fi page can answer 200 as well. Only Nerve's own answer counts.
    const value = data && read(data, res.status);
    return value ? { kind: 'ok', value } : { kind: 'retry' };
  }
  const latest = res.status === 409 && asSnapshot(data?.latest, data?.revision, false);
  if (latest) return { kind: 'conflict', value: latest };
  if ((res.status === 404 && data?.error === 'not_found') || (res.status === 410 && data?.error === 'deleted')) {
    return { kind: 'deleted' };
  }
  if (res.status === 503 && data?.error === 'store_unreadable') return { kind: 'unreadable' };
  if ((res.status === 400 && data?.error === 'validation_error') || res.status === 413) return { kind: 'refused' };
  const seconds = Number(res.headers.get('Retry-After'));
  return { kind: 'retry', afterMs: seconds > 0 ? seconds * 1000 : undefined };
}

export function listNotes(): Promise<ApiResult<{ notes: Note[]; revision: number }>> {
  return request('GET', NOTES_URL, undefined, ({ notes, revision }) => (
    Array.isArray(notes) && notes.every(isNote) && typeof revision === 'number' ? { notes, revision } : null
  ));
}

export function createNote({ id, text, createdAt }: OutboxNote): Promise<ApiResult<NoteSnapshot>> {
  return request('POST', NOTES_URL, { id, text, createdAt }, ({ note, revision }, status) => {
    const snapshot = asSnapshot(note, revision, status === 201);
    return snapshot?.note.id === id ? snapshot : null;
  });
}

export function updateNote(id: string, patch: NotePatch): Promise<ApiResult<NoteSnapshot>> {
  return request('PATCH', `${NOTES_URL}/${encodeURIComponent(id)}`, patch, ({ note, revision, changed }) => (
    asSnapshot(note, revision, changed === true)
  ));
}

export function deleteNote(id: string, version: number): Promise<ApiResult<true>> {
  return request('DELETE', `${NOTES_URL}/${encodeURIComponent(id)}?version=${version}`, undefined, ({ ok }) => ok === true || null);
}
