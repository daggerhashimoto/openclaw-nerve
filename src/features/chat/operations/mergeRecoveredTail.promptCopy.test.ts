/**
 * The Claude CLI import's copy of a prompt, across reads.
 *
 * A room opens with a short read and then a long one. When the short read starts between
 * the gateway's row of an image prompt and the imported copy (a few seconds later), it
 * holds the copy alone: no row has a send key to match it to, so history keeps it, stripped
 * of the CLI's additions and marked as a copy. The long read holds both rows and shows the
 * prompt once, but its gateway row has another transcript id than the copy, so a merge of
 * the two reads kept both. A merge drops the copy once the gateway's row is in the result.
 *
 * The rows are hand-made with the real field names; the text and paths are invented.
 */
import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { buildUserMessage } from './sendMessage';
import { processChatMessages } from './loadHistory';
import { keepUnsentMessages, mergeRecoveredTail } from './mergeRecoveredTail';

const T0 = Date.parse('2026-11-30T13:51:01Z');
const CACHE = '/home/agent/.openclaw/workspace/agent/.openclaw-cli-images';

function manifest(...names: string[]): string {
  const attachments = names.map((name, i) => ({
    id: `att-${i + 1}`,
    origin: 'upload',
    mode: 'file_reference',
    name,
    mimeType: 'image/png',
    sizeBytes: 1_000 + i,
    reference: { kind: 'local_path', path: `/home/agent/.openclaw/workspace/.temp/nerve-uploads/${name}` },
    policy: { forwardToSubagents: true },
  }));
  return `<nerve-upload-manifest>${JSON.stringify({ version: 1, attachments })}</nerve-upload-manifest>`;
}

const mentions = (count: number) => Array.from({ length: count }, (_, i) => `@${CACHE}/${String(i + 1).repeat(64)}.jpg`).join('\n');

function gatewayRow(key: string, id: string, text: string, seconds = 0): ChatMessage {
  return {
    role: 'user',
    content: text,
    timestamp: T0 + seconds * 1000,
    idempotencyKey: `${key}:user`,
    provenance: { kind: 'external_user' },
    __openclaw: { id, idempotencyKey: `${key}:user`, seq: 24 },
  } as unknown as ChatMessage;
}

function importedRow(id: string, text: string, seconds = 3): ChatMessage {
  return {
    role: 'user',
    content: text,
    timestamp: T0 + seconds * 1000,
    __openclaw: { id, importedFrom: 'claude-cli', cliSessionId: 'cli-1', externalId: id, cliImageTurnKey: 'turn-1' },
  } as unknown as ChatMessage;
}

const reply = (id: string, seconds: number, text: string): ChatMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: T0 + seconds * 1000,
  __openclaw: { id, importedFrom: 'claude-cli' },
}) as unknown as ChatMessage;

const earlier = reply('a-0', -60, 'Earlier answer.');
const prompts = (rows: ChatMsg[]) => rows.filter((row) => row.role === 'user');

