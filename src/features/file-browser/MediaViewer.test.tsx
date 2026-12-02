import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaViewer } from './MediaViewer';
import type { OpenFile } from './types';

function mediaFile(path: string): OpenFile {
  return {
    path,
    name: path.split('/').pop() ?? path,
    content: '',
    savedContent: '',
    dirty: false,
    locked: false,
    mtime: 0,
    loading: false,
  };
}

/** Fires a media error with the given MediaError code, as a player does. */
function failPlayback(element: HTMLMediaElement, code: number) {
  Object.defineProperty(element, 'error', { configurable: true, value: { code } });
  fireEvent.error(element);
}

describe('MediaViewer', () => {
  beforeEach(() => {
    // jsdom has no media pipeline; pause() would only log "not implemented"
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('plays video from the raw route with the browser controls', () => {
    const { container } = render(<MediaViewer file={mediaFile('renders/demo cut.mp4')} agentId="agent-1" active />);

    const video = container.querySelector('video');
    expect(video).toHaveAttribute('src', '/api/files/raw?path=renders%2Fdemo%20cut.mp4&agentId=agent-1&v=0');
    expect(video).toHaveAttribute('controls');
    expect(video).toHaveAttribute('preload', 'metadata');
    expect(container.querySelector('audio')).toBeNull();
  });

  it('plays audio in an audio player under the file name', () => {
    const { container } = render(<MediaViewer file={mediaFile('notes/standup.m4a')} agentId="agent-1" active />);

    expect(container.querySelector('audio')).toHaveAttribute(
      'src',
      '/api/files/raw?path=notes%2Fstandup.m4a&agentId=agent-1&v=0',
    );
    expect(screen.getByText('standup.m4a')).toBeInTheDocument();
    expect(container.querySelector('video')).toBeNull();
  });

  it('asks for the file again when it changes on disk, so the player does not reuse its old copy', () => {
    const file = mediaFile('renders/demo.mp4');
    const { container, rerender } = render(<MediaViewer file={file} agentId="agent-1" active />);

    rerender(<MediaViewer file={{ ...file, viewerVersion: 2 }} agentId="agent-1" active />);

    expect(container.querySelector('video')).toHaveAttribute(
      'src',
      '/api/files/raw?path=renders%2Fdemo.mp4&agentId=agent-1&v=2',
    );
  });

  it('pauses when its tab stops showing', () => {
    const file = mediaFile('clip.webm');
    const { rerender } = render(<MediaViewer file={file} agentId="agent-1" active />);
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();

    rerender(<MediaViewer file={file} agentId="agent-1" active={false} />);

    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('shows a video file with no picture as audio, and one with a picture as video', () => {
    const { container, unmount } = render(<MediaViewer file={mediaFile('clip.webm')} agentId="agent-1" active />);
    const withPicture = container.querySelector('video')!;
    Object.defineProperty(withPicture, 'videoWidth', { configurable: true, value: 1280 });
    Object.defineProperty(withPicture, 'videoHeight', { configurable: true, value: 720 });
    fireEvent.loadedMetadata(withPicture);
    expect(container.querySelector('video')).not.toBeNull();
    unmount();

    const voiceNote = render(<MediaViewer file={mediaFile('voice-note.webm')} agentId="agent-1" active />);
    fireEvent.loadedMetadata(voiceNote.container.querySelector('video')!);
    expect(voiceNote.container.querySelector('video')).toBeNull();
    expect(voiceNote.container.querySelector('audio')).toHaveAttribute(
      'src',
      '/api/files/raw?path=voice-note.webm&agentId=agent-1&v=0',
    );
  });

  it('explains a format the browser cannot play and offers the file instead', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 206, body: { cancel: vi.fn() } }));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<MediaViewer file={mediaFile('clip.mkv')} agentId="agent-1" active />);

    failPlayback(container.querySelector('video')!, 4);

    expect(await screen.findByText("This browser can't play this video format.")).toBeInTheDocument();
    expect(screen.getByText("Can't play clip.mkv")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'clip.mkv');
    expect(fetchMock).toHaveBeenCalledWith('/api/files/raw?path=clip.mkv&agentId=agent-1&v=0', {
      headers: { Range: 'bytes=0-0' },
    });
  });

  it('shows the server reason when the server refuses the file', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ ok: false, error: 'Binary files not available for remote workspaces' }),
    })));
    const { container } = render(<MediaViewer file={mediaFile('song.mp3')} agentId="agent-1" active />);

    failPlayback(container.querySelector('audio')!, 4);

    expect(await screen.findByText('Binary files not available for remote workspaces')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
  });
});
