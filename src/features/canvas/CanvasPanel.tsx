import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ArrowLeft, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/Choice';
import { Lamp } from '@/components/ui/Lamp';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { ToolButton } from '@/components/ui/ToolButton';
import { demoTiming } from './catalog';

const demoUrl = '/api/canvas/' + demoTiming.digest;

function failure(response: Response) {
  if (response.status === 401) return 'You are signed out. Sign in again to see it.';
  if (response.status === 404) return 'The reviewed page is not there any more.';
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return 'Nerve cannot show previews right now.';
}

type Target = { path?: string; agentId?: string };

async function verify(signal: AbortSignal, { path, agentId }: Target) {
  // Without its agent the server would read the path in the main workspace.
  if (path && !agentId) return { error: 'The agents are not known yet. Try again in a moment.' };
  const query = new URLSearchParams({ path: path ?? '' });
  if (agentId) query.set('agentId', agentId);
  const url = path ? '/api/files/read?' + query : demoUrl;
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal });
  if (path) {
    if (response.status === 413) return { error: 'The page is larger than 1 MB, the most a preview can show.' };
    if (!response.ok) return { error: response.status === 401 ? 'You are signed out. Sign in again to see it.' : 'This file cannot be read.' };
    const file = await response.json();
    if (typeof file.content !== 'string') return { error: 'The file came without its content.' };
    const digest = bytesToHex(sha256(new TextEncoder().encode(file.content)));
    return { source: file.content as string, url: url + '&preview=' + digest };
  }
  const error = failure(response);
  if (error) return { error };
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Not WebCrypto: it needs HTTPS or localhost, and Nerve also runs on plain HTTP in a tailnet.
  if (bytesToHex(sha256(bytes)) !== demoTiming.digest) return { error: 'The page is not the version that was reviewed.' };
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
      else setError(result.error ?? 'There is no preview.');
    }).catch(() => {
      if (!signal.aborted) setError('The preview did not load. Check your connection.');
    });
    return () => controller.abort();
  }, [path, agentId]);

  useEffect(() => {
    if (error || ready) return;
    const timer = setTimeout(() => {
      request.current?.abort();
      setError('The preview took longer than 10 seconds.');
    }, 10000);
    return () => clearTimeout(timer);
  }, [error, ready]);

  // Browsers fire iframe load even on an HTTP error. Recheck the service
  // without reaching into the opaque document.
  async function checkFrame() {
    // A second load is the page moving the frame elsewhere, such as a link: that is no longer this file.
    if (loads.current++ > 0) {
      request.current?.abort();
      setError(path ? 'The page went somewhere else. Try again to see this file.' : 'The page went somewhere else. Try again to see the reviewed version.');
      return;
    }
    const signal = request.current?.signal;
    if (!signal || signal.aborted) return;
    try {
      const response = await fetch(url, { method: 'HEAD', signal, redirect: 'error', cache: 'no-store' });
      if (signal.aborted) return;
      const problem = response.status === 409 ? 'The file changed. Try again to see it as it is now.' : failure(response);
      if (problem) setError(problem);
      else setReady(true);
    } catch {
      if (!signal.aborted) setError('The preview did not load. Check your connection.');
    }
  }

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-[1.0667rem] gap-y-[0.5333rem] border-b border-border px-[1.0667rem] py-[0.8rem]">
        <Choice
          label="What to show"
          value={raw ? 'source' : 'page'}
          onChange={(what) => setRaw(what === 'source')}
          options={[{ value: 'page', label: 'Preview' }, { value: 'source', label: 'Source', disabled: !url }]}
        />
        <span className="type-small">{path ? 'A page of the workspace. It runs apart from Nerve.' : 'A reviewed page. It runs apart from Nerve.'}</span>
      </div>
      {error && !raw && (
        <div role="alert" className="px-[1.0667rem] py-[1.3333rem]">
          <p className="type-title flex items-baseline gap-[0.7333rem]"><Lamp state="error" />No preview</p>
          <p className="type-small">{error}</p>
          <Button className="mt-[0.8rem]" onClick={retry}>Try again</Button>
        </div>
      )}
      {!error && !ready && !raw && <LoadingStatus label="Loading the preview" />}
      {raw && <pre className="surface-code m-[1.0667rem] min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-[0.9333rem] py-[0.6667rem]">{source}</pre>}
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
    <section aria-label="Canvas" className="flex h-full min-h-0 flex-col"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        event.preventDefault();
        close();
      }}>
      <div className="column-head gap-[0.2667rem] pl-[1.0667rem] pr-[0.5333rem]" data-column-head="">
        {compact && <ToolButton ref={back} icon={ArrowLeft} label="Back" word className="-ml-[0.5333rem]" onClick={close} />}
        <h2 className="type-card min-w-0 flex-1 truncate" title={path}>{path?.split('/').pop() ?? demoTiming.title}</h2>
        {!compact && <ToolButton ref={back} icon={X} label="Close" onClick={close} />}
      </div>
      <DocumentView path={path} agentId={agentId} key={attempt} retry={() => setAttempt(value => value + 1)} />
    </section>
  );

  if (!compact) return body;
  return createPortal(
    <dialog ref={dialog} role="dialog" aria-modal="true" data-canvas="" aria-label="Canvas preview" onCancel={close}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-background px-safe pb-safe pt-safe text-foreground">
      {body}
    </dialog>,
    document.body,
  );
}
