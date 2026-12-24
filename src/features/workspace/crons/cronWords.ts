/**
 * A cron in sentences: how its last run went and when the next one is, who runs it and on what, and
 * where the result goes. The list, the page, the form and the lane's label all take their words here.
 *
 * Every time is the reader's. What a schedule says on its own clock is in ../schedule.
 */

import { cronLatestState } from '@/features/attention/today/buildDay';
import { capitalized, countOf, joinWords } from '@/lib/text/lists';
import { daysFrom, timeInWords } from '@/lib/timeWords';
import { agentOfBoundChat, cronFormOf } from '../cronForm';
import type { CronRunEntry } from '../cronReceipts';
import { isFailedCronStatus, isOkCronStatus } from '../cronStatus';
import { cronTitle } from '../cronTitle';
import type { CronJob, StartedRun } from '../hooks/useCrons';
import { instantOfAt, runDay, scheduleOfJob, scheduleOnTwoClocks } from '../schedule';
import { firstSentence, runKind, startOfRun, wasStartedHere, type StepContext } from './cronRun';
import { nextRunOf } from './upNext';

// ─── Where the result goes ───

const CHANNEL_NAMES: Record<string, string> = {
  last: 'the last used channel', whatsapp: 'WhatsApp', telegram: 'Telegram', discord: 'Discord', signal: 'Signal',
  slack: 'Slack', irc: 'IRC', googlechat: 'Google Chat', imessage: 'iMessage',
};

/** What to write for somebody on a channel. */
export const RECIPIENT_HINTS: Record<string, string> = {
  whatsapp: '+905551234567', telegram: '@username or -100123456789', discord: 'channel-id', signal: '+905551234567',
  slack: '#channel or @user', irc: '#channel', googlechat: 'space-id', imessage: '+905551234567',
};

export function channelName(channel: string): string {
  return CHANNEL_NAMES[channel] ?? channel;
}

/** by: who sends it. An agent that was asked in its prompt sends by itself, and the gateway cannot confirm it. */
export type Destination = { by: 'nobody' } | { by: 'agent' | 'gateway'; to: string };

export function destinationOf(job: CronJob): Destination {
  const form = cronFormOf(job);
  if (form.payloadKind === 'systemEvent' || form.deliveryMode === 'none') return { by: 'nobody' };
  if (form.deliveryMode === 'webhook') return { by: 'gateway', to: 'a web address' };
  const by = job.delivery?.mode === 'announce' ? 'gateway' : 'agent';
  const to = form.to.trim();
  if (job.delivery?.target === 'owner' && !to) return { by, to: 'you' };
  const channel = form.channel ? channelName(form.channel) : 'the default channel';
  if (to) return { by, to: `${to} on ${channel}` };
  return { by, to: form.channel && form.channel !== 'last' ? `the default recipient on ${channel}` : channel };
}

export function resultInWords(destination: Destination): string {
  return 'to' in destination ? `The result goes to ${destination.to}` : 'The result stays in Nerve';
}

/** What the steps of a run have to know about its cron. */
export function stepContextOf(job: CronJob, agent: string): StepContext {
  const reminder = job.payloadKind === 'systemEvent';
  return { agent, reminder, noAgent: !reminder && job.runsAgent === false, destination: destinationOf(job), timeoutSeconds: job.timeoutSeconds };
}

// ─── The state of a cron ───

/** What the color of its key says. */
export type CronState = 'live' | 'error' | 'off';

export interface CronStanding {
  state: CronState;
  /** The first sentence, in the color of the state. */
  first: string;
  /** What follows it: "It tries again at 10:45, in 19 minutes." */
  rest: string;
  /** Set while it stands failed: when, and why. */
  trouble: string | null;
}

/** "at 10:15", "yesterday at 08:00": a time without how far off it is. */
function moment(at: number, now: number): string {
  return timeInWords(at, now).replace(/, .*$/, '');
}

const until = (at: number, now: number) => (at <= now ? 'now' : timeInWords(at, now));

