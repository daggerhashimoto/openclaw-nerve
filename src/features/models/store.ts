/**
 * The state of Models outside React: the settings as last read, the changes nobody saved yet
 * and what became of the last save. One store lives as long as the page, so drafts outlast a visit
 * to another view.
 */

import { fetchGatewayRoute, forgetGatewayRouteAnswer } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { learnModels } from '@/lib/knownModels';
import { buildBoard, choiceOf, draftPick, NO_DRAFTS, sameChoice, targetOf, type Board, type Drafts, type MovedEffort } from './settings';
import type { ChangeResult, ModelChoice, ModelSettingsView } from './types';

export const MODEL_SETTINGS_URL = '/api/model-settings';
/** The settings as last read, so a later visit has something to show at once. */
const REMEMBERED_KEY = 'nerve:models:last';

/** Why a draft was not saved. `changed`: its place holds something else than the page showed. */
export interface Failure {
  code: string;
  error: string;
}

/** One place to write: what the page shows for it, and what it should become. */
interface Change {
  key: string;
  from: ModelChoice;
  to: ModelChoice;
}

export interface Receipt {
  /** How many places were changed; 0 when the ones to put back are gone. */
  count: number;
  /** What else came of the save, such as another account. */
  notes: string[];
  /** The way back; null for an undo, which is not undone again. */
  undo: readonly Change[] | null;
}

export interface ModelsState {
  view: ModelSettingsView | null;
  loading: boolean;
  /** Why the last read failed. The view then still shows what was read before. */
  error: string | null;
  /** The gateway does not offer what the view needs. */
  unavailable: boolean;
  drafts: Drafts;
  /** Why a draft was not saved, by setting. */
  failures: ReadonlyMap<string, Failure>;
  saving: boolean;
  receipt: Receipt | null;
}

function remembered(): ModelSettingsView | null {
  try {
    const view = JSON.parse(localStorage.getItem(REMEMBERED_KEY) ?? 'null') as ModelSettingsView | null;
    return view && Array.isArray(view.agents) && Array.isArray(view.models) && view.everyone ? view : null;
  } catch {
    return null;
  }
}

function remember(view: ModelSettingsView): void {
  try {
    localStorage.setItem(REMEMBERED_KEY, JSON.stringify(view));
  } catch {
    // Only a head start for the next visit.
  }
}

/** `fetch` throws a TypeError when no answer came, with words that differ per browser. */
const reasonOf = (err: unknown) => (err instanceof Error && !(err instanceof TypeError) && err.message ? err.message : 'Nerve could not be reached.');

/** The view with `to` in the places that were just saved, until the gateway is read again. */
function withSaved(view: ModelSettingsView, saved: readonly Change[]): ModelSettingsView {
  const next = structuredClone(view);
  for (const { key, to } of saved) {
    const id = key.slice(key.indexOf('/') + 1);
    const kind = key.slice(0, key.indexOf('/'));
    const agent = next.agents.find((entry) => entry.id === id);
    const place = kind === 'cron' ? next.crons?.find((cron) => cron.id === id)
      : kind === 'chat' ? agent?.chat
        : (id === '' ? next.everyone : agent)?.[kind as 'main' | 'sub'];
    if (place) Object.assign(place, to);
  }
  return next;
}

export class ModelsStore {
  private state: ModelsState = {
    view: remembered(), loading: false, error: null, unavailable: false,
    drafts: NO_DRAFTS, failures: new Map(), saving: false, receipt: null,
  };
  private readonly listeners = new Set<() => void>();
  private reading: Promise<boolean> | null = null;
  /** Counts the saves, so a read can tell that one ended after it began. */
  private saves = 0;
  /** When the settings were last read in this page's life; 0 before that. */
  readAt = 0;

  /** `onUnsaved` hears how many changes wait to be saved, also while nothing shows them. */
  private readonly onUnsaved?: (count: number) => void;
  constructor(onUnsaved?: (count: number) => void) { this.onUnsaved = onUnsaved; }

  readonly get = (): ModelsState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(change: Partial<ModelsState>): void {
    const unsaved = this.state.drafts.size;
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
    if (this.state.drafts.size !== unsaved) this.onUnsaved?.(this.state.drafts.size);
  }

  private board(): Board | null {
    return this.state.view && buildBoard(this.state.view);
  }

  /** Read the settings from the gateway; true when they came. A read already on its way answers for this one too. */
  readonly load = (options: { again?: boolean } = {}): Promise<boolean> => {
    if (options.again) forgetGatewayRouteAnswer(MODEL_SETTINGS_URL);
    this.reading ??= this.read().finally(() => { this.reading = null; });
    return this.reading;
  };

  /** Read what is there now: a read already on its way may have been asked too early, so it does not count. */
  readonly reload = async (): Promise<boolean> => {
    await this.reading;
    return this.load();
  };

