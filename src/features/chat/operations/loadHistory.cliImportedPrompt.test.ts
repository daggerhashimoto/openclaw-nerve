/**
 * The prompt of a Claude CLI agent that came with images or files.
 *
 * chat.history holds such a prompt twice: the gateway's own row (it carries the
 * send key, and the text ends with the upload manifest) and the copy the Claude CLI
 * session import wrote (`importedFrom: 'claude-cli'`, no key). OpenClaw merges the
 * two for a plain-text prompt, not for these. The copy reads differently: an image
 * turn ends with one `@<cache dir>/.openclaw-cli-images/<sha256>.jpg` line for
 * every image the CLI was handed (twice each, as the manifest names a file by path
 * and by `file://` URI), and files sent as native attachments are wrapped in
 * `[media attached ...]` lines and `<file>` blocks.
 *
 * The fixtures keep the real shapes with invented text and paths.
 */
import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { buildUserMessage } from './sendMessage';
import { processChatMessages, splitToolCallMessage } from './loadHistory';
import { keepUnsentMessages, mergeRecoveredTail } from './mergeRecoveredTail';
import {
  stripCliImportedPrompt,
  stripCliMediaAnnotations,
  stripTrailingCliImageMentions,
  withoutImportedPromptTwins,
} from './cliImportedPrompt';

const T0 = Date.parse('2026-11-30T13:36:47Z');
const CACHE = '/home/agent/.openclaw/workspace/agent/.openclaw-cli-images';
const hash = (n: number) => String(n).repeat(64).slice(0, 64);

/** The upload manifest Nerve appends to a prompt with file references (with the file:// URI of an earlier Nerve). */
function manifest(...names: string[]): string {
  const attachments = names.map((name, i) => ({
    id: `att-${i + 1}`,
    origin: 'upload',
    mode: 'file_reference',
    name,
    mimeType: 'image/png',
    sizeBytes: 1_000 + i,
    reference: {
      kind: 'local_path',
      path: `/home/agent/.openclaw/workspace/.temp/nerve-uploads/2026/11/30/${name}`,
      uri: `file:///home/agent/.openclaw/workspace/.temp/nerve-uploads/2026/11/30/${name}`,
    },
    preparation: {
      sourceMode: 'file_reference',
      finalMode: 'file_reference',
      outcome: 'file_reference_ready',
      reason: 'Sent as file reference.',
      originalMimeType: 'image/png',
      originalSizeBytes: 1_000 + i,
      localPathAvailable: true,
    },
    policy: { forwardToSubagents: true },
  }));
  return `<nerve-upload-manifest>${JSON.stringify({ version: 1, attachments })}</nerve-upload-manifest>`;
}

/** The lines the CLI backend adds: each image twice, in the order the manifest names them (all URIs, then all paths). */
const mentions = (count: number) => {
  const once = Array.from({ length: count }, (_, i) => `@${CACHE}/${hash(i + 1)}.jpg`);
  return [...once, ...once].join('\n');
};

const SEND_KEY = 'send-key-1';

/** The gateway's record of the prompt. */
function gatewayRow(text: string, patch: Record<string, unknown> = {}): ChatMessage {
  return {
    role: 'user',
    content: text,
    timestamp: T0,
    idempotencyKey: `${SEND_KEY}:user`,
    provenance: { kind: 'external_user' },
    __openclaw: { id: 'gw-1', idempotencyKey: `${SEND_KEY}:user`, seq: 41, senderId: 'gateway-owner' },
    ...patch,
  } as unknown as ChatMessage;
}

/** The copy the Claude CLI session import wrote a few seconds later. */
function importedRow(text: string, patch: Record<string, unknown> = {}, id = 'cli-1', seconds = 6): ChatMessage {
  return {
    role: 'user',
    content: text,
    timestamp: T0 + seconds * 1000,
    __openclaw: { id, importedFrom: 'claude-cli', cliSessionId: 'cli-session-1', externalId: id, cliImageTurnKey: 'turn-key-1' },
    ...patch,
  } as unknown as ChatMessage;
}

const reply = (id: string, seconds: number, text: string): ChatMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: T0 + seconds * 1000,
  __openclaw: { id, importedFrom: 'claude-cli' },
}) as unknown as ChatMessage;

const userRows = (rows: ChatMsg[]) => rows.filter((row) => row.role === 'user');

