import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileChangeNoticeProps } from './FileChangeNotice';
import { TabbedContentArea } from './TabbedContentArea';
import type { OpenFile } from './types';

const markdownDocumentViewSpy = vi.fn();
const beadViewerTabSpy = vi.fn();

vi.mock('./MarkdownDocumentView', () => ({
  MarkdownDocumentView: (props: {
    file: OpenFile;
    onOpenBeadId?: (target: { beadId: string }) => void;
    onOpenWorkspacePath?: (path: string, basePath?: string) => void;
    pathLinkAliases?: Record<string, string>;
    workspaceAgentId?: string;
  }) => {
    markdownDocumentViewSpy(props);
    return <div data-testid="markdown-document-view">{props.file.path}</div>;
  },
}));

vi.mock('./ImageViewer', () => ({
  ImageViewer: () => <div data-testid="image-viewer" />,
}));

const mediaViewerSpy = vi.fn();

vi.mock('./MediaViewer', () => ({
  MediaViewer: (props: { file: OpenFile; agentId: string; active: boolean }) => {
    mediaViewerSpy(props);
    return <div data-testid="media-viewer">{props.file.path}</div>;
  },
}));

vi.mock('./FileChangeNotice', () => ({
  FileChangeNotice: ({ file, agentId, by, onGoOn, onTakeNew, onSave }: FileChangeNoticeProps) => (
    <div role="alert" data-agent={agentId} data-by={by ?? ''}>
      {file.path} has a newer version
      <button type="button" onClick={() => onGoOn(file.path, { content: '# Theirs', mtime: 7 })}>Keep mine</button>
      <button type="button" onClick={() => onTakeNew(file.path)}>Take the new version</button>
      <button type="button" onClick={() => onSave(file.path)}>Save again</button>
    </div>
  ),
}));

vi.mock('./FileEditor', () => ({
  default: () => <div data-testid="file-editor" />,
}));

