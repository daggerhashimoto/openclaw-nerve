import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { LockKeyhole, X } from 'lucide-react';
import { Diamond, RuleNode } from '@/components/ui/Diamond';
import type { OpenBeadTab } from '@/features/beads';
import { fileTabId } from './fileTabId';
import type { OpenFile } from './types';
import './open-files.css';

interface EditorTabBarProps {
  activeTab: string;
  openFiles: OpenFile[];
  openBeads?: OpenBeadTab[];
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

/**
 * The chat, the open files and the open beads as tabs above the chat. Chat is always the first.
 * With nothing open but the chat there is no strip.
 */
export function EditorTabBar({ activeTab, openFiles, openBeads = [], onSelectTab, onCloseTab }: EditorTabBarProps) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTab, openFiles.length, openBeads.length]);

  if (openFiles.length === 0 && openBeads.length === 0) return null;

  const tabs = [
    { id: 'chat', label: 'Chat', path: 'Chat', parent: '', dirty: false, locked: false },
    ...openFiles.map(f => ({ id: fileTabId(f.path), label: f.name, path: f.path, parent: suffix(f, openFiles), dirty: f.dirty, locked: f.locked })),
    ...openBeads.map(b => ({ id: b.id, label: b.name, path: b.beadId, parent: '', dirty: false, locked: false })),
  ];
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
    <div className="open-tabs-place">
      <div className="open-tabs" ref={strip} role="tablist" aria-label="Open files">
        {tabs.map(({ id, label, path, parent, dirty, locked }, index) => {
          const open = id === activeTab;
          return (
            <div key={id} className="open-tab" data-open={open || undefined} role="presentation">
              <button
                type="button"
                role="tab"
                id={'tab-' + id}
                aria-controls={'tabpanel-' + id}
                aria-selected={open}
                title={path}
                tabIndex={open ? 0 : -1}
                aria-label={[path, dirty && 'Unsaved changes', locked && 'Read only'].filter(Boolean).join(', ')}
                onKeyDown={e => move(e, index)}
                onClick={() => onSelectTab(id)}
                onMouseDown={e => {
                  if (index && e.button === 1) {
                    e.preventDefault();
                    onCloseTab(id);
                  }
                }}
              >
                {locked && <LockKeyhole aria-hidden="true" />}
                <span className="open-tab-name">{label}</span>
                {parent && <small>{parent}</small>}
                {dirty && <Diamond state="mark" size={5} className="open-tab-changed" />}
                {open && <Diamond state="picked" className="open-tab-mark" />}
              </button>
              {index !== 0 && (
                <button type="button" className="open-tab-close" tabIndex={-1} aria-label={'Close ' + path} title="Close" onClick={() => onCloseTab(id)}>
                  <X aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <RuleNode className="center-node top-[calc(100%-0.5px)]" />
    </div>
  );
}