describe('an image prompt to a claude-cli agent', () => {
  it.each([1, 2])('shows once, with its attachment cards and no manifest or @ lines, for %i image(s)', (count) => {
    const names = ['first.png', 'second.png'].slice(0, count);
    const text = `Here is the layout\n\n${manifest(...names)}`;

    const rows = processChatMessages([
      gatewayRow(text),
      importedRow(`${text}\n\n${mentions(count)}`),
      reply('a-1', 12, 'Looks right.'),
    ]);

    expect(userRows(rows)).toHaveLength(1);
    expect(userRows(rows)[0].rawText).toBe('Here is the layout');
    expect(userRows(rows)[0].uploadAttachments?.map((attachment) => attachment.name)).toEqual(names);
    expect(userRows(rows)[0].idempotencyKey).toBe(`${SEND_KEY}:user`);
    expect(rows.map((row) => row.role)).toEqual(['user', 'assistant']);
    for (const row of rows) {
      expect(row.rawText).not.toContain('nerve-upload-manifest');
      expect(row.rawText).not.toContain('openclaw-cli-images');
    }
  });

  it('keeps the run that follows the copy in the prompt\'s own turn', () => {
    const text = `Check this\n\n${manifest('shot.png')}`;
    const rows = processChatMessages([
      gatewayRow(text),
      importedRow(`${text}\n\n${mentions(1)}`),
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Looking now.' }, { type: 'toolcall', id: 'toolu_1', name: 'mcp__openclaw__exec', arguments: { command: 'ls' } }],
        timestamp: T0 + 8000,
        __openclaw: { id: 'a-1', importedFrom: 'claude-cli' },
      } as unknown as ChatMessage,
      reply('a-2', 12, 'Done.'),
    ]);

    expect(rows.map((row) => [row.role, row.intermediate ?? false])).toEqual([
      ['user', false],
      ['assistant', true],
      ['tool', false],
      ['assistant', false],
    ]);
  });

  it('drops the copy whichever way the manifest and the mentions are laid out', () => {
    const text = `Two screens\n\n${manifest('a.png', 'b.png')}`;
    for (const copy of [`${text}\n\n${mentions(2)}`, `${text}\n\n${mentions(2)}\n`, `${text}\n@${CACHE}/${hash(1)}.jpg`]) {
      expect(processChatMessages([gatewayRow(text), importedRow(copy)])).toHaveLength(1);
    }
  });

  it('shows the imported copy of a prompt that has no twin, stripped and with its cards', () => {
    const rows = processChatMessages([importedRow(`Here is the layout\n\n${manifest('first.png', 'second.png')}\n\n${mentions(2)}`)]);

    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('user');
    expect(rows[0].rawText).toBe('Here is the layout');
    expect(rows[0].uploadAttachments?.map((attachment) => attachment.name)).toEqual(['first.png', 'second.png']);
  });

  it('reads the manifest of a copy whose text ends in the CLI mentions', () => {
    const rows = splitToolCallMessage(importedRow(`Look\n\n${manifest('only.png')}\n\n${mentions(1)}`));

    expect(rows).toHaveLength(1);
    expect(rows[0].rawText).toBe('Look');
    expect(rows[0].uploadAttachments).toHaveLength(1);
  });

  it('drops a copy that comes after the reply the run has already started (a prompt that queued behind a turn)', () => {
    const text = `Question\n\n${manifest('x.png')}`;
    const rows = processChatMessages([
      gatewayRow(text),
      reply('a-1', 3, 'Working on it.'),
      importedRow(`${text}\n\n${mentions(1)}`, {}, 'cli-1', 20),
    ]);

    expect(userRows(rows)).toHaveLength(1);
  });
});

