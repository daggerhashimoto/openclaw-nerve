// Workspace paths are relative. Escape only names that would collide with
// non-file tabs so existing persisted selections remain valid.
export function fileTabId(path: string): string {
  return path === 'chat' || path.startsWith('bead:') ? '/' + path : path;
}

export function tabFilePath(id: string): string | undefined {
  if (id === 'chat' || id.startsWith('bead:')) return undefined;
  return id.startsWith('/') ? id.slice(1) : id;
}
