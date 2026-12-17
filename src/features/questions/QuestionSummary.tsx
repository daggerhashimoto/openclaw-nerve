/**
 * What became of an ask_user prompt, kept in the transcript after the dock
 * closes: each question beside the operator's answer, or the prompt's outcome
 * when it was skipped or ran out of time.
 */
import { Pane } from '@/components/ui/Pane';
import { outcomeWords, type QuestionPrompt } from './questionModel';
import { summaryAnswerText } from './questionSummaryRows';
import { SearchHighlight } from '@/features/chat/components/SearchHighlight';

const timeClass = 'shrink-0 font-mono text-[0.8rem] tabular text-muted-foreground';

export function QuestionSummary({ prompt, searchQuery }: { prompt: QuestionPrompt; searchQuery?: string }) {
  const time = new Date(prompt.resolvedAtMs ?? prompt.expiresAtMs)
    .toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const answered = prompt.status === 'answered';
  return (
    <div className="relative pb-1 pl-6 pt-2 text-muted-foreground" data-question-summary={prompt.id}>
      <div className="flex min-h-[var(--row-unit)] min-w-0 items-center gap-2 text-[0.8rem]">
        <Pane state={answered ? 'operator' : 'off'} size="sm" className="absolute left-0 top-[1.1rem]" label={answered ? 'Answered' : undefined} />
        <span className="min-w-0 truncate font-medium">
          <SearchHighlight text={outcomeWords(prompt)} query={searchQuery} />
        </span>
        <span className={`ml-auto ${timeClass}`}>{time}</span>
      </div>
      {prompt.message && <p className="whitespace-pre-wrap break-words"><SearchHighlight text={prompt.message} query={searchQuery} /></p>}
      <dl className="mt-0.5 grid grid-cols-1 gap-x-4 gap-y-1 text-[0.867rem] sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {prompt.questions.map((q, i) => {
          const answer = summaryAnswerText(prompt, i);
          return (
            <div key={q.questionId} className="contents">
              <dt className="min-w-0 text-muted-foreground">
                <SearchHighlight text={q.question} query={searchQuery} />
              </dt>
              <dd className="min-w-0 pb-1 text-foreground sm:pb-0">
                {answer
                  ? <SearchHighlight text={answer} query={searchQuery} />
                  : <span className="text-muted-foreground">{prompt.status === 'cancelled' ? 'Skipped' : 'Expired'}</span>}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
