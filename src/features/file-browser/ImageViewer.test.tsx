import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageViewer } from './ImageViewer';
import type { OpenFile } from './types';

const baseFile: OpenFile = {
  path: 'charts/q4 revenue.png',
  name: 'q4 revenue.png',
  content: '',
  savedContent: '',
  dirty: false,
  locked: false,
  mtime: 0,
  loading: false,
};

describe('ImageViewer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the image from the raw route', () => {
    render(<ImageViewer file={baseFile} agentId="agent-1" />);

    expect(screen.getByAltText('q4 revenue.png')).toHaveAttribute(
      'src',
      '/api/files/raw?path=charts%2Fq4%20revenue.png&agentId=agent-1&v=0',
    );
  });

  it('asks for the file again when it changes on disk, so the browser does not reuse its old copy', () => {
    const { rerender } = render(<ImageViewer file={baseFile} agentId="agent-1" />);

    rerender(<ImageViewer file={{ ...baseFile, viewerVersion: 3 }} agentId="agent-1" />);

    expect(screen.getByAltText('q4 revenue.png')).toHaveAttribute(
      'src',
      '/api/files/raw?path=charts%2Fq4%20revenue.png&agentId=agent-1&v=3',
    );
  });

  it('says the file is gone instead of showing a broken image', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ ok: false, error: 'File not found' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ImageViewer file={baseFile} agentId="agent-1" />);

    fireEvent.error(screen.getByAltText('q4 revenue.png'));

    expect(await screen.findByText('File not found')).toBeInTheDocument();
    expect(screen.getByText('Failed to load image')).toBeInTheDocument();
    expect(screen.queryByAltText('q4 revenue.png')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says the image cannot be shown when the server has it but the browser cannot draw it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 206, body: { cancel: vi.fn() } })));
    render(<ImageViewer file={baseFile} agentId="agent-1" />);

    fireEvent.error(screen.getByAltText('q4 revenue.png'));

    expect(await screen.findByText("This image is damaged or in a format this browser can't show.")).toBeInTheDocument();
  });

  it('tries the image again when it changes on disk after a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ ok: false, error: 'File not found' }),
    })));
    const { rerender } = render(<ImageViewer file={baseFile} agentId="agent-1" />);
    fireEvent.error(screen.getByAltText('q4 revenue.png'));
    expect(await screen.findByText('File not found')).toBeInTheDocument();

    rerender(<ImageViewer file={{ ...baseFile, viewerVersion: 1 }} agentId="agent-1" />);

    expect(screen.getByAltText('q4 revenue.png')).toHaveAttribute(
      'src',
      '/api/files/raw?path=charts%2Fq4%20revenue.png&agentId=agent-1&v=1',
    );
  });

  it('shows an empty-file message when the range probe returns 416 with Content-Range bytes */0', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 416,
      headers: new Headers({ 'content-range': 'bytes */0' }),
      json: async () => null,
    })));
    render(<ImageViewer file={baseFile} agentId="agent-1" />);
    fireEvent.error(screen.getByAltText('q4 revenue.png'));
    expect(await screen.findByText('This file is empty (0 bytes).')).toBeInTheDocument();
  });
});
