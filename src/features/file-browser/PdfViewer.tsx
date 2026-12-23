/**
 * PdfViewer: Renders PDF files using the browser's built-in PDF viewer via iframe.
 * Falls back to opening the raw file directly on mobile web, where inline PDF embeds
 * are unreliable in Chrome-based browsers.
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FileProblem } from './FileProblem';
import type { OpenFile } from './types';

interface PdfViewerProps {
  file: OpenFile;
  agentId: string;
}

export function PdfViewer({ file, agentId }: PdfViewerProps) {
  if (file.loading) {
    return <LoadingStatus label={`Loading ${file.name}...`} fill />;
  }

  if (file.error) {
    return (
      <FileProblem title="Failed to load PDF" reason={file.error} />
    );
  }

  const src = `/api/files/raw?path=${encodeURIComponent(file.path)}&agentId=${encodeURIComponent(agentId)}&v=${file.viewerVersion ?? 0}`;
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  const userAgent = (nav?.userAgent || '').toLowerCase();
  // navigator.platform is deprecated, but the MacIntel + touchpoints check is still
  // the most reliable way to catch iPadOS Safari reporting a desktop-like UA.
  const platform = (nav?.platform || '').toLowerCase();
  const maxTouchPoints = nav?.maxTouchPoints ?? 0;
  const isMobileWeb = /android|iphone|ipad|mobile|tablet/.test(userAgent)
    || (platform === 'macintel' && maxTouchPoints > 1);

  if (isMobileWeb) {
    return (
      <FileProblem
        title="PDF preview isn't supported on mobile web."
        reason="Open the file directly for your browser's native PDF handling."
      >
        <Button asChild size="row" className="mt-[0.5333rem]">
          <a href={src} target="_blank" rel="noopener noreferrer">
            <ExternalLink aria-hidden="true" />
            Open PDF
          </a>
        </Button>
      </FileProblem>
    );
  }

  return (
    <div className="h-full w-full bg-background">
      <iframe
        key={`pdf-${file.path}-v${file.viewerVersion ?? 0}`}
        src={src}
        title={file.name}
        className="w-full h-full border-0"
      />
    </div>
  );
}
