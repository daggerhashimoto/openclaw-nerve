/**
 * The Today digest's paragraph: at most two sentences about the operator's day so far, written
 * by the same cheap one-shot model run as the thread summaries (see {@link runOneShot}).
 *
 * The client sends the day's compact facts (counts and short lines, already bounded by the
 * route) with its own local day key, since the server cannot know the viewer's midnight. The
 * facts are fingerprinted. The same fingerprint returns the cached text. New facts start one
 * background generation and answer `pending` (with the previous text when waiting/failing items
 * are not contradicted) so the client polls; within `minIntervalMs` of the last text, minor
 * count-only changes answer `ready` with that text and the next ask after the interval
 * regenerates, while changes to waiting, failing, done items, or chats regenerate right away.
 * Newer facts arriving while a run is already in flight queue a follow-up generation. A failed
 * run is retried only after a back-off, never hiding major staleness under `status: 'ready'`.
 *
 * The text keeps at most two sentences, {@link DAY_SUMMARY_MAX_WORDS} words, and
 * {@link DAY_SUMMARY_MAX_CHARS} characters ({@link clipSentences}), capped cleanly on a sentence
 * boundary without mid-sentence ellipsis; while a non-contradicted rewrite runs, the client shows
 * the previous text muted with the time it was written.
 *
 * Ready texts live in memory and in `${NERVE_DATA_DIR:-~/.nerve}/attention/day-summary.json`,
 * partitioned per day and viewer timezone/clock shift so different timezones never collide,
 * the newest few days kept.
 * @module
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SUMMARY_RETRY_MS,
  SUMMARY_TIMEOUT_MS,
  runOneShot,
  type RpcCall,
  type SummaryResult,
} from './attention-summaries.js';

export interface DayFacts {
  /** The viewer's local day, `YYYY-MM-DD`. */
  day: string;
  /** Optional viewer timezone identifier/offset, isolating cross-timezone caches. */
  tz?: string;
  counts: {
    sessions: number;
    done: number;
    merged: number;
    /** Ignored: successful cron runs are not part of the day paragraph. */
    cronOk?: number;
    /** Cron jobs whose latest run failed; a failure a later run recovered is not counted. */
    cronFailed: number;
  };
  /** What waits on the operator: a chat's question, a decision. Older pages leave it out. */
  waiting?: string[];
  /** What is failing now, with its error. Older pages put failures in `done`. */
  failing?: string[];
  /** Newest first, one short line each. */
  done: string[];
  /** One short line per session active today. */
  chats: string[];
  /** Sources that could not be read, by name. */
  missing: string[];
}

export interface DaySummaryOptions {
  rpc: RpcCall;
  filePath?: string;
  model?: () => string | undefined;
  now?: () => number;
  timeoutMs?: number;
  retryMs?: number;
  minIntervalMs?: number;
}

/**
 * `stale`: the text was written for older facts that matter (what waits, fails or got done) and
 * cannot be written again yet (a failed run is backing off), so the page shows it as the
 * previous reading, as it does while `pending`.
 */
export type DaySummaryResult = SummaryResult & { stale?: boolean };

export interface DaySummary {
  get: (facts: DayFacts) => Promise<DaySummaryResult>;
  whenIdle: () => Promise<void>;
}

export const DAY_SUMMARY_MIN_INTERVAL_MS = 10 * 60_000;
export const DAY_SUMMARY_MAX_CHARS = 360;
/** Words the paragraph may use; the prompt asks for no more, and clipping enforces it. */
export const DAY_SUMMARY_MAX_WORDS = 45;
/**
 * Changes whenever the prompt does, so text written to an older prompt is written again rather
 * than served from the cache for the rest of the day.
 */
