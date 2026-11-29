/**
 * The Today digest's paragraph: at most two sentences about the operator's day so far, written
 * by the same cheap one-shot model run as the thread summaries (see {@link runOneShot}).
 *
 * The client sends the day's compact facts (counts and short lines, already bounded by the
 * route) with its own local day key, since the server cannot know the viewer's midnight. The
 * facts are fingerprinted. The same fingerprint returns the cached text. New facts start one
 * background generation and answer `pending` (with the previous text, if any) so the client
 * polls; within `minIntervalMs` of the last text, new facts answer `ready` with that text and
 * the next ask after the interval regenerates. A failed run is retried only after a back-off,
 * and the client shows its facts without a paragraph meanwhile.
 *
 * The text keeps at most two sentences ({@link clipSentences}) whatever the model wrote; while a
 * new one is written, the client shows the previous text muted with the time it was written.
 *
 * Ready texts live in memory and in `${NERVE_DATA_DIR:-~/.nerve}/attention/day-summary.json`,
 * one per day key, the newest few days kept.
 * @module
 */

import { createHash } from 'node:crypto';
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
/** Words the paragraph may use; the prompt asks for no more. */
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

/**
 * The text cut cleanly after its `max`th finished sentence. A sentence ends at `.`, `!` or `?`
 * (and any closing quote or bracket) followed by a space and a capital or a digit, the rule the
 * page uses for a summary's first sentence, so "v1.6.0", "e.g. this" and "PR #460." do not cut.
 */
export function clipSentences(text: string, max = DAY_SUMMARY_MAX_SENTENCES): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const end = /[.!?]["')\]]*(?=\s+["'([]?[A-Z0-9])/g;
  let count = 0;
  for (let match = end.exec(flat); match; match = end.exec(flat)) {
    count += 1;
    if (count === max) return flat.slice(0, match.index + match[0].length);
  }
  return flat;
}

export function fingerprintFacts(facts: DayFacts): string {
  // Successful cron runs are not part of the paragraph, so they must not trigger a rewrite.
  const counts = { ...facts.counts };
  delete counts.cronOk;
  return createHash('sha256').update(JSON.stringify({ prompt: DAY_PROMPT_VERSION, ...facts, counts })).digest('hex').slice(0, 32);
}

/**
 * The facts a paragraph must never contradict: what waits on the operator, what is failing, what
 * got done or merged, and which sources were unread. A change here rewrites the paragraph at
 * once; anything else (chat lines) waits for the minimum interval.
 */
export function majorFingerprintFacts(facts: DayFacts): string {
  const { counts } = facts;
  const major = {
    prompt: DAY_PROMPT_VERSION,
    done: counts.done,
    merged: counts.merged,
    cronFailed: counts.cronFailed,
    missing: facts.missing,
    waiting: facts.waiting ?? [],
    failing: facts.failing ?? [],
  };
  return createHash('sha256').update(JSON.stringify(major)).digest('hex').slice(0, 32);
}

export function defaultDaySummaryPath(): string {
  const root = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(root, 'attention', 'day-summary.json');
}

interface Entry {
  fingerprint: string;
  /** Older cache files lack it; such an entry counts as a major change. */
  major?: string;
  text: string;
  updatedAt: number;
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
  const errors = new Map<string, number>();
  const running = new Map<string, Promise<void>>();
  let loaded: Promise<void> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const load = () => {
    loaded ??= (async () => {
      if (!filePath) return;
      try {
        const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf-8')) as { entries?: Record<string, Entry> };
        for (const [day, entry] of Object.entries(raw.entries ?? {})) {
          if (entry && typeof entry.fingerprint === 'string' && typeof entry.text === 'string' && typeof entry.updatedAt === 'number') {
            cache.set(day, entry);
          }
        }
      } catch {
        // Missing or unreadable: start empty.
      }
    })();
    return loaded;
  };

  const persist = () => {
    if (!filePath) return;
    const days = [...cache.keys()].sort();
    for (const day of days.slice(0, Math.max(0, days.length - DAYS_KEPT))) cache.delete(day);
    const body = JSON.stringify({ version: 1, entries: Object.fromEntries(cache) });
    writeChain = writeChain.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp`;
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, filePath);
      } catch (err) {
        console.warn('[attention-day-summary] could not save:', (err as Error).message);
      }
    });
  };

  const start = (facts: DayFacts, fingerprint: string) => {
    const job = runOneShot(rpc, {
      sessionKey: RUN_AS,
      prompt: buildDayPrompt(facts),
      modelRef: model(),
      timeoutMs,
      maxChars: DAY_SUMMARY_MAX_CHARS,
      what: 'Day summary',
    })
      .then((text) => {
        cache.set(facts.day, { fingerprint, major: majorFingerprintFacts(facts), text: clipSentences(text), updatedAt: now() });
        errors.delete(facts.day);
        persist();
      })
      .catch((err: unknown) => {
        errors.set(facts.day, now() + retryMs);
        console.warn(`[attention-day-summary] ${facts.day}: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        running.delete(facts.day);
      });
    running.set(facts.day, job);
  };

  return {
    get: async (facts) => {
      await load();
      const fingerprint = fingerprintFacts(facts);
      const cached = cache.get(facts.day);
      // Served cut too: text kept from an older prompt may still stand in while a new one is written.
      const previous = cached ? { text: clipSentences(cached.text), updatedAt: cached.updatedAt } : {};

      if (cached?.fingerprint === fingerprint) return { status: 'ready', ...previous };
      if (running.has(facts.day)) return { status: 'pending', ...previous };
      // Too soon after the last text, and nothing it states has changed: keep it; an ask after
      // the interval writes a new one. A change in what got done, merged or failed rewrites now.
      const majorChanged = cached?.major !== majorFingerprintFacts(facts);
      const retryAt = errors.get(facts.day);
      if (retryAt !== undefined && now() < retryAt) {
        if (!cached) return { status: 'error' };
        return majorChanged ? { status: 'ready', ...previous, stale: true } : { status: 'ready', ...previous };
      }
      if (cached && !majorChanged && now() - cached.updatedAt < minIntervalMs) return { status: 'ready', ...previous };

      start(facts, fingerprint);
      return { status: 'pending', ...previous };
    },
    whenIdle: async () => {
      while (running.size > 0) await Promise.all(running.values());
      await writeChain;
    },
  };
}
