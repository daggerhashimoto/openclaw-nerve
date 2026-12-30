/*
 * The tiles and the drop area are adapted from Attachment Preview and Drop Zone of TUFFUI
 * (https://tuffui.com), MIT License, Copyright (c) 2026 TUFFUI contributors.
 * The license is in public/licenses/tuffui.txt.
 */
import { Check, FileText, FileUp } from 'lucide-react';
import type { MouseEvent } from 'react';
import { Meter } from '@/components/ui/Meter';
import { ToolButton } from '@/components/ui/ToolButton';
import type { StagedAttachment } from '../composerDrafts';
import { fileTypeLabel } from '../gatewayAttachments';
import { isPending } from './attachmentWords';
import { formatFileSize } from './staging';

/** A longer name for a kind of file does not fit in the place of the picture. */
const MAX_KIND = 5;

/** The path of a file from the workspace, when it says more than the name does. */
function pathOf({ origin, relativePath, file }: StagedAttachment): string | undefined {
  return origin === 'server_path' && relativePath && relativePath.split('/').filter(Boolean).pop() !== file.name ? relativePath : undefined;
}

/** A button that leaves with its press would take the focus of the keyboard with it: the file's other button, or the next file, gets it. */
function keepFocus({ detail, currentTarget }: MouseEvent<HTMLButtonElement>, leaves: 'button' | 'file', onNone: () => void) {
  if (detail !== 0) return;
  const tile = currentTarget.closest('li');
  const next = leaves === 'button' ? tile : tile?.nextElementSibling ?? tile?.previousElementSibling;
  const button = next?.querySelector<HTMLElement>('[data-file-out]');
  if (button) button.focus();
  else onNone();
}

function Picture({ item, onFailed }: { item: StagedAttachment; onFailed: () => void }) {
  if (item.previewUrl) return <img className="file-tile-picture" src={item.previewUrl} alt={item.file.name} onError={onFailed} />;
  const kind = fileTypeLabel(item.file);
  return (
    <span className="file-tile-picture">
      {kind.length <= MAX_KIND ? <span className="file-tile-kind">{kind}</span> : <FileText aria-hidden="true" />}
    </span>
  );
}

function Standing({ item, sending }: { item: StagedAttachment; sending: boolean }) {
  const { stage, uploaded, error, file, origin } = item;
  // A file of the workspace has no size before the server looked it up
  const size = origin === 'server_path' && stage ? null : <span className="type-mono">{formatFileSize(file.size)}</span>;
  if (sending) return <span className="file-tile-state" data-tone="work">Sending…</span>;
  if (stage === 'failed' || stage === 'refused') {
    return <span role="alert" className="file-tile-state" data-tone="failed">{error ?? 'Upload failed'}</span>;
  }
  if (stage === 'uploading' && uploaded !== undefined) {
    return <span className="file-tile-state" data-tone="work">Uploading · {uploaded}% of {size}</span>;
  }
  if (stage) {
    return <span className="file-tile-state" data-tone="work">{stage === 'uploading' ? 'Uploading…' : 'Preparing…'}{size && <> · {size}</>}</span>;
  }
  return (
    <span className="file-tile-state" data-tone="ready">
      <Check aria-hidden="true" />Ready · {size}
      {origin === 'server_path' && <> · <span>Local file</span></>}
      {item.previewFailed && <> · <span>Preview unavailable</span></>}
    </span>
  );
}

interface AttachedFilesProps {
  items: StagedAttachment[];
  /** The files of the message that is going out: nothing can be done with them until it has an answer. */
  sendingIds?: ReadonlySet<string>;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onPreviewFailed: (id: string) => void;
  /** The keyboard was on the last file, and it is gone. */
  onEmptied?: () => void;
}

/** The files of the message, one tile each. A tile says whether its file is ready to go along, and why not. */
export function AttachedFiles({ items, sendingIds, onRemove, onRetry, onPreviewFailed, onEmptied = () => {} }: AttachedFilesProps) {
  if (items.length === 0) return null;
  return (
    <ul className="box-files" aria-label="Attached files">
      {items.map((item) => {
        const { id, file, stage, uploaded } = item;
        const sending = Boolean(sendingIds?.has(id));
        const wrong = stage === 'failed' || stage === 'refused';
        const out = isPending(item) ? 'Cancel' : 'Remove';
        return (
          <li key={id} className="file-tile" data-attachment-state={sending ? 'sending' : wrong ? 'error' : stage ?? 'ready'}>
            <Picture item={item} onFailed={() => onPreviewFailed(id)} />
            <div className="file-tile-words">
              <span className="file-tile-name" title={pathOf(item) ?? file.name}>{file.name}</span>
              <Standing item={item} sending={sending} />
              {stage === 'uploading' && uploaded !== undefined && (
                <div
                  role="progressbar"
                  aria-label={`Uploading ${file.name}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={uploaded}
                  className="file-tile-bar"
                >
                  <Meter percent={uploaded} tone="operator" />
                </div>
              )}
            </div>
            {!sending && stage === 'failed' && item.source && (
              <ToolButton
                className="file-tile-retry"
                label={`Retry ${file.name}`}
                word="Retry"
                onClick={(event) => { keepFocus(event, 'button', onEmptied); onRetry(id); }}
              />
            )}
            {!sending && (
              <ToolButton
                data-file-out=""
                label={`${out} ${file.name}`}
                word={out}
                onClick={(event) => { keepFocus(event, 'file', onEmptied); onRemove(id); }}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Lies over the box while files are held above it, so that nothing below moves. */
export function DropArea() {
  return (
    <div className="box-drop">
      <FileUp aria-hidden="true" />
      Drop files here
    </div>
  );
}