export const DAY_PROMPT_VERSION = 3;
/** Sentences the paragraph may keep; the prompt asks for no more, and the text is cut to them. */
export const DAY_SUMMARY_MAX_SENTENCES = 2;
/** The run goes out as the main agent; the explicit session keeps it off the main thread. */
const RUN_AS = 'agent:main:main';
const DAYS_KEPT = 14;
const MAX_LANES_PER_DAY = 8;
/** Generous limit passed to `runOneShot` so `clipSentences` handles sentence/word/char capping cleanly. */
const RAW_ONE_SHOT_MAX_CHARS = 4_000;
const DONE_CLOCK_RE = /^(\d{2}):(\d{2})\s+(.+)$/;

export function buildDayPrompt(facts: DayFacts): string {
  const waiting = facts.waiting ?? [];
  const failing = facts.failing ?? [];
  const lines = [
    'You write a short note for the operator of a team of AI agents about their day so far.',
    `Write at most two short plain sentences, ${DAY_SUMMARY_MAX_WORDS} words at most in all.`,
    'First what waits on the operator (name who asks what) and what is failing; what got done comes last, in a few words. Only cron jobs still failing are listed; do not mention cron jobs that ran fine or that recovered.',
    'When there is more than fits, name the most important few and leave the rest out.',
    'Do not state counts or totals of chats, sessions, tasks or pull requests: the page already shows them. Name the things instead.',
    'Leave out anything that is empty; do not say that nothing was done, merged or failing.',
    'Use only the facts below. Do not add names, numbers or events that are not listed, and do not say anything is open or waiting unless the facts show it. If a source was not read, do not guess about it.',
    'No markdown, no lists, no headings and no preamble.',
    '',
    `Day: ${facts.day}`,
  ];
  if (facts.missing.length > 0) lines.push(`Not read: ${facts.missing.join(', ')}.`);
  lines.push('', 'Waiting on the operator:', ...(waiting.length > 0 ? waiting : ['(nothing)']));
  lines.push('', 'Failing now:', ...(failing.length > 0 ? failing : ['(nothing)']));
  lines.push('', 'Done today, newest first:', ...(facts.done.length > 0 ? facts.done : ['(nothing)']));
  lines.push('', 'Chats today:', ...(facts.chats.length > 0 ? facts.chats : ['(none)']));
  return lines.join('\n');
}

function countWords(text: string): number {
  return text ? text.split(/\s+/).filter(Boolean).length : 0;
}

/**
 * The text cut cleanly after its `max`th finished sentence while also enforcing the word cap
 * ({@link DAY_SUMMARY_MAX_WORDS}) and character cap ({@link DAY_SUMMARY_MAX_CHARS}). A sentence
 * ends at `.`, `!` or `?` (and any closing quote or bracket) followed by a space and a capital or
 * a digit, so "v1.6.0", "e.g. this" and "PR #460." do not cut. If a sentence exceeds the cap, it
 * snaps to the last finished sentence that fits, falling back to a clean word boundary without
 * mid-sentence `"..."` truncation only when the very first sentence exceeds the cap.
 */
export function clipSentences(
  text: string,
  max = DAY_SUMMARY_MAX_SENTENCES,
  maxWords = DAY_SUMMARY_MAX_WORDS,
  maxChars = DAY_SUMMARY_MAX_CHARS,
): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';

  const end = /[.!?]["')\]]*(?=\s+["'([]?[A-Z0-9])/g;
  const sentences: string[] = [];
  let start = 0;
  for (let match = end.exec(flat); match; match = end.exec(flat)) {
    const stop = match.index + match[0].length;
    sentences.push(flat.slice(start, stop).trim());
    start = stop;
    if (sentences.length === max) break;
  }
  if (sentences.length < max && start < flat.length) {
    const tail = flat.slice(start).trim();
    if (tail) sentences.push(tail);
  }

  let kept = '';
  for (const sentence of sentences) {
    const candidate = kept ? `${kept} ${sentence}` : sentence;
    if (countWords(candidate) <= maxWords && candidate.length <= maxChars) {
      kept = candidate;
    } else {
      break;
    }
  }
  if (kept) return kept;

  // Even the first sentence exceeds the word or character cap: cut cleanly on a word boundary.
  const first = sentences[0] ?? flat;
  const words = first.split(/\s+/).filter(Boolean).slice(0, maxWords);
  let out = '';
  for (const word of words) {
    const next = out ? `${out} ${word}` : word;
    if (next.length > maxChars) break;
    out = next;
  }
  return (out || first.slice(0, maxChars)).replace(/[\s,;:-]+$/, '').trim();
}

