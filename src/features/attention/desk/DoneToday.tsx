import type { ReactNode } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { stepContextOf } from '@/features/workspace/crons/cronWords';
import { RunSteps } from '@/features/workspace/crons/RunSteps';
import { formatClock, timeInWords } from '@/lib/timeWords';
import { joinWords } from '@/lib/text/lists';
import type { DayRow, DaySource } from '../today/buildDay';
import { afterFailure, agentOfRow, failureStory, runsLine, timeOfRow } from '../today/doneRows';
import { dayWord } from '../today/dayHeading';
import type { Today } from '../today/useToday';
import type { SourceStatus } from '../types';
import { NewTag } from '../textBits';
import { ClampedText } from './ClampedText';
import { useDeskEnv } from './deskEnv';
import { Fold } from './Fold';
import { WhatHappened } from './ItemDetails';
import { idOf } from './ids';
import { ShowChat } from './ShowChat';
import { useWriteTo } from './useWriteTo';

/** Rows in sight before "7 more". */
const SHOWN = 5;
/** About six lines of a result, where nothing can be measured. */
const RESULT_CHARS = 200;

/** What a cron's run did, step by step, what it said, and when it runs next. */
function CronRun({ row, now }: { row: DayRow; now: number }) {
  const { person } = useDeskEnv();
  const { cron } = row;
  if (!cron) return null;
  const agentId = agentOfRow(row);
  const story = failureStory(row);
  const next = cron.nextRun !== undefined && cron.nextRun > now
    ? `It runs next ${timeInWords(cron.nextRun, now)}.`
    : cron.enabled ? undefined : 'It is paused.';
  return (
    <>
      {cron.latest && <RunSteps run={cron.latest} context={stepContextOf(cron.job, person(agentId)?.name ?? agentId ?? 'The agent')} />}
      {cron.error && <p className="desk-error text-red-text">{cron.error}</p>}
      {cron.latest?.summary && <ClampedText text={cron.latest.summary} chars={RESULT_CHARS} markdown />}
      {(story || next) && <p className="type-small">{[story, next].filter(Boolean).join(' ')}</p>}
    </>
  );
}

interface DoneRowProps {
  row: DayRow;
  now: number;
  today: Today;
  /** A cron among all runs says how its runs went instead of whose it is. */
  end?: ReactNode;
}

/** One thing that is done, on a line of 32: when, what and who. It opens to its result. */
function DoneRow({ row, now, today, end }: DoneRowProps) {
  const { person, onOpen } = useDeskEnv();
  const key = `done:${row.key}`;
  const open = today.expanded.has(key);
  const write = useWriteTo({ rowKey: key, target: row.target, today });
  const agentId = agentOfRow(row);
  const who = [person(agentId)?.name ?? agentId, row.kind === 'cron' ? 'cron' : undefined, afterFailure(row)].filter(Boolean).join(', ');
  const prs = row.prs ?? [];
  return (
    <li data-agent={agentId} data-at={row.at} data-jump={row.taskId ? `tasks:${row.taskId}` : row.cronId ? `crons:${row.cronId}` : undefined}>
      <button type="button" data-testid="today-row" aria-expanded={open} aria-controls={open ? idOf('done', row.key) : undefined} className="desk-line" onClick={() => today.toggle(key)}>
        <span className="desk-line-time type-mono">{formatClock(timeOfRow(row))}</span>
        <span className="desk-line-title">{row.title}{today.late.has(row.key) && <> <NewTag /></>}</span>
        {prs.length > 0 && <span className="type-mono whitespace-nowrap">{prs.map(({ number }) => `#${number}`).join(', ')}</span>}
        <span className="type-small whitespace-nowrap">{end ?? who}</span>
      </button>
      {open && (
        <div id={idOf('done', row.key)} data-testid="today-row-detail" className="desk-line-detail">
          {row.kind === 'cron' && <CronRun row={row} now={now} />}
          {row.detail && <ClampedText text={row.detail} chars={RESULT_CHARS} markdown />}
          <div><WhatHappened summary={today.summaryOf(row.sessionKey)} awaiting={today.awaited(row.sessionKey)} /></div>
          <div className="desk-buttons">
            {prs.map(({ number, href }) => href && (
              <WordButton key={number} asChild tone="info"><a href={href} target="_blank" rel="noopener noreferrer">{`Open PR #${number}`}</a></WordButton>
            ))}
            {row.taskId && <WordButton onClick={() => onOpen({ type: 'task', id: row.taskId! })}>Open task</WordButton>}
            {row.cronId && <WordButton onClick={() => onOpen({ type: 'cron', id: row.cronId! })}>Open cron</WordButton>}
            {write.word}
            <ShowChat sessionKey={row.sessionKey} size="row" />
          </div>
          {write.field}
        </div>
      )}
      {write.panel}
    </li>
  );
}

const SOURCE: Record<DaySource, string> = { tasks: 'tasks', crons: 'crons', cronRuns: 'cron runs', sessions: 'chats' };

/** What keeps the list from being the whole day. */
function gapWords(sources: Record<DaySource, SourceStatus>, offline: boolean): string | undefined {
  const about: DaySource[] = ['tasks', 'crons', 'cronRuns'];
  const loading = about.filter((source) => sources[source].state === 'loading');
  if (loading.length > 0) return offline ? 'You are offline, so the day could not be read.' : `Loading ${joinWords(loading.map((source) => SOURCE[source]))}.`;
  if (sources.tasks.state === 'off') return 'Tasks are turned off, so none are listed.';
  return about.some((source) => sources[source].state === 'error') ? '' : undefined;
}

interface DoneTodayProps {
  today: Today;
  now: number;
  offline: boolean;
  /** Folds that stand under the list. */
  children?: ReactNode;
}

/** What was finished today and which crons ran, newest first, with every run of the day behind one line. */
export function DoneToday({ today, now, offline, children }: DoneTodayProps) {
  const { day, daySources, done, allDone, setAllDone } = today;
  const word = dayWord(now);
  const shown = allDone || done.length <= SHOWN ? done : done.slice(0, SHOWN);
  const gap = gapWords(daySources, offline);
  const { receipts, cronPartial } = day.stats;
  return (
    <section id="attention-completed" aria-labelledby="today-done-title" tabIndex={-1} className="desk-section" data-testid="desk-done">
      <h2 id="today-done-title" className="type-card">{`Done ${word.lower}`}</h2>
      {shown.length > 0 && <ul>{shown.map((row) => <DoneRow key={row.key} row={row} now={now} today={today} />)}</ul>}
      {done.length > shown.length && <WordButton className="desk-more" onClick={() => setAllDone(true)}>{done.length - shown.length} more</WordButton>}
      {allDone && done.length > SHOWN && <WordButton className="desk-more" onClick={() => setAllDone(false)}>Show fewer</WordButton>}
      {gap && <p className="desk-none type-small">{gap}</p>}
      {done.length === 0 && gap === undefined && <p className="desk-none type-small">{`Nothing has finished ${word.lower === 'today' ? 'yet today' : `on ${word.title}`}.`}</p>}
      <div className="desk-folds">
        {day.cronsOk.length > 0 && (
          <Fold id="today-crons-ok" testId="today-crons-ok" label={runsLine(receipts, cronPartial)}>
            <p className="type-small">Since midnight, for the crons that are listed now.</p>
            <ul>
              {day.cronsOk.map((row) => (
                <DoneRow key={row.key} row={row} now={now} today={today} end={row.cron && runsLine(row.cron, row.cron.partial).replace(' cron ', ' ')} />
              ))}
            </ul>
          </Fold>
        )}
        {children}
      </div>
    </section>
  );
}
