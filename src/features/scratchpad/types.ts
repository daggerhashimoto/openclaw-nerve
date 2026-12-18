/** A note as the server keeps it. Mirrors `server/lib/scratchpad-store.ts`. */
export interface Note {
  id: string;
  text: string;
  pinned: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Counts changes of the text only. */
  version: number;
}

/** A note written on this device that the server has not confirmed yet. */
export interface OutboxNote {
  id: string;
  text: string;
  createdAt: number;
  /** Set when the server turned it down, so it is not sent again until the operator asks. */
  refused?: boolean;
}

/** Text being changed, kept until it is saved or thrown away. */
export interface NoteEdit {
  text: string;
  /** The note's text and version when the edit began. */
  baseText: string;
  version: number;
}

export interface NotePatch {
  text?: string;
  version?: number;
  pinned?: boolean;
  archived?: boolean;
}

/** The longest note, in UTF-16 units, as on the server. */
export const NOTE_TEXT_MAX = 20_000;
