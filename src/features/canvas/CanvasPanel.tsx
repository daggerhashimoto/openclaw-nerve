import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { demoTiming } from './catalog';

const url = '/api/canvas/' + demoTiming.digest;
const control = 'rounded-sm px-3 py-2 text-sm text-foreground hover:bg-muted aria-pressed:bg-muted aria-pressed:text-primary max-[900px]:min-h-11';

function failure(response: Response) {
  if (response.status === 401) return 'Session expired. Sign in again to preview.';
  if (response.status === 404) return 'This reviewed page is unavailable.';
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return 'Preview service unavailable.';
}

async function verify(signal: AbortSignal) {
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal });
  const error = failure(response);
  if (error) return { error };
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Not WebCrypto: it needs HTTPS or localhost, and Nerve also runs on plain HTTP in a tailnet.
  if (bytesToHex(sha256(bytes)) !== demoTiming.digest) return { error: 'Page does not match the reviewed version.' };
  return { source: new TextDecoder().decode(bytes) };
}

function DocumentView({ retry }: { retry: () => void }) {
  const [source, setSource] = useState('');
  const [raw, setRaw] = useState(false);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    void verify(signal).then(result => {
      if (signal.aborted) return;
      if (result.source) setSource(result.source);
      else setError(result.error ?? 'Preview unavailable.');
    }).catch(() => {
      if (!signal.aborted) setError('Could not load the preview. Check your connection.');
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (error || ready) return;
    const timer = setTimeout(() => {
      request.current?.abort();
      setError('Preview timed out.');
    }, 10000);
    return () => clearTimeout(timer);
  }, [error, ready]);

  // Browsers fire iframe load even on an HTTP error. Recheck the service
  // without reaching into the opaque document.
  async function checkFrame() {
    const signal = request.current?.signal;
    if (!signal || signal.aborted) return;
    try {
      const response = await fetch(url, { method: 'HEAD', signal, redirect: 'error', cache: 'no-store' });
      if (signal.aborted) return;
      const problem = failure(response);
      if (problem) setError(problem);
      else setReady(true);
    } catch {
      if (!signal.aborted) setError('Could not load the preview. Check your connection.');
    }
  }

  return (
    <>
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
        <button className={control} aria-pressed={!raw} onClick={() => setRaw(false)}>Preview</button>
        <button className={control} aria-pressed={raw} disabled={!source} onClick={() => setRaw(true)}>Source</button>
        <span className="ml-auto px-2 text-xs text-muted-foreground">Reviewed HTML · sandbox</span>
      </div>
      {error && !raw && (
        <div role="alert" className="p-4 text-sm">
          <p>{error}</p>
          <button className={control + ' mt-3 border border-border'} onClick={retry}>Retry</button>
        </div>
      )}
      {!error && !ready && !raw && <p role="status" className="p-4 text-sm">Loading preview…</p>}
      {raw && <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all p-4 font-mono text-xs">{source}</pre>}
      {source && !error && (
        <iframe title={demoTiming.title} className="min-h-0 w-full flex-1 border-0" hidden={raw || !ready}
          src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={checkFrame} />
      )}
    </>
  );
}

export function CanvasPanel({ compact, close }: { compact: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    dialog.current?.showModal();
    back.current?.focus({ preventScroll: true });
  }, [compact]);

  const body = (
    <section aria-label="Canvas" className="flex h-full min-h-0 flex-col bg-background text-foreground"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        event.preventDefault();
        close();
      }}>
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
        <button ref={back} className={control} onClick={close}>{compact ? '← Back' : 'Close'}</button>
        <strong className="text-sm">{demoTiming.title}</strong>
      </div>
      <DocumentView key={attempt} retry={() => setAttempt(value => value + 1)} />
    </section>
  );

  if (!compact) return body;
  return createPortal(
    <dialog ref={dialog} role="dialog" aria-modal="true" data-canvas="" aria-label="Canvas preview" onCancel={close}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-background pt-safe px-safe pb-safe">
      {body}
    </dialog>,
    document.body,
  );
}
