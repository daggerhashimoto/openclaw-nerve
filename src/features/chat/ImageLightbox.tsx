import { useState, useCallback } from 'react';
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
export function ImageLightbox({ src, alt = 'Image', thumbnailClassName }: ImageLightboxProps) {
  const [open, setOpen] = useState(false);
  // The source that failed, so a new source gets a fresh try.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // Android hardware back closes the lightbox instead of leaving the installed app.
  useBackHandler(open, () => setOpen(false));

  const handleDownload = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const res = await fetch(src);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      // Extract filename: handle /api/files?path=... and direct URLs
      const pathParam = new URL(src, window.location.origin).searchParams.get('path');
      const rawName = pathParam
        ? pathParam.split('/').pop()
        : src.split('/').pop()?.split('?')[0];
      const filename = rawName || `image-${Date.now()}.png`;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // Fallback: open in new tab
      window.open(src, '_blank');
    }
  }, [src]);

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
        <img src={src} alt={alt} className={thumbnailClassName ?? 'picture'} loading="lazy" onError={() => setFailedSrc(src)} />
      </DialogPrimitive.Trigger>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content className="picture-large" onClick={() => setOpen(false)}>
          <DialogPrimitive.Title className="sr-only">{alt}</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">Expanded view of {alt}</DialogPrimitive.Description>
          <img src={src} alt={alt} onClick={(event) => event.stopPropagation()} />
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
