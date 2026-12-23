import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { demoTiming } from './catalog';

const demoUrl = '/api/canvas/' + demoTiming.digest;
const control = 'rounded-sm px-3 py-2 text-sm text-foreground hover:bg-muted aria-pressed:bg-muted aria-pressed:text-heading max-[900px]:min-h-11';

function failure(response: Response) {
  if (response.status === 401) return 'Session expired. Sign in again to preview.';
  if (response.status === 404) return 'This reviewed page is unavailable.';
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return 'Preview service unavailable.';
}

type Target = { path?: string; agentId?: string };

async function verify(signal: AbortSignal, { path, agentId }: Target) {
  // Without its agent the server would read the path in the main workspace.
  if (path && !agentId) return { error: 'Waiting for the agent list. Retry in a moment.' };
  const query = new URLSearchParams({ path: path ?? '' });
  if (agentId) query.set('agentId', agentId);
  const url = path ? '/api/files/read?' + query : demoUrl;
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal });
  if (path) {
    if (response.status === 413) return { error: 'HTML preview is limited to 1 MB.' };
    if (!response.ok) return { error: response.status === 401 ? 'Session expired. Sign in again to preview.' : 'Cannot read this workspace file.' };
    const file = await response.json();
    if (typeof file.content !== 'string') return { error: 'Missing HTML content.' };
    const digest = bytesToHex(sha256(new TextEncoder().encode(file.content)));
    return { source: file.content as string, url: url + '&preview=' + digest };
  }
  const error = failure(response);
  if (error) return { error };
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Not WebCrypto: it needs HTTPS or localhost, and Nerve also runs on plain HTTP in a tailnet.
  if (bytesToHex(sha256(bytes)) !== demoTiming.digest) return { error: 'Page does not match the reviewed version.' };
  return { source: new TextDecoder().decode(bytes), url };
}

function DocumentView({ retry, path, agentId }: Target & { retry: () => void }) {
  const [url, setUrl] = useState('');
  const [source, setSource] = useState('');
  const [raw, setRaw] = useState(false);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const request = useRef<AbortController | null>(null);
  const loads = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    void verify(signal, { path, agentId }).then(result => {
      if (signal.aborted) return;
      // An empty file is a valid, empty page.
      if (typeof result.source === 'string' && result.url) {
        setUrl(result.url);
        setSource(result.source);
      }
      else setError(result.error ?? 'Preview unavailable.');
    }).catch(() => {
      if (!signal.aborted) setError('Could not load the preview. Check your connection.');
    });
    return () => controller.abort();
  }, [path, agentId]);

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
    // A second load is the page moving the frame elsewhere, such as a link: that is no longer this file.
    if (loads.current++ > 0) {
      request.current?.abort();
      setError(path ? 'The page left this file. Retry to load the file again.' : 'The page left the reviewed version. Retry to load it again.');
      return;
    }
    const signal = request.current?.signal;
    if (!signal || signal.aborted) return;
    try {
      const response = await fetch(url, { method: 'HEAD', signal, redirect: 'error', cache: 'no-store' });
      if (signal.aborted) return;
      const problem = response.status === 409 ? 'File changed. Retry to load the latest version.' : failure(response);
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
        <button className={control} aria-pressed={raw} disabled={!url} onClick={() => setRaw(true)}>Source</button>
        <span className="ml-auto px-2 text-xs text-muted-foreground">{path ? 'Workspace HTML · sandbox' : 'Reviewed HTML · sandbox'}</span>
      </div>
      {error && !raw && (
        <div role="alert" className="p-4 text-sm">
          <p>{error}</p>
          <button className={control + ' mt-3 border border-border'} onClick={retry}>Retry</button>
        </div>
      )}
      {!error && !ready && !raw && <p role="status" className="p-4 text-sm">Loading preview…</p>}
      {raw && <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all p-4 font-mono text-xs">{source}</pre>}
      {url && !error && (
        <iframe title={path ?? demoTiming.title} className="min-h-0 w-full flex-1 border-0" hidden={raw || !ready}
          src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={checkFrame} />
      )}
    </>
  );
}

export function CanvasPanel({ compact, close, path, agentId }: Target & { compact: boolean; close: () => void }) {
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
        <strong className="truncate text-sm" title={path}>{path?.split('/').pop() ?? demoTiming.title}</strong>
      </div>
      <DocumentView path={path} agentId={agentId} key={attempt} retry={() => setAttempt(value => value + 1)} />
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
