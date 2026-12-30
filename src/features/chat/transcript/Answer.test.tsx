/** The pictures of an answer: the ones the gateway hosts and the ones that came inline. */
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/features/charts/InlineChart', () => ({ default: () => null }));

import type { ChatMsg } from '../types';
import { Transcript } from './Transcript';

const inline = (content: string, name: string) => ({ mimeType: 'image/png', content, preview: `data:image/png;base64,${content}`, name });

function pictures(more: Partial<ChatMsg>) {
  const answer: ChatMsg = { role: 'assistant', html: '', rawText: 'Here they are.', timestamp: new Date('2026-12-29T06:00:00Z'), ...more };
  const { container } = render(<Transcript messages={[answer]} env={{ agentName: 'Ada' }} />);
  return [...container.querySelectorAll('.turn-body img')].map((picture) => [picture.getAttribute('alt'), picture.getAttribute('src')]);
}

it('shows an inline picture beside a hosted one', () => {
  expect(pictures({
    images: [inline('AAAA', 'inline.png')],
    extractedImages: [{ url: '/api/chat-media?path=hosted', alt: 'hosted.png' }],
  })).toEqual([
    ['inline.png', 'data:image/png;base64,AAAA'],
    ['hosted.png', '/api/chat-media?path=hosted'],
  ]);
});

it('shows a picture given twice under one address once', () => {
  const address = 'data:image/png;base64,AAAA';
  expect(pictures({
    images: [inline('AAAA', 'inline.png'), inline('AAAA', 'inline.png')],
    extractedImages: [{ url: address, alt: 'inline.png' }],
  })).toEqual([['inline.png', address]]);
});
