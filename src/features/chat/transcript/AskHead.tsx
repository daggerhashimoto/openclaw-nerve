import { memo } from 'react';
import { Mic } from 'lucide-react';
import { WordButton } from '@/components/ui/WordButton';
import { summaryAnswerText } from '@/features/questions/questionSummaryRows';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { cn } from '@/lib/utils';
import { agentMessageGist, isLongAgentMessage } from '../agentMessages';
import { ImageLightbox } from '../ImageLightbox';
import { SearchHighlight } from '../components/SearchHighlight';
import { ShowMoreButton } from '../components/ShowMoreButton';
import { filesBesidePreviews, inboundPictureUrl, isInboundPicture } from '../operations/inboundMedia';
import { UNKNOWN_DELIVERY, type ChatMsg } from '../types';
import { useInboundDownloads } from '../useInboundDownloads';
import { AgentAttribution } from './AgentAttribution';
import { Charts } from './Charts';
import { useTranscriptEnv } from './env';
import { Files } from './Files';
import { Reading } from './Reading';
import { askOf } from './rows';
import { useDisclosure } from './useDisclosure';

/** From this many characters on, what was asked is set smaller. */
const LONG_FROM = 151;

interface AskProps {
  row: ChatMsg;
  searchQuery?: string;
  reveal: string | null;
}

/** What heads a turn: the prompt in the heading face, who asked, and what came with it. */
export const AskHead = memo(function AskHead({ row, searchQuery, reveal }: AskProps) {
  if (row.questionSummary) return <AnsweredHead prompt={row.questionSummary} searchQuery={searchQuery} />;
  return <PromptHead row={row} searchQuery={searchQuery} reveal={reveal} />;
});

function PromptHead({ row, searchQuery, reveal }: AskProps) {
  const { onShowMore } = useTranscriptEnv();
  const { text, memories, voice, cron } = askOf(row);
  const fromAgent = row.agentMessage?.direction === 'received';
  const folds = fromAgent && isLongAgentMessage(row);
  const { open, toggle } = useDisclosure(!folds, reveal);
  const gist = fromAgent ? agentMessageGist(row) : '';
  const words = open ? text : gist;
  // A search that found only the sender's summary keeps it in view above the message it opened
  const holds = (part: string) => Boolean(searchQuery?.trim() && part.toLowerCase().includes(searchQuery.toLowerCase()));
  const foundInGist = open && holds(gist) && !holds(text);
  // An image the gateway keeps is drawn where this server can read it, and listed by name where it cannot
  const files = filesBesidePreviews(row.uploadAttachments ?? [], row.images ?? []);
  const drawsInbound = useInboundDownloads(files.some(isInboundPicture));
  const inbound = drawsInbound ? files.filter(isInboundPicture) : [];
  const listed = drawsInbound ? files.filter((file) => !isInboundPicture(file)) : files;
  const seenPictures = new Set<string>();
  const pictures = [
    ...(row.images ?? []).map((image) => ({ src: image.preview, alt: image.name || 'Picture' })),
    ...(row.extractedImages ?? []).map((image) => ({ src: image.url, alt: image.alt || 'Picture' })),
    ...inbound.map((file) => ({ src: inboundPictureUrl(file), alt: file.name })),
  ].filter(({ src }) => {
    if (!src || seenPictures.has(src)) return false;
    seenPictures.add(src);
    return true;
  });

  return (
    <div className="min-w-0">
      {words && (
        <div role="heading" aria-level={2} className={cn('turn-ask', words.length >= LONG_FROM && 'is-long')}>
          {voice && <Mic className="turn-voice" role="img" aria-label="Spoken" />}
          <Reading text={words} searchQuery={searchQuery} />
        </div>
      )}
      {foundInGist && <p className="turn-under"><SearchHighlight text={gist} query={searchQuery} /></p>}
      {folds && <p className="turn-under"><WordButton onClick={toggle} aria-expanded={open}>{open ? 'Show less' : 'Show message'}</WordButton></p>}
      {row.cutShort && onShowMore && <ShowMoreButton onShowMore={() => onShowMore(row)} />}
      {fromAgent && <AgentAttribution who={row.agentMessage} fallback="From another agent" />}
      {cron && <CronAsked id={cron.id} />}
      {row.unconfirmed && <p role="status" className="turn-under text-operator-text">{UNKNOWN_DELIVERY}</p>}
      {pictures.length > 0 && (
        <div className="turn-pictures">
          {pictures.map(({ src, alt }, i) => <ImageLightbox key={i} src={src} alt={alt} thumbnailClassName="turn-picture" />)}
        </div>
      )}
      {row.charts && <div className="turn-charts"><Charts charts={row.charts} /></div>}
      {listed.length > 0 && <Files files={listed} />}
      {memories && <Memories text={memories} searchQuery={searchQuery} reveal={reveal} />}
    </div>
  );
}

function CronAsked({ id }: { id: string }) {
  const { cronWords } = useTranscriptEnv();
  const often = cronWords?.(id);
  return <p className="turn-under">Cron{often && `, ${often.charAt(0).toLowerCase()}${often.slice(1)}`}</p>;
}

/** How many memories a prompt brought: its points, or its paragraphs. */
function memoryCount(text: string): number {
  const points = text.match(/^\s*(?:[-*•]|\d+[.)])\s+\S/gm)?.length ?? 0;
  return points || text.split(/\n\s*\n/).filter((part) => part.trim()).length;
}

function Memories({ text, searchQuery, reveal }: { text: string; searchQuery?: string; reveal: string | null }) {
  const held = Boolean(searchQuery?.trim() && text.toLowerCase().includes(searchQuery.toLowerCase()));
  const { open, toggle } = useDisclosure(false, held ? reveal : null);
  const count = memoryCount(text);
  return (
    <div className="turn-under">
      <WordButton onClick={toggle} aria-expanded={open}>With {count} {count === 1 ? 'memory' : 'memories'}</WordButton>
      {open && <div className="turn-memories"><SearchHighlight text={text} query={searchQuery} /></div>}
    </div>
  );
}

/** Your answer to an agent's question, with the question under it. */
function AnsweredHead({ prompt, searchQuery }: { prompt: QuestionPrompt; searchQuery?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-[0.8rem]">
      {prompt.questions.map((question, i) => {
        const answer = summaryAnswerText(prompt, i) ?? '';
        return (
          <div key={question.questionId}>
            <div role="heading" aria-level={2} className={cn('turn-ask', answer.length >= LONG_FROM && 'is-long')}>
              <SearchHighlight text={answer} query={searchQuery} />
            </div>
            <p className="turn-under">Your answer to “<SearchHighlight text={question.question} query={searchQuery} />”</p>
          </div>
        );
      })}
      {prompt.message && <p className="turn-under whitespace-pre-wrap"><SearchHighlight text={prompt.message} query={searchQuery} /></p>}
    </div>
  );
}
