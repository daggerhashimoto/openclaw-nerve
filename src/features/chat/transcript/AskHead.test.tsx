/** The images a prompt came with, under what was asked: drawn once each, or listed where they cannot be. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/features/charts/InlineChart', () => ({ default: () => null }));

import type { ChatMessage } from '@/types';
import { processChatMessages } from '../operations/loadHistory';
import type { ChatMsg } from '../types';
import { resetInboundDownloadsForTests } from '../useInboundDownloads';
import { Transcript } from './Transcript';

const env = { agentName: 'Ada' };
const png = (name: string, sizeBytes: number) => ({
  url: `media://inbound/${name}---80cff79b-5311-4fb2-9b58-87afdbc29960.png`, contentType: 'image/png', kind: 'image', fileName: `${name}.png`, origin: 'paste', sizeBytes,
});
/** A prompt as chat.history gives it, made into rows the way the chat makes them. */
const recorded = (text: string, media: unknown[], content: unknown = text) => processChatMessages([
  { role: 'user', content, timestamp: Date.parse('2026-12-29T03:24:00Z'), __openclaw: { id: 'gw-1', seq: 1, media } } as unknown as ChatMessage,
]);
const show = (messages: ChatMsg[]) => render(<Transcript messages={messages} env={env} />);
const drawn = () => screen.queryAllByRole('img').filter((node) => node.classList.contains('turn-picture'));
const sourceOf = (node: HTMLElement) => new URL(node.getAttribute('src')!, 'http://nerve.test');

describe('the images of a prompt', () => {
  const originalFetch = global.fetch;
  let available: boolean;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetInboundDownloadsForTests();
    available = true;
    fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ available }) }) as Response);
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('draws two images that only the gateway\'s list holds, through the attachment route', async () => {
    show(recorded('Compare these', [png('first', 900), png('second', 1200)]));

    await waitFor(() => expect(drawn()).toHaveLength(2));
    expect(drawn().map((node) => node.getAttribute('alt'))).toEqual(['first.png', 'second.png']);
    expect(drawn().map((node) => [sourceOf(node).pathname, sourceOf(node).searchParams.get('ref'), sourceOf(node).searchParams.get('view')])).toEqual([
      ['/api/chat-attachment', png('first', 900).url, 'image'],
      ['/api/chat-attachment', png('second', 1200).url, 'image'],
    ]);
    // A picture is not also a line in the list of files
    expect(screen.queryByText('first.png')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('draws a prompt that is one image and no words', async () => {
    show(recorded('', [png('alone', 900)]));

    expect(await screen.findByRole('img', { name: 'alone.png' })).toHaveClass('turn-picture');
  });

  it('draws an image once when the content holds it as well', async () => {
    const content = [{ type: 'text', text: 'Look' }, { type: 'image', mimeType: 'image/png', data: btoa('x'.repeat(900)) }];
    show(recorded('Look', [png('first', 900)], content));

    expect(drawn()).toHaveLength(1);
    expect(drawn()[0].getAttribute('src')).toMatch(/^data:image\/png/);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('draws an image once when the prompt keeps the preview it was sent with', async () => {
    const [row] = recorded('Look', [png('first', 900), png('second', 1200)]);
    show([{ ...row, images: [{ name: 'first.png', mimeType: 'image/png', content: btoa('x'.repeat(900)), preview: 'data:image/png;base64,AAAA' }] }]);

    await waitFor(() => expect(drawn()).toHaveLength(2));
    expect(drawn().map((node) => node.getAttribute('alt'))).toEqual(['first.png', 'second.png']);
    expect(drawn()[0]).toHaveAttribute('src', 'data:image/png;base64,AAAA');
  });

  it('lists an image by name where this server cannot read the gateway\'s files', async () => {
    available = false;
    show(recorded('Look', [png('first', 900)]));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await fetchMock.mock.results[0].value;
    expect(drawn()).toHaveLength(0);
    expect(screen.getByText('first.png').closest('li')).toHaveTextContent('first.png900 BAttached');
  });

  it('lists an image that can hold script, and never draws it', async () => {
    show(recorded('Look', [{ ...png('logo', 300), url: 'media://inbound/logo.svg', contentType: 'image/svg+xml', fileName: 'logo.svg' }]));

    expect(await screen.findByRole('link', { name: 'Download logo.svg' })).toBeInTheDocument();
    expect(drawn()).toHaveLength(0);
  });

  it('draws from the first frame once the server has answered', async () => {
    const { unmount } = show(recorded('Look', [png('first', 900)]));
    await waitFor(() => expect(drawn()).toHaveLength(1));
    unmount();

    show(recorded('Again', [png('second', 1200)]));
    expect(drawn()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says so when the gateway has since removed the image', async () => {
    show(recorded('Look', [png('first', 900)]));

    fireEvent.error(await screen.findByRole('img', { name: 'first.png' }));
    expect(screen.getByText('Image no longer available')).toHaveAttribute('title', 'first.png');
  });
});