/** How the last run went and when the next one is. `runs` are the ones that are known, or none. */
export function cronStanding(job: CronJob, { runs, started, agent, now }: {
  runs?: readonly CronRunEntry[];
  started?: StartedRun;
  agent: string;
  now: number;
}): CronStanding {
  if (job.running) {
    const since = job.runningAtMs;
    const here = wasStartedHere({ startedAt: since }, started) ? ', started by you' : '';
    return { state: 'live', first: since === undefined ? 'Running now.' : `Running since ${moment(since, now).replace(/^at /, '')}${here}.`, rest: '', trouble: null };
  }

  const latest = cronLatestState(job, runs ? [...runs] : undefined, now);
  const failing = job.enabled && latest.failing;
  const next = nextRunOf(job);
  const then = next === undefined ? '' : `${failing ? 'It tries again' : 'Next'} ${until(next, now)}.`;
  const lastStart = job.lastRun ? Date.parse(job.lastRun) : undefined;
  const run = runs?.reduce<CronRunEntry | undefined>((a, b) => (!a || b.at > a.at ? b : a), undefined);
  // The history is read after the list, so either of them can be the newer one
  const known = run && (lastStart === undefined || startOfRun(run) >= lastStart - 1000) ? run : undefined;
  const at = known ? startOfRun(known) : lastStart;

  if (failing) {
    const failed = latest.newest && latest.fromHistory ? startOfRun(latest.newest) : lastStart ?? latest.at;
    const when = failed === undefined ? '' : ` ${moment(failed, now)}`;
    const why = firstSentence(latest.error);
    return { state: 'error', first: `Failed${when}.`, rest: then, trouble: `Failed${when}.${why ? ` ${why}.` : ''}` };
  }

  const quiet = (first: string, rest: string): CronStanding => ({ state: 'off', first, rest, trouble: null });
  if (at === undefined) {
    return job.enabled ? quiet('Has not run yet.', then.replace(/^Next/, 'It runs')) : quiet('Off, and has not run yet.', '');
  }
  const when = moment(at, now);
  const status = known?.status ?? job.lastStatus;
  if (!job.enabled) return quiet('Off.', isFailedCronStatus(status) ? `Its last run, ${when}, failed.` : `It last ran ${when}.`);
  if (latest.checkedAt !== undefined) return quiet(`Its check failed ${when}, and went well ${moment(latest.checkedAt, now)}.`, then);
  return quiet(`${endedInWords(job, known, status, when, agent)}.`, then);
}

function endedInWords(job: CronJob, run: CronRunEntry | undefined, status: string | undefined, when: string, agent: string): string {
  const kind = run && runKind(run);
  if (kind === 'skipped' || status?.toLowerCase() === 'skipped') return `Skipped ${when}`;
  if (kind === 'record') return `Started ${when}`;
  if (kind === 'needs') return `Ran ${when}, and ${job.runsAgent === false ? 'it' : agent} says ${run?.result?.outcome === 'blocked' ? 'it cannot go on' : 'it needs you'}`;
  const delivered = run ? run.deliveryStatus === 'delivered' || run.delivered === true : job.lastDeliveryStatus === 'delivered';
  if (delivered) return `Ran ${when} and was delivered`;
  const lost = run ? kind === 'lost' : job.lastDeliveryStatus === 'not-delivered' && destinationOf(job).by === 'gateway';
  if (lost) return `Ran ${when}, but the result was not delivered`;
  return isOkCronStatus(status) || !status ? `Ran ${when}` : `Ran ${when}. The gateway says “${status}”`;
}

// ─── The headline ───

/** What runs now, or else what runs next. Null while no cron is known. */
export function headline(jobs: readonly CronJob[], { started, now }: { started: Readonly<Record<string, StartedRun>>; now: number }): { title: string; note: string } | null {
  if (jobs.length === 0) return null;
  const running = jobs.filter((job) => job.running);
  if (running.length > 1) {
    const names = running.map(cronTitle);
    return { title: `${capitalized(countOf(running.length, 'cron'))} are running`, note: `${names.length > 3 ? `${names.slice(0, 3).join(', ')} and more` : joinWords(names)}.` };
  }
  if (running.length === 1) {
    const [job] = running;
    const since = job.runningAtMs;
    const here = wasStartedHere({ startedAt: since }, started[job.id]);
    const note = since === undefined ? '' : `${here ? 'You started it' : 'It started'} ${moment(since, now)}.`;
    return { title: `${cronTitle(job)} is running`, note };
  }
  const next = jobs.flatMap((job) => { const at = nextRunOf(job); return at === undefined ? [] : [{ job, at }]; }).sort((a, b) => a.at - b.at)[0];
  if (!next) return { title: 'Nothing is planned', note: jobs.some((job) => job.enabled) ? 'No cron that is on has a time to run at.' : 'Every cron is off.' };
  return { title: `${cronTitle(next.job)} runs next`, note: next.at <= now ? 'It is due now.' : `${capitalized(timeInWords(next.at, now))}.` };
}

// ─── When, in words ───

/** When a cron runs that does not go by the clock. */
const OTHER_SCHEDULES: Partial<Record<CronJob['scheduleKind'], string>> = {
  'on-exit': 'When a command has ended', stream: 'When a watched command reports something', event: 'When an event arrives',
};

export function otherScheduleInWords(job: Pick<CronJob, 'scheduleKind'>): string {
  return OTHER_SCHEDULES[job.scheduleKind] ?? 'On a schedule of its own';
}

