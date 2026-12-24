/**
 * What stands above a file tab with unsaved edits when its file has a newer version on disk. It reads
 * that version, says which lines are different, and lets somebody choose. The notice itself is the one
 * of the side panel's editor.
 */

import { useEffect, useMemo, useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { ChangeNotice } from '@/features/workspace/editor/ChangeNotice';
import { loadReason } from '@/features/workspace/panel/loadReason';
import { changeNotice } from '@/lib/text/lineChanges';
import { mergeTexts } from '@/lib/text/mergeText';
import type { DiskVersion, OpenFile } from './types';

type Read = { about: string; disk: DiskVersion; failed?: undefined } | { about: string; disk?: undefined; failed: string };

/** The version on disk. It is read again for every change that was noticed. */
function useDiskVersion(path: string, agentId: string, changes: number): { read: Read | null; retry: () => void } {
  const [read, setRead] = useState<Read | null>(null);
  const [tries, setTries] = useState(0);
  const about = JSON.stringify([agentId, path]);
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<Read> => {
      try {
        const res = await fetch(`/api/files/read?${new URLSearchParams({ path, agentId })}`, { signal: controller.signal });
        const data = await res.json().catch(() => null) as { ok?: boolean; content?: string; mtime?: number; remoteWorkspace?: boolean; error?: string } | null;
        if (res.status === 404) return { about, disk: { content: '', mtime: null } };
        if (!res.ok || !data?.ok || typeof data.content !== 'string') return { about, failed: loadReason(data?.error ?? `HTTP ${res.status}`) };
        return { about, disk: { content: data.content, mtime: data.mtime ?? null, source: data.remoteWorkspace ? 'gateway' : 'local' } };
      } catch (error) {
        return { about, failed: loadReason(error) };
      }
    };
    void load().then((next) => { if (!controller.signal.aborted) setRead(next); });
    return () => controller.abort();
  }, [path, agentId, about, changes, tries]);
  return { read: read?.about === about ? read : null, retry: () => setTries((count) => count + 1) };
}

export interface FileChangeNoticeProps {
  file: OpenFile;
  agentId: string;
  /** The agent whose workspace it is, while it works. */
  by?: string | null;
  /** Goes on from the version on disk: with `content`, or with what is in the tab. */
  onGoOn: (path: string, disk: DiskVersion, content?: string) => void;
  onTakeNew: (path: string) => void;
  onSave: (path: string) => void;
}

export function FileChangeNotice({ file, agentId, by, onGoOn, onTakeNew, onSave }: FileChangeNoticeProps) {
  const { path, content, savedContent, diskChanges = 0, changedAtSave = false } = file;
  const { read, retry } = useDiskVersion(path, agentId, diskChanges);
  // Who worked when it changed, also when that agent is done by now
  const [who] = useState(by ?? null);
  const disk = read?.disk;
  const gone = disk?.mtime === null;
  const change = useMemo(() => (disk ? changeNotice(savedContent, content, disk.content) : null), [disk, savedContent, content]);

  // Another version of the same text, or the text that is in the tab: there is nothing to choose
  const settled = disk !== undefined && !gone && (disk.content === savedContent || disk.content === content);
  useEffect(() => {
    if (!settled || !disk) return;
    onGoOn(path, disk);
    if (changedAtSave && disk.content !== content) onSave(path);
  }, [settled, disk, path, content, changedAtSave, onGoOn, onSave]);

  if (!read || settled) return null;
  if (!disk) {
    return (
      <ChangeNotice change={null} at={null} by={who}>
        <p>The new version could not be read. {read.failed} <WordButton onClick={retry}>Retry</WordButton></p>
      </ChangeNotice>
    );
  }
  const merged = change && !change.clash && !gone ? mergeTexts(savedContent, content, disk.content) : null;
  return (
    <ChangeNotice
      change={change}
      at={disk.mtime}
      by={who}
      gone={gone}
      onKeepBoth={merged && !merged.clash ? () => onGoOn(path, disk, merged.text) : undefined}
      onKeepMine={() => onGoOn(path, disk)}
      onTakeNew={() => onTakeNew(path)}
    />
  );
}
