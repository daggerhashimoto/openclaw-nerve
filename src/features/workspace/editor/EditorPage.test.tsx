import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelContext, type PanelValue } from '../panel/panelContext';
import { EditorPage, type EditorPageProps } from './EditorPage';
import { openEditor, stubTextLayout, typeInto } from './editorTesting';
import { loadTextEditor } from './loadTextEditor';
import { resetTextDrafts, textDraftOf } from './textDrafts';
import { useTextEdit } from './useTextEdit';

const SOUL = '# Soul\n\nPlain and short.\n\n## How you work\n\n- Check the data.\n';
const tell = vi.fn();
const onBack = vi.fn();
const write = vi.fn();

const panel = (rest: Partial<PanelValue> = {}): PanelValue => ({
  tab: 'config', active: true, wide: false, compact: false, request: null, tell, lost: { since: null, trying: false, tryNow: vi.fn() }, ...rest,
});

/** The file changes on disk. */
const others = new EventTarget();
const onDisk = (text: string) => { others.dispatchEvent(new CustomEvent('write', { detail: text })); };
function Page({ start = SOUL, json, ...rest }: { start?: string; json?: boolean } & Partial<EditorPageProps>) {
  const [now, setNow] = useState(start);
  useEffect(() => {
    const read = (event: Event) => setNow((event as CustomEvent<string>).detail);
    others.addEventListener('write', read);
    return () => others.removeEventListener('write', read);
  }, []);
  const edit = useTextEdit({
    kind: 'config-editor:soul', agentId: 'alpha', now, json,
    write: async (text, _madeFrom, onWritten) => {
      write(text);
      onWritten(text);
      setNow(text);
      return { result: 'saved' };
    },
  });
  return <EditorPage edit={edit} back="SOUL.md" onBack={onBack} label="Text of SOUL.md" {...rest} />;
}
const renderPage = (props: React.ComponentProps<typeof Page> = {}, value = panel()) =>
  render(<PanelContext.Provider value={value}><Page {...props} /></PanelContext.Provider>);

const editor = () => openEditor('Text of SOUL.md');
const save = () => screen.getByRole('button', { name: /^Save/ });
const barred = () => document.querySelectorAll('.te-changed').length;

