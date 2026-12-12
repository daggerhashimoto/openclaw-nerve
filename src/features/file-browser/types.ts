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
  /** Mtime from last load/save (for conflict detection). */
  mtime: number;
  /** Loading state (initial fetch). */
  loading: boolean;
  /** Error message if fetch failed. */
  error?: string;
  /** HTTP status of the failed read, when the server answered. A 413 means the file is over the size limit, so a retry cannot work. */
  errorStatus?: number;
  /** The file changed on disk while this tab had unsaved edits, which were kept, or a save of them met a newer version. */
  changedOnDisk?: boolean;
  /** Why the last save the operator asked for failed (not a conflict). The edits stay; the next edit or save clears it. */
  saveError?: string;
  /** Version counter for raw asset viewers (images, PDFs, video, audio) to trigger remount. */
  viewerVersion?: number;
}
