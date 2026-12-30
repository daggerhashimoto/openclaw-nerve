import { memo } from 'react';
import { ImageLightbox } from '../ImageLightbox';
import { SearchHighlight } from '../components/SearchHighlight';
import { ShowMoreButton } from '../components/ShowMoreButton';
import type { ChatMsg } from '../types';
import { Charts } from './Charts';
import { useTranscriptEnv } from './env';
import { Files } from './Files';
import type { Handed } from './handed';
import { placeForCard, splitBlocks } from './markdownBlocks';
import { Reading } from './Reading';
import { rowKey } from './rows';

interface AnswerProps {
  row: ChatMsg;
  handed: readonly Handed[];
  searchQuery?: string;
}

/** What the agent answered: words, then the pictures and charts it drew. */
export const Answer = memo(function Answer({ row, handed, searchQuery }: AnswerProps) {
  const { onShowMore } = useTranscriptEnv();
  // Inline and hosted pictures are both the answer's: only one address given twice is one picture
  const pictures = [...new Map([
    ...(row.images ?? []).map((image) => ({ src: image.preview, alt: image.name || 'Picture' })),
    ...(row.extractedImages ?? []).map((image) => ({ src: image.url, alt: image.alt || 'Picture' })),
  ].filter(({ src }) => src).map((picture) => [picture.src, picture])).values()];
  return (
    <div className="turn-body" data-row-key={rowKey(row)}>
      {row.plainText
        ? <p className="whitespace-pre-wrap"><SearchHighlight text={row.rawText} query={searchQuery} /></p>
        : <Words row={row} handed={handed} searchQuery={searchQuery} />}
      {row.cutShort && onShowMore && <ShowMoreButton onShowMore={() => onShowMore(row)} />}
      <Charts charts={row.charts} />
      {pictures.map(({ src, alt }, i) => <ImageLightbox key={i} src={src} alt={alt} />)}
      {row.uploadAttachments && row.uploadAttachments.length > 0 && <Files files={row.uploadAttachments} />}
    </div>
  );
});

function Words({ row, handed, searchQuery }: AnswerProps) {
  const { HandedWork, describeParty, onOpenSession } = useTranscriptEnv();
  const previews = !row.failed && !row.pending && !row.streaming;
  const reading = (text: string) => text.trim() && <Reading text={text} searchQuery={searchQuery} withoutPictures previews={previews} />;
  if (!HandedWork || handed.length === 0) return reading(row.rawText);

  const blocks = splitBlocks(row.rawText);
  const name = handed[0].agentId ? describeParty?.({ agentId: handed[0].agentId }).name ?? handed[0].agentId : '';
  const at = placeForCard(blocks, name);
  return (
    <>
      {reading(blocks.slice(0, at).join('\n\n'))}
      {handed.map((work) => <HandedWork key={work.sessionKey} {...work} onOpen={onOpenSession} />)}
      {reading(blocks.slice(at).join('\n\n'))}
    </>
  );
}

/** The answer while it is written: whole blocks stay as they are, the last one is drawn again with every word. */
export function ArrivingAnswer({ text }: { text: string }) {
  const blocks = splitBlocks(text);
  if (blocks.length === 0) return null;
  return (
    <div className="turn-body" data-row-key="arriving">
      {blocks.map((block, i) => <Block key={i} text={block} arriving={i === blocks.length - 1} />)}
    </div>
  );
}

const Block = memo(function Block({ text, arriving }: { text: string; arriving: boolean }) {
  return <Reading text={text} withoutPictures arriving={arriving} />;
});
