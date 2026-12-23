import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Search } from 'lucide-react';
import './models.css';
import { Button } from '@/components/ui/button';
import { GatewayUnavailable } from '@/components/GatewayUnavailable';
import { useSessionContext } from '@/contexts/SessionContext';
import { getAgentDisplayName, isPlaceholderIdentityName } from '@/features/sessions/sessionKeys';
import { buildAgentSidebarTree } from '@/features/sessions/sessionTree';
import { usePinnedSessions } from '@/features/sessions/pinnedSessions';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useAgentHues } from '@/lib/agentColors';
import { useGatewayRouteEpoch } from '@/lib/gatewayMethods';
import { isSessionLive } from '@/lib/paneState';
import { getSessionKey } from '@/types';
import { AgentsTable } from './AgentsTable';
import { BoardContext, type BoardContextValue, type PickedAs } from './board';
import { CollectBar } from './CollectBar';
import { CronsTable } from './CronsTable';
import { InUse } from './ModelList';
import { SaveBar } from './SaveBar';
import { Setter } from './Setter';
import {
  buildBoard, effective, isActive, modelHarness, modelName, modelsInUse, ownerWords, settingKey, settingWords,
  type MovedEffort, type Setting,
} from './settings';
import { ModelsStore } from './store';
import type { ModelChoice, OpenSettingsRequest } from './types';

/** A read this recent is not repeated when the view shows again. */
const FRESH_MS = 15_000;
const REFRESH_MS = 60_000;
/** The gateway can still be finding models when it is first asked. */
const FOLLOW_UP_MS = [3_000, 10_000] as const;

/** Room for the tables and the setter side by side; under it the setter comes in over the room's end. */
const WIDE_PX = 1200;
/** Under this the tables stack and the setter comes up from the bottom. */
const PHONE_PX = 560;

type Width = 'wide' | 'drawer' | 'phone';
const NOTHING_HOT: ReadonlySet<string> = new Set();

interface ModelsViewProps {
  /** The view is on screen. It stays mounted while another one is, so drafts and the selection last. */
  active: boolean;
  /** What another part of Nerve wants selected. Applied once per nonce. */
  request?: OpenSettingsRequest | null;
  onOpenChat: (sessionKey: string) => void;
  onOpenCron: (cronId: string) => void;
  /** How many changes wait to be saved. */
  onUnsaved?: (count: number) => void;
}