vi.mock('@/features/beads', () => ({
  BeadViewerTab: (props: {
    beadTarget: { beadId: string; workspaceAgentId?: string };
    onOpenBeadId?: (target: { beadId: string }) => void;
    onOpenWorkspacePath?: (path: string, basePath?: string) => void;
    pathLinkPrefixes?: string[];
    pathLinkAliases?: Record<string, string>;
  }) => {
    beadViewerTabSpy(props);
    return <div data-testid="bead-viewer-tab">{props.beadTarget.beadId}</div>;
  },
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

describe('Workbench Night editor', () => {
  const props = {
    night: true, workspaceAgentId: 'main', activeTab: file.path, openFiles: [file],
    onSelectTab: vi.fn(), onCloseTab: vi.fn(), onContentChange: vi.fn(), onSaveFile: vi.fn(),
    onRetryFile: vi.fn(), onRevealFolder: vi.fn(), chatPanel: <div>Conversation</div>,
  };

  it('offers explicit HTML preview only for saved files', () => {
    const html = { ...file, name: 'report.html', path: 'docs/report.html' };
    const { rerender } = render(<TabbedContentArea {...props} activeTab={html.path} openFiles={[html]} />);
    expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled();
    expect(document.querySelector('iframe')).toBeNull();
    rerender(<TabbedContentArea {...props} activeTab={html.path} openFiles={[{ ...html, dirty: true }]} />);
    expect(screen.getByRole('button', { name: 'Save to preview' })).toBeDisabled();
  });

  it('shows the editor with its error when the previewed file fails, and returns focus to Preview on close', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const html = { ...file, name: 'report.html', path: 'docs/report.html' };
    const { rerender } = render(<TabbedContentArea {...props} activeTab={html.path} openFiles={[html]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('region', { name: 'Canvas' })).toBeInTheDocument();
    expect((await screen.findByTestId('file-editor')).parentElement).toHaveClass('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    rerender(<TabbedContentArea {...props} activeTab={html.path} openFiles={[{ ...html, error: 'File was deleted' }]} />);
    expect(screen.queryByRole('region', { name: 'Canvas' })).toBeNull();
    expect(screen.getByTestId('file-editor').parentElement).not.toHaveClass('hidden');
    vi.unstubAllGlobals();
  });

  it('keeps repeated intermediate folders distinct and a file named chat separate from Chat', () => {
    const files = ['a/one/common', 'b/one/common', 'a/two/common', 'b/two/common']
      .map(parent => ({ ...file, path: parent + '/guide.md' }));
    files.push({ ...file, name: 'chat', path: 'chat' });
    const { rerender } = render(<TabbedContentArea {...props} activeTab="chat" openFiles={files} />);
    expect(screen.getByText('a/one/common')).toBeInTheDocument();
    expect(screen.getByText('a/two/common')).toBeInTheDocument();
    expect(screen.getAllByRole('tab', { selected: true })).toHaveLength(1);
    expect(document.querySelectorAll('#tabpanel-chat')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: 'chat' }));
    expect(props.onSelectTab).toHaveBeenLastCalledWith('/chat');
    rerender(<TabbedContentArea {...props} activeTab="/chat" openFiles={files} />);
    expect(screen.getByText('Conversation').parentElement).toHaveClass('hidden');
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('title', 'chat');
  });

  it('distinguishes the shortest unique parent even with twenty open files and supports keyboard navigation', () => {
    const files = Array.from({ length: 20 }, (_, i) => ({ ...file, path: 'project' + i + '/docs/guide.md' }));
    const { rerender } = render(<TabbedContentArea {...props} activeTab={files[0].path} openFiles={files} />);
    expect(screen.getByText('project0/docs')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'End' });
    expect(props.onSelectTab).toHaveBeenCalledWith(files[19].path);
    expect(document.activeElement).toHaveAccessibleName(files[19].path);
    rerender(<TabbedContentArea {...props} activeTab={files[19].path} openFiles={files} />);
    fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'ArrowRight' });
    expect(props.onSelectTab).toHaveBeenLastCalledWith('chat');
    expect(document.activeElement).toHaveAccessibleName('Chat');
    fireEvent.click(screen.getByRole('button', { name: 'docs', exact: true }));
    expect(props.onRevealFolder).toHaveBeenCalledWith('project19/docs');
  });

  it('compares the draft against the last save, retains it on failure and returns to the same editor on success', async () => {
    const dirty = { ...file, dirty: true, content: '# Updated\nMore' };
    const { rerender } = render(<TabbedContentArea {...props} openFiles={[dirty]} />);
    const original = screen.getByTestId('markdown-document-view');
    fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
    expect(await screen.findByText('# Guide')).toBeInTheDocument();
    expect(screen.getByText('+2 added')).toBeInTheDocument();
    expect(screen.getByText('−1 removed')).toBeInTheDocument();
    expect(screen.getByText('More')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(props.onSaveFile).toHaveBeenCalledWith(file.path);
    rerender(<TabbedContentArea {...props} openFiles={[{ ...dirty, saveError: 'Network error' }]} />);
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.getByText('# Updated')).toBeVisible();
    rerender(<TabbedContentArea {...props} openFiles={[{ ...dirty, savedContent: dirty.content, dirty: false }]} />);
    expect(screen.queryByText('Since last save')).toBeNull();
    expect(screen.getByTestId('markdown-document-view')).toBe(original);
    expect(screen.getByText('Saved')).toBeVisible();
  });

  it('retains conflict recovery while comparing and never reuses a comparison in another agent', async () => {
    const dirty = { ...file, dirty: true, changedOnDisk: true, content: '# Local' };
    const reload = vi.fn();
    const { rerender } = render(<TabbedContentArea {...props} onReloadFile={reload} onGoOnFromDisk={vi.fn()} openFiles={[dirty]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
    expect(await screen.findByText('# Local')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep mine' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Take the new version' }));
    expect(reload).toHaveBeenCalledWith(file.path);
    rerender(<TabbedContentArea {...props} workspaceAgentId="other" openFiles={[{ ...dirty, content: '# Other' }]} />);
    expect(screen.queryByText('# Local')).toBeNull();
    expect(screen.getByRole('button', { name: 'Changes' })).toBeVisible();
  });

  it.each([['binary', '\0text', /Binary files/], ['large', 'line\n'.repeat(3100), /too large/]] as const)(
    'skips expensive comparison for %s content', async (_, content, message) => {
      render(<TabbedContentArea {...props} openFiles={[{ ...file, dirty: true, content }]} />);
      fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
      expect(await screen.findByText(message)).toBeVisible();
    },
  );
});