describe('text and rows that are not an imported copy', () => {
  it('leaves a text-only prompt alone, the merged row OpenClaw writes included', () => {
    const merged = gatewayRow('Please continue', { __openclaw: { id: 'gw-2', idempotencyKey: `${SEND_KEY}:user`, importedFrom: 'claude-cli', externalId: 'x' } });
    const rows = processChatMessages([merged, reply('a-1', 4, 'Continuing.')]);

    expect(rows.map((row) => [row.role, row.rawText])).toEqual([['user', 'Please continue'], ['assistant', 'Continuing.']]);
  });

  it('leaves an embedded agent\'s prompt alone, even when its text ends in an @ line', () => {
    const rows = processChatMessages([
      gatewayRow(`Thanks\n@${CACHE}/${hash(1)}.jpg`, { __openclaw: { id: 'gw-1', idempotencyKey: `${SEND_KEY}:user` } }),
    ]);

    expect(rows[0].rawText).toBe(`Thanks\n@${CACHE}/${hash(1)}.jpg`);
  });

  it('leaves other @ text in a copy as it is', () => {
    const rows = processChatMessages([
      importedRow('Ask @alice about @/home/agent/notes.md\n@bob'),
    ]);

    expect(rows[0].rawText).toBe('Ask @alice about @/home/agent/notes.md\n@bob');
  });

  it('strips only the trailing block of cache paths', () => {
    expect(stripTrailingCliImageMentions('Look\n\n@alice\n@/home/a/.openclaw-cli-images/aa.png')).toBe('Look\n\n@alice');
    expect(stripTrailingCliImageMentions('Look @/home/a/.openclaw-cli-images/aa.png at it')).toBe('Look @/home/a/.openclaw-cli-images/aa.png at it');
    expect(stripTrailingCliImageMentions('@/home/a/.openclaw-cli-images/aa.png\nthen text')).toBe('@/home/a/.openclaw-cli-images/aa.png\nthen text');
    expect(stripTrailingCliImageMentions('Look\n@/home/a/other-images/aa.png')).toBe('Look\n@/home/a/other-images/aa.png');
  });

  it('knows both places OpenClaw keeps the CLI images', () => {
    expect(stripTrailingCliImageMentions('x\n@/tmp/openclaw/openclaw-cli-images/aa.png')).toBe('x');
    expect(stripTrailingCliImageMentions('x\n@/tmp/openclaw-501/openclaw-cli-images/aa.png')).toBe('x');
    expect(stripTrailingCliImageMentions('x\n@/tmp/other/openclaw-cli-images/aa.png')).toBe('x\n@/tmp/other/openclaw-cli-images/aa.png');
    expect(stripTrailingCliImageMentions('x\n@C:\\Users\\a\\.openclaw-cli-images\\aa.png')).toBe('x');
  });

  it('keeps a copy whose words differ from every prompt before it', () => {
    const rows = processChatMessages([
      gatewayRow(`First prompt\n\n${manifest('x.png')}`),
      importedRow('Something typed in the CLI itself'),
    ]);

    expect(userRows(rows).map((row) => row.rawText)).toEqual(['First prompt', 'Something typed in the CLI itself']);
  });

  it('keeps a copy that comes long after the prompt it repeats', () => {
    const rows = processChatMessages([
      gatewayRow('Run it again'),
      importedRow('Run it again', {}, 'cli-1', 20 * 60),
    ]);

    expect(userRows(rows)).toHaveLength(2);
  });

  it('lets each prompt answer one copy: two identical prompts and their two copies show as two prompts', () => {
    const first = gatewayRow('yes', { __openclaw: { id: 'gw-1', idempotencyKey: 'k1:user' }, idempotencyKey: 'k1:user' });
    const second = gatewayRow('yes', { timestamp: T0 + 60_000, __openclaw: { id: 'gw-2', idempotencyKey: 'k2:user' }, idempotencyKey: 'k2:user' });
    const messages = [
      first,
      importedRow('yes', {}, 'cli-1', 5),
      second,
      importedRow('yes', {}, 'cli-2', 65),
    ];

    expect(withoutImportedPromptTwins(messages).map((m) => (m.__openclaw as { id: string }).id)).toEqual(['gw-1', 'gw-2']);

    const oneTwin = [first, importedRow('yes', {}, 'cli-1', 5), importedRow('yes', {}, 'cli-2', 6)];
    expect(withoutImportedPromptTwins(oneTwin).map((m) => (m.__openclaw as { id: string }).id)).toEqual(['gw-1', 'cli-2']);
  });
});

