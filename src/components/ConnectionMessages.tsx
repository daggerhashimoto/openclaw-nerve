import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import type { PaneState } from '@/lib/paneState';

interface ConnectionMessagesProps {
  /** The browser has a network. While it has none, that is the plainest truth and the only message. */
  online: boolean;
  /** The view on screen says itself that it is offline. */
  saysOffline?: boolean;
  reconnecting: boolean;
  /** Which try to reconnect this is. */
  attempt: number;
  restarting: boolean;
  /** How a restart of the gateway ended. */
  notice: { ok: boolean; message: string } | null;
  onDismissNotice: () => void;
  /**
   * Where it floats, so it covers nothing that can be pressed. `window`: in the middle under the top
   * bar. `column`: in the middle of the column it is drawn in, below everything there that is marked
   * with `data-column-head`. `panel`: beside the tabs of a panel that has the whole window.
   */
  place?: 'window' | 'column' | 'panel';
  /** Changes when a head of that column comes or goes. */
  heads?: string;
}

/** How far down the heads of the column around `ref` reach, in pixels. */
function useBelowHeads(heads: string | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const column = ref.current?.offsetParent;
    if (!column) return;
    let found: Element[] = [];
    const measure = () => {
      const start = column.getBoundingClientRect().top;
      const shown = found.map((head) => head.getBoundingClientRect()).filter(({ height }) => height > 0);
      setTop(Math.max(0, ...shown.map(({ bottom }) => bottom - start)));
    };
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    // A search bar joins the header a moment after it was asked for, and a view its frame once it has loaded
    const company = typeof MutationObserver === 'undefined' ? null : new MutationObserver(look);
    function look() {
      if (!column) return;
      found = [...column.querySelectorAll('[data-column-head]')];
      sizes?.disconnect();
      company?.disconnect();
      for (const element of [column, ...found]) sizes?.observe(element);
      for (const { parentElement } of found) if (parentElement) company?.observe(parentElement, { childList: true });
      if (found.length === 0) company?.observe(column, { childList: true, subtree: true });
      measure();
    }
    look();
    return () => {
      sizes?.disconnect();
      company?.disconnect();
    };
  }, [heads]);
  return { ref, top };
}

function InColumn({ heads, children }: { heads?: string; children: ReactNode }) {
  const { ref, top } = useBelowHeads(heads);
  return <div ref={ref} className="frame-message-place" data-place="column" style={{ top }}>{children}</div>;
}

const LOOK = 'frame-message surface-float type-text';

function Message({ state, children }: { state: PaneState; children: ReactNode }) {
  return (
    <div role="status" aria-live="polite" className={LOOK}>
      <Lamp state={state} />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

/** What the connection has to say, one message at a time, floating so that nothing moves. */
export function ConnectionMessages({ place = 'window', heads, ...said }: ConnectionMessagesProps) {
  const message = messageFor(said);
  if (!message) return null;
  if (place === 'column') return <InColumn heads={heads}>{message}</InColumn>;
  return <div className="frame-message-place" data-place={place}>{message}</div>;
}

function messageFor({
  online, saysOffline = false, reconnecting, attempt, restarting, notice, onDismissNotice,
}: Omit<ConnectionMessagesProps, 'place' | 'heads'>) {
  if (!online) {
    return saysOffline ? null : (
      <Message state="error">Offline. The gateway is unreachable and messages will not send.</Message>
    );
  }
  if (restarting) return <Message state="live">Gateway restarting…</Message>;
  if (notice) {
    return (
      <button
        type="button"
        title="Close"
        onClick={onDismissNotice}
        className={`${LOOK} cursor-pointer hover:text-heading`}
      >
        <Lamp state={notice.ok ? 'off' : 'error'} />
        <span className="min-w-0">{notice.message}</span>
      </button>
    );
  }
  if (reconnecting) {
    return (
      <Message state="error">Signal lost. Reconnecting{attempt > 1 ? `, attempt ${attempt}` : ''}.</Message>
    );
  }
  return null;
}
