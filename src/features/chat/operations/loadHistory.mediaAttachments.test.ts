/**
 * A prompt sent with files as `chat.send` attachments, read back from chat.history.
 *
 * The gateway keeps the text as the words alone and lists the files in `__openclaw.media[]`
 * as `media://inbound/<id>` references. A Claude CLI agent's session also imports a second
 * user row for the prompt, whose text is wrapped in `[media attached ...]` lines and the
 * text of each file (the layout is the one a current Gateway wrote in a probe session).
 * Names and text here are invented.
 */
import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@/types';
import { buildUserMessage } from './sendMessage';
import { filterMessage, processChatMessages } from './loadHistory';
import { mediaAttachmentChips } from './inboundMedia';
import { mergeRecoveredTail } from './mergeRecoveredTail';

const T0 = Date.parse('2026-11-30T14:58:42Z');
const SEND_KEY = 'send-key-9';

const media = (name: string, contentType: string, sizeBytes: number, kind = 'document') => ({
  url: `media://inbound/${name.replace(/\.(\w+)$/, '')}---80cff79b-5311-4fb2-9b58-87afdbc29960.${name.split('.').pop()}`,
  contentType,
  kind,
  fileName: name,
  origin: 'file',
  sizeBytes,
  hydrationSuppressed: true,
});

/** The gateway's record of a prompt with files. */
function gatewayRow(text: string, files: unknown[], patch: Record<string, unknown> = {}): ChatMessage {
  return {
    role: 'user',
    content: text,
    timestamp: T0,
    idempotencyKey: `${SEND_KEY}:user`,
    provenance: { kind: 'external_user' },
    __openclaw: { id: 'gw-1', idempotencyKey: `${SEND_KEY}:user`, seq: 1, media: files },
    ...patch,
  } as unknown as ChatMessage;
}

const reply = (id: string, seconds: number, text: string): ChatMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: T0 + seconds * 1000,
  __openclaw: { id, importedFrom: 'claude-cli' },
}) as unknown as ChatMessage;