describe.each([1, 2])('an image prompt whose rows two reads split, with %i image(s)', (count) => {
  const names = ['first.png', 'second.png'].slice(0, count);
  const text = `this also happens\n\n${manifest(...names)}`;
  const gateway = gatewayRow('send-1', 'gw-1', text);
  const copy = importedRow('cli-1', `${text}\n\n${mentions(count)}`);
  const answer = reply('a-1', 20, 'I see it.');

  // The short read starts between the two rows; the long one holds both
  const short = () => processChatMessages([copy, answer]);
  const long = () => processChatMessages([earlier, gateway, copy, answer]);

  it('keeps the copy of a read that has no gateway row, stripped and marked, so a merge can tell it', () => {
    const rows = short();

    expect(prompts(rows)).toHaveLength(1);
    expect(prompts(rows)[0].rawText).toBe('this also happens');
    expect(prompts(rows)[0].importedPromptCopy).toBe(true);
    expect(prompts(rows)[0].uploadAttachments?.map((a) => a.name)).toEqual(names);
  });

  it('marks nothing in a read that holds both rows', () => {
    const rows = long();

    expect(prompts(rows)).toHaveLength(1);
    expect(prompts(rows)[0].importedPromptCopy).toBeUndefined();
    expect(prompts(rows)[0].idempotencyKey).toBe('send-1:user');
  });

  it('shows the prompt once when the long read is merged into the short one', () => {
    const merged = mergeRecoveredTail(short(), long());

    expect(prompts(merged).map((row) => [row.rawText, row.idempotencyKey, row.importedPromptCopy])).toEqual([
      ['this also happens', 'send-1:user', undefined],
    ]);
    expect(merged.map((row) => row.role)).toEqual(['assistant', 'user', 'assistant']);
  });

  it('shows the prompt once when the short read is merged into the long one', () => {
    const merged = mergeRecoveredTail(long(), short());

    expect(prompts(merged).map((row) => [row.idempotencyKey, row.importedPromptCopy])).toEqual([['send-1:user', undefined]]);
  });

  it('shows the prompt once when a full reload keeps what was on screen, in either order', () => {
    expect(prompts(keepUnsentMessages(short(), long())).map((row) => row.idempotencyKey)).toEqual(['send-1:user']);
    // A reload that is the short read alone has only the copy to show
    expect(prompts(keepUnsentMessages(long(), short()))).toHaveLength(1);
  });

  it('shows the prompt once through the whole sequence: the prompt on screen, the short read, then the long one', () => {
    const { msg } = buildUserMessage({ text: 'this also happens' });
    const onScreen = [{ ...msg, tempId: 'send-1', pending: false, timestamp: new Date(T0 - 400) }];

    const afterShort = mergeRecoveredTail(onScreen, short());
    const afterLong = mergeRecoveredTail(afterShort, long());

    expect(prompts(afterLong).map((row) => [row.rawText, row.idempotencyKey, row.importedPromptCopy])).toEqual([
      ['this also happens', 'send-1:user', undefined],
    ]);
    expect(afterLong.map((row) => row.role)).toEqual(['assistant', 'user', 'assistant']);
  });
});

describe('a copy that is not the repeat of a prompt in the transcript', () => {
  // Both reads hold the same closing reply, so the merge lines them up and keeps what each has
  const answer = reply('a-1', 20, 'Done.');
  const withCopy = (text = 'this also happens', seconds = 3) => processChatMessages([importedRow('cli-1', text, seconds), answer]);
  const withGateway = (key: string, id: string, text: string, seconds = 0) => processChatMessages([gatewayRow(key, id, text, seconds), answer]);

  it('stays when no prompt of the same words is there', () => {
    const other = withGateway('send-2', 'gw-2', 'something else entirely');

    expect(prompts(mergeRecoveredTail(withCopy(), other)).map((row) => row.rawText)).toEqual(['something else entirely', 'this also happens']);
    expect(prompts(mergeRecoveredTail(other, withCopy()))).toHaveLength(2);
    expect(prompts(keepUnsentMessages(withCopy(), other))).toHaveLength(1);
  });

  it('stays when the prompt with the same words was sent long before it', () => {
    const old = withGateway('send-0', 'gw-0', 'this also happens', -20 * 60);

    const merged = mergeRecoveredTail(withCopy(), old);

    expect(prompts(merged).map((row) => [row.idempotencyKey, row.importedPromptCopy])).toEqual([['send-0:user', undefined], [undefined, true]]);
  });

  it('lets each gateway prompt answer one copy', () => {
    const twoCopies = processChatMessages([importedRow('cli-1', 'yes', 3), importedRow('cli-2', 'yes', 4), answer]);

    const merged = mergeRecoveredTail(twoCopies, withGateway('send-1', 'gw-1', 'yes'));

    expect(prompts(merged).map((row) => [row.idempotencyKey, row.importedPromptCopy])).toEqual([
      ['send-1:user', undefined],
      [undefined, true],
    ]);
  });

  it('leaves two prompts of the same words that the gateway recorded, with no copy involved', () => {
    const both = processChatMessages([gatewayRow('send-1', 'gw-1', 'yes'), reply('a-1', 5, 'ok'), gatewayRow('send-2', 'gw-2', 'yes', 30), reply('a-2', 35, 'ok again')]);

    expect(prompts(mergeRecoveredTail(both, both))).toHaveLength(2);
    expect(prompts(keepUnsentMessages(both, both))).toHaveLength(2);
  });

  it('does not touch rows that carry no marker', () => {
    const plain = processChatMessages([gatewayRow('send-1', 'gw-1', 'hello'), reply('a-1', 5, 'hi')]);

    expect(mergeRecoveredTail(plain, plain)).toEqual(plain);
    expect(keepUnsentMessages(plain, plain)).toEqual(plain);
  });
});
