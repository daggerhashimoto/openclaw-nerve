/**
 * A prompt read back from the gateway's transcript, whole: all of its words and every file it came with.
 *
 * The rows on screen are not enough to send it again. They can leave out a file the gateway lists only in
 * the entry's metadata, and hold just the start of a long text. So the entry itself is read, and a prompt
 * that cannot be had whole is not had at all.
 */
import type { ChatMessage } from '@/types';
import { extractText } from '@/utils/helpers';
import { historyRecordsSend, readChatHistory } from './historyPaging';
import type { ChatHistoryRead } from './historyPaging';
import { processChatMessages } from './loadHistory';
import { isCutShort, readWholeMessage } from './oversizedRows';
import { recordedFiles } from './retryTurn';
import type { SentPrompt } from './retryTurn';

type RpcFn = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Entries in each page read back for a prompt with a long run after it, and the most pages. */
const PAGE_ROWS = 200;
const MAX_PAGES = 5;

/** The gateway gave a part of the words, or a note that they were too long, in their place. */
const lacksWords = (entry: ChatMessage) => isCutShort(entry) || extractText(entry).trim().startsWith('[chat.history omitted:');

/**
 * The words and files of the prompt recorded under `key`. `read` is the newest page of the transcript;
 * older ones are read when the prompt is not in it. Null when it cannot be read back whole.
 */
export async function readRecordedPrompt({ rpc, sessionKey, key, read }: {
  rpc: RpcFn;
  sessionKey: string;
  key: string;
  read: Pick<ChatHistoryRead, 'raw' | 'olderCursor' | 'sessionId'>;
}): Promise<Pick<SentPrompt, 'text' | 'files'> | null> {
  const inPage = (raw: ChatMessage[]) => raw.filter((message) => historyRecordsSend([message], key)).at(-1);
  let entry = inPage(read.raw);
  let cursor = read.olderCursor;
  for (let pages = 0; !entry && cursor && pages < MAX_PAGES; pages++) {
    const page = await readChatHistory({ rpc, sessionKey, limit: PAGE_ROWS, cursor });
    // The conversation was replaced while it was read.
    if (page.windowReset) return null;
    entry = inPage(page.raw);
    cursor = page.olderCursor;
  }
  if (!entry) return null;
  if (lacksWords(entry)) {
    try {
      entry = await readWholeMessage(rpc, sessionKey, read.sessionId ?? undefined, entry);
    } catch {
      return null;
    }
  }
  const whole = entry;
  const rows = processChatMessages([whole], { sessionKey }).filter((row) => row.role === 'user' && !row.isSystemNotification);
  // A line the gateway put between the words splits them into rows, and each row carries the prompt's files.
  const text = rows.map((row) => row.rawText).filter(Boolean).join('\n');
  const files = recordedFiles(rows.at(-1) ?? { role: 'user', html: '', rawText: '', timestamp: new Date() }, whole);
  return { text, ...(files.length ? { files } : {}) };
}