describe('a prompt with native file attachments', () => {
  const MEDIA = '/home/agent/.openclaw/workspace/media/inbound/openclaw-staged-1';
  const header = [
    '[media attached: 2 files]',
    `[media attached 1/2: ${MEDIA}/input-notes---aa.txt (text/plain) | media://inbound/notes---aa.txt "notes.txt"]`,
    `[media attached 2/2: ${MEDIA}/input-data---bb.csv (text/csv) | media://inbound/data---bb.csv "data.csv"]`,
  ].join('\n');
  const trailer = [
    '[media attached: media://inbound/notes---aa.txt]',
    '[media attached: media://inbound/data---bb.csv]',
    '',
    '<file name="notes.txt" mime="text/plain">',
    '',
    '<<<EXTERNAL_UNTRUSTED_CONTENT id="0f">>>',
    'Source: External',
    '---',
    'first line',
    '<<<END_EXTERNAL_UNTRUSTED_CONTENT id="0f">>>',
    '</file>',
    '',
    '<file name="data.csv" mime="text/csv">',
    '',
    '<<<EXTERNAL_UNTRUSTED_CONTENT id="1a">>>',
    'Source: External',
    '---',
    'fruit,count',
    '<<<END_EXTERNAL_UNTRUSTED_CONTENT id="1a">>>',
    '</file>',
  ].join('\n');
  const prompt = 'Summarise the two files and say where you found them.';
  const copyText = `${header}\n${prompt}\n${trailer}\n\n@${CACHE}/${hash(1)}.png`;

  /** The gateway row of a native attachment: the words only, the files in `__openclaw.media`. */
  const nativeGatewayRow = () => gatewayRow(prompt, {
    __openclaw: {
      id: 'gw-1',
      idempotencyKey: `${SEND_KEY}:user`,
      media: [{ url: 'media://inbound/notes---aa.txt', fileName: 'notes.txt' }],
    },
  });

  it('drops the imported copy beside the gateway row', () => {
    const rows = processChatMessages([nativeGatewayRow(), importedRow(copyText), reply('a-1', 12, 'Done.')]);

    expect(rows.map((row) => [row.role, row.rawText])).toEqual([['user', prompt], ['assistant', 'Done.']]);
  });

  it('strips the block from a copy that has no gateway row, and invents no attachment cards', () => {
    const rows = processChatMessages([importedRow(copyText)]);

    expect(rows).toHaveLength(1);
    expect(rows[0].rawText).toBe(prompt);
    expect(rows[0].uploadAttachments).toBeUndefined();
  });

  it('strips a leading block alone, and the references after the prompt', () => {
    expect(stripCliMediaAnnotations(`${header}\n${prompt}`)).toBe(prompt);
    expect(stripCliMediaAnnotations(`${header}\n${prompt}\n[media attached: media://inbound/notes---aa.txt]`)).toBe(prompt);
    expect(stripCliImportedPrompt(copyText)).toBe(prompt);
  });

  it('keeps a multi-line prompt whole', () => {
    expect(stripCliMediaAnnotations(`${header}\nLine one\n\nLine two\n${trailer}`)).toBe('Line one\n\nLine two');
  });

  it('leaves a message alone unless it opens with the media block', () => {
    const text = `Here is a snippet:\n<file name="a.txt" mime="text/plain">\nx\n</file>\n[media attached: media://inbound/a.txt]`;
    expect(stripCliMediaAnnotations(text)).toBe(text);
  });
});

describe('a read taken while the run goes, then the rest', () => {
  const text = `Check the layout\n\n${manifest('shot.png')}`;
  const history = [
    gatewayRow(text),
    importedRow(`${text}\n\n${mentions(1)}`),
    reply('a-1', 12, 'Looks right.'),
  ];

  /** The prompt as Nerve put it on screen when it was sent. */
  const optimisticPrompt = (): ChatMsg => {
    const { msg } = buildUserMessage({ text: 'Check the layout' });
    return { ...msg, tempId: SEND_KEY, pending: false, timestamp: new Date(T0 - 500) };
  };

  it('shows the prompt once when a read of the run holds the gateway row and its copy', () => {
    const shown = [optimisticPrompt()];
    const midRun = processChatMessages(history.slice(0, 2));

    const merged = mergeRecoveredTail(shown, midRun);

    expect(merged.map((row) => [row.role, row.rawText])).toEqual([['user', 'Check the layout']]);
    expect(merged[0].idempotencyKey).toBe(`${SEND_KEY}:user`);
  });

  it('shows the prompt once after the final, and after a full reload', () => {
    const midRun = mergeRecoveredTail([optimisticPrompt()], processChatMessages(history.slice(0, 2)));

    const afterFinal = mergeRecoveredTail(midRun, processChatMessages(history));
    expect(afterFinal.map((row) => [row.role, row.rawText])).toEqual([['user', 'Check the layout'], ['assistant', 'Looks right.']]);

    const reloaded = keepUnsentMessages(afterFinal, processChatMessages(history));
    expect(reloaded.map((row) => [row.role, row.rawText])).toEqual([['user', 'Check the layout'], ['assistant', 'Looks right.']]);
  });

  it('shows the prompt once whether the read came before the copy was imported or after', () => {
    const beforeImport = processChatMessages(history.slice(0, 1));
    const afterImport = processChatMessages(history);

    const merged = mergeRecoveredTail(mergeRecoveredTail([optimisticPrompt()], beforeImport), afterImport);

    expect(userRows(merged)).toHaveLength(1);
    expect(merged.map((row) => row.role)).toEqual(['user', 'assistant']);
  });
});