/** How much room the view has, from its own width: the notes pad can stand beside it. */
function useRoomWidth(room: React.RefObject<HTMLElement | null>): Width {
  const [width, setWidth] = useState<Width>('wide');
  useLayoutEffect(() => {
    const element = room.current;
    if (!element) return;
    const measure = () => {
      const px = element.clientWidth;
      // Hidden behind another view: whatever it reports then is not its width.
      if (px > 0) setWidth(px >= WIDE_PX ? 'wide' : px >= PHONE_PX ? 'drawer' : 'phone');
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [room]);
  return width;
}

function isStill(): boolean {
  return document.documentElement.dataset.performance === 'on'
    || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/** A button in the bar is about to go or to be switched off: let go of the focus first, so it can be given back. */
function leaveBar(): void {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && focused.closest('.models-bar')) focused.blur();
}

const panesIn = (element: HTMLElement | null) => [...element?.querySelectorAll<HTMLElement>('[data-place]') ?? []];

/** Every model and effort in the fleet, on one page: who runs on what, and the way to change it. */
export function ModelsView({ active, request = null, onOpenChat, onOpenCron, onUnsaved }: ModelsViewProps) {
  const [store] = useState(() => new ModelsStore());
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const { view, drafts } = state;
  const { sessions, busyState, agentStatus, agentName, refreshSessions } = useSessionContext();
  const { pinnedKeys } = usePinnedSessions();
  const root = useRef<HTMLDivElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const width = useRoomWidth(root);

  // ── Reading ──
  const epoch = useGatewayRouteEpoch();
  useEffect(() => {
    if (!active) return;
    const refresh = (after: number) => {
      if (document.visibilityState !== 'hidden' && Date.now() - store.readAt > after) void store.load();
    };
    refresh(FRESH_MS);
    const timer = setInterval(() => refresh(REFRESH_MS), REFRESH_MS / 3);
    const onVisible = () => refresh(FRESH_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, epoch, store]);

  const unsettled = active && view?.settled === false;
  const followUps = useRef(0);
  useEffect(() => {
    if (!unsettled) return;
    const wait = FOLLOW_UP_MS[followUps.current];
    if (wait === undefined) return;
    const timer = setTimeout(() => {
      followUps.current += 1;
      void store.load();
    }, wait);
    return () => clearTimeout(timer);
  }, [unsettled, view, store]);

  // ── The fleet ──
  const agentOrder = useMemo(
    () => buildAgentSidebarTree(sessions, { pinnedKeys }).flatMap(({ key }) => /^agent:([^:]+):/.exec(key)?.[1] ?? []),
    [sessions, pinnedKeys],
  );
  const orderKey = agentOrder.join(' ');
  const board = useMemo(() => view && buildBoard(view, orderKey.split(' ')), [view, orderKey]);
  const agentIds = useMemo(() => view?.agents.map(({ id }) => id) ?? [], [view]);
  const { hueFor } = useAgentHues(agentIds);
  const sessionsByKey = useMemo(() => new Map(sessions.map((session) => [getSessionKey(session), session])), [sessions]);
  const nameOf = useCallback((id: string) => {
    const session = sessionsByKey.get(`agent:${id}:main`);
    const configured = view?.agents.find((agent) => agent.id === id)?.name;
    const identity = session?.identityName;
    if (configured && !(identity && !isPlaceholderIdentityName(identity)) && !isPlaceholderIdentityName(configured)) return configured;
    return getAgentDisplayName(session, id, agentName);
  }, [agentName, sessionsByKey, view]);
  const isLive = useCallback((setting: Setting) => {
    const key = setting.chatKey ?? (setting.cron ? `agent:${setting.agentId}:cron:${setting.cron.id}` : null);
    const session = key ? sessionsByKey.get(key) : undefined;
    return Boolean(setting.cron?.running) || Boolean(session && isSessionLive(session, busyState, agentStatus));
  }, [agentStatus, busyState, sessionsByKey]);

  // ── Picking ──
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [pickedAs, setPickedAs] = useState<PickedAs | null>(null);
  const [moved, setMoved] = useState<MovedEffort | null>(null);
  /** The last request that is dealt with. */
  const [appliedRequest, setAppliedRequest] = useState<number | null>(null);
  const [hot, setHotKeys] = useState<ReadonlySet<string>>(NOTHING_HOT);
  const setHot = useCallback((keys: readonly string[]) => setHotKeys(keys.length > 0 ? new Set(keys) : NOTHING_HOT), []);
  const [query, setQuery] = useState('');
  const setterRef = useRef<HTMLDivElement>(null);
  /** Where the focus was in the room before the setter took it, to go back to. */
  const cameFrom = useRef<HTMLElement | null>(null);
  const rememberFocus = (event: React.FocusEvent<HTMLElement>) => {
    if (!setterRef.current?.contains(event.target)) cameFrom.current = event.target;
  };
  const settings = useMemo(() => (board ? [...board.settings.values()].filter(({ key }) => picked.has(key)) : []), [board, picked]);
  const isOpen = settings.length > 0;
  /** Without room for the setter beside the tables, clicks collect places first and it opens when asked. */
  const [collects, setCollects] = useState(false);
  const isCollecting = collects && width !== 'wide';
  const isOver = active && isOpen && width !== 'wide' && !isCollecting;

  const pick = useCallback<BoardContextValue['pick']>((keys, as = null, withModifier = false) => {
    const add = withModifier || isCollecting;
    if (add) setCollects(true);
    setMoved(null);
    // A request still waiting for its place must not take over from what is picked by hand.
    if (request) setAppliedRequest(request.nonce);
    // What was under the pointer can be gone with what is picked, and then never says that it left.
    setHotKeys(NOTHING_HOT);
    setPickedAs(add ? null : as);
    setPicked((before) => {
      if (!add) return new Set(keys);
      const next = new Set(before);
      const all = keys.every((key) => next.has(key));
      for (const key of keys) {
        if (all) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  }, [isCollecting, request]);

  /** When what had the focus is gone, give it to the setter if that is open, else to where it was in the room. */
  const returnFocus = useCallback(() => {
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const inSetter = setterRef.current?.querySelector<HTMLElement>('.models-setter input:checked');
      (inSetter ?? cameFrom.current)?.focus({ preventScroll: true });
    });
  }, []);

  const close = useCallback(() => {
    setPicked(new Set());
    setPickedAs(null);
    setMoved(null);
    setCollects(false);
    returnFocus();
  }, [returnFocus]);
  useBackHandler(active && (isOpen || isCollecting), close);

  // The setter takes the focus when it covers the room, and when a place was opened from the keyboard.
  const viaKeyboard = useRef(false);
  useEffect(() => {
    if (!isOpen || !(isOver || viaKeyboard.current)) return;
    viaKeyboard.current = false;
    const setter = setterRef.current;
    (setter?.querySelector<HTMLElement>('input:checked') ?? setter?.querySelector<HTMLElement>('input, button'))?.focus({ preventScroll: true });
  }, [isOpen, isOver, picked]);

  /** A request whose place was still not there after a read made for it. */
  const [lostRequest, setLostRequest] = useState<number | null>(null);
  let searchedRequest: number | null = null;
  const [reveal, setReveal] = useState<{ nonce: number; key: string } | null>(null);
  if (request && board && request.nonce !== appliedRequest) {
    const agentId = 'agentId' in request ? request.agentId : null;
    const keys = 'cronId' in request
      ? [settingKey('cron', request.cronId)]
      : (['main', 'chat', 'sub'] as const).map((kind) => settingKey(kind, request.agentId));
    const known = keys.filter((key) => board.settings.has(key));
    if (known.length === 0 && lostRequest !== request.nonce) {
      searchedRequest = request.nonce;
    } else {
      setAppliedRequest(request.nonce);
      setQuery('');
      setMoved(null);
      setPicked(new Set(known));
      setPickedAs(agentId !== null && known.length > 1 ? { who: nameOf(agentId), what: 'All its settings', agentId } : null);
      setReveal(known.length > 0 ? { nonce: request.nonce, key: known[0] } : null);
    }
  }
  // What was read before can be from before a new cron or agent: read again before giving up on it.
  useEffect(() => {
    if (searchedRequest === null) return;
    let isWanted = true;
    void store.reload().then((isRead) => { if (isWanted && isRead) setLostRequest(searchedRequest); });
    return () => { isWanted = false; };
  }, [searchedRequest, store]);
  const scrolledTo = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !reveal || scrolledTo.current === reveal.nonce) return;
    scrolledTo.current = reveal.nonce;
    root.current?.querySelector(`[data-setting="${CSS.escape(reveal.key)}"]`)?.scrollIntoView?.({ block: 'center' });
  }, [active, reveal]);

  // ── Changing ──
  // A pane that changes models slides from the old one's row to the new one's.
  const panesBefore = useRef<Map<string, DOMRect> | null>(null);
  const draft = useCallback((keys: readonly string[], choice: Partial<ModelChoice>) => {
    if (!isStill()) panesBefore.current = new Map(panesIn(root.current).map((pane) => [pane.dataset.place!, pane.getBoundingClientRect()]));
    setMoved(store.pick(keys, choice));
  }, [store]);
  useLayoutEffect(() => {
    const before = panesBefore.current;
    panesBefore.current = null;
    if (!before) return;
    for (const pane of panesIn(root.current)) {
      const from = before.get(pane.dataset.place!);
      const to = pane.getBoundingClientRect();
      if (!from || (from.x === to.x && from.y === to.y)) continue;
      pane.animate?.([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
    }
  }, [drafts]);

  const save = useCallback(() => {
    const changesChat = [...store.get().drafts.keys()].some((key) => key.startsWith('chat/'));
    leaveBar();
    close();
    void store.save().then(() => { if (changesChat) void refreshSessions(); });
  }, [close, refreshSessions, store]);
  const undo = useCallback(() => {
    leaveBar();
    returnFocus();
    void store.undo().then(() => refreshSessions());
  }, [refreshSessions, returnFocus, store]);
  const discard = useCallback((key?: string) => {
    store.discard(key);
    returnFocus();
  }, [returnFocus, store]);

  const unsaved = drafts.size;
  useEffect(() => { onUnsaved?.(unsaved); }, [onUnsaved, unsaved]);
  useEffect(() => {
    if (unsaved === 0) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [unsaved]);

  // ── Keys ──
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.isComposing || !(target instanceof HTMLElement)) return;
      if (target !== document.body && !root.current?.contains(target)) return;
      const isTyping = target instanceof HTMLInputElement && target.type !== 'radio';
      if ((event.metaKey || event.ctrlKey) && (event.key === 'Enter' || event.key.toLowerCase() === 's')) {
        event.preventDefault();
        save();
      } else if (event.key === 'Escape') {
        if (target === findRef.current && query) setQuery('');
        else if (isOpen || isCollecting) close();
        else return;
        event.preventDefault();
      } else if (event.key === 'Tab' && isOver) {
        if (wrapFocus(setterRef.current, target, event.shiftKey)) event.preventDefault();
      } else if (event.key === '/' && !isTyping && !isOver) {
        event.preventDefault();
        findRef.current?.focus();
      } else if ((event.key === 'Enter' || event.key === ' ') && target.dataset.setting) {
        viaKeyboard.current = true;
      } else if (target.dataset.setting && moveFocus(root.current!, target, event.key)) {
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [active, close, isCollecting, isOpen, isOver, query, save]);

  // ── The page ──
  const words = query.trim().toLowerCase();
  const shows = useCallback((setting: Setting) => {
    if (!words || !board) return true;
    const { model, effort } = effective(board, setting.key, drafts);
    return [
      ownerWords(setting, nameOf), settingWords(setting, nameOf), effort, setting.cron?.name,
      model && modelName(board, model), model && modelHarness(board, model),
    ].some((text) => text?.toLowerCase().includes(words));
  }, [board, drafts, nameOf, words]);

  const context = useMemo<BoardContextValue | null>(
    () => board && { board, drafts, picked, hot, nameOf, hueOf: hueFor, isLive, pick, setHot },
    [board, drafts, picked, hot, nameOf, hueFor, isLive, pick, setHot],
  );

  if (!context || !board) {
    return (
      <div ref={root} className="models-view nerve-room-plate isolate" data-width={width}>
        <div className="models-scroll nerve-room">
          <div className="models-sheet">
            <header className="models-title"><h1 className="nerve-nameplate">Models</h1></header>
            {state.unavailable ? <GatewayUnavailable what="model settings" className="py-16" />
              : state.error ? (
                <div role="alert" className="models-empty">
                  <p>Could not read the model settings.</p>
                  <p className="text-muted-foreground">{state.error}</p>
                  <Button variant="outline" size="row" onClick={() => { void store.load({ again: true }); }}>Retry</Button>
                </div>
              ) : <LoadingRows />}
          </div>
        </div>
      </div>
    );
  }

  const nothingFound = words !== '' && ![...board.settings.values()].some(shows);
  const activeCount = [...board.settings.values()].filter(isActive).length;
  const inUse = modelsInUse(board, drafts).filter(({ keys }) => keys.length > 0).length;
  const setter = isOpen && (
    <Setter
      key={[...picked].join(' ')}
      settings={settings}
      as={pickedAs}
      moved={moved}
      saving={state.saving}
      onPick={draft}
      onClose={close}
      onOpenChat={onOpenChat}
      onOpenCron={onOpenCron}
    />
  );
  const bar = isCollecting
    ? <CollectBar count={settings.length} onClear={() => setPicked(new Set())} onChange={() => setCollects(false)} />
    : <SaveBar state={state} onSave={save} onDiscard={discard} onUndo={undo} onDismiss={store.dismissReceipt} />;
  const side = (
    <aside key="side" ref={width === 'wide' ? setterRef : undefined} className="models-side" hidden={width !== 'wide' && words !== ''}>
      {width === 'wide' && setter ? setter : <InUse />}
    </aside>
  );
  const tables = (
    <div key="tables" className="models-tables">
      {nothingFound ? <p className="models-empty">Nothing matches “{query.trim()}”.</p> : (
        <>
          <AgentsTable shows={shows} />
          <CronsTable shows={shows} finding={words !== ''} />
        </>
      )}
    </div>
  );

  return (
    <BoardContext.Provider value={context}>
      <div ref={root} className="models-view nerve-room-plate isolate" data-width={width}>
        <div className="models-scroll nerve-room" inert={isOver} onFocus={rememberFocus}>
          <div className="models-sheet">
            <header className="models-title">
              <h1 className="nerve-nameplate">Models</h1>
              {state.error ? (
                <p role="alert" className="models-title-words text-destructive">
                  Could not refresh. {state.error}{' '}
                  <button type="button" className="models-text" onClick={() => { void store.load({ again: true }); }}>Retry</button>
                </p>
              ) : (
                <p className="models-title-words font-mono tabular">{inUse} in use, {activeCount} settings</p>
              )}
              {width !== 'wide' && (
                <button type="button" className="models-text" aria-pressed={isCollecting} onClick={() => (isCollecting ? close() : setCollects(true))}>
                  {isCollecting ? 'Cancel' : 'Select'}
                </button>
              )}
              <label className="models-field">
                <Search size={14} aria-hidden="true" />
                <input ref={findRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a setting" aria-label="Find an agent, cron or model" autoComplete="off" />
              </label>
            </header>
            {view?.partial && <p className="models-note">Nerve has no admin access to this gateway, so some values may be missing here.</p>}
            <div className="models-columns">
              {width === 'wide' ? [tables, side] : [side, tables]}
            </div>
          </div>
        </div>
        {!isOver && bar}
        {isOver && (
          <>
            <div className="models-scrim" onClick={close} />
            <div ref={setterRef} className="models-over" role="dialog" aria-modal="true" aria-label="Set model and effort">
              {setter}
              {bar}
            </div>
          </>
        )}
      </div>
    </BoardContext.Provider>
  );
}

/** Arrow keys walk the places like cells: up and down keep the column where the next row has it. */
function moveFocus(root: HTMLElement, from: HTMLElement, key: string): boolean {
  const down = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
  const right = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
  if (!down && !right) return false;
  const places = [...root.querySelectorAll<HTMLElement>('[data-row]')];
  const row = Number(from.dataset.row);
  const column = Number(from.dataset.column);
  const rows = [...new Set(places.map((place) => Number(place.dataset.row)))];
  const nextRow = rows[rows.indexOf(row) + down];
  const inRow = places.filter((place) => Number(place.dataset.row) === nextRow);
  const next = right
    ? inRow.filter((place) => (Number(place.dataset.column) - column) * right > 0).at(right > 0 ? 0 : -1)
    : inRow.find((place) => Number(place.dataset.column) === column) ?? inRow.at(-1);
  next?.focus();
  return true;
}

/**
 * Tab stays in the setter while that covers the room: after its last control comes the first again.
 * Radio buttons of one name are one stop, wherever in them the focus is.
 */
function wrapFocus(setter: HTMLElement | null, from: HTMLElement, isBack: boolean): boolean {
  const controls = [...setter?.querySelectorAll<HTMLButtonElement | HTMLInputElement>(':is(button, input):not(:disabled)') ?? []];
  const isGroup = (control: HTMLElement | undefined, name: string) => control instanceof HTMLInputElement && control.type === 'radio' && control.name === name;
  const name = from instanceof HTMLInputElement ? from.name : '';
  const at = controls.findIndex((control) => control === from);
  const rest = at < 0 ? [] : isBack ? controls.slice(0, at) : controls.slice(at + 1);
  if (rest.some((control) => !isGroup(control, name))) return false;
  const end = isBack ? controls.at(-1) : controls[0];
  (controls.find((control) => end && isGroup(control, end.name) && (control as HTMLInputElement).checked) ?? end)?.focus();
  return true;
}

/** The page's rows before its first answer, quiet bars where the text will stand. */
function LoadingRows() {
  return (
    <div className="models-loading nerve-loading" role="status">
      <span className="sr-only">Loading model settings</span>
      {Array.from({ length: 8 }, (_, index) => <span key={index} aria-hidden="true" style={{ width: `${88 - (index % 4) * 11}%` }} />)}
    </div>
  );
}