describe('files recorded with a prompt', () => {
  it('shows each file as an attachment chip beside the prompt, which stays the words alone', () => {
    const rows = processChatMessages([
      gatewayRow('Summarise the two files.', [media('notes.txt', 'text/plain', 40), media('data.csv', 'text/csv', 27)]),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('user');
    expect(rows[0].rawText).toBe('Summarise the two files.');
    expect(rows[0].uploadAttachments).toEqual([
      expect.objectContaining({ name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 40, mode: 'gateway_attachment', mediaRef: 'media://inbound/notes---80cff79b-5311-4fb2-9b58-87afdbc29960.txt' }),
      expect.objectContaining({ name: 'data.csv', mimeType: 'text/csv', sizeBytes: 27, mode: 'gateway_attachment' }),
    ]);
  });

  it('shows a prompt of files alone, with no words at all', () => {
    const files = [media('report.pdf', 'application/pdf', 12_635)];
    const row = gatewayRow('', files);

    expect(filterMessage(row)).toBe(true);
    const rows = processChatMessages([row]);
    expect(rows).toHaveLength(1);
    expect(rows[0].rawText).toBe('');
    expect(rows[0].uploadAttachments?.[0].name).toBe('report.pdf');
  });

  it('names a file from its stored name, without the id the gateway adds, when no name was recorded', () => {
    const chips = mediaAttachmentChips(gatewayRow('x', [{ url: 'media://inbound/probe---80cff79b-5311-4fb2-9b58-87afdbc29960.txt', contentType: 'text/plain' }]));

    expect(chips.map((chip) => chip.name)).toEqual(['probe.txt']);
  });

  it('leaves an image to its own content block: it is not also a chip', () => {
    const chips = mediaAttachmentChips(gatewayRow('look', [media('shot.png', 'image/png', 900, 'image'), media('notes.txt', 'text/plain', 40)]));

    expect(chips.map((chip) => chip.name)).toEqual(['notes.txt']);
  });

  it('gives a file with no inbound reference a chip without a download', () => {
    const chips = mediaAttachmentChips(gatewayRow('x', [{ path: '/home/agent/voice.ogg', contentType: 'audio/ogg', kind: 'audio', fileName: 'voice.ogg' }]));

    expect(chips).toHaveLength(1);
    expect(chips[0].mediaRef).toBeUndefined();
  });

  it('reads only prompts, not an assistant row that happens to list media', () => {
    const assistantRow = { role: 'assistant', content: 'here', __openclaw: { media: [media('x.txt', 'text/plain', 1)] } } as unknown as ChatMessage;

    expect(mediaAttachmentChips(assistantRow)).toEqual([]);
  });
});

describe('prompts written before files went by attachment', () => {
  it('still shows the chips of an upload manifest in the text', () => {
    const manifest = `<nerve-upload-manifest>${JSON.stringify({
      version: 1,
      attachments: [{
        id: 'att-1',
        origin: 'upload',
        mode: 'file_reference',
        name: 'capture.mov',
        mimeType: 'video/quicktime',
        sizeBytes: 8_000_000,
        reference: { kind: 'local_path', path: '/workspace/capture.mov', uri: 'file:///workspace/capture.mov' },
        policy: { forwardToSubagents: true },
      }],
    })}</nerve-upload-manifest>`;

    const rows = processChatMessages([{ role: 'user', content: `Please review\n\n${manifest}`, timestamp: T0 } as ChatMessage]);

    expect(rows[0].rawText).toBe('Please review');
    expect(rows[0].uploadAttachments?.map((a) => [a.name, a.mode, a.reference?.path])).toEqual([['capture.mov', 'file_reference', '/workspace/capture.mov']]);
  });
});

describe('a Claude CLI agent\'s second copy of a prompt with files', () => {
  const header = [
    '[media attached: 2 files]',
    '[media attached 1/2: /home/agent/.openclaw/workspace/media/inbound/openclaw-staged-1/input-notes---aa.txt (text/plain) | media://inbound/notes---aa.txt "notes.txt"]',
    '[media attached 2/2: /home/agent/.openclaw/workspace/media/inbound/openclaw-staged-1/input-data---bb.csv (text/csv) | media://inbound/data---bb.csv "data.csv"]',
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
    '@/home/agent/.openclaw/workspace/.openclaw-cli-images/aaaa.png',
  ].join('\n');
  const prompt = 'Summarise the two files.';
  const files = [media('notes.txt', 'text/plain', 40), media('data.csv', 'text/csv', 27)];

  const importedRow = (text: string): ChatMessage => ({
    role: 'user',
    content: text,
    timestamp: T0 + 6_000,
    __openclaw: { id: 'cli-1', importedFrom: 'claude-cli', cliSessionId: 'cli-1', externalId: 'cli-1', cliImageTurnKey: 'turn-1' },
  }) as unknown as ChatMessage;

  it('shows the prompt once, with its chips, once a real send goes through attachments', () => {
    const rows = processChatMessages([
      gatewayRow(prompt, files),
      importedRow(`${header}\n${prompt}\n${trailer}`),
      reply('a-1', 12, 'Done.'),
    ]);

    expect(rows.map((row) => [row.role, row.rawText])).toEqual([['user', prompt], ['assistant', 'Done.']]);
    expect(rows[0].uploadAttachments).toHaveLength(2);
  });

  it('shows the prompt once when an image went by path in the same message, its manifest still in the text', () => {
    const manifest = `<nerve-upload-manifest>${JSON.stringify({
      version: 1,
      attachments: [{
        id: 'img',
        origin: 'upload',
        mode: 'file_reference',
        name: 'shot.png',
        mimeType: 'image/png',
        sizeBytes: 2000,
        reference: { kind: 'local_path', path: '/workspace/.temp/nerve-uploads/shot.png' },
        policy: { forwardToSubagents: true },
      }],
    })}</nerve-upload-manifest>`;
    const text = `${prompt}\n\n${manifest}`;

    const rows = processChatMessages([
      gatewayRow(text, files),
      importedRow(`${header}\n${text}\n${trailer}`),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].rawText).toBe(prompt);
    expect(rows[0].uploadAttachments?.map((a) => a.name)).toEqual(['shot.png', 'notes.txt', 'data.csv']);
  });

  it('shows a copy with no gateway row as the words alone, with no chips made up from its text', () => {
    const rows = processChatMessages([importedRow(`${header}\n${prompt}\n${trailer}`)]);

    expect(rows).toHaveLength(1);
    expect(rows[0].rawText).toBe(prompt);
    expect(rows[0].uploadAttachments).toBeUndefined();
  });
});

describe('a prompt with files read while its run goes, and again after', () => {
  it('replaces the prompt the composer showed with the recorded one, which can offer the download, once', () => {
    const files = [media('notes.txt', 'text/plain', 40)];
    const { msg } = buildUserMessage({
      text: 'Read the file',
      uploadPayload: {
        descriptors: [{ id: 'att-1', origin: 'upload', mode: 'gateway_attachment', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 40, policy: { forwardToSubagents: false } }],
        manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: false },
        gatewayFiles: [{ descriptorId: 'att-1', file: new File(['x'], 'notes.txt', { type: 'text/plain' }), origin: 'file' }],
      },
    });
    const shown = [{ ...msg, tempId: SEND_KEY, pending: false, timestamp: new Date(T0 - 300) }];
    const recorded = processChatMessages([gatewayRow('Read the file', files), reply('a-1', 8, 'It says hello.')]);

    const merged = mergeRecoveredTail(shown, recorded);

    expect(merged.map((row) => row.role)).toEqual(['user', 'assistant']);
    expect(merged[0].uploadAttachments?.[0].mediaRef).toBe(files[0].url);
    expect(merged[0].idempotencyKey).toBe(`${SEND_KEY}:user`);
  });
});
