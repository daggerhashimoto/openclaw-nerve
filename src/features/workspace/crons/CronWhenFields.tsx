import { useId, useState } from 'react';
import { AgentKeyButton } from '@/components/ui/AgentKey';
import { ChipButton } from '@/components/ui/Chip';
import { Choice } from '@/components/ui/Choice';
import { SentenceSetting } from '@/components/ui/SentenceSetting';
import { formatDay, formatNearDay } from '@/lib/timeWords';
import {
  clockName, everyMsOf, expressionOfDays, firstRunsSentence, intervalOf, isTimeZone, nextRuns, readExpression, runsBetween,
  dayRange, scheduleInWords, scheduleOnTwoClocks, type IntervalUnit, type Schedule,
} from '../schedule';
import { dayRuns, laneMarks } from './cronDay';
import { clockOf, keepsSchedule, noonOf, scheduleOfDraft, scheduleProblem, stepTime, typedTime, type CronDraft, type When } from './cronDraft';
import { otherScheduleInWords, untilInWords } from './cronWords';
import { LaneMarks } from './LaneMarks';
import { MonthPicker } from './MonthPicker';
import { byMinute, plannedRuns } from './plannedRuns';
import { nextRunOf } from './upNext';

const KINDS: { value: When; label: string }[] = [
  { value: 'days', label: 'Days' }, { value: 'every', label: 'Interval' }, { value: 'once', label: 'Once' }, { value: 'expression', label: 'Expression' },
];

const WEEK: [day: number, letter: string, name: string][] = [
  [1, 'M', 'Monday'], [2, 'T', 'Tuesday'], [3, 'W', 'Wednesday'], [4, 'T', 'Thursday'], [5, 'F', 'Friday'], [6, 'S', 'Saturday'], [0, 'S', 'Sunday'],
];

const PRESETS: [count: number, unit: IntervalUnit, label: string][] = [
  [5, 'minute', '5 min'], [15, 'minute', '15 min'], [30, 'minute', '30 min'], [1, 'hour', '1 h'], [2, 'hour', '2 h'], [6, 'hour', '6 h'], [12, 'hour', '12 h'],
];

const ZONES = ['Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo', 'Australia/Sydney'];
/** Opens a field for any other zone. No zone is called this. */
const OTHER_ZONE = 'other';

export interface WhenFieldsProps {
  draft: CronDraft;
  update: (change: Partial<CronDraft>) => void;
  now: number;
  zone: string;
  serverZone: string | undefined;
  /** Show what is wrong, also what is only not done yet. */
  tried: boolean;
  /** Off, it has a schedule and no runs to come. */
  on: boolean;
}

/** When a cron runs: by days, by an interval, once, or by an expression, with the first day it runs on. */
export function CronWhenFields({ draft, update, now, zone, serverZone, tried, on }: WhenFieldsProps) {
  const badId = useId();
  if (draft.when === null) {
    return (
      <>
        <p className="cron-said">{draft.opened && otherScheduleInWords(draft.opened)}</p>
        <p className="type-small">Nerve cannot change that and leaves it as it is.</p>
      </>
    );
  }

  const kept = keepsSchedule(draft);
  const problem = scheduleProblem(draft, now);
  // What was typed wrong shows at once, what is only missing after a press on save
  const shown = problem && !kept && (tried || draft.when === 'once' || (draft.when === 'expression' && draft.expr.trim() !== '')) ? problem.text : null;
  const time = typedTime(draft.time);
  const describedBy = shown ? badId : undefined;
  const timeSetting = (
    <SentenceSetting
      label="Time"
      typed
      value={draft.time}
      placeholder="08:00"
      invalid={shown !== null && !time}
      describedBy={describedBy}
      onChange={(text) => update({ time: text.replace(/[^\d:.]/g, '').slice(0, 5) })}
      onStep={(direction) => update({ time: stepTime(draft.time, direction) })}
    />
  );
  const evenTime = () => { if (time && clockOf(time) !== draft.time) update({ time: clockOf(time) }); };

  const pick = (when: When) => {
    if (when !== 'expression' || draft.expr.trim()) return update({ when });
    // An expression starts from the days that stand there
    const days = draft.when === 'days' && time ? expressionOfDays({ days: draft.days, time }) : null;
    update({ when, expr: days ?? '0 9 * * 1-5' });
  };

  return (
    <>
      <Choice label="Kind of schedule" value={draft.when} options={KINDS} onChange={pick} />
      {draft.when === 'days' && (
        <>
          <p className="cron-said" onBlur={evenTime}>{daysInWords(draft.days)} at {timeSetting}</p>
          <div className="cron-quick" role="group" aria-label="Days" aria-describedby={describedBy}>
            {WEEK.map(([day, letter, name]) => {
              const on = draft.days.includes(day);
              return <AgentKeyButton key={day} name={name} letters={letter} picked={on} onClick={() => update({ days: on ? draft.days.filter((each) => each !== day) : [...draft.days, day] })} />;
            })}
          </div>
        </>
      )}
      {draft.when === 'every' && <Interval draft={draft} update={update} invalid={shown !== null} describedBy={describedBy} />}
      {draft.when === 'once' && (
        <>
          <p className="cron-said" onBlur={evenTime}>Once, on {draft.date ? formatDay(noonOf(draft.date), now) : 'a day you pick'} at {timeSetting}</p>
          {kept && !draft.date && <p className="type-small">Nerve cannot read the date it has now, and leaves it as it is until you pick another one.</p>}
          <MonthPicker value={draft.date} now={now} onChange={(date) => update({ date })} />
        </>
      )}
      {draft.when === 'expression' && <Expression draft={draft} update={update} now={now} zone={zone} invalid={shown !== null} describedBy={describedBy} />}
      {shown && <p id={badId} className="cron-bad type-text text-red-text">{shown}</p>}
      {(!problem || kept) && <Preview draft={draft} kept={kept} on={on} now={now} zone={zone} serverZone={serverZone} />}
      {(draft.when === 'days' || draft.when === 'expression') && <Zone draft={draft} update={update} now={now} zone={zone} serverZone={serverZone} />}
    </>
  );
}