/** The line under a name. It names the clock when that is not the reader's, and shortens a date. */
export function scheduleLine(job: CronJob, { now, serverZone, zone }: { now: number; serverZone: string | undefined; zone: string }): string {
  const schedule = scheduleOfJob(job);
  if (!schedule) return otherScheduleInWords(job);
  if (schedule.kind === 'at') {
    const at = instantOfAt(schedule.at);
    return at === null ? 'Once' : `Once, ${runDay(at, now, zone)}`;
  }
  const { words, clock } = scheduleOnTwoClocks(schedule, now, serverZone, zone);
  return clock ? `${words}, ${clock}` : words;
}

const countIn = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`;

/** The hours and minutes until a time within the next half day: "in 3 hours 34 minutes". Else empty. */
export function untilInWords(at: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  if (daysFrom(at, now) !== 0 || minutes >= 720) return '';
  const hours = Math.floor(minutes / 60);
  return `in ${[hours ? countIn(hours, 'hour') : '', minutes % 60 ? countIn(minutes % 60, 'minute') : ''].filter(Boolean).join(' ')}`;
}

// ─── Who runs it ───

/**
 * Where an agent's task runs: by itself, in a chat, in a conversation it keeps for itself, or by itself
 * with the last part of a chat to read (`beside…`).
 */
type Place = 'alone' | 'main' | 'chat' | 'kept' | 'besideMain' | 'besideChat';

/** For the end of "Atlas runs it …", and for "It runs …" in the form, where the agent may be about to change. */
const PLACES: Record<Exclude<Place, 'alone'>, { page: string; form: string }> = {
  main: { page: 'in its main chat', form: "in the agent's main chat and shares its context" },
  chat: { page: 'in one of its chats', form: "in one of the agent's chats and shares its context" },
  kept: { page: 'in a conversation of its own, which remembers earlier runs', form: 'in a conversation of its own and remembers earlier runs' },
  besideMain: { page: 'with the context of its main chat', form: "with the context of the agent's main chat" },
  besideChat: { page: 'with the context of the chat it was made in', form: 'with the context of the chat it was made in' },
};

const isMainChat = (sessionKey: string | undefined) => /^agent:[^:]+:main$/.test(sessionKey ?? '');

function placeOf(job: Pick<CronJob, 'sessionTarget' | 'sessionKey'>): Place {
  const target = job.sessionTarget ?? 'isolated';
  if (target === 'isolated') return 'alone';
  if (target === 'main') return 'main';
  if (target === 'current') return isMainChat(job.sessionKey) ? 'besideMain' : 'besideChat';
  if (agentOfBoundChat(job) === undefined) return 'kept';
  return isMainChat(target.slice('session:'.length)) ? 'main' : 'chat';
}

export function placeInWords(job: Pick<CronJob, 'sessionTarget' | 'sessionKey'>): string {
  const place = placeOf(job);
  return place === 'alone' ? 'on its own' : PLACES[place].page;
}

/**
 * What the form says of a task that does not run by itself: that this stays, or what a save makes of it
 * now that another agent is picked (`to`), which cannot take the chat along. Empty when there is nothing to say.
 */
export function placeInForm(job: Pick<CronJob, 'sessionTarget' | 'sessionKey'>, to?: string): string {
  const place = placeOf(job);
  if (place === 'alone') return '';
  if (to === undefined) return `It runs ${PLACES[place].form}. That stays as it is.`;
  switch (place) {
    case 'main': return `Once you save, it runs in ${to}'s main chat and shares its context.`;
    case 'besideMain': return `Once you save, it runs with the context of ${to}'s main chat.`;
    case 'besideChat': return `Once you save, it runs with the context of ${to}'s main chat, and no longer with that of the chat it was made in.`;
    case 'kept': return `Once you save, it starts a new conversation with ${to}, which does not know the earlier runs.`;
    // Only the agent it belongs to can use it, so nothing is saved: see draftProblems
    case 'chat': return '';
  }
}

/** A time limit as the gateway keeps it, in words: "It stops after 5 minutes." Empty when none is set. */
export function limitInWords(seconds: number | undefined): string {
  if (seconds === undefined) return '';
  return seconds > 0 ? `It stops after ${limitLength(seconds)}.` : 'It has no time limit.';
}

/** "5 minutes", "90 seconds", "1 hour". Whole units only, so nothing is rounded away. */
export function limitLength(seconds: number): string {
  const [size, unit] = seconds % 3600 === 0 ? [3600, 'hour'] : seconds % 60 === 0 ? [60, 'minute'] : [1, 'second'];
  return countIn(seconds / size, unit);
}

// ─── Search ───

/** Whether every word of a search is in the name, the schedule in words or the agent's name. */
export function matchesSearch(search: string, texts: readonly (string | undefined)[]): boolean {
  const heap = texts.filter(Boolean).join(' ').toLowerCase();
  return search.toLowerCase().split(/\s+/).every((word) => heap.includes(word));
}

