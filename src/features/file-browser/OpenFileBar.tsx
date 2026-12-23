import { useState } from 'react';
import { FileDiff, Save } from 'lucide-react';
import { RuleNode } from '@/components/ui/Diamond';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import type { OpenFile } from './types';
import { isRawAssetFile } from './utils/fileTypes';
import './open-files.css';

interface OpenFileBarProps {
  file: OpenFile;
  comparing: boolean;
  onCompare: () => void;
  onSave: () => void;
  onFolder?: (path: string) => void;
  /** Receives the place for what belongs to one kind of file, such as Preview and Edit. */
  slot?: (element: HTMLElement | null) => void;
}

function statusOf(file: OpenFile, raw: boolean): string {
  if (file.loading) return 'Opening…';
  if (file.error) return 'Unavailable';
  if (file.changedOnDisk) return 'Changed on disk';
  if (raw) return 'Read only · No text comparison';
  if (file.locked) return 'Read only';
  if (file.saveError) return 'Save failed';
  return file.dirty ? 'Unsaved' : 'Saved';
}

/** Where the open file lies, whether it is saved, and what can be done with it. */
export function OpenFileBar({ file, comparing, onCompare, onSave, onFolder, slot }: OpenFileBarProps) {
  const [expanded, setExpanded] = useState(false);
  const folders = file.path.split('/').slice(0, -1);
  const raw = isRawAssetFile(file.name);
  const viewOnly = raw || file.locked;
  const failed = Boolean(file.error || file.saveError) && !file.loading;

  return (
    <div className="open-file-bar" data-column-head data-expanded={expanded || undefined}>
      <nav aria-label="File location" title={file.path} className="type-mono">
        {folders.map((folder, i) => {
          if (!expanded && i > 0 && i < folders.length - 1) {
            return i === 1 ? (
              <span key={i}>
                <WordButton aria-label="Show full path" onClick={() => setExpanded(true)}>…</WordButton>/
              </span>
            ) : null;
          }
          const path = folders.slice(0, i + 1).join('/');
          return (
            <span key={i}>
              <button type="button" className="open-file-folder" title={path} onClick={() => onFolder?.(path)}>{folder}</button>/
            </span>
          );
        })}
        <strong>{file.name}</strong>
      </nav>
      <span role="status" className={failed ? 'type-small text-red-text' : 'type-small'} data-dirty={file.dirty || undefined}>
        {statusOf(file, raw)}
      </span>
      <span ref={slot} className="contents" />
      {file.dirty && !viewOnly && (
        <div className="open-file-tools">
          <Button size="small" title="Compare with last save" aria-pressed={comparing} onClick={onCompare}>
            <FileDiff aria-hidden="true" />{comparing ? 'Editor' : 'Changes'}
          </Button>
          <Button size="small" variant="main" disabled={file.changedOnDisk} onClick={onSave}>
            <Save aria-hidden="true" />Save
          </Button>
        </div>
      )}
      <RuleNode className="center-node top-[calc(100%+0.5px)]" />
    </div>
  );
}
