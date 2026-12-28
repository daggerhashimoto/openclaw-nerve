import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMsg } from '../types';
import type { TranscriptEnv } from './env';
import { Transcript } from './Transcript';

const env: TranscriptEnv = { agentName: 'Ada', sessionKey: 'agent:ada:main' };
const ask: ChatMsg = { msgId: 'u-1', role: 'user', html: '', rawText: '请给我两个方案', timestamp: new Date('2026-12-28T09:00:00Z') };
const reply: ChatMsg = { msgId: 'a-1', role: 'assistant', html: '', rawText: '方案 A 更简单', timestamp: new Date('2026-12-28T09:00:10Z') };

describe('Transcript quote action', () => {
  beforeAll(async () => {
    await import('@/features/markdown/MarkdownRenderer');
  });

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('offers Quote on the reply and on an unanswered prompt when onQuote is given', async () => {
    const onQuote = vi.fn();
    render(<Transcript messages={[ask, reply, { ...ask, msgId: 'u-2', rawText: '第二个问题', timestamp: new Date('2026-12-28T09:01:00Z') }]} env={env} onQuote={onQuote} />);

    const quoteReply = await screen.findByRole('button', { name: 'Quote the reply' });
    fireEvent.click(quoteReply);
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ author: 'Ada', text: '方案 A 更简单' }));

    fireEvent.click(screen.getByRole('button', { name: 'Quote what was asked' }));
    expect(onQuote).toHaveBeenLastCalledWith(expect.objectContaining({ author: 'You', text: '第二个问题' }));
  });

  it('offers no Quote action without onQuote', async () => {
    render(<Transcript messages={[ask, reply]} env={env} />);
    await screen.findByText('方案 A 更简单');
    expect(screen.queryByRole('button', { name: 'Quote the reply' })).toBeNull();
  });
});
