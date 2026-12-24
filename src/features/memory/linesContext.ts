import { createContext, type ReactNode } from 'react';
import type { OpenPlace } from './memoryDrafts';
import type { NotesFileName } from './notesApi';
import type { NotesSection } from './notesFile';

/** What every line of the page needs. It changes when a box opens, not while somebody types. */
export interface LinesPage {
  agentId: string;
  agentName: string;
  words: readonly string[];
  open: OpenPlace | null;
  trouble: ReactNode;
  saving: boolean;
  /** The line that was just written, or that somebody looks for. */
  fresh: string | null;
  /** Whether the box that shows now was just opened by somebody. It is true once. */
  takesFocus: () => boolean;
  onOpen: (key: string) => void;
  onSave: (event: { detail: number }) => void;
  onCancel: () => void;
  onForget: (event: { detail: number }) => void;
  onAddLine: (file: NotesFileName, section: NotesSection) => void;
  /** Opens the section, or the file it is in, as text. */
  onEditText: (file: NotesFileName, section: NotesSection, event: { detail: number }) => void;
  onOpenPath?: (path: string) => void;
}

export const LinesContext = createContext<LinesPage | null>(null);
