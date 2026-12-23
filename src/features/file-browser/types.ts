/** File tree entry returned by the server. */
export interface TreeEntry {
  name: string;
  /** Relative path from workspace root. */
  path: string;
  type: 'file' | 'directory';
  /** Bytes, files only. */
  size?: number;
  /** Epoch ms. */
  mtime?: number;
  /** True for binary files (non-editable). */
  binary?: boolean;
  /** Directory children — null = not loaded yet, [] = empty. */
  children?: TreeEntry[] | null;
  /** Set when the recursive listing of this directory was truncated by the response budget. */
  childrenTruncated?: boolean;
  /** Cursor to resume the child listing at via `?path=<this.path>&cursor=<childrenNextCursor>`. */
  childrenNextCursor?: string;
}

/** An open file tab in the editor. */
export interface OpenFile {
  path: string;
  name: string;
  content: string;
  /** Last saved content, for dirty detection. */
  savedContent: string;
  /** The workspace used by the read. Keep mine skips the version check only. */
  source?: 'local' | 'gateway';
  dirty: boolean;
  locked: boolean;
  /** Mtime from last load/save (for conflict detection). Null when there is no such file any more. */
  mtime: number | null;
  /** Loading state (initial fetch). */
  loading: boolean;
  /** Error message if fetch failed. */
  error?: string;
  /** HTTP status of the failed read, when the server answered. A 413 means the file is over the size limit, so a retry cannot work. */
  errorStatus?: number;
  /** The file changed on disk while this tab had unsaved edits, which were kept, or a save of them met a newer version. */
  changedOnDisk?: boolean;
  /** Counts what was noticed on disk meanwhile, so the notice reads the newest version. */
  diskChanges?: number;
  /** It was a save that met the newer version. */
  changedAtSave?: boolean;
  /** Counts how often `content` was set by something else than the tab's own editor, which then takes it over. */
  contentSet?: number;
  /** Why the last save the operator asked for failed (not a conflict). The edits stay; the next edit or save clears it. */
  saveError?: string;
  /** Version counter for raw asset viewers (images, PDFs, video, audio) to trigger remount. */
  viewerVersion?: number;
}

/** What stands on disk while a tab holds unsaved edits of an older version. */
export interface DiskVersion {
  /** Empty when the file is gone. */
  content: string;
  mtime: number | null;
  source?: OpenFile['source'];
}
