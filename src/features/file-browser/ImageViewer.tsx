/**
 * ImageViewer: Renders image files (png, jpg, svg, etc.) in a centered view.
 */

import { useState } from 'react';
import { Loader2, AlertTriangle } from 'lucide-react';
import type { OpenFile } from './types';

interface ImageViewerProps {
  file: OpenFile;
  agentId: string;
}

function ImageFailure({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center justify-center h-full gap-2 text-muted-foreground">
      <AlertTriangle size={16} className="text-destructive" />
      <div className="text-[0.867rem]">Failed to load image</div>
      <div className="text-[0.8rem]">{message}</div>
    </div>
  );
}

/**
 * A broken image says nothing about why, so this asks the server once and shows its reason when it has one
 * (the file is gone, too large).
 */
async function explainImageFailure(src: string): Promise<string> {
  try {
    const res = await fetch(src, { headers: { Range: 'bytes=0-0' } });
    if (!res.ok) {
      if (res.status === 416 && res.headers.get('content-range')?.trim() === 'bytes */0') {
        return 'This file is empty (0 bytes).';
      }
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      return data?.error ?? `The server answered ${res.status}.`;
    }
    await res.body?.cancel();
  } catch {
    return 'The file could not be reached.';
  }
  return "This image is damaged or in a format this browser can't show.";
}

/** One version of the image: a new version (the file changed on disk) mounts a new one, so it is tried again. */
function ImageView({ src, name }: { src: string; name: string }) {
  const [failure, setFailure] = useState<string | null>(null);

  if (failure) return <ImageFailure message={failure} />;

  return (
    <div className="h-full flex items-center justify-center p-6 overflow-auto bg-background">
      <img
        src={src}
        alt={name}
        className="max-w-full max-h-full object-contain rounded-[3px]"
        draggable={false}
        onError={() => {
          void explainImageFailure(src).then(setFailure);
        }}
      />
    </div>
  );
}

export function ImageViewer({ file, agentId }: ImageViewerProps) {
  if (file.loading) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-[0.8rem] gap-2">
        <Loader2 className="animate-spin" size={14} />
        Loading {file.name}...
      </div>
    );
  }

  if (file.error) return <ImageFailure message={file.error} />;

  return (
    <ImageView
      key={`image-${agentId}-${file.path}-v${file.viewerVersion ?? 0}`}
      src={`/api/files/raw?path=${encodeURIComponent(file.path)}&agentId=${encodeURIComponent(agentId)}&v=${file.viewerVersion ?? 0}`}
      name={file.name}
    />
  );
}
