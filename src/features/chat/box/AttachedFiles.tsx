import { FileText, X } from 'lucide-react';
import { ToolButton } from '@/components/ui/ToolButton';
import type { StagedAttachment } from '../composerDrafts';
import { fileTypeLabel } from '../gatewayAttachments';
import { formatFileSize } from './staging';

function whereFrom(item: StagedAttachment): string {
  if (item.origin === 'server_path') return 'Local file';
  return item.mode === 'gateway_attachment' ? fileTypeLabel(item.file) : 'Upload';
}

/** The path of a file from the workspace, when it says more than the name does. */
function pathOf({ origin, relativePath, file }: StagedAttachment): string | undefined {
  return origin === 'server_path' && relativePath && relativePath.split('/').filter(Boolean).pop() !== file.name ? relativePath : undefined;
}

/** The files that go with the message, one chip each. What is wrong with one stands in its chip. */
export function AttachedFiles({ items, onRemove, onPreviewFailed }: {
  items: StagedAttachment[];
  onRemove: (id: string) => void;
  onPreviewFailed: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="box-files" aria-label="Attached files">
      {items.map((item) => (
        <li key={item.id} className="file-chip" data-attachment-state={item.error ? 'error' : undefined}>
          {item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.file.name}
              onError={() => { if (item.origin === 'server_path') onPreviewFailed(item.id); }}
            />
          ) : <span className="file-chip-icon"><FileText aria-hidden="true" /></span>}
          <span className="file-chip-words">
            <span className="file-chip-name" title={pathOf(item) ?? item.file.name}>{item.file.name}</span>
            {item.error
              ? <span role="alert" className="file-chip-error">{item.error}</span>
              : (
                <span className="file-chip-facts">
                  <span className="type-mono">{formatFileSize(item.file.size)}</span>{' '}
                  <span>{whereFrom(item)}</span>
                  {item.previewFailed && <span> Preview unavailable</span>}
                </span>
              )}
          </span>
          <ToolButton icon={X} label={`Remove ${item.file.name}`} title="Remove" onClick={() => onRemove(item.id)} />
        </li>
      ))}
    </ul>
  );
}