function daysInWords(days: readonly number[]): string {
  const expr = expressionOfDays({ days: [...days], time: { hour: 0, minute: 0 } });
  return expr === null ? 'No day' : scheduleInWords({ kind: 'cron', expr }, 0, 'UTC').replace(/ at 00:00$/, '');
}

function Interval({ draft, update, invalid, describedBy }: Pick<WhenFieldsProps, 'draft' | 'update'> & { invalid: boolean; describedBy: string | undefined }) {
  const { count, unit, opened } = draft;
  // A cron set up elsewhere can count in seconds or in days. Its unit then joins the list.
  const foreign = opened?.scheduleKind === 'every' && opened.everyMs ? intervalOf(opened.everyMs).unit : unit;
  const units = [...new Set<IntervalUnit>(['minute', 'hour', foreign, unit])];
  const everyMs = everyMsOf(Number(count), unit);
  return (
    <>
      <p className="cron-said">
        Every{' '}
        <SentenceSetting
          label="How many"
          typed
          value={count}
          invalid={invalid}
          describedBy={describedBy}
          onChange={(text) => update({ count: text.replace(unit === 'second' ? /[^\d.]/g : /\D/g, '').slice(0, 8) })}
          onStep={(direction) => update({ count: String(Math.max(1, (Number.parseInt(count, 10) || 0) + direction)) })}
        />{' '}
        <SentenceSetting
          label="Unit"
          value={unit}
          options={units.map((each) => ({ value: each, label: `${each}${count === '1' ? '' : 's'}` }))}
          onChange={(value) => update({ unit: value as IntervalUnit })}
        />
      </p>
      <div className="cron-quick" role="group" aria-label="Common intervals">
        {PRESETS.map(([n, each, label]) => (
          <ChipButton key={label} picked={everyMs === everyMsOf(n, each)} onClick={() => update({ count: String(n), unit: each })}>{label}</ChipButton>
        ))}
      </div>
    </>
  );
}

const PART_NAMES: Partial<Record<string, string>> = { date: 'day' };

