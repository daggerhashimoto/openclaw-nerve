import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownDocumentView } from './MarkdownDocumentView';
import type { OpenFile } from './types';

const markdownRendererSpy = vi.fn();

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({
    content,
    className,
    currentDocumentPath,
    onOpenBeadId,
    onOpenWorkspacePath,
    workspaceAgentId,
    syncLocationHash,
  }: {
    content: string;
    className?: string;
    currentDocumentPath?: string;
    onOpenBeadId?: (target: { beadId: string }) => void;
    onOpenWorkspacePath?: (path: string, basePath?: string) => void;
    workspaceAgentId?: string;
    syncLocationHash?: boolean;
  }) => {
    markdownRendererSpy({ content, className, currentDocumentPath, onOpenBeadId, onOpenWorkspacePath, workspaceAgentId, syncLocationHash });
    return <div data-testid="markdown-renderer" className={className}>{content}</div>;
  },
}));

vi.mock('./FileEditor', () => ({
  FileEditor: () => <div data-testid="file-editor" />,
}));

const file: OpenFile = {
  path: 'docs/guide.md',
  name: 'guide.md',
  content: '# Guide',
  savedContent: '# Guide',
  dirty: false,
  locked: false,
  mtime: 0,
  loading: false,
};

describe('MarkdownDocumentView', () => {
  beforeEach(() => {
    markdownRendererSpy.mockClear();
  });

  it('renders preview mode with light full-width gutters and no nested card', async () => {
    render(
      <MarkdownDocumentView
        barSlot={document.body}
        file={file}
        onContentChange={vi.fn()}
        onSave={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    const renderer = await screen.findByTestId('markdown-renderer');
    expect(renderer.closest('article')).toBeNull();
    expect(renderer.parentElement).toHaveClass('px-4');
    expect(renderer.parentElement).toHaveClass('md:px-6');
  });

  it('uses a segmented button switcher to toggle between preview and edit', async () => {
    render(
      <MarkdownDocumentView
        barSlot={document.body}
        file={file}
        onContentChange={vi.fn()}
        onSave={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.queryByRole('tablist', { name: 'Document mode' })).toBeNull();

    const previewButton = screen.getByRole('radio', { name: 'Preview' });
    const editButton = screen.getByRole('radio', { name: 'Edit' });

    expect(previewButton).toHaveAttribute('aria-checked', 'true');
    expect(editButton).toHaveAttribute('aria-checked', 'false');
    expect(await screen.findByTestId('markdown-renderer')).toBeInTheDocument();

    fireEvent.click(editButton);

    expect(editButton).toHaveAttribute('aria-checked', 'true');
    expect(previewButton).toHaveAttribute('aria-checked', 'false');
    expect(await screen.findByTestId('file-editor')).toBeInTheDocument();
  });

  it('passes bead and workspace handlers through to the markdown renderer while preserving document path fallback', async () => {
    const onOpenBeadId = vi.fn();
    const onOpenWorkspacePath = vi.fn();

    render(
      <MarkdownDocumentView
        barSlot={document.body}
        file={file}
        onContentChange={vi.fn()}
        onSave={vi.fn()}
        onRetry={vi.fn()}
        onOpenBeadId={onOpenBeadId}
        onOpenWorkspacePath={onOpenWorkspacePath}
        workspaceAgentId="research"
      />,
    );

    await screen.findByTestId('markdown-renderer');
    expect(markdownRendererSpy).toHaveBeenCalled();
    const props = markdownRendererSpy.mock.calls.at(-1)?.[0];
    expect(props.currentDocumentPath).toBe('docs/guide.md');
    expect(props.onOpenBeadId).toBe(onOpenBeadId);
    expect(props.workspaceAgentId).toBe('research');
    // A document view honours the URL hash (a link to /workspace/plan.md#risks opens at that section).
    expect(props.syncLocationHash).toBe(true);

    props.onOpenWorkspacePath?.('docs/todo.md');
    expect(onOpenWorkspacePath).toHaveBeenCalledWith('docs/todo.md', 'docs/guide.md');

    props.onOpenWorkspacePath?.('docs/child.md', 'docs');
    expect(onOpenWorkspacePath).toHaveBeenCalledWith('docs/child.md', 'docs');
  });

  it('shows the loading state in preview mode instead of a blank markdown pane', () => {
    render(
      <MarkdownDocumentView
        barSlot={document.body}
        file={{ ...file, loading: true, content: '' }}
        onContentChange={vi.fn()}
        onSave={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('Loading guide.md...')).toBeInTheDocument();
    expect(screen.queryByTestId('markdown-renderer')).toBeNull();
  });

  it('shows the error state in preview mode and allows retry', () => {
    const onRetry = vi.fn();

    render(
      <MarkdownDocumentView
        barSlot={document.body}
        file={{ ...file, error: 'boom' }}
        onContentChange={vi.fn()}
        onSave={vi.fn()}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText(/Failed to load/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledWith('docs/guide.md');
  });

  it('says a file over the size limit is too large to open and offers no Retry', () => {
    render(
      <MarkdownDocumentView
        barSlot={document.body}
        file={{ ...file, error: 'File too large (1536KB, max 1MB)', errorStatus: 413 }}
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
