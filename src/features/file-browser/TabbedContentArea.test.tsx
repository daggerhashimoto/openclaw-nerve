import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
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

    function renderArea(activeTab: string, openFiles: OpenFile[], onSaveFile = vi.fn(), onDismissDiskChange = vi.fn()) {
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
      render(renderArea('docs/guide.md', [{ ...failed, changedOnDisk: true }]));

      expect(screen.getByRole('status')).toHaveTextContent('guide.md changed on disk.');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('the conflict notice', () => {
    const conflicted: OpenFile = { ...file, content: '# Mine', dirty: true, changedOnDisk: true };
    const otherConflicted: OpenFile = {
      ...file,
      path: 'docs/other.md',
      name: 'other.md',
      content: '# Other, mine',
      dirty: true,
      changedOnDisk: true,
    };
    const clean: OpenFile = { ...file, path: 'docs/clean.md', name: 'clean.md' };

    function renderArea(
      activeTab: string,
      openFiles: OpenFile[],
      handlers: {
        onOverwriteFile?: (path: string) => void;
        onReloadFile?: (path: string) => void;
        onDismissDiskChange?: (path: string) => void;
      } = {},
    ) {
      return (
        <TabbedContentArea
          activeTab={activeTab}
          openFiles={openFiles}
          workspaceAgentId="agent-1"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onContentChange={vi.fn()}
          onSaveFile={vi.fn()}
          onRetryFile={vi.fn()}
          chatPanel={<div>chat</div>}
          {...handlers}
        />
      );
    }

    it('lets the operator keep their edits or take the disk version when the open file changed on disk', () => {
      const onOverwriteFile = vi.fn();
      const onReloadFile = vi.fn();
      const onDismissDiskChange = vi.fn();
      const handlers = { onOverwriteFile, onReloadFile, onDismissDiskChange };

      const { rerender } = render(renderArea('chat', [conflicted], handlers));
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      rerender(renderArea('docs/guide.md', [conflicted], handlers));
      expect(screen.getByRole('status')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
      expect(onOverwriteFile).toHaveBeenCalledWith('docs/guide.md');
      expect(onReloadFile).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      expect(onReloadFile).toHaveBeenCalledWith('docs/guide.md');

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(onDismissDiskChange).toHaveBeenCalledWith('docs/guide.md');
    });

    it('names the file it is about, and offers nothing while another tab is showing', () => {
      const onOverwriteFile = vi.fn();
      const handlers = { onOverwriteFile };

      const { rerender } = render(renderArea('docs/guide.md', [conflicted, clean], handlers));
      expect(screen.getByRole('status')).toHaveTextContent('guide.md changed on disk.');

      rerender(renderArea('docs/clean.md', [conflicted, clean], handlers));
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Keep mine' })).not.toBeInTheDocument();
      expect(onOverwriteFile).not.toHaveBeenCalled();

      rerender(renderArea('docs/guide.md', [conflicted, clean], handlers));
      fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
      expect(onOverwriteFile).toHaveBeenCalledTimes(1);
      expect(onOverwriteFile).toHaveBeenCalledWith('docs/guide.md');
    });

    it('acts on the file that is showing when two tabs are in conflict', () => {
      const onOverwriteFile = vi.fn();
      const onReloadFile = vi.fn();
      const onDismissDiskChange = vi.fn();
      const handlers = { onOverwriteFile, onReloadFile, onDismissDiskChange };

      render(renderArea('docs/other.md', [conflicted, otherConflicted], handlers));
      expect(screen.getByRole('status')).toHaveTextContent('other.md changed on disk.');

      fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

      expect(onOverwriteFile).toHaveBeenCalledWith('docs/other.md');
      expect(onReloadFile).toHaveBeenCalledWith('docs/other.md');
      expect(onDismissDiskChange).toHaveBeenCalledWith('docs/other.md');
      for (const handler of [onOverwriteFile, onReloadFile, onDismissDiskChange]) {
        expect(handler).not.toHaveBeenCalledWith('docs/guide.md');
      }
    });
  });
});