  private async read(): Promise<boolean> {
    const { saves } = this;
    /** What was read while a save was on its way can be from before it. The read after the save counts. */
    const isStale = () => this.state.saving || saves !== this.saves;
    this.set({ loading: true });
    try {
      const res = await fetchGatewayRoute(MODEL_SETTINGS_URL);
      const body = await res.json().catch(() => null) as (ModelSettingsView & { ok: boolean; error?: string }) | null;
      if (isGatewayUnsupported(body)) {
        this.set({ loading: false, unavailable: true, error: null });
        return false;
      }
      if (isStale()) {
        this.set({ loading: false });
        return false;
      }
      if (!res.ok || !body?.ok) throw new Error(body?.error || `Nerve answered ${res.status}.`);
      this.readAt = Date.now();
      remember(body);
      learnModels(body.models);
      this.arrive(body);
      return true;
    } catch (err) {
      this.set({ loading: false, error: reasonOf(err) });
      return false;
    }
  }

  /** Take in what was read: a draft whose place changed under it says so, one that is now what is saved goes. */
  private arrive(view: ModelSettingsView): void {
    const before = this.board();
    const now = buildBoard(view);
    const drafts = new Map(this.state.drafts);
    const failures = new Map<string, Failure>(this.state.failures);
    for (const [key, draft] of drafts) {
      const setting = now.settings.get(key);
      if (!setting || sameChoice(setting.own, draft)) {
        drafts.delete(key);
        failures.delete(key);
      } else if (before && !sameChoice(setting.own, choiceOf(before, key))) {
        failures.set(key, { code: 'changed', error: '' });
      }
    }
    this.set({ view, loading: false, error: null, unavailable: false, drafts, failures });
  }

  /** Draft a pick for these places. Answers with the effort that had to give way, if one did. */
  readonly pick = (keys: Iterable<string>, pick: Partial<ModelChoice>): MovedEffort | null => {
    const board = this.board();
    if (!board || this.state.saving) return null;
    const { drafts, moved } = draftPick(board, this.state.drafts, keys, pick);
    const failures = new Map([...this.state.failures].filter(([key]) => drafts.has(key) && drafts.get(key) === this.state.drafts.get(key)));
    this.set({ drafts, failures, receipt: null });
    return moved;
  };

  /** Drop one draft, or all of them. */
  readonly discard = (key?: string): void => {
    if (this.state.saving) return;
    const drafts = new Map(key === undefined ? [] : this.state.drafts);
    const failures = new Map(key === undefined ? [] : this.state.failures);
    if (key !== undefined) {
      drafts.delete(key);
      failures.delete(key);
    }
    this.set({ drafts, failures });
  };

  /** Save the drafts against what the page shows right now, so what somebody else set meanwhile is not overwritten. */
  readonly save = (): Promise<void> => {
    const board = this.board();
    return this.write(board ? [...this.state.drafts].map(([key, { model, effort }]) => ({ key, from: choiceOf(board, key), to: { model, effort } })) : [], false);
  };

  /** Put back what the last save replaced, where it still holds what was saved. */
  readonly undo = (): Promise<void> => this.write(this.state.receipt?.undo ?? [], true);

  readonly dismissReceipt = (): void => this.set({ receipt: null });

  private async write(changes: readonly Change[], isUndo: boolean): Promise<void> {
    const settings = this.board()?.settings;
    if (!settings || this.state.saving || changes.length === 0) return;
    const open = changes.filter(({ key }) => settings.has(key));
    const gone = changes.length - open.length;
    const notes = new Set(gone === 0 ? [] : [gone === 1 ? 'One setting is gone and was left out.' : `${gone} settings are gone and were left out.`]);
    if (open.length === 0) {
      this.set({ receipt: { count: 0, notes: [...notes], undo: null } });
      return;
    }
    this.set({ saving: true, receipt: null });
    let results: ChangeResult[];
    try {
      const res = await fetch(MODEL_SETTINGS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ changes: open.map(({ key, from, to }) => ({ target: targetOf(settings.get(key)!), from, to })) }),
      });
      const body = await res.json().catch(() => null) as { ok?: boolean; results?: ChangeResult[]; error?: string } | null;
      if (!res.ok || !body?.ok || body.results?.length !== open.length) throw new Error(body?.error || `Nerve answered ${res.status}.`);
      results = body.results;
    } catch (err) {
      results = open.map(() => ({ ok: false, code: 'failed', error: reasonOf(err) }));
    }
    const drafts = new Map(this.state.drafts);
    const failures = new Map<string, Failure>(this.state.failures);
    const saved: Change[] = [];
    for (const [index, { key, from, to }] of open.entries()) {
      const result = results[index];
      failures.delete(key);
      if (result.ok) {
        saved.push({ key, from, to: result.now ?? to });
        drafts.delete(key);
        if (result.note) notes.add(result.note);
      } else {
        // An undo that failed becomes a draft again, so it can be seen and tried once more.
        if (isUndo) drafts.set(key, to);
        failures.set(key, { code: result.code, error: result.error });
      }
    }
    this.saves += 1;
    const { view } = this.state;
    this.set({
      saving: false,
      drafts,
      failures,
      view: view && withSaved(view, saved),
      receipt: saved.length > 0
        ? { count: saved.length, notes: [...notes], undo: isUndo ? null : saved.map(({ key, from, to }) => ({ key, from: to, to: from })) }
        : null,
    });
    await this.reload();
  }
}
