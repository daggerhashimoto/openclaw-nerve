import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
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
});