export function fingerprintFacts(facts: DayFacts): string {
  // Successful cron runs are not part of the paragraph, so they must not trigger a rewrite.
  const counts = { ...facts.counts };
  delete counts.cronOk;
  return createHash('sha256').update(JSON.stringify({ prompt: DAY_PROMPT_VERSION, ...facts, counts })).digest('hex').slice(0, 32);
}

/**
 * The facts a paragraph must stay current with: what waits on the operator, what is failing,
 * what got done or merged (including item lines), active chats, and which sources were unread.
 * A change here rewrites the paragraph at once; count-only metadata changes wait for the minimum
 * interval.
 */
export function majorFingerprintFacts(facts: DayFacts): string {
  const { counts } = facts;
  const major = {
    prompt: DAY_PROMPT_VERSION,
    ...(facts.tz ? { tz: facts.tz } : {}),
    done: counts.done,
    merged: counts.merged,
    cronFailed: counts.cronFailed,
    missing: facts.missing,
    waiting: facts.waiting ?? [],
    failing: facts.failing ?? [],
    doneLines: facts.done,
    chats: facts.chats,
  };
  return createHash('sha256').update(JSON.stringify(major)).digest('hex').slice(0, 32);
}

/**
 * The urgent state a paragraph leads with and must never contradict: what waits on the operator
 * and what is failing now. When this changes, stale prior prose is not served while regenerating
 * or backing off.
 */
export function urgentFingerprintFacts(facts: DayFacts): string {
  const urgent = {
    cronFailed: facts.counts.cronFailed,
    waiting: facts.waiting ?? [],
    failing: facts.failing ?? [],
  };
  return createHash('sha256').update(JSON.stringify(urgent)).digest('hex').slice(0, 32);
}

function parseDoneClocks(lines: readonly string[] | undefined): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of lines ?? []) {
    const match = DONE_CLOCK_RE.exec(line);
    if (!match) continue;
    const minutes = Number(match[1]) * 60 + Number(match[2]);
    const body = match[3].trim();
    if (body && !map.has(body)) map.set(body, minutes);
  }
  return map;
}

/**
 * Infers the viewer-local clock shift in minutes [0, 1440) when two fact payloads describe the
 * same done item under different local `HH:MM` clocks (e.g. UTC vs Europe/Istanbul = +180).
 * Returns `null` when no overlapping done item body exists.
 */
function inferredClockShift(base: readonly string[] | undefined, candidate: readonly string[]): number | null {
  const baseMap = parseDoneClocks(base);
  if (baseMap.size === 0) return null;
  for (const [body, mins] of parseDoneClocks(candidate)) {
    const baseMins = baseMap.get(body);
    if (baseMins !== undefined) {
      return ((mins - baseMins) % 1440 + 1440) % 1440;
    }
  }
  return null;
}

function dayPrefix(laneKey: string): string {
  const sep = laneKey.indexOf('::');
  return sep === -1 ? laneKey : laneKey.slice(0, sep);
}

export function defaultDaySummaryPath(): string {
  const root = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(root, 'attention', 'day-summary.json');
}

interface Entry {
  fingerprint: string;
  /** Older cache files lack it; such an entry counts as a major change. */
  major?: string;
  /** Fingerprint of waiting/failing facts when this entry was written. */
  urgent?: string;
  /** Viewer timezone tag if provided by the client. */
  tz?: string;
  /** Done lines used to detect cross-timezone clock shifts even when `tz` is absent. */
  done?: string[];
  text: string;
  updatedAt: number;
}

