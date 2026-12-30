import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/types';
import { clearRecoveredRows, CUT_MARKER } from './oversizedRows';
import { readRecordedPrompt } from './recordedPrompt';

const ROOM = 'agent:ben:main';
const prompt = (content: ChatMessage['content'], meta: ChatMessage['__openclaw'] = {}): ChatMessage => ({
  role: 'user', content, timestamp: 1_000, idempotencyKey: 'k:user', __openclaw: { id: 'p1', ...meta },
});
const other: ChatMessage = { role: 'assistant', content: 'Working', timestamp: 2_000, __openclaw: { id: 'a1' } };

describe('readRecordedPrompt', () => {
  beforeEach(() => { clearRecoveredRows(); });
  const readBack = (raw: ChatMessage[], rpc = vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(async () => ({})), olderCursor: string | null = null) => (
    readRecordedPrompt({ rpc, sessionKey: ROOM, key: 'k', read: { raw, olderCursor, sessionId: 's' } })
  );

  it('gives the words and every file, also one only the metadata names', async () => {
    const manifest = JSON.stringify({ version: 1, attachments: [{
      id: 'r', origin: 'server_path', mode: 'file_reference', name: 'plan.md', mimeType: 'text/markdown', sizeBytes: 3,
      reference: { kind: 'local_path', path: '/work/plan.md' }, policy: { forwardToSubagents: false },
    }] });
    const media = [{ url: 'media://inbound/a', contentType: 'image/png', kind: 'image', fileName: 'a.png' }];
    const recorded = await readBack([prompt(`Look at these\n\n<nerve-upload-manifest>${manifest}</nerve-upload-manifest>`, { media }), other]);
    expect(recorded?.text).toBe('Look at these');
    expect(recorded?.files?.map(({ name, via }) => [name, via])).toEqual([['plan.md', 'reference'], ['a.png', 'inbound']]);
    expect(await readBack([prompt('Only words'), other])).toEqual({ text: 'Only words' });
  });

  it('reads back to a prompt with a long run after it, and gives up when it is not there', async () => {
    const rpc = vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(async (_method, params) => (
      params.cursor === 'c1' ? { messages: [other], olderCursor: 'c2' } : { messages: [prompt('Far back')] }
    ));
    expect(await readBack([other], rpc, 'c1')).toEqual({ text: 'Far back' });
    expect(rpc.mock.calls.map(([method, params]) => [method, params.cursor])).toEqual([['chat.history', 'c1'], ['chat.history', 'c2']]);
    expect(await readBack([other])).toBeNull();
    const endless = vi.fn(async () => ({ messages: [other], olderCursor: 'more' }));
    expect(await readBack([other], endless, 'c1')).toBeNull();
    expect(endless).toHaveBeenCalledTimes(5);
  });

  it('gets the rest of words the history cut, or nothing at all', async () => {
    const cut = prompt(`The start${CUT_MARKER}`, { truncated: true, reason: 'display-cap' });
    const whole = vi.fn(async () => ({ message: prompt('The start and the end') }));
    expect(await readBack([cut], whole)).toEqual({ text: 'The start and the end' });
    clearRecoveredRows();
    expect(await readBack([cut], vi.fn(async () => { throw new Error('unknown method'); }))).toBeNull();
    expect(await readBack([prompt('[chat.history omitted: message too large]')], vi.fn(async () => ({ unavailableReason: 'too_large' })))).toBeNull();
  });
});
