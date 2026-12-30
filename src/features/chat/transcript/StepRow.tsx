import { memo, useMemo, type ReactNode } from 'react';
import { ArrowUpRight, ChevronRight } from 'lucide-react';
import { Step, type StepState } from '@/components/ui/Steps';
import { WordButton } from '@/components/ui/WordButton';
import { inputOf } from '@/utils/callInput';
import { refusalWords } from '@/utils/callOutcome';
import { explainToolUse } from '@/utils/explainToolUse';
import { describeFinishedCall, type WorkPart } from '@/utils/finishedWork';
import { cn } from '@/lib/utils';
import { agentMessageGist, agentMessageText } from '../agentMessages';
import { DiffView } from '../DiffView';
import { FileContentView } from '../FileContentView';
import { ImageLightbox } from '../ImageLightbox';
import { RunTime } from '../components/RunClock';
import { SearchHighlight } from '../components/SearchHighlight';
import { ShowMoreButton } from '../components/ShowMoreButton';
import { PartyIcon } from './AgentAttribution';
import { Charts } from './Charts';
import { agentNameFrom, useTranscriptEnv } from './env';
import { useStepDisclosure, useStepNames } from './keptSteps';
import { Reading } from './Reading';
import type { StepDecision } from './run';
import { timeTaken, useChanges } from './stepDetails';
import { endStateOf, isRunning, subjectOf, thoughtWords, type WorkStep } from './steps';

/** A call shorter than this shows no clock, so quick ones do not flash 0:00. */
const CLOCK_AFTER_MS = 2000;

/** What a search has to say to a step: the words to mark, and the visit that opens it. */
export interface StepSearch {
  query: string;
  /** Set on the steps of the row the search stands at. */
  reveal: string | null;
}

interface StepRowProps {
  step: WorkStep;
  search?: StepSearch;
  decision?: StepDecision;
  /** Told when the operator opens or folds it: the work then stays open when the run ends. */
  onOpened?: () => void;
}

export function Edits({ step }: { step: WorkStep }) {
  const { edits } = useChanges(step);
  return edits.map((edit, i) => <DiffView key={i} oldText={edit.oldText} newText={edit.newText} filePath={edit.filePath} />);
}

/** The parts of a sentence, files as links and commands in mono. */
export function Words({ parts, query, asLinks = true, spoken = true }: {
  parts: readonly WorkPart[];
  query?: string;
  asLinks?: boolean;
  /** Off where a control beside the words already says them. */
  spoken?: boolean;
}) {
  const { onOpenWorkspacePath } = useTranscriptEnv();
  return parts.map((part, i) => {
    const words = <SearchHighlight text={part.text} query={query} />;
    if (part.kind === 'text') return <span key={i} aria-hidden={!spoken || undefined}>{words}</span>;
    if (part.kind === 'file' && asLinks && onOpenWorkspacePath) {
      return <button key={i} type="button" className="step-subject step-file reach" title={part.path} aria-label={spoken ? undefined : `Open ${part.text}`} onClick={() => void onOpenWorkspacePath(part.path)}>{words}</button>;
    }
    return <span key={i} className="step-subject" aria-hidden={!spoken || undefined}>{words}</span>;
  });
}

interface OpenableProps {
  step: WorkStep;
  state: StepState;
  /** What stands on the line. The first element is the control when the step opens. */
  words: ReactNode;
  on?: ReactNode;
  time?: ReactNode;
  /** What it opens to; without it the step is a line. */
  inside?: ReactNode;
  /** Hangs under the step whether it is open or not. */
  under?: ReactNode;
  reveal: string | null;
  title?: string;
  className?: string;
  onOpened?: () => void;
}

/** A step that opens when pressed. Links in its line stay links. */
function Openable({ step, state, words, on, time, inside, under, reveal, title, className, onOpened }: OpenableProps) {
  const name = useStepNames()(step);
  const { open, toggle } = useStepDisclosure(name, reveal);
  return (
    <Step
      state={state}
      className={cn('turn-step', className)}
      time={time}
      below={(under || (open && inside)) && <div className="step-below">{under}{open && inside}</div>}
    >
      {inside
        ? (
          <button type="button" data-row-key={step.key} data-step-name={name} className="step-open reach" aria-expanded={open} title={title}
            onClick={() => { onOpened?.(); toggle(); }}>
            {words}
          </button>
        )
        : <span data-row-key={step.key} data-step-name={name} title={title}>{words}</span>}
      {on && <> {on}</>}
      {inside && <ChevronRight className="step-arrow" data-open={open || undefined} aria-hidden="true" />}
    </Step>
  );
}

