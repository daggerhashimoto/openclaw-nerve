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

  it('lets the operator keep their edits or take the disk version when the open file changed on disk', () => {
    const changed: OpenFile = { ...file, content: '# Mine', dirty: true, changedOnDisk: true };
    const onOverwriteFile = vi.fn();
    const onReloadFile = vi.fn();
    const onDismissDiskChange = vi.fn();
    const onDismissToast = vi.fn();
    const renderArea = (activeTab: string) => (
      <TabbedContentArea
        activeTab={activeTab}
        openFiles={[changed]}
        workspaceAgentId="agent-1"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onContentChange={vi.fn()}
        onSaveFile={vi.fn()}
        onRetryFile={vi.fn()}
        onReloadFile={onReloadFile}
        onOverwriteFile={onOverwriteFile}
        onDismissDiskChange={onDismissDiskChange}
        onDismissToast={onDismissToast}
        chatPanel={<div>chat</div>}
      />
    );

    const { rerender } = render(renderArea('chat'));
    expect(screen.queryByText('File changed externally.')).not.toBeInTheDocument();

    rerender(renderArea('docs/guide.md'));
    expect(screen.getByText('File changed externally.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(onOverwriteFile).toHaveBeenCalledWith('docs/guide.md');
    expect(onReloadFile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReloadFile).toHaveBeenCalledWith('docs/guide.md');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismissDiskChange).toHaveBeenCalledWith('docs/guide.md');
    expect(onDismissToast).toHaveBeenCalled();
  });
});
