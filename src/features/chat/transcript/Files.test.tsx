/**
 * A file that came with a prompt, under what was asked: its name, size and type, and a download
 * link only where this Nerve server can send the file back (the Gateway keeps it on the
 * same machine).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/features/charts/InlineChart', () => ({ default: () => null }));

import { resetInboundDownloadsForTests } from '../useInboundDownloads';
import type { ChatMsg, UploadAttachmentDescriptor } from '../types';
import { Transcript } from './Transcript';

const env = { agentName: 'Ada' };

const REF = 'media://inbound/probe---80cff79b-5311-4fb2-9b58-87afdbc29960.pdf';

function chip(patch: Partial<UploadAttachmentDescriptor> = {}): UploadAttachmentDescriptor {
  return {
    id: REF,
    origin: 'upload',
    mode: 'gateway_attachment',
    name: 'report.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 12_635,
    policy: { forwardToSubagents: false },
    mediaRef: REF,
    ...patch,
  };
}

function bubble(attachments: UploadAttachmentDescriptor[]) {
  const msg: ChatMsg = {
    role: 'user',
    html: '',
    rawText: 'Read the report',
    timestamp: new Date('2026-11-30T15:00:00Z'),
    uploadAttachments: attachments,
  };
  return <Transcript messages={[msg]} env={env} />;
}

describe('a gateway attachment in a message', () => {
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

  it('shows the file with its size and type, marked as attached', async () => {
    render(bubble([chip()]));

    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('Attached')).toBeInTheDocument();
    expect(screen.getByText('12.3 KB')).toBeInTheDocument();
    expect(screen.getByText('report.pdf').closest('li')).toHaveAttribute('title', 'application/pdf');
  });

  it('offers a download when this server can send the file back', async () => {
    render(bubble([chip()]));

    const link = await screen.findByRole('link', { name: 'Download report.pdf' });
    expect(link.getAttribute('href')).toBe(`/api/chat-attachment?ref=${encodeURIComponent(REF)}&name=report.pdf`);
    expect(link.getAttribute('download')).toBe('report.pdf');
    expect(fetchMock).toHaveBeenCalledWith('/api/chat-attachment/status');
  });

  it('shows the file without a link when the Gateway keeps its files on another machine', async () => {
    available = false;
    render(bubble([chip()]));

    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows the file without a link while the server has not answered, or fails to', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(bubble([chip()]));

    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('asks again on a later mount after a request that failed, instead of hiding the links until a reload', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const { unmount } = render(bubble([chip()]));
    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    unmount();

    render(bubble([chip()]));
    expect(await screen.findByRole('link', { name: 'Download report.pdf' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks again on a later mount after an answer that was not a success', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({ available: true }) } as Response);
    const { unmount } = render(bubble([chip()]));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    unmount();

    render(bubble([chip()]));
    expect(await screen.findByRole('link', { name: 'Download report.pdf' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps an answer that said no for every later mount', async () => {
    available = false;
    const { unmount } = render(bubble([chip()]));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    unmount();

    available = true;
    render(bubble([chip()]));
    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('asks the server nothing for a message that has no such file, and gives a file with no reference no link', async () => {
    const { unmount } = render(bubble([chip({ mode: 'file_reference', mediaRef: undefined, reference: { kind: 'local_path', path: '/workspace/a.pdf' } })]));
    expect(await screen.findByText('From this machine')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();

    render(bubble([chip({ mediaRef: undefined })]));
    expect(await screen.findByText('Attached')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('asks the server once for any number of files', async () => {
    render(bubble([chip(), chip({ id: 'two', name: 'data.csv', mimeType: 'text/csv', mediaRef: 'media://inbound/data---aa.csv' })]));

    expect(await screen.findAllByRole('link')).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it('shows a new name, size or way of a file when history brings it', () => {
  const { rerender } = render(bubble([chip({ mediaRef: undefined })]));
  rerender(bubble([chip({ mediaRef: undefined, name: 'plan.pdf', sizeBytes: 2048, mode: 'inline' })]));
  expect(screen.getByText('plan.pdf').closest('li')).toHaveTextContent('plan.pdf2 KBSent with the message');
});