interface LaneMeta {
  tz?: string;
  done?: string[];
}

export function createDaySummary(options: DaySummaryOptions): DaySummary {
  const {
    rpc,
    filePath,
    model = () => undefined,
    now = Date.now,
    timeoutMs = SUMMARY_TIMEOUT_MS,
    retryMs = SUMMARY_RETRY_MS,
    minIntervalMs = DAY_SUMMARY_MIN_INTERVAL_MS,
  } = options;

  const cache = new Map<string, Entry>();
  const laneMeta = new Map<string, LaneMeta>();
  const errors = new Map<string, number>();
  const running = new Map<string, { job: Promise<void>; fingerprint: string }>();
  const queued = new Map<string, string>();
  let loaded: Promise<void> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const rememberLane = (laneKey: string, facts: Pick<DayFacts, 'tz' | 'done'>) => {
    const prev = laneMeta.get(laneKey);
    laneMeta.set(laneKey, {
      tz: facts.tz ?? prev?.tz,
      done: facts.done.length > 0 ? facts.done : prev?.done,
    });
  };

  /**
   * Resolves a cache lane for `facts` isolated by viewer timezone or inferred local clock shift.
   * The first viewer for a day uses the bare `YYYY-MM-DD` key for single-viewer persistence
   * compatibility; viewers in other timezones get their own lane so they never collide or thrash.
   */
  const resolveLaneKey = (facts: DayFacts): string => {
    const baseKey = facts.day;
    const baseMeta = laneMeta.get(baseKey);
    const hasBase = cache.has(baseKey) || running.has(baseKey) || baseMeta !== undefined;

    if (facts.tz) {
      for (const [key, meta] of laneMeta) {
        if (dayPrefix(key) === baseKey && meta.tz === facts.tz) return key;
      }
      if (!hasBase) return baseKey;
      if (baseMeta?.tz === undefined) {
        const shift = inferredClockShift(baseMeta?.done, facts.done);
        if (shift === null || shift === 0) return baseKey;
      }
      return `${baseKey}::tz:${facts.tz}`;
    }

    if (!hasBase) return baseKey;
    const shift = inferredClockShift(baseMeta?.done, facts.done);
    if (shift === null || shift === 0) return baseKey;
    return `${baseKey}::shift:${shift}`;
  };

  const load = () => {
    loaded ??= (async () => {
      if (!filePath) return;
      try {
        const text = await fs.promises.readFile(filePath, 'utf-8');
        const raw = JSON.parse(text) as { entries?: Record<string, Entry> } | null;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          console.warn('[attention-day-summary] could not load: unexpected cache format');
          return;
        }
        for (const [key, entry] of Object.entries(raw.entries ?? {})) {
          if (entry && typeof entry.fingerprint === 'string' && typeof entry.text === 'string' && typeof entry.updatedAt === 'number') {
            cache.set(key, entry);
            laneMeta.set(key, {
              tz: typeof entry.tz === 'string' ? entry.tz : undefined,
              done: Array.isArray(entry.done) ? entry.done.filter((item): item is string => typeof item === 'string') : undefined,
            });
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[attention-day-summary] could not load:', err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return loaded;
  };

  const persist = () => {
    if (!filePath) return;
    const distinctDays = [...new Set([...cache.keys()].map(dayPrefix))].sort();
    const expiredDays = new Set(distinctDays.slice(0, Math.max(0, distinctDays.length - DAYS_KEPT)));
    for (const key of [...cache.keys()]) {
      if (expiredDays.has(dayPrefix(key))) {
        cache.delete(key);
        laneMeta.delete(key);
      }
    }
    // Cap lanes per day so arbitrary viewer shifts cannot grow the cache unboundedly.
    const lanesByDay = new Map<string, string[]>();
    for (const key of cache.keys()) {
      const day = dayPrefix(key);
      lanesByDay.set(day, [...(lanesByDay.get(day) ?? []), key]);
    }
    for (const [day, keys] of lanesByDay) {
      if (keys.length <= MAX_LANES_PER_DAY) continue;
      const removable = keys
        .filter((key) => key !== day)
        .sort((a, b) => (cache.get(a)?.updatedAt ?? 0) - (cache.get(b)?.updatedAt ?? 0));
      for (const drop of removable.slice(0, keys.length - MAX_LANES_PER_DAY)) {
        cache.delete(drop);
        laneMeta.delete(drop);
      }
    }
    const body = JSON.stringify({ version: 1, entries: Object.fromEntries(cache) });
    writeChain = writeChain.then(async () => {
      const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, filePath);
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        console.warn('[attention-day-summary] could not save:', err instanceof Error ? err.message : String(err));
      }
    });
  };

  const start = (laneKey: string, facts: DayFacts, fingerprint: string, major: string, urgent: string) => {
    rememberLane(laneKey, facts);
    const job = runOneShot(rpc, {
      sessionKey: RUN_AS,
      prompt: buildDayPrompt(facts),
      modelRef: model(),
      timeoutMs,
      maxChars: RAW_ONE_SHOT_MAX_CHARS,
      what: 'Day summary',
    })
      .then((text) => {
        const clipped = clipSentences(text);
        if (!clipped) throw new Error('The model returned no text');
        cache.set(laneKey, {
          fingerprint,
          major,
          urgent,
          ...(facts.tz ? { tz: facts.tz } : {}),
          ...(facts.done.length > 0 ? { done: facts.done } : {}),
          text: clipped,
          updatedAt: now(),
        });
        rememberLane(laneKey, facts);
        errors.delete(laneKey);
        persist();
      })
      .catch((err: unknown) => {
        errors.set(laneKey, now() + retryMs);
        console.warn(`[attention-day-summary] ${facts.day}: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        running.delete(laneKey);
      });
    running.set(laneKey, { job, fingerprint });
  };

  return {
    get: async (facts) => {
      await load();
      const laneKey = resolveLaneKey(facts);
      const fingerprint = fingerprintFacts(facts);
      const major = majorFingerprintFacts(facts);
      const urgent = urgentFingerprintFacts(facts);
      const cached = cache.get(laneKey);
      // Served cut too: text kept from an older prompt may still stand in while a new one is written.
      const previous = cached ? { text: clipSentences(cached.text), updatedAt: cached.updatedAt } : {};
      const majorChanged = cached?.major !== major;
      const urgentChanged = cached?.urgent !== undefined && cached.urgent !== urgent;
      const safePrevious = urgentChanged ? {} : previous;

      if (cached?.fingerprint === fingerprint) {
        if (queued.get(laneKey) === fingerprint) queued.delete(laneKey);
        return { status: 'ready', ...previous };
      }

      const activeRun = running.get(laneKey);
      if (activeRun) {
        if (activeRun.fingerprint !== fingerprint) queued.set(laneKey, fingerprint);
        return { status: 'pending', ...safePrevious };
      }

      const retryAt = errors.get(laneKey);
      if (retryAt !== undefined && now() < retryAt) {
        if (!cached) return { status: 'error' };
        if (urgentChanged) return { status: 'error', stale: true };
        if (majorChanged) return { status: 'error', ...previous, stale: true };
        return { status: 'ready', ...previous };
      }

      const wasQueued = queued.get(laneKey) === fingerprint;
      if (cached && !majorChanged && !wasQueued && now() - cached.updatedAt < minIntervalMs) {
        return { status: 'ready', ...previous };
      }

      queued.delete(laneKey);
      start(laneKey, facts, fingerprint, major, urgent);
      return { status: 'pending', ...safePrevious };
    },
    whenIdle: async () => {
      while (running.size > 0) await Promise.all([...running.values()].map((entry) => entry.job));
      await writeChain;
    },
  };
}
