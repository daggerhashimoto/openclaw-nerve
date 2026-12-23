import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import type { Extension } from '@codemirror/state';
import { keepLineEnds } from '@/lib/text/lineDiff';
import * as languages from './utils/languageMap';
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

describe('FileEditor while highlighting is loading', () => {
  const file = { ...failedFile, name: 'notes.md', path: 'notes.md', content: 'start', savedContent: 'start', error: undefined };
  afterEach(() => { vi.restoreAllMocks(); });

  function delayHighlighting() {
    let finish!: (value: Extension) => void;
    const pending = new Promise<Extension>((resolve) => { finish = resolve; });
    vi.spyOn(languages, 'getLanguageExtension').mockResolvedValue(null).mockReturnValueOnce(pending);
    return () => finish(EditorView.editorAttributes.of({ 'data-highlighting': 'ready' }));
  }

  it('allows typing immediately and keeps selection, undo and lock state when highlighting arrives', async () => {
    const finish = delayHighlighting();
    const props = { file, onContentChange: vi.fn(), onSave: vi.fn(), onRetry: vi.fn() };
    const { rerender } = render(<FileEditor {...props} />);
    const field = screen.getByRole('textbox');
    const view = EditorView.findFromDOM(field)!;
    act(() => { view.dispatch({ changes: { from: 5, insert: ' here' }, selection: { anchor: 10 } }); });
    expect(props.onContentChange).toHaveBeenCalledWith(file.path, 'start here');
    rerender(<FileEditor {...props} file={{ ...file, content: 'start here', locked: true }} />);
    await act(async () => { finish(); });
    expect(view.dom).toHaveAttribute('data-highlighting', 'ready');
    expect(screen.getByRole('textbox')).toBe(field);
    expect(view.state.selection.main.head).toBe(10);
    expect(view.state.readOnly).toBe(true);
    rerender(<FileEditor {...props} file={{ ...file, content: 'start here' }} />);
    act(() => { undo(view); });
    expect(view.state.doc.toString()).toBe('start');
  });

  it('ignores a late language bundle after switching files', async () => {
    const finish = delayHighlighting();
    const props = { file, onContentChange: vi.fn(), onSave: vi.fn(), onRetry: vi.fn() };
    const { rerender } = render(<FileEditor {...props} />);
    const next = { ...file, path: 'other.txt', name: 'other.txt', content: 'next', savedContent: 'next' };
    rerender(<FileEditor {...props} file={next} />);
    await act(async () => { finish(); });
    const view = EditorView.findFromDOM(screen.getByRole('textbox'))!;
    expect(view.dom).not.toHaveAttribute('data-highlighting');
    expect(view.state.doc.toString()).toBe('next');
    expect(props.onContentChange).not.toHaveBeenCalled();
  });
});

describe('FileEditor with a text from elsewhere', () => {
  const file = { ...failedFile, name: 'notes.md', path: 'notes.md', content: 'one\ntwo\n', savedContent: 'one\ntwo\n', error: undefined };
  const props = { onContentChange: vi.fn(), onSave: vi.fn(), onRetry: vi.fn() };
  const text = () => EditorView.findFromDOM(screen.getByRole('textbox'))!.state.doc.toString();

  it('takes over both changes put together, and does not go back to a text it was ahead of', () => {
    const { rerender } = render(<FileEditor {...props} file={file} />);
    act(() => { EditorView.findFromDOM(screen.getByRole('textbox'))!.dispatch({ changes: { from: 8, insert: 'three\n' } }); });
    // The state of the tab can be a keystroke behind
    rerender(<FileEditor {...props} file={{ ...file, content: 'one\ntwo\nthre', dirty: true }} />);
    expect(text()).toBe('one\ntwo\nthree\n');
    rerender(<FileEditor {...props} file={{ ...file, content: 'ONE\ntwo\nthree\n', savedContent: 'ONE\ntwo\n', dirty: true, contentSet: 1 }} />);
    expect(text()).toBe('ONE\ntwo\nthree\n');
  });

  it.each([
    ['a Windows file', 'one\r\ntwo\r\n', 'one\ntwo\n'],
    ['one with a line that a program drew again', 'step 1\rstep 2\ndone\n', 'step 1\rstep 2\ndone\n'],
    ['one with both in one place', 'one\r\r\ntwo\r\n', 'one\r\ntwo\n'],
    ['one with every kind', 'one\r\ntwo\nthree\rfour', 'one\ntwo\nthree\rfour'],
  ])('does not take %s for a changed one', (_, content, inEditor) => {
    props.onContentChange.mockClear();
    const { rerender } = render(<FileEditor {...props} file={{ ...file, content, savedContent: content }} />);
    expect(text()).toBe(inEditor);
    // Nor after it was read again
    const newer = `${content}more`;
    rerender(<FileEditor {...props} file={{ ...file, content: newer, savedContent: newer }} />);
    expect(text()).toBe(`${inEditor}more`);
    expect(props.onContentChange.mock.calls.every(([, heard]) => keepLineEnds(newer, heard as string) === newer)).toBe(true);
  });
});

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