describe('TabbedContentArea', () => {
  it('passes the bead-open handler into markdown document preview tabs', () => {
    const onOpenBeadId = vi.fn();
    const onOpenWorkspacePath = vi.fn();

    render(
      <TabbedContentArea
        activeTab="docs/guide.md"
        openFiles={[file]}
        openBeads={[]}
        workspaceAgentId="agent-1"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onContentChange={vi.fn()}
        onSaveFile={vi.fn()}
        onRetryFile={vi.fn()}
        onOpenWorkspacePath={onOpenWorkspacePath}
        onOpenBeadId={onOpenBeadId}
        pathLinkAliases={{ 'docs/': '/workspace/docs/' }}
        chatPanel={<div>chat</div>}
      />,
    );

    expect(markdownDocumentViewSpy).toHaveBeenCalled();
    const props = markdownDocumentViewSpy.mock.calls.at(-1)?.[0];
    expect(props.file.path).toBe('docs/guide.md');
    expect(props.onOpenBeadId).toBe(onOpenBeadId);
    expect(props.onOpenWorkspacePath).toBe(onOpenWorkspacePath);
    expect(props.pathLinkAliases).toEqual({ 'docs/': '/workspace/docs/' });
    expect(props.workspaceAgentId).toBe('agent-1');
  });

  it('passes chat path link prefixes into bead viewer tabs', () => {
    const onOpenBeadId = vi.fn();
    const onOpenWorkspacePath = vi.fn();

    render(
      <TabbedContentArea
        activeTab="bead:nerve-4gpd"
        openFiles={[]}
        openBeads={[{ id: 'bead:nerve-4gpd', beadId: 'nerve-4gpd', name: 'nerve-4gpd', workspaceAgentId: 'agent-1' }]}
        workspaceAgentId="agent-1"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onContentChange={vi.fn()}
        onSaveFile={vi.fn()}
        onRetryFile={vi.fn()}
        onOpenWorkspacePath={onOpenWorkspacePath}
        onOpenBeadId={onOpenBeadId}
        pathLinkPrefixes={['/workspace/', '~/workspace/']}
        pathLinkAliases={{ 'docs/': '/workspace/docs/' }}
        chatPanel={<div>chat</div>}
      />,
    );

    expect(beadViewerTabSpy).toHaveBeenCalled();
    const props = beadViewerTabSpy.mock.calls.at(-1)?.[0];
    expect(props.beadTarget).toEqual({
      beadId: 'nerve-4gpd',
      explicitTargetPath: undefined,
      currentDocumentPath: undefined,
      workspaceAgentId: 'agent-1',
    });
    expect(props.onOpenBeadId).toBe(onOpenBeadId);
    expect(props.onOpenWorkspacePath).toBe(onOpenWorkspacePath);
    expect(props.pathLinkPrefixes).toEqual(['/workspace/', '~/workspace/']);
    expect(props.pathLinkAliases).toEqual({ 'docs/': '/workspace/docs/' });
  });

  it('plays video and audio tabs in the media viewer, which knows whether its tab is showing', () => {
    const media = (path: string): OpenFile => ({ ...file, path, name: path, content: '', savedContent: '' });

    const { getAllByTestId } = render(
      <TabbedContentArea
        activeTab="clip.mp4"
        openFiles={[media('clip.mp4'), media('memo.m4a')]}
        workspaceAgentId="agent-1"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onContentChange={vi.fn()}
        onSaveFile={vi.fn()}
        onRetryFile={vi.fn()}
        chatPanel={<div>chat</div>}
      />,
    );

    expect(getAllByTestId('media-viewer').map((node) => node.textContent)).toEqual(['clip.mp4', 'memo.m4a']);
    const lastProps = (path: string) => mediaViewerSpy.mock.calls.filter(([props]) => props.file.path === path).at(-1)?.[0];
    expect(lastProps('clip.mp4')).toMatchObject({ agentId: 'agent-1', active: true });
    expect(lastProps('memo.m4a')).toMatchObject({ agentId: 'agent-1', active: false });
  });

  it('pauses the showing media tab while another view covers the workspace', () => {
    mediaViewerSpy.mockClear();
    const clip: OpenFile = { ...file, path: 'clip.mp4', name: 'clip.mp4', content: '', savedContent: '' };

    render(
      <TabbedContentArea
        activeTab="clip.mp4"
        openFiles={[clip]}
        workspaceAgentId="agent-1"
        visible={false}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onContentChange={vi.fn()}
        onSaveFile={vi.fn()}
        onRetryFile={vi.fn()}
        chatPanel={<div>chat</div>}
      />,
    );

    expect(mediaViewerSpy.mock.calls.at(-1)?.[0]).toMatchObject({ active: false });
  });

  describe('the save failure notice', () => {
    const failed: OpenFile = { ...file, content: '# Mine', dirty: true, saveError: 'Network error' };

    function renderArea(activeTab: string, openFiles: OpenFile[], onSaveFile = vi.fn(), onDismissDiskChange = vi.fn(), more: Partial<React.ComponentProps<typeof TabbedContentArea>> = {}) {
      return (
        <TabbedContentArea
          activeTab={activeTab}
          openFiles={openFiles}
          workspaceAgentId="agent-1"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onContentChange={vi.fn()}
          onSaveFile={onSaveFile}
          onRetryFile={vi.fn()}
          onDismissDiskChange={onDismissDiskChange}
          chatPanel={<div>chat</div>}
          {...more}
        />
      );
    }

    it('says which file was not saved and why, and offers Retry and Dismiss', () => {
      const onSaveFile = vi.fn();
      const onDismissDiskChange = vi.fn();

      const { rerender } = render(renderArea('chat', [failed], onSaveFile, onDismissDiskChange));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      rerender(renderArea('docs/guide.md', [failed], onSaveFile, onDismissDiskChange));
      expect(screen.getByRole('alert')).toHaveTextContent('Could not save guide.md: Network error');

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onSaveFile).toHaveBeenCalledWith('docs/guide.md');

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(onDismissDiskChange).toHaveBeenCalledWith('docs/guide.md');
    });

    it('goes away once the tab holds nothing unsaved, as after Reload', () => {
      render(renderArea('docs/guide.md', [{ ...failed, content: file.content, dirty: false }]));

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('gives way to the conflict notice when the file also changed on disk', () => {
      render(renderArea('docs/guide.md', [{ ...failed, changedOnDisk: true }], vi.fn(), vi.fn(), { onGoOnFromDisk: vi.fn(), onReloadFile: vi.fn() }));

      expect(screen.getByRole('alert')).toHaveTextContent('docs/guide.md has a newer version');
      expect(screen.queryByText(/Could not save/)).not.toBeInTheDocument();
    });
  });

  describe('the notice about a newer version', () => {
    const conflicted: OpenFile = { ...file, content: '# Mine', dirty: true, changedOnDisk: true };
    const otherConflicted: OpenFile = { ...conflicted, path: 'docs/other.md', name: 'other.md', content: '# Other, mine' };
    const clean: OpenFile = { ...file, path: 'docs/clean.md', name: 'clean.md' };
    const handlers = { onGoOnFromDisk: vi.fn(), onReloadFile: vi.fn(), onSaveFile: vi.fn() };
    const area = (activeTab: string, openFiles: OpenFile[], workingAgent: string | null = null, agentId = 'agent-1') => (
      <TabbedContentArea
        activeTab={activeTab}
        openFiles={openFiles}
        workspaceAgentId={agentId}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onContentChange={vi.fn()}
        onRetryFile={vi.fn()}
        chatPanel={<div>chat</div>}
        workingAgent={workingAgent}
        {...handlers}
      />
    );
    beforeEach(() => { vi.clearAllMocks(); });

    it('stands with the tab it is about, and with no other', () => {
      const { rerender } = render(area('chat', [conflicted, clean]));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      rerender(area('docs/clean.md', [conflicted, clean]));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      rerender(area('docs/guide.md', [conflicted, clean], 'Atlas'));
      expect(screen.getByRole('alert')).toHaveTextContent('docs/guide.md has a newer version');
      expect(screen.getByRole('alert')).toHaveAttribute('data-agent', 'agent-1');
      expect(screen.getByRole('alert')).toHaveAttribute('data-by', 'Atlas');
    });

    it('acts on the file that is showing when two tabs have one', () => {
      render(area('docs/other.md', [conflicted, otherConflicted]));
      fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
      expect(handlers.onGoOnFromDisk.mock.calls).toEqual([['docs/other.md', { content: '# Theirs', mtime: 7 }]]);
      fireEvent.click(screen.getByRole('button', { name: 'Save again' }));
      expect(handlers.onSaveFile.mock.calls).toEqual([['docs/other.md']]);
      fireEvent.click(screen.getByRole('button', { name: 'Take the new version' }));
      expect(handlers.onReloadFile.mock.calls).toEqual([['docs/other.md']]);
    });

    it('gives the edits back with Undo, as edits of the version they were made from', () => {
      render(area('docs/guide.md', [{ ...conflicted, mtime: 3, source: 'local' }]));
      fireEvent.click(screen.getByRole('button', { name: 'Take the new version' }));
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(handlers.onGoOnFromDisk).toHaveBeenCalledWith('docs/guide.md', { content: '# Guide', mtime: 3, source: 'local' }, '# Mine', 'agent-1');
    });

    it('gives them back to their own agent when another one is shown by then, and says so', () => {
      const { rerender } = render(area('docs/guide.md', [{ ...conflicted, mtime: 3, source: 'local' }]));
      fireEvent.click(screen.getByRole('button', { name: 'Take the new version' }));
      rerender(area('docs/clean.md', [clean], null, 'agent-2'));
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(handlers.onGoOnFromDisk.mock.calls).toEqual([['docs/guide.md', { content: '# Guide', mtime: 3, source: 'local' }, '# Mine', 'agent-1']]);
      expect(screen.getByText("Your text is back in the other agent's guide.md.", { ignore: '.sr-only *' })).toBeInTheDocument();
    });
  });
});
