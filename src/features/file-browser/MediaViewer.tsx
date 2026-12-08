/**
 * MediaViewer: plays video and audio files with the browser's own controls,
 * streamed from /api/files/raw in byte ranges so seeking works on long files.
 *
 * Open tabs stay mounted while hidden, so a player pauses when its tab stops
 * showing instead of playing on out of sight.
 */

import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { AlertTriangle, AudioLines, Download, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { isAudioFile } from './utils/fileTypes';
import type { OpenFile } from './types';

interface MediaViewerProps {
  file: OpenFile;
  agentId: string;
  /** False while another tab is showing. */
  active: boolean;
}

export function MediaViewer({ file, agentId, active }: MediaViewerProps) {
  const kind = isAudioFile(file.name) ? 'audio' : 'video';

  if (file.loading) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-[0.8rem] gap-2">
        <Loader2 className="animate-spin" size={14} />
        Loading {file.name}...
      </div>
    );
  }

  if (file.error) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 text-muted-foreground">
        <AlertTriangle size={16} className="text-destructive" />
        <div className="text-[0.867rem]">Failed to load {kind}</div>
        <div className="text-[0.8rem]">{file.error}</div>
      </div>
    );
  }

  return (
    <MediaPlayer
      key={`media-${file.path}-v${file.viewerVersion ?? 0}`}
      name={file.name}
      src={`/api/files/raw?path=${encodeURIComponent(file.path)}&agentId=${encodeURIComponent(agentId)}&v=${file.viewerVersion ?? 0}`}
      audio={kind === 'audio'}
      active={active}
    />
  );
}

interface PlaybackFailure {
  message: string;
  /** True when the server still serves the file, so it can be saved and played elsewhere. */
  downloadable: boolean;
}

// MediaError codes (the MediaError global is missing outside browsers)
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;

/**
 * A player reports a refused request the same way as a format it can't play,
 * so this asks the server first and shows its reason when it has one.
 */
async function explainFailure(src: string, code: number | undefined, audio: boolean): Promise<PlaybackFailure> {
  try {
    const res = await fetch(src, { headers: { Range: 'bytes=0-0' } });
    if (!res.ok) {
      if (res.status === 416 && res.headers.get('content-range')?.trim() === 'bytes */0') {
        return { message: 'This file is empty (0 bytes).', downloadable: false };
      }
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      return { message: data?.error ?? `The server answered ${res.status}.`, downloadable: false };
    }
    await res.body?.cancel();
  } catch {
    return { message: 'The file could not be reached.', downloadable: false };
  }

  const kind = audio ? 'audio' : 'video';
  if (code === MEDIA_ERR_NETWORK) {
    return { message: 'The file stopped loading partway. Open it again to retry.', downloadable: true };
  }
  if (code === MEDIA_ERR_DECODE) {
    return { message: `This ${kind} is damaged or encoded in a way this browser can't decode.`, downloadable: true };
  }
  return { message: `This browser can't play this ${kind} format.`, downloadable: true };
}

interface MediaPlayerProps {
  name: string;
  src: string;
  audio: boolean;
  active: boolean;
}

function MediaPlayer({ name, src, audio, active }: MediaPlayerProps) {
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const [audioOnly, setAudioOnly] = useState(audio);
  const [failure, setFailure] = useState<PlaybackFailure | null>(null);

  useEffect(() => {
    if (!active) mediaRef.current?.pause();
  }, [active]);

  const setMedia = (element: HTMLMediaElement | null) => {
    mediaRef.current = element;
  };

  const handleError = () => {
    void explainFailure(src, mediaRef.current?.error?.code, audioOnly).then(setFailure);
  };

  const handleLoadedMetadata = (event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    // A .webm voice recording has no picture: show it as audio, not an empty frame
    if (video.videoWidth === 0 && video.videoHeight === 0) setAudioOnly(true);
  };

  if (failure) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-background px-6 text-center text-muted-foreground">
        <AlertTriangle size={16} className="text-destructive" aria-hidden="true" />
        <div className="max-w-full truncate text-[0.867rem] text-foreground">Can't play {name}</div>
        <div className="max-w-sm text-[0.8rem]">{failure.message}</div>
        {failure.downloadable && (
          <Button asChild size="sm" variant="outline" className="mt-1">
            <a href={src} download={name}>
              <Download size={14} />
              Download
            </a>
          </Button>
        )}
      </div>
    );
  }

  if (audioOnly) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-background px-6">
        <div className="flex max-w-full flex-col items-center gap-2 text-center">
          <AudioLines size={20} className="text-muted-foreground" aria-hidden="true" />
          <div className="max-w-full truncate text-[0.867rem] font-medium text-foreground">{name}</div>
        </div>
        <audio
          ref={setMedia}
          src={src}
          controls
          preload="metadata"
          aria-label={name}
          className="w-full max-w-md"
          onError={handleError}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full items-center justify-center overflow-hidden bg-background p-6">
      <video
        ref={setMedia}
        src={src}
        controls
        playsInline
        preload="metadata"
        aria-label={name}
        className="max-h-full max-w-full rounded-[3px]"
        onLoadedMetadata={handleLoadedMetadata}
        onError={handleError}
      />
    </div>
  );
}
