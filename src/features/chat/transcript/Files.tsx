import type { UploadAttachmentDescriptor } from '../types';
import { useInboundDownloads } from '../useInboundDownloads';

function sizeInWords(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const [size, unit] = bytes < 1024 * 1024 ? [bytes / 1024, 'KB'] : [bytes / (1024 * 1024), 'MB'];
  return `${size.toFixed(1).replace(/\.0$/, '')} ${unit}`;
}

const HOW: Record<UploadAttachmentDescriptor['mode'], string> = {
  file_reference: 'From this machine',
  gateway_attachment: 'Attached',
  inline: 'Sent with the message',
};

/** The files a message came with: name, size, how it went, and a way to get it back where there is one. */
export function Files({ files }: { files: readonly UploadAttachmentDescriptor[] }) {
  const downloadable = useInboundDownloads(files.some((file) => file.mediaRef));
  return (
    <ul className="files">
      {files.map((file) => (
        <li key={file.id} title={file.reference?.path ?? file.mimeType}>
          <span className="min-w-0 truncate text-foreground">{file.name}</span>
          {(file.sizeBytes > 0 || file.mode !== 'gateway_attachment') && <span className="type-mono">{sizeInWords(file.sizeBytes)}</span>}
          <span>{HOW[file.mode]}</span>
          {downloadable && file.mediaRef && (
            <a
              href={`/api/chat-attachment?ref=${encodeURIComponent(file.mediaRef)}&name=${encodeURIComponent(file.name)}`}
              download={file.name}
              className="word reach"
              data-tone="info"
              aria-label={`Download ${file.name}`}
            >
              Download
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}
