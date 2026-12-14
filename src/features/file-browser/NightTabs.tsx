import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, FileDiff, FolderOpen, LockKeyhole, MessageSquare, Save, X } from 'lucide-react';
import type { OpenFile } from './types';
import type { OpenBeadTab } from '@/features/beads';
import { isRawAssetFile } from './utils/fileTypes';
import { fileTabId } from './fileTabId';
import './night-files.css';

interface TabsProps {
  activeTab: string;
  openFiles: OpenFile[];
  openBeads: OpenBeadTab[];
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
}

/** Use the shortest parent suffix that disambiguates two identically named files. */
function suffix(file: OpenFile, files: OpenFile[]) {
  const others = files.filter(other => other.name === file.name && other.path !== file.path);
  if (!others.length) return '';
  const parts = file.path.split('/').slice(0, -1);
  for (let n = 1; n <= parts.length; n++) {
    const parent = parts.slice(-n).join('/');
    if (others.every(other => other.path.split('/').slice(0, -1).slice(-n).join('/') !== parent)) {
      return parent;
    }
  }
  return '/' + parts.join('/');
}

export function NightTabs({ activeTab, openFiles, openBeads, onSelectTab, onCloseTab }: TabsProps) {
  const strip = useRef<HTMLDivElement>(null);
  const tabs = [
    { id: 'chat', label: 'Chat', path: 'Chat', parent: '', dirty: false, locked: false },
    ...openFiles.map(f => ({ id: fileTabId(f.path), label: f.name, path: f.path, parent: suffix(f, openFiles), dirty: f.dirty, locked: f.locked })),
    ...openBeads.map(b => ({ id: b.id, label: b.name, path: b.beadId, parent: '', dirty: false, locked: false })),
  ];
  useLayoutEffect(() => {
    strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTab, openFiles.length, openBeads.length]);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const end = tabs.length - 1;
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft'
      ? (index + end) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? end : -1;
    if (event.key === 'Delete' && index) {
      event.preventDefault();
      onCloseTab(tabs[index].id);
      return;
    }
    if (next < 0) return;
    event.preventDefault();
    onSelectTab(tabs[next].id);
    strip.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
  };
  return (
    <div className="night-tabs" ref={strip} role="tablist" aria-label="Open files">
      {tabs.map(({ id, label, path, parent, dirty, locked }, index) => (
        <div key={id} className="night-file-tab" data-current={id === activeTab || undefined} role="presentation">
          <button type="button" role="tab" id={'tab-' + id} aria-controls={'tabpanel-' + id}
            aria-selected={id === activeTab} title={path} tabIndex={id === activeTab ? 0 : -1}
            aria-label={[path, dirty && 'Unsaved changes', locked && 'Read only'].filter(Boolean).join(', ')}
            onKeyDown={e => move(e, index)} onClick={() => onSelectTab(id)}
            onMouseDown={e => { if (index && e.button === 1) { e.preventDefault(); onCloseTab(id); } }}>
            {index === 0 && <MessageSquare size={14} />}
            {locked && <LockKeyhole size={12} />}
            {dirty && <i aria-hidden="true" />}
            <span>{label}</span>
            {parent && <small>{parent}</small>}
          </button>
          {index !== 0 && <button type="button" tabIndex={-1} aria-label={'Close ' + path} onClick={() => onCloseTab(id)}>
            <X size={13} />
          </button>}
        </div>
      ))}
    </div>
  );
}

export function NightFileBar({ file, comparing, onCompare, onSave, onFolder }: {
  file: OpenFile;
  comparing: boolean;
  onCompare: () => void;
  onSave: () => void;
  onFolder?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const folders = file.path.split('/').slice(0, -1);
  const raw = isRawAssetFile(file.name);
  const viewOnly = raw || file.locked;
  const status = file.loading ? 'Opening…' : file.error ? 'Unavailable' : file.changedOnDisk ? 'Changed on disk'
    : raw ? 'Read only · No text comparison' : viewOnly ? 'Read only' : file.saveError ? 'Save failed' : file.dirty ? 'Unsaved' : 'Saved';
  return (
    <div className="night-file-bar">
      <nav aria-label="File location" title={file.path} data-expanded={expanded || undefined}>
        <FolderOpen size={14} aria-hidden="true" />
        {folders.map((folder, i) => {
          if (!expanded && i > 0 && i < folders.length - 1) {
            return i === 1 ? <button type="button" key={i} aria-label="Show full path" onClick={() => setExpanded(true)}>…</button> : null;
          }
          const path = folders.slice(0, i + 1).join('/');
          return <span key={i}><button type="button" title={path} onClick={() => onFolder?.(path)}>{folder}</button><ChevronRight size={12} /></span>;
        })}
        <strong>{file.name}</strong>
      </nav>
      <span role="status" data-dirty={file.dirty || undefined}>{status}</span>
      {file.dirty && !viewOnly && (
        <div>
          <button type="button" title="Compare with last save" aria-pressed={comparing} onClick={onCompare}>
            <FileDiff size={14} />{comparing ? 'Editor' : 'Changes'}
          </button>
          <button type="button" disabled={file.changedOnDisk} onClick={onSave}><Save size={14} />Save</button>
        </div>
      )}
    </div>
  );
}