function Expression({ draft, update, now, zone, invalid, describedBy }: Pick<WhenFieldsProps, 'draft' | 'update' | 'now' | 'zone'> & { invalid: boolean; describedBy: string | undefined }) {
  const { expr } = draft;
  const { parts, cron } = readExpression(expr);
  const typed = expr.trim() !== '';
  const missing = ['minute', 'hour', 'date', 'month', 'weekday'].slice(parts.length);
  const columns = [...parts, ...(parts.length < 5 && !expr.trim().startsWith('@') ? missing.map((name) => ({ name, text: '', problem: 'missing' })) : [])];
  const words = cron ? scheduleInWords({ kind: 'cron', expr }, now, zone) : '';
  return (
    <>
      {/* A quote of what stands right below would say nothing */}
      <p className="cron-said">{cron && !words.startsWith('When') ? words : 'On your own schedule'}</p>
      <div className="cron-expression" data-invalid={invalid ? '' : undefined}>
        <input
          type="text"
          aria-label="Cron expression"
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          placeholder="0 9 * * 1-5"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          value={expr}
          onChange={(event) => update({ expr: event.target.value })}
        />
        {columns.length > 0 && (
          <div className="cron-parts" aria-hidden="true">
            {columns.map((part, index) => (
              <span key={index} data-invalid={typed && part.problem ? '' : undefined}>
                <b>{part.text || '–'}</b>
                <span>{PART_NAMES[part.name] ?? part.name}</span>
              </span>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/** The runs that a schedule in the form leads to, from now on. */
function comingRuns(draft: CronDraft, schedule: Schedule, kept: boolean, now: number, serverZone: string) {
  // Nobody touched it, so the gateway's own next run counts
  const next = kept && draft.opened ? nextRunOf(draft.opened) : undefined;
  if (next !== undefined && next > now) {
    const { opened } = draft;
    const ahead = (from: number, to: number, limit?: number) => (opened ? plannedRuns(opened, now, serverZone, from, to, limit) : []);
    return { first: byMinute(ahead(now, next + 800 * 86_400_000, 3)), between: ahead };
  }
  // An interval without a start counts from the moment it is saved
  const counted: Schedule = schedule.kind === 'every' && schedule.anchorMs === undefined ? { ...schedule, anchorMs: now } : schedule;
  return { first: byMinute(nextRuns(counted, now, 3, serverZone)), between: (from: number, to: number) => runsBetween(counted, from, to, serverZone) };
}

/** The first day the cron runs, and the first runs in words. All of it on the reader's clock. */
function Preview({ draft, kept, on, now, zone, serverZone }: Pick<WhenFieldsProps, 'draft' | 'on' | 'now' | 'zone' | 'serverZone'> & { kept: boolean }) {
  const schedule = scheduleOfDraft(draft);
  if (!schedule) return null;
  const { first, between } = comingRuns(draft, schedule, kept, now, serverZone ?? '');
  if (first.length === 0) return null;
  const range = dayRange(first[0], zone);
  const marks = laneMarks(dayRuns({ runs: [], failing: false, runningAt: undefined, planned: between(Math.max(range.start, now + 1), range.end), day: range, zone }));
  return (
    <>
      <div className="cron-preview">
        <p className="type-small">{formatNearDay(first[0], now)}</p>
        <div className="cron-lane" role="img" aria-label="The first day it runs, by the half hour"><LaneMarks marks={marks} /></div>
        <p className="cron-preview-ends type-mono" aria-hidden="true"><span>00</span><span>12</span><span>24</span></p>
      </div>
      <p className="type-small" aria-live="polite">{firstRunsSentence(first, now, zone, untilInWords(first[0], now), schedule.kind === 'at', on)}</p>
    </>
  );
}

/** Whose clock the days and the expression follow, and what that is on the reader's. */
function Zone({ draft, update, now, zone, serverZone }: Omit<WhenFieldsProps, 'tried' | 'on'>) {
  const own = draft.opened?.scheduleTz?.trim();
  const listed = [...new Set([...ZONES, zone, ...(own ? [own] : [])])];
  const [typing, setTyping] = useState(draft.tz !== '' && !listed.includes(draft.tz));
  const schedule = scheduleOfDraft(draft);
  const here = schedule && scheduleOnTwoClocks(schedule, now, serverZone, zone).here;
  const unknown = draft.tz !== '' && !isTimeZone(draft.tz.trim());
  const options = [
    ...['', ...listed].map((value) => ({ value, label: clockName(value || undefined), ...(value === zone ? { side: 'Yours' } : {}) })),
    { value: OTHER_ZONE, label: 'Another zone' },
  ];
  return (
    <>
      <p className="cron-zone type-small">
        In{' '}
        <SentenceSetting
          label="Time zone"
          typed={typing}
          value={draft.tz}
          options={options}
          onChange={(value) => {
            const picked = options.some((option) => option.value === value);
            if (picked) setTyping(value === OTHER_ZONE);
            update({ tz: value === OTHER_ZONE ? '' : value });
          }}
        />
        {here && `. Here that is ${here}.`}
      </p>
      {typing && <p className="type-small">{unknown ? 'This browser does not know that zone, so it cannot say when the cron runs first.' : 'A city as in Europe/Istanbul. Left empty, it is server time.'}</p>}
    </>
  );
}

