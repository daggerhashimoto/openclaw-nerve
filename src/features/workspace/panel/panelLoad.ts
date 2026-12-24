import { loadReason } from './loadReason';

/** What a tab shows in its own words, for the headline when it has nothing else to say. */
export interface PanelWords {
  loading: string;
  failed: string;
  absent: string;
  /** "The gateway you are connected to does not offer them." */
  them: 'it' | 'them';
  /** What stands before the reason when a reload fails. */
  stale?: string;
}

/** The words of the five tabs. Memory and Config belong to one agent and say whose. */
export const PANEL_WORDS = {
  agents: { loading: 'Loading agents', failed: 'The agents did not load', absent: 'Agents are not available here', them: 'them' },
  crons: { loading: 'Loading crons', failed: 'The crons did not load', absent: 'Crons are not available here', them: 'them' },
  tasks: { loading: 'Loading tasks', failed: 'The tasks did not load', absent: 'Tasks are not available here', them: 'them', stale: 'Could not refresh tasks.' },
  memory: (agent: string): PanelWords => ({
    loading: `Loading ${agent}'s memory`, failed: `${agent}'s memory did not load`, absent: 'Memory is not available here', them: 'it',
  }),
  config: (agent: string): PanelWords => ({
    loading: `Loading ${agent}'s files`, failed: `${agent}'s files did not load`, absent: 'Files are not available here', them: 'them',
  }),
} as const satisfies Record<string, PanelWords | ((agent: string) => PanelWords)>;

/** What is known about what a tab shows. */
export interface PanelSource {
  words: PanelWords;
  /** The gateway has the method. Leave it out while that is not known. */
  offered?: boolean;
  /** An answer is there, even an empty one. */
  known: boolean;
  /** Why the last read failed; null once one succeeded. */
  error?: unknown;
  retry?: () => void;
}

/**
 * quiet: the first load is under way and too young to speak of. loading, failed, cut (not connected),
 * absent (not offered): the headline says so. ready: the tab speaks for itself.
 */
export type PanelLoadState = 'quiet' | 'loading' | 'failed' | 'cut' | 'absent' | 'ready';

export interface PanelLoad {
  state: PanelLoadState;
  /** Draw the content: it is current, or it is how things were when the line went. */
  readable: boolean;
  /** The bar is left out only where the gateway does not offer what it would search. */
  bar: boolean;
  /** The headline in place of the tab's own, and the line under it. Empty when ready. */
  title: string;
  note: string;
  /** A reload in the background failed, with something to show: one line says so and why, and offers Retry. */
  staleReason: string | null;
  /** What stands before that reason: "Could not refresh tasks." */
  staleWords: string;
  retry?: () => void;
}

const NOTHING = { title: '', note: '', staleReason: null, staleWords: '' };

export function panelLoadOf(
  source: PanelSource,
  { cutSince, trying, slow }: { cutSince: string | null; trying: boolean; slow: boolean },
): PanelLoad {
  const { words, offered = true, known, error, retry } = source;
  if (!offered) {
    return { ...NOTHING, state: 'absent', readable: false, bar: false, title: words.absent, note: `The gateway you are connected to does not offer ${words.them}.` };
  }
  if (cutSince !== null) {
    const then = known ? 'This is how things were then. Nerve keeps trying.' : 'Nerve keeps trying.';
    return { ...NOTHING, state: 'cut', readable: known, bar: true, title: `Not connected since ${cutSince}`, note: trying ? 'Trying now.' : then };
  }
  const failed = error !== undefined && error !== null && error !== '';
  if (known) return { ...NOTHING, state: 'ready', readable: true, bar: true, staleReason: failed ? loadReason(error) : null, staleWords: words.stale ?? 'Could not refresh.', retry };
  if (failed) return { ...NOTHING, state: 'failed', readable: false, bar: true, title: words.failed, note: loadReason(error), retry };
  return slow
    ? { ...NOTHING, state: 'loading', readable: false, bar: true, title: words.loading }
    : { ...NOTHING, state: 'quiet', readable: false, bar: true };
}