/**
 * What a call was given, whole, and what it gave back, as written: never read as markup. One box holds
 * both, and it scrolls by itself, so the keyboard has to reach it.
 */
function CallText({ input, result, failed, query }: { input: string; result?: string; failed: boolean; query?: string }) {
  return (
    <div className="step-text" data-failed={failed || undefined} tabIndex={0} role="group" aria-label={failed ? 'Error' : result === undefined ? 'What it was given' : 'Result'}>
      {input && <pre className="step-input" aria-label="What it was given"><SearchHighlight text={input} query={query} /></pre>}
      {result !== undefined && <pre className="step-result">{result.trim() ? <SearchHighlight text={result} query={query} /> : 'Nothing came back.'}</pre>}
    </div>
  );
}

function firstLine(text = ''): string {
  const line = text.split('\n').find((part) => part.trim())?.trim() ?? '';
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

const DECIDED: Record<StepDecision, string> = { waiting: 'needs your OK', denied: 'you said no', withdrawn: 'not run' };

function CallStep({ step, search, decision, onOpened }: StepRowProps) {
  const { describeParty } = useTranscriptEnv();
  const { edits, files } = useChanges(step);
  const running = isRunning(step);
  const query = search?.query;
  const input = useMemo(() => inputOf(step.call?.name ?? '', step.call?.input), [step.call]);
  // Its line is marked as it stands. Only what is inside has to be opened for the search
  const holds = Boolean(query?.trim() && [input, step.result ?? '', ...files.map(({ content }) => content)].some((text) => text.toLowerCase().includes(query.toLowerCase())));
  const reveal = holds ? search?.reveal ?? null : null;
  const subject = subjectOf(step);
  const time = running && step.live
    ? <RunTime startedAt={step.live.startedAt} after={CLOCK_AFTER_MS} />
    : timeTaken(step);

  if (decision) {
    return (
      <Openable step={step} state={decision === 'waiting' ? 'needs' : 'stopped'} reveal={reveal} title={step.preview} onOpened={onOpened}
        inside={input && <CallText input={input} failed={false} query={query} />}
        words="Run" on={<><span className="step-subject">{subject}</span> <span className="type-small">{DECIDED[decision]}</span></>} />
    );
  }
  if (running) {
    const asks = /^ask_?user/i.test(step.call?.name.replace(/^mcp__\w+?__/, '') ?? '');
    return (
      <Openable step={step} state={asks ? 'needs' : 'now'} time={asks ? undefined : time} reveal={null} title={step.preview} onOpened={onOpened}
        inside={!asks && input && <CallText input={input} failed={false} query={query} />}
        words={<span aria-live="polite">{asks ? 'A question' : explainToolUse(step.call?.name ?? '', step.call?.input)}</span>}
        on={asks ? <span className="type-small">asks you</span> : undefined} />
    );
  }

  const hasText = Boolean(input) || step.result !== undefined;
  const inside = files.length > 0 || hasText
    ? (
      <>
        {files.map((file, i) => <FileContentView key={i} content={file.content} filePath={file.filePath} />)}
        {hasText && <CallText input={input} result={step.result} failed={step.failed} query={query} />}
      </>
    )
    : undefined;
  // The start of the error stands on the line; the whole of it is inside
  const error = step.failed ? firstLine(step.result)
    : step.call?.end === 'refused' ? refusalWords(step.result ?? '')
      : step.call?.exitCode !== undefined ? `exit code ${step.call.exitCode}` : '';
  const parts = step.call ? describeFinishedCall({ ...step.call, failed: step.failed }, { agentName: agentNameFrom(describeParty) }) : [];
  // The first words are the control, so a file named after them can be a link of its own
  const [first, ...rest] = parts.length > 0 ? parts : [{ kind: 'text' as const, text: step.preview }];
  return (
    <Openable step={step} state={endStateOf(step)} time={time} reveal={reveal} title={step.preview} onOpened={onOpened}
      words={<Words parts={[{ ...first, text: first.text.trimEnd() }]} query={query} asLinks={false} />}
      on={rest.length > 0 || error ? <><Words parts={rest} query={query} />{error && <> <span className="type-small"><SearchHighlight text={error} query={query} /></span></>}</> : undefined}
      under={edits.length > 0 ? <Edits step={step} /> : undefined}
      inside={!input && files.length === 0 && error && step.result?.trim() === error ? undefined : inside} />
  );
}

function ThoughtStep({ step, search, onOpened }: StepRowProps) {
  const { row } = step;
  return (
    <Openable step={step} state="done" reveal={search?.reveal ?? null} onOpened={onOpened}
      words={thoughtWords(row?.thinkingDurationMs)}
      inside={<div className="step-thought"><Reading text={step.rawText} searchQuery={search?.query} /></div>} />
  );
}

function SaidStep({ step, search }: StepRowProps) {
  const { onShowMore } = useTranscriptEnv();
  const { row } = step;
  return (
    <Step state="done" className="turn-step">
      <div data-row-key={step.key} className="step-said">
        <Reading text={step.rawText} searchQuery={search?.query} withoutPictures />
        {row?.cutShort && onShowMore && <ShowMoreButton onShowMore={() => onShowMore(row)} />}
      </div>
    </Step>
  );
}

const OUTCOME = {
  no: { words: 'not delivered', tone: 'text-red-text' },
  unknown: { words: 'delivery unknown', tone: 'text-operator-text' },
  yes: { words: 'no answer', tone: '' },
};

/** A message to another agent: its start on the line, the whole of it with the answer inside. */
function SentStep({ step, search, onOpened }: StepRowProps) {
  const { describeParty, onOpenSession, sessionKey } = useTranscriptEnv();
  const { row } = step;
  const message = row?.agentMessage;
  if (!row || !message) return null;
  const party = describeParty?.(message);
  const name = party?.name ?? 'another agent';
  const where = party?.chat ? `${name}, ${party.chat}` : name;
  const outcome = message.problem && OUTCOME[message.problem.arrived];
  const query = search?.query;
  const other = message.sessionKey;
  return (
    <Openable step={step} state={step.failed ? 'failed' : 'done'} reveal={search?.reveal ?? null} onOpened={onOpened}
      time={timeTaken(step)}
      words={<><PartyIcon party={party} />Sent a message to {where}</>}
      on={outcome
        ? <span className={cn('type-small', outcome.tone)}>{outcome.words}</span>
        : <span className="type-small"><SearchHighlight text={agentMessageGist(row)} query={query} /></span>}
      inside={(
        <div className="step-message">
          <Reading text={agentMessageText(row)} searchQuery={query} withoutPictures />
          {row.extractedImages?.map((image, i) => <ImageLightbox key={i} src={image.url} alt={image.alt || 'Picture'} thumbnailClassName="turn-picture" />)}
          <Charts charts={row.charts} />
          {message.problem && <p className="type-small"><SearchHighlight text={message.problem.reason} query={query} /></p>}
          {message.reply && (
            <div>
              <p className="type-small"><PartyIcon party={party} />{name} answered</p>
              <p className="whitespace-pre-wrap"><SearchHighlight text={message.reply} query={query} /></p>
            </div>
          )}
          {other && party?.listed && other !== sessionKey && onOpenSession && (
            <p className="type-small"><WordButton onClick={() => onOpenSession(other)}>Open {name}’s chat<ArrowUpRight className="step-away" aria-hidden="true" /></WordButton></p>
          )}
        </div>
      )} />
  );
}

/** One step of the work, whatever it was. */
export const StepRow = memo(function StepRow(props: StepRowProps) {
  const { step } = props;
  switch (step.kind) {
    case 'thought': return <ThoughtStep {...props} />;
    case 'said': return <SaidStep {...props} />;
    case 'sent': return <SentStep {...props} />;
    case 'added':
      return (
        <Step state="steered" className="turn-step">
          <span data-row-key={step.key}>You added <span className="step-added"><SearchHighlight text={step.rawText.trim()} query={props.search?.query} /></span></span>
        </Step>
      );
    case 'stopped':
      return <Step state="stopped" className="turn-step"><span data-row-key={step.key}>{step.rawText}</span></Step>;
    default: return <CallStep {...props} />;
  }
});
