import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FileEditor } from './FileEditor';
import type { OpenFile } from './types';

const failedFile: OpenFile = {
  path: 'out/run.log',
  name: 'run.log',
  content: '',
  savedContent: '',
  dirty: false,
  locked: false,
  mtime: 0,
  loading: false,
  error: 'boom',
};

describe('FileEditor error state', () => {
  it('offers Retry for a read that failed', () => {
    const onRetry = vi.fn();

    render(<FileEditor file={failedFile} onContentChange={vi.fn()} onSave={vi.fn()} onRetry={onRetry} />);

    expect(screen.getByText(/Failed to load/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledWith('out/run.log');
  });

  it('says a file over the size limit is too large to open and offers no Retry', () => {
    render(
      <FileEditor
        file={{ ...failedFile, error: 'File too large (1536KB, max 1MB)', errorStatus: 413 }}
        onContentChange={vi.fn()}
        onSave={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText(/is too large to open/)).toBeInTheDocument();
    expect(screen.getByText('File too large (1536KB, max 1MB)')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
