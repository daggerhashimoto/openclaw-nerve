import { useState, useCallback, useEffect, useRef } from 'react';
import { requestThumbnail } from './thumbnailQueue';
import { Download, ExternalLink, X } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogPortal, DialogOverlay } from '@/components/ui/dialog';
import { ToolButton } from '@/components/ui/ToolButton';
import { useBackHandler } from '@/hooks/useBackHandler';

interface ImageLightboxProps {
  src: string;
  alt?: string;
  thumbnailClassName?: string;
}

/**
 * Thumbnail that expands into a full-screen lightbox on click. An image that
 * cannot be loaded (a gateway-hosted image the gateway has since forgotten,
 * say) leaves a quiet note in its place rather than a broken image or a gap.
 */
export function ImageLightbox(props: ImageLightboxProps) {
  if (props.src.startsWith('/api/chat-attachment?') && typeof IntersectionObserver !== 'undefined') {
    return <InboundPicture key={props.src} {...props} />;
  }
  return <Picture {...props} />;
}

function InboundPicture(props: ImageLightboxProps) {
  const { src, alt = 'Image' } = props;
  const target = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string>();
  const [status, setStatus] = useState<'loading' | 'waiting' | 'missing' | 'retry'>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const node = target.current;
    if (!node) return;
    let disposed = false;
    let current: AbortController | undefined;
    let loaded: string | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (disposed || loaded) return;
      const entry = entries[entries.length - 1];
      if (!entry.isIntersecting) {
        current?.abort();
        current = undefined;
        return;
      }
      if (current) return;
      current = new AbortController();
      const { signal } = current;
      void requestThumbnail(src, signal, () => {
        if (!signal.aborted) setStatus('waiting');
      }).then(blob => {
        if (signal.aborted) return;
        observer.disconnect();
        if (!blob) return setStatus('missing');
        loaded = URL.createObjectURL(blob);
        setUrl(loaded);
      }).catch(() => {
        if (!signal.aborted) {
          observer.disconnect();
          setStatus('retry');
        }
      });
    });
    observer.observe(node);
    return () => {
      disposed = true;
      observer.disconnect();
      current?.abort();
      if (loaded) URL.revokeObjectURL(loaded);
    };
  }, [src, attempt]);

  if (url) return <Picture {...props} display={url} />;
  if (status === 'missing') {
    return <span className="picture-gone type-small text-muted-foreground" title={alt}>Image no longer available</span>;
  }
  if (status === 'retry') {
    return <Button variant="quiet" size="row" onClick={() => {
      setStatus('loading');
      setAttempt(n => n + 1);
    }}>Retry image: {alt}</Button>;
  }
  return <span ref={target} className="turn-picture type-small text-muted-foreground" title={alt} aria-busy="true">
    {status === 'waiting' ? 'Waiting to retry…' : 'Loading image…'}
  </span>;
}

function Picture({ src, alt = 'Image', thumbnailClassName, display = src }: ImageLightboxProps & { display?: string }) {
  const [open, setOpen] = useState(false);
  // The source that failed, so a new source gets a fresh try.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // Android hardware back closes the lightbox instead of leaving the installed app.
  useBackHandler(open, () => setOpen(false));

  const handleDownload = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      let url = display;
      if (display === src) {
        const res = await fetch(src);
        if (res.ok === false) throw new Error('Download failed');
        url = URL.createObjectURL(await res.blob());
      }
      const a = document.createElement('a');
      a.href = url;
      // Extract filename: a prompt's own image names itself (?name=...), then /api/files?path=... and direct URLs
      const params = new URL(src, window.location.origin).searchParams;
      const named = params.get('name') || params.get('path');
      const rawName = named
        ? named.split('/').pop()
        : src.split('/').pop()?.split('?')[0];
      const filename = rawName || `image-${Date.now()}.png`;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      if (url !== display) URL.revokeObjectURL(url);
    } catch {
      // Fallback: open in new tab
      window.open(src, '_blank');
    }
  }, [src, display]);

  const handleOpenOriginal = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    window.open(src, '_blank');
  }, [src]);

  if (failedSrc === src) {
    return <span className="picture-gone type-small text-muted-foreground" title={alt}>Image no longer available</span>;
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Trigger className="picture-button" aria-label={`Open ${alt}`}>
        <img src={display} alt={alt} className={thumbnailClassName ?? 'picture'} loading="lazy" onError={() => setFailedSrc(src)} />
      </DialogPrimitive.Trigger>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content className="picture-large" onClick={() => setOpen(false)}>
          <DialogPrimitive.Title className="sr-only">{alt}</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">Expanded view of {alt}</DialogPrimitive.Description>
          <img src={display} alt={alt} onClick={(event) => event.stopPropagation()} />
          <div className="picture-tools surface-float" onClick={(event) => event.stopPropagation()}>
            <Button variant="quiet" size="row" onClick={handleDownload}><Download aria-hidden="true" />Save</Button>
            <Button variant="quiet" size="row" title="Open in a new tab" onClick={handleOpenOriginal}><ExternalLink aria-hidden="true" />Open</Button>
            <ToolButton icon={X} label="Close" onClick={() => setOpen(false)} />
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