describe('EditorPage', () => {
  // Parts that load late are here before the first test: a busy machine needs more than a second for them
  beforeAll(async () => {
    stubTextLayout();
    await loadTextEditor();
  });
  beforeEach(() => {
    localStorage.clear();
    resetTextDrafts();
    vi.clearAllMocks();
  });

  it('marks and counts what changed, saves it with the keys, and says so', async () => {
    renderPage();
    const view = await editor();
    expect(view.state.doc.toString()).toBe(SOUL);
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    expect(save()).toHaveAttribute('data-variant', 'outline');

    typeInto(view, 'Plain and warm.', 'Plain and short.');
    expect(screen.getByRole('status')).toHaveTextContent('1 line changed');
    typeInto(view, '- Say what you are unsure about.\n');
    expect(screen.getByRole('status')).toHaveTextContent('2 lines changed');
    expect(barred()).toBe(2);
    expect(save()).toHaveAttribute('data-variant', 'main');

    fireEvent.keyDown(view.contentDOM, { key: 's', ctrlKey: true });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved'));
    expect(write).toHaveBeenCalledWith(view.state.doc.toString());
    expect(barred()).toBe(0);
    expect(save()).toHaveAttribute('data-variant', 'outline');
  });

  it('leaves with Escape only while nothing has changed, and never lets it through to the chat', async () => {
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    renderPage();
    const view = await editor();
    expect(view.dom.closest('[data-owns-escape]')).not.toBeNull();
    typeInto(view, 'More.');
    fireEvent.keyDown(view.contentDOM, { key: 'Escape' });
    expect(onBack).not.toHaveBeenCalled();
    typeInto(view, '', 'More.');
    fireEvent.keyDown(view.contentDOM, { key: 'Escape' });
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(outside).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outside);
  });

  it('gives discarded text back with Undo', async () => {
    renderPage();
    const view = await editor();
    typeInto(view, 'More.');
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(view.state.doc.toString()).toBe(SOUL);
    expect(tell).toHaveBeenCalledWith(expect.objectContaining({ text: 'Your changes are discarded.' }));
    act(() => tell.mock.calls[0][0].undo());
    expect(view.state.doc.toString()).toBe(`${SOUL}More.`);
  });

  it('starts at the place it is opened at', async () => {
    const at = SOUL.indexOf('## How you work');
    renderPage({ startAt: at });
    const view = await editor();
    expect(view.state.selection.main.head).toBe(at);
    await waitFor(() => expect(view.contentDOM).toHaveFocus());
  });

  it('shows the lines that changed underneath, and only then the ways to go on', async () => {
    renderPage({ changed: { at: new Date(2026, 10, 23, 10, 24).getTime() } });
    const view = await editor();
    typeInto(view, '- Say what you are unsure about.\n');
    act(() => onDisk(SOUL.replace('Plain and short.', 'Plain, short and warm.')));

    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent(/^This file changed .*10:24, after you opened it\. It touched other lines than you did:/);
    expect(within(notice).getByText('3')).toBeInTheDocument();
    expect(notice.querySelector('mark')).toHaveTextContent(/warm/);

    // A press on Save leads to the choice and writes nothing
    await userEvent.click(save());
    expect(write).not.toHaveBeenCalled();
    expect(within(notice).getByRole('button', { name: 'Keep both' })).toHaveFocus();

    await userEvent.click(within(notice).getByRole('button', { name: 'Keep both' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(view.state.doc.toString()).toBe(`${SOUL.replace('Plain and short.', 'Plain, short and warm.')}- Say what you are unsure about.\n`);
    expect(screen.getByRole('status')).toHaveTextContent('1 line changed');
    expect(write).not.toHaveBeenCalled();
  });

  it('does not offer to keep both when the same line changed, and names an agent only when it is known', async () => {
    renderPage({ changed: { at: null, by: 'Atlas' } });
    const view = await editor();
    typeInto(view, 'Plain and warm.', 'Plain and short.');
    act(() => onDisk(SOUL.replace('Plain and short.', 'Short.')));
    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent('Atlas changed this file, after you opened it. It touched a line you changed as well:');
    expect(within(notice).queryByRole('button', { name: 'Keep both' })).toBeNull();
    await userEvent.click(within(notice).getByRole('button', { name: "Take Atlas's version" }));
    expect(view.state.doc.toString()).toBe(SOUL.replace('Plain and short.', 'Short.'));
    act(() => tell.mock.calls[0][0].undo());
    expect(view.state.doc.toString()).toContain('Plain and warm.');
  });

  it('puts the cursor on the line that keeps JSON from being saved', async () => {
    renderPage({ start: '{\n  "a": 1\n}\n', json: true });
    const view = await editor();
    typeInto(view, '1,', '1');
    expect(screen.getByText('This is not valid JSON yet. Look at line 3, or just before it.')).toBeInTheDocument();
    expect(save()).toHaveAttribute('data-variant', 'outline');
    await userEvent.click(save());
    expect(write).not.toHaveBeenCalled();
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
  });

  it('keeps typing possible where nothing can be saved, and says why', async () => {
    renderPage({ refusal: 'This gateway takes no changes to SOUL.md.' });
    const view = await editor();
    typeInto(view, 'More.');
    expect(screen.getByRole('alert')).toHaveTextContent('This gateway takes no changes to SOUL.md.');
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(view.contentDOM, { key: 's', metaKey: true });
    expect(write).not.toHaveBeenCalled();
    expect(textDraftOf('config-editor:soul', 'alpha')?.text).toBe(`${SOUL}More.`);
  });

  it('dims Save while there is no connection, and keeps what is typed', async () => {
    renderPage({}, panel({ lost: { since: 1, trying: false, tryNow: vi.fn() } }));
    const view = await editor();
    typeInto(view, 'More.');
    expect(save()).toHaveAttribute('data-changes', '');
    fireEvent.keyDown(view.contentDOM, { key: 's', ctrlKey: true });
    expect(write).not.toHaveBeenCalled();
    expect(textDraftOf('config-editor:soul', 'alpha')?.text).toBe(`${SOUL}More.`);
  });

  it('can only be read when it cannot be changed', async () => {
    renderPage({ readOnly: true });
    const view = await editor();
    expect(view.state.readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
  });

  it('takes a pasted text with Windows line ends as lines', async () => {
    renderPage({ start: '' });
    const view = await editor();
    fireEvent.paste(view.contentDOM, { clipboardData: { getData: () => 'one\r\ntwo\r', types: ['text/plain'], files: [] } });
    expect(view.state.doc.toString()).toBe('one\ntwo\n');
  });
});
