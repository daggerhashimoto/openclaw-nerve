/**
 * What happens to a file between the moment it is added and the moment its message is acknowledged:
 * it shows at once, nothing goes out before every file is ready, and no late answer brings one back.
 */
import { createRef } from 'react';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import { xhrThroughFetch } from '@/test/xhrThroughFetch';
import type { FieldQuestion } from './box/field';
import { clearComposerDrafts, composerDraftFor, reconcileComposerDelivery } from './composerDrafts';
import { InputBar, type InputBarHandle } from './InputBar';
import type { OutgoingUploadPayload, SendResult } from './types';

const MB = 1024 * 1024;
const LIMITS: GatewayAttachmentPolicy = { maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: 25 * MB };

const mocks = vi.hoisted(() => ({
  policy: null as unknown,
  room: 'agent:main:main',
  voiceState: 'idle',
  spoken: null as ((text: string) => void) | null,
}));

vi.mock('@/contexts/GatewayContext', () => ({
  useGatewayAttachmentPolicy: () => mocks.policy,
  useGatewayMethod: () => false,
  useGatewayOptional: () => null,
}));
vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: (spoken: (text: string) => void) => {
    mocks.spoken = spoken;
    return {
      voiceState: mocks.voiceState, isStarting: false, interimTranscript: '', startRecording: vi.fn(), stopAndTranscribe: vi.fn(),
      discardRecording: vi.fn(), wakeWordEnabled: false, toggleWakeWord: vi.fn(), error: null, clearError: vi.fn(),
    };
  },
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [], agentName: 'Agent', currentSession: mocks.room }),
}));
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ liveTranscriptionPreview: false, sttInputMode: 'browser', sttProvider: 'browser' }),
}));

type Answer = (result?: { status?: number; body?: unknown }) => Promise<void>;

let requests: ReturnType<typeof xhrThroughFetch>;
/** The uploads the server has not answered yet, in the order they came. */
let uploads: Array<{ file: File; answer: Answer; drop: () => Promise<void> }>;
let config: Record<string, unknown>;
let configGate: Promise<void> | null;
let previews: number;
const revoke = vi.fn();

const okBody = (file: File, at: number) => ({
  ok: true,
  items: [{
    kind: 'imported_workspace_reference', canonicalPath: `up/${at}-${file.name}`, absolutePath: `/workspace/up/${at}-${file.name}`,
    uri: `file:///workspace/up/${at}-${file.name}`, mimeType: file.type, sizeBytes: file.size, originalName: file.name,
  }],
});

beforeEach(() => {
  clearComposerDrafts();
  sessionStorage.clear();
  requests = xhrThroughFetch();
  uploads = [];
  mocks.policy = null;
  mocks.room = 'agent:main:main';
  mocks.voiceState = 'idle';
  config = { twoModeEnabled: true, inlineEnabled: true, fileReferenceEnabled: true, inlineAttachmentMaxMb: 4 };
  configGate = null;
  previews = 0;
  revoke.mockClear();
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++previews}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke);
  let count = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/api/upload-config')) {
      await configGate;
      return { ok: true, json: async () => config };
    }
    const file = (init?.body as FormData).get('files') as File;
    const at = ++count;
    return new Promise((resolve, reject) => {
      const settle = async (happen: () => void) => { await act(async () => { happen(); await new Promise((done) => setTimeout(done, 0)); }); };
      uploads.push({
        file,
        answer: ({ status = 200, body = okBody(file, at) } = {}) => settle(() => resolve({ ok: status < 300, status, json: async () => body })),
        drop: () => settle(() => reject(new TypeError('Failed to fetch'))),
      });
    });
  }));
});

afterEach(() => {
  // Stops what a test left on its way, before the real network is back
  act(() => clearComposerDrafts());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const png = (name: string, size = 2048) => new File([new Uint8Array(size)], name, { type: 'image/png' });
const pdf = (name: string, size = 2048) => new File([new Uint8Array(size)], name, { type: 'application/pdf' });
const input = () => screen.getByLabelText('Message input') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.input(input(), { target: { value } });
const enter = (more: object = {}) => fireEvent.keyDown(input(), { key: 'Enter', ...more });
const pick = (...files: File[]) => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files } });
const send = () => screen.getByRole('button', { name: 'Send message' });
const tile = (name: string) => screen.getByText(name).closest('li')!;
const tiles = () => [...document.querySelectorAll('.file-tile')];
const states = () => tiles().map((element) => element.getAttribute('data-attachment-state'));
const idle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const uploading = (count = 1) => waitFor(() => expect(uploads).toHaveLength(count));
const said = () => screen.getAllByRole('status').map((element) => element.textContent).join(' ');

function paste(...files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })), getData: () => '' },
  });
  act(() => { document.dispatchEvent(event); });
}

const box = () => document.querySelector('.box-write')!;
function drag(name: 'dragOver' | 'dragLeave' | 'drop', { files = [], types = ['Files'], relatedTarget = null }: { files?: File[]; types?: string[]; relatedTarget?: Element | null } = {}) {
  const event = createEvent[name](box(), { dataTransfer: { files, types, dropEffect: 'copy' }, relatedTarget });
  // jsdom has no DragEvent, so the target it is going to is set by hand
  Object.defineProperty(event, 'relatedTarget', { value: relatedTarget });
  fireEvent(box(), event);
  return event;
}

type Sent = (text: string, images?: unknown, payload?: OutgoingUploadPayload) => Promise<SendResult>;
const sender = (result: SendResult = { ok: true }) => vi.fn<Sent>(async () => result);
const names = (onSend: ReturnType<typeof sender>, call = 0) => onSend.mock.calls[call][2]?.descriptors.map((descriptor) => descriptor.name);

describe('a file just added', () => {
  it.each([
    ['pasted', () => paste(png('shot.png'))],
    ['picked', () => pick(png('shot.png'))],
    ['dropped', () => { drag('drop', { files: [png('shot.png')] }); }],
  ])('shows at once when %s, with its picture, name, size and Cancel', (_, add) => {
    configGate = new Promise(() => {});
    render(<InputBar onSend={sender()} />);
    add();
    // Nothing was awaited: the configuration of the server is not even known yet
    expect(tile('shot.png')).toHaveAttribute('data-attachment-state', 'preparing');
    expect(within(tile('shot.png')).getByAltText('shot.png')).toHaveAttribute('src', 'blob:1');
    expect(tile('shot.png')).toHaveTextContent('Preparing… · 2.0 KB');
    expect(screen.getByRole('button', { name: 'Cancel shot.png' })).toBeEnabled();
    type('words while it is on its way');
    expect(input()).toHaveValue('words while it is on its way');
  });

  it('shows the kind of a file without a picture', () => {
    render(<InputBar onSend={sender()} />);
    pick(pdf('report.pdf'));
    expect(within(tile('report.pdf')).getByText('PDF')).toBeInTheDocument();
  });

  it('keeps the order they were added in, and files with one name apart', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    pick(png('image.png', 100), png('image.png', 200));
    paste(png('last.png', 300));
    await uploading(3);
    await uploads[2].answer();
    await uploads[0].answer();
    expect(states()).toEqual(['ready', 'uploading', 'ready']);
    await uploads[1].answer();

    fireEvent.click(screen.getAllByRole('button', { name: 'Remove image.png' })[0]);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][2]?.descriptors.map(({ name, reference }) => [name, reference?.path])).toEqual([
      ['image.png', '/workspace/up/2-image.png'], ['last.png', '/workspace/up/3-last.png'],
    ]);
  });
});

describe('Send', () => {
  it('sends nothing on an Enter in the same moment as the paste, and nothing later for it', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('look at this');
    // Both happen before React draws the file
    act(() => {
      paste(png('shot.png'));
      enter();
    });
    expect(onSend).not.toHaveBeenCalled();
    await uploading();
    await uploads[0].answer();
    expect(states()).toEqual(['ready']);
    expect(onSend).not.toHaveBeenCalled();
    expect(input()).toHaveValue('look at this');

    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe('look at this');
    expect(names(onSend)).toEqual(['shot.png']);
    await waitFor(() => expect(tiles()).toHaveLength(0));
  });

  it('is held for every way to send until the last file is ready, and says why', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('both of them');
    pick(png('a.png'), png('b.png'));
    await uploading(2);
    expect(send()).toHaveAttribute('aria-disabled', 'true');
    expect(send()).toHaveAccessibleDescription('2 uploading');
    await uploads[0].answer();
    expect(send()).toHaveAccessibleDescription('1 uploading');
    fireEvent.click(send());
    enter();
    enter({ metaKey: true });
    enter({ ctrlKey: true, shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(send()).toHaveAccessibleDescription('Wait for file');
    expect(said()).toContain('Wait for file');

    await uploads[1].answer();
    expect(send()).not.toHaveAttribute('aria-disabled');
    expect(send()).toHaveAccessibleDescription('Enter sends, Shift+Enter makes a new line');
    fireEvent.click(send());
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(tiles()).toHaveLength(0));
    expect(onSend).toHaveBeenCalledOnce();
    expect(names(onSend)).toEqual(['a.png', 'b.png']);
  });

  it('leaves Shift+Enter and an Enter of an input method alone while a file is on its way', async () => {
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    await uploading();
    expect(enter({ shiftKey: true })).toBe(true);
    expect(enter({ isComposing: true })).toBe(true);
    expect(send()).toHaveAccessibleDescription('1 uploading');
  });

  it('sends a file without words once it is ready', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    pick(pdf('report.pdf'));
    await uploading();
    enter();
    expect(onSend).not.toHaveBeenCalled();
    await uploads[0].answer();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe('');
    expect(names(onSend)).toEqual(['report.pdf']);
  });

  it('sends uploaded and inline files in one message, in their order, each by its own way', async () => {
    const onSend = sender();
    const { rerender } = render(<InputBar onSend={onSend} />);
    pick(png('uploaded.png'));
    await uploading();
    mocks.policy = LIMITS;
    rerender(<InputBar onSend={onSend} />);
    const inline = pdf('inline.pdf');
    pick(inline);
    await waitFor(() => expect(states()).toEqual(['uploading', 'ready']));
    enter();
    expect(onSend).not.toHaveBeenCalled();
    await uploads[0].answer();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const payload = onSend.mock.calls[0][2]!;
    expect(payload.descriptors.map(({ name, mode }) => [name, mode])).toEqual([['uploaded.png', 'file_reference'], ['inline.pdf', 'gateway_attachment']]);
    expect(payload.gatewayFiles?.map(({ file }) => file)).toEqual([inline]);
    // An inline file goes with the message only
    expect(uploads).toHaveLength(1);
  });

  it('shows the files as sending until the message has an answer, and gives everything back when it was refused', async () => {
    const { promise, resolve } = Promise.withResolvers<SendResult>();
    const onSend = vi.fn<Sent>(() => promise);
    render(<InputBar onSend={onSend} />);
    type('here');
    pick(png('a.png'));
    await uploading();
    await uploads[0].answer();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(states()).toEqual(['sending']);
    expect(tile('a.png')).toHaveTextContent('Sending…');
    expect(within(tile('a.png')).queryByRole('button')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sending message' })).toHaveAttribute('aria-busy', 'true');
    expect(said()).toContain('Sending 1 file');
    enter();
    expect(onSend).toHaveBeenCalledOnce();

    await act(async () => { resolve({ ok: false, error: 'busy' }); });
    expect(states()).toEqual(['ready']);
    expect(input()).toHaveValue('here');
    expect(screen.getByText(/did not take this message: busy/)).toBeInTheDocument();
    expect(revoke).not.toHaveBeenCalled();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(names(onSend, 1)).toEqual(['a.png']);
  });

  it('lets a voice message out by itself and keeps the file that is on its way for the written one', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('written');
    pick(png('a.png'));
    await uploading();
    await act(async () => { mocks.spoken?.('spoken'); });
    expect(onSend).toHaveBeenCalledExactlyOnceWith('[voice] spoken');
    expect(states()).toEqual(['uploading']);
    expect(input()).toHaveValue('written');
  });

  it('answers a private question while a file is on its way: the file is no part of the answer', async () => {
    const next = vi.fn();
    const question: FieldQuestion = {
      id: 'q', text: 'hidden', secret: true, busy: false, locked: false, ready: true, label: 'Submit answer', write: vi.fn(), next, take: () => true,
    };
    const { rerender } = render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    await uploading();
    rerender(<InputBar onSend={sender()} question={question} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(next).toHaveBeenCalledOnce();
    expect(states()).toEqual(['uploading']);
  });
});

describe('progress', () => {
  it('shows a share only once one was measured, and never says each step aloud', async () => {
    render(<InputBar onSend={sender()} />);
    pick(png('a.png', 4096));
    await uploading();
    expect(tile('a.png')).toHaveTextContent('Uploading… · 4.0 KB');
    act(() => requests[0].progress(10, 0, false));
    expect(screen.queryByRole('progressbar')).toBeNull();

    act(() => requests[0].progress(64, 100));
    expect(tile('a.png')).toHaveTextContent('Uploading · 64% of 4.0 KB');
    expect(screen.getByRole('progressbar', { name: 'Uploading a.png' })).toHaveAttribute('aria-valuenow', '64');
    expect(said()).toContain('Uploading 1 file');
    expect(said()).not.toContain('64');
    expect(screen.queryByRole('alert')).toBeNull();

    await uploads[0].answer();
    expect(tile('a.png')).toHaveTextContent('Ready · 4.0 KB');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(said()).toContain('1 file ready to send');
  });

  it('says of an inline file that it is ready, never that it was uploaded', async () => {
    mocks.policy = LIMITS;
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    expect(tile('a.png')).toHaveTextContent('Preparing…');
    await waitFor(() => expect(tile('a.png')).toHaveTextContent('Ready · 2.0 KB'));
    expect(requests).toHaveLength(0);
  });
});

describe('Cancel', () => {
  it('stops the upload and takes out that file only, and its late answer brings nothing back', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('one of them');
    pick(png('a.png'), png('b.png'));
    await uploading(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel a.png' }));
    expect(requests[0].aborted).toBe(true);
    expect(requests[1].aborted).toBe(false);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:1');
    await uploads[0].answer();
    await uploads[1].answer();
    expect(tiles()).toHaveLength(1);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['b.png']);
  });

  it('wins over an answer that comes in the same moment', async () => {
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    await uploading();
    const cancel = screen.getByRole('button', { name: 'Cancel a.png' });
    const answered = uploads[0].answer();
    fireEvent.click(cancel);
    await answered;
    expect(tiles()).toHaveLength(0);
    expect(send()).not.toHaveAttribute('aria-disabled');
  });

  it('stops an inline file that is still being read', async () => {
    mocks.policy = LIMITS;
    const abort = vi.spyOn(FileReader.prototype, 'abort');
    vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(() => {});
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    await idle();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel a.png' }));
    expect(abort).toHaveBeenCalledOnce();
    expect(tiles()).toHaveLength(0);
  });

  it('gives the focus of the keyboard to the next file, then to the field', async () => {
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'), png('b.png'));
    const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }), { detail: 0 });
    press('Cancel a.png');
    expect(screen.getByRole('button', { name: 'Cancel b.png' })).toHaveFocus();
    press('Cancel b.png');
    expect(input()).toHaveFocus();
  });

  it('does not call up the keyboard of a phone after a touch', () => {
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel a.png' }), { detail: 1 });
    expect(input()).not.toHaveFocus();
  });
});

describe('a file that failed', () => {
  it.each([
    ['the connection is lost', () => uploads[0].drop(), 'Upload failed'],
    ['the server says why', () => uploads[0].answer({ status: 500, body: { ok: false, error: 'disk full' } }), 'Upload failed: disk full'],
    ['the answer is not one of Nerve', () => uploads[0].answer({ body: null }), 'Upload failed'],
  ])('stays when %s, holds the message, and goes along after Retry', async (_, fail, words) => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('with the picture');
    const file = png('a.png');
    pick(file);
    await uploading();
    await fail();
    expect(within(tile('a.png')).getByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('button', { name: 'Remove a.png' })).toBeInTheDocument();
    expect(send()).toHaveAccessibleDescription('Retry or remove');
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(send()).toHaveAccessibleDescription('Not sent. Retry or remove');

    fireEvent.click(screen.getByRole('button', { name: 'Retry a.png' }), { detail: 0 });
    expect(screen.getByRole('button', { name: 'Cancel a.png' })).toHaveFocus();
    await uploading(2);
    expect(uploads[1].file.name).toBe('a.png');
    expect(uploads[1].file.size).toBe(file.size);
    await uploads[1].answer();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['a.png']);
  });

  it('lets the message go without it once it was removed', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('only words');
    pick(png('a.png'));
    await uploading();
    await uploads[0].drop();
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('only words', undefined, undefined));
  });

  it('says so when an inline file cannot be read, and reads it again', async () => {
    mocks.policy = LIMITS;
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function fail(this: FileReader) {
      queueMicrotask(() => this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>));
    });
    render(<InputBar onSend={sender()} />);
    pick(pdf('cloud.pdf'));
    expect(await screen.findByText('This file could not be read')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry cloud.pdf' }));
    await waitFor(() => expect(states()).toEqual(['ready']));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('offers no Retry for a file that can never go', async () => {
    render(<InputBar onSend={sender()} />);
    pick(png('huge.png'));
    await uploading();
    await uploads[0].answer({ status: 413 });
    expect(tile('huge.png')).toHaveTextContent('is too large to upload');
    expect(screen.queryByRole('button', { name: 'Retry huge.png' })).toBeNull();
    expect(send()).toHaveAccessibleDescription('Remove 1 file');
  });

  it('keeps a file in sight when the server turns out to take none', async () => {
    let open = () => {};
    configGate = new Promise((resolve) => { open = resolve; });
    config = { twoModeEnabled: false, inlineEnabled: false, fileReferenceEnabled: false, inlineAttachmentMaxMb: 4 };
    render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    await act(async () => { open(); });
    await waitFor(() => expect(tile('a.png')).toHaveTextContent('Uploads are disabled by configuration.'));
    expect(requests).toHaveLength(0);
  });

  it('keeps a workspace file that was not found, and tells the file browser too', async () => {
    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={sender()} />);
    await idle();
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, json: async () => ({ ok: false, error: 'No such file' }) } as Response);
    let work: Promise<void> | undefined;
    act(() => { work = ref.current?.addWorkspacePath('docs/note.md', 'file', 'main'); });
    expect(tile('note.md')).toHaveAttribute('data-attachment-state', 'preparing');
    await act(async () => { await expect(work).rejects.toThrow('No such file'); });
    expect(tile('note.md')).toHaveTextContent('No such file');
    expect(screen.getByRole('button', { name: 'Retry note.md' })).toBeInTheDocument();
  });
});

describe('another chat', () => {
  it('has files of its own: an upload goes on in the chat it was added to, and holds only that one', async () => {
    const onSend = sender();
    const { rerender } = render(<InputBar onSend={onSend} />);
    type('for the first');
    pick(png('first.png'));
    await uploading();

    mocks.room = 'agent:other:main';
    rerender(<InputBar onSend={onSend} />);
    expect(tiles()).toHaveLength(0);
    type('for the second');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('for the second', undefined, undefined));
    expect(requests[0].aborted).toBe(false);
    await uploads[0].answer();
    expect(tiles()).toHaveLength(0);

    mocks.room = 'agent:main:main';
    rerender(<InputBar onSend={onSend} />);
    expect(states()).toEqual(['ready']);
    expect(input()).toHaveValue('for the first');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(names(onSend, 1)).toEqual(['first.png']);
  });

  it('or another view does not stop an upload', async () => {
    const { unmount } = render(<InputBar onSend={sender()} />);
    pick(png('a.png'));
    await uploading();
    unmount();
    await uploads[0].answer();
    render(<InputBar onSend={sender()} />);
    expect(states()).toEqual(['ready']);
  });

  it('is left with nothing when somebody signs out: the upload stops and its answer changes nothing', async () => {
    render(<InputBar onSend={sender()} />);
    const draft = composerDraftFor(mocks.room);
    pick(png('a.png'));
    await uploading();
    act(() => clearComposerDrafts());
    expect(requests[0].aborted).toBe(true);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:1');
    await uploads[0].answer();
    expect(draft.read().stagedAttachments).toEqual([]);
  });
});

describe('one try at a file', () => {
  it('counts only while it is the latest one', () => {
    const draft = composerDraftFor('tries');
    draft.setAttachments([{ id: 'a', file: png('a.png'), origin: 'upload', mode: 'file_reference', stage: 'preparing' }]);
    const first = draft.startAttempt('a');
    const second = draft.startAttempt('a');
    expect(first.signal.aborted).toBe(true);
    expect(first.finish({ stage: undefined })).toBe(false);
    expect(first.report({ uploaded: 90 })).toBe(false);
    expect(draft.read().stagedAttachments[0]).toMatchObject({ stage: 'preparing' });
    expect(second.finish({ stage: undefined })).toBe(true);
    expect(second.report({ stage: 'uploading' })).toBe(false);
    expect(draft.read().stagedAttachments[0].stage).toBeUndefined();
  });
});

describe('the next message, while one is going out', () => {
  function pending() {
    const answers: Array<(result: SendResult) => Promise<void>> = [];
    const onSend = vi.fn<Sent>(() => new Promise((resolve) => {
      answers.push((result) => act(async () => { resolve(result); }));
    }));
    return { onSend, answers };
  }
  const ready = (count: number) => waitFor(() => expect(states().filter((state) => state === 'ready')).toHaveLength(count));

  beforeEach(() => { mocks.policy = LIMITS; });

  it('has room for its own files, and keeps them when the one before is acknowledged', async () => {
    const { onSend, answers } = pending();
    render(<InputBar onSend={onSend} />);
    type('four of them');
    pick(png('a.png'), png('b.png'), png('c.png'), png('d.png'));
    await ready(4);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['a.png', 'b.png', 'c.png', 'd.png']);

    type('and this one');
    paste(png('next.png'));
    await ready(1);
    expect(states()).toEqual(['sending', 'sending', 'sending', 'sending', 'ready']);
    expect(screen.queryByText(/files are allowed/)).toBeNull();
    enter();
    expect(onSend).toHaveBeenCalledOnce();

    await answers[0]({ ok: true });
    expect(states()).toEqual(['ready']);
    expect(input()).toHaveValue('and this one');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toBe('and this one');
    expect(names(onSend, 1)).toEqual(['next.png']);
  });

  it('is still held for a file that did not fit in it after the one before is acknowledged', async () => {
    const { onSend, answers } = pending();
    render(<InputBar onSend={onSend} />);
    pick(png('first.png'));
    await ready(1);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());

    type('five more');
    pick(png('a.png'), png('b.png'), png('c.png'), png('d.png'), png('e.png'));
    await ready(4);
    await answers[0]({ ok: true });
    expect(screen.getByText('Only 4 files are allowed per message. Not added: e.png.')).toBeInTheDocument();
    enter();
    expect(onSend).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Continue without it' }));
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(names(onSend, 1)).toEqual(['a.png', 'b.png', 'c.png', 'd.png']);
  });

  it('keeps what was said of it when the one before is acknowledged', async () => {
    const { onSend, answers } = pending();
    render(<InputBar onSend={onSend} />);
    type('first');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    act(() => mocks.spoken?.('spoken meanwhile'));
    await answers[0]({ ok: true });
    expect(input()).toHaveValue('spoken meanwhile');
    expect(screen.getByText('Voice draft saved here. Review it before sending.')).toBeInTheDocument();
  });

  it('does not share the room in a request with files that have left', async () => {
    mocks.policy = { maxBytes: 9_000, maxImageBytes: 9_000, maxPayload: 20_000 };
    const { onSend, answers } = pending();
    render(<InputBar onSend={onSend} />);
    pick(pdf('first.pdf', 9_000));
    await ready(1);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    pick(pdf('second.pdf', 9_000));
    await ready(1);
    expect(states()).toEqual(['sending', 'ready']);

    // Back beside it, both are for one request, and the later one is too much
    await answers[0]({ ok: false, error: 'busy' });
    expect(states()).toEqual(['ready', 'error']);
    expect(tile('second.pdf')).toHaveTextContent('too large for one message');
  });

  it('waits for a choice when a message comes back with more files than fit in one', async () => {
    const { onSend, answers } = pending();
    render(<InputBar onSend={onSend} />);
    type('first');
    pick(png('a.png'), png('b.png'), png('c.png'), png('d.png'));
    await ready(4);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    type('second');
    pick(png('e.png'));
    await ready(1);
    await answers[0]({ ok: false, error: 'busy' });

    expect(input()).toHaveValue('first\n\nsecond');
    expect(states()).toEqual(['ready', 'ready', 'ready', 'ready', 'error']);
    expect(tile('e.png')).toHaveTextContent('Only 4 files are allowed per message.');
    enter();
    expect(onSend).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Remove b.png' }));
    expect(states()).toEqual(['ready', 'ready', 'ready', 'ready']);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(names(onSend, 1)).toEqual(['a.png', 'c.png', 'd.png', 'e.png']);
  });

  it('leaves a question its answer, also when the files of a refused message come back', async () => {
    const { onSend, answers } = pending();
    const write = vi.fn();
    const asked = (text: string): FieldQuestion => ({
      id: 'q', text, secret: false, busy: false, locked: false, ready: true, label: 'Submit answer', write, next: vi.fn(), take: () => true,
    });
    const { rerender } = render(<InputBar onSend={onSend} />);
    type('look');
    pick(png('a.png'));
    await ready(1);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());

    rerender(<InputBar onSend={onSend} question={asked('')} />);
    type('my answer');
    expect(write).toHaveBeenLastCalledWith('my answer');
    rerender(<InputBar onSend={onSend} question={asked('my answer')} />);
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeEnabled();

    await answers[0]({ ok: false, error: 'busy' });
    expect(states()).toEqual(['ready']);
    expect(composerDraftFor(mocks.room).read().text).toBe('look');
    expect(write).toHaveBeenCalledExactlyOnceWith('my answer');
  });
});

describe('a file that was not added', () => {
  it('holds the message until somebody says that it may go without it', async () => {
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    type('all five');
    pick(...['a', 'b', 'c', 'd', 'e'].map((name) => png(`${name}.png`)));
    await uploading(4);
    for (const upload of uploads) await upload.answer();
    expect(states()).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(send()).toHaveAttribute('aria-disabled', 'true');
    expect(send()).toHaveAccessibleDescription('1 file not added');
    enter();
    fireEvent.click(send());
    expect(onSend).not.toHaveBeenCalled();
    expect(send()).toHaveAccessibleDescription('Not sent. 1 file not added');
    expect(input()).toHaveValue('all five');

    // Making room is no answer to what happens to the file
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    expect(send()).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Continue without it' }));
    expect(onSend).not.toHaveBeenCalled();
    expect(input()).toHaveFocus();
    expect(send()).not.toHaveAttribute('aria-disabled');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['b.png', 'c.png', 'd.png']);
  });

  it('is no longer missing once it was chosen again and fits', async () => {
    render(<InputBar onSend={sender()} />);
    const [last, other] = [png('last.png'), png('other.png')];
    pick(png('a.png'), png('b.png'), png('c.png'), png('d.png'), last, other);
    await uploading(4);
    expect(screen.getByText('Only 4 files are allowed per message. Not added: last.png, other.png.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue without them' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel a.png' }));
    pick(last);
    expect(screen.getByText('Only 4 files are allowed per message. Not added: other.png.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel b.png' }));
    pick(other);
    expect(screen.queryByText(/Not added/)).toBeNull();
  });

  it('is not mistaken for one with the same name from another folder', async () => {
    const box = createRef<InputBarHandle>();
    render(<InputBar ref={box} onSend={sender()} />);
    await idle();
    pick(png('a.png'), png('b.png'), png('c.png'), png('d.png'));
    await uploading(4);
    await act(async () => { await box.current!.addWorkspacePath('one/notes.md', 'file'); });
    expect(screen.getByText(/Not added: notes\.md/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel a.png' }));
    await act(async () => { void box.current!.addWorkspacePath('two/notes.md', 'file').catch(() => {}); });
    expect(tiles()).toHaveLength(4);
    expect(screen.getByText(/Not added: notes\.md/)).toBeInTheDocument();
  });

  it('stays with its own chat', async () => {
    const onSend = sender();
    const { rerender } = render(<InputBar onSend={onSend} />);
    pick(...['a', 'b', 'c', 'd', 'e'].map((name) => png(`${name}.png`)));
    await uploading(4);
    mocks.room = 'agent:other:main';
    rerender(<InputBar onSend={onSend} />);
    expect(screen.queryByText(/Not added/)).toBeNull();
    type('for the second');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('for the second', undefined, undefined));
    mocks.room = 'agent:main:main';
    rerender(<InputBar onSend={onSend} />);
    expect(screen.getByText(/Not added: e\.png/)).toBeInTheDocument();
  });

  it.each([
    ['workspace files still can', true, 'Attach photos or files', /Browser uploads are disabled by configuration.*Not added: shot\.png\./],
    ['nothing can', false, 'Uploads disabled by configuration', /Uploads are disabled by configuration\. Not added: shot\.png\./],
  ])('because the server takes none from the browser keeps the words from going alone, when %s', async (_, fileReferenceEnabled, label, words) => {
    config = { ...config, inlineEnabled: false, fileReferenceEnabled };
    mocks.policy = LIMITS;
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    await waitFor(() => expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-disabled', 'true'));
    type('what is wrong here?');
    paste(png('shot.png'));
    expect(tiles()).toHaveLength(0);
    expect(screen.getByText(words)).toBeInTheDocument();
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(input()).toHaveValue('what is wrong here?');
    fireEvent.click(screen.getByRole('button', { name: 'Continue without it' }));
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('what is wrong here?', undefined, undefined));
  });
});

describe('a draft that is back after a reload', () => {
  const DRAFTS = 'nerve:chat-drafts';
  const LOST: SendResult = { ok: false, error: 'No answer', unconfirmed: true, sendKey: 'key' };
  const arrived = () => act(() => reconcileComposerDelivery(mocks.room, [
    { role: 'user', idempotencyKey: 'key:user', rawText: 'first', html: 'first', timestamp: new Date() },
  ]));
  const ready = (count: number) => waitFor(() => expect(states().filter((state) => state === 'ready')).toHaveLength(count));
  const goOn = (name = 'Continue without files') => fireEvent.click(screen.getByRole('button', { name }));

  /** Only what this tab stored is there for the page that comes next. */
  function reload(view: ReturnType<typeof render>, onSend = sender()) {
    window.dispatchEvent(new Event('pagehide'));
    const stored = sessionStorage.getItem(DRAFTS);
    view.unmount();
    clearComposerDrafts();
    if (stored) sessionStorage.setItem(DRAFTS, stored);
    return { view: render(<InputBar onSend={onSend} />), onSend, stored };
  }

  function expectHeld(onSend: ReturnType<typeof sender>, why: string) {
    const before = onSend.mock.calls.length;
    const words = input().value;
    expect(send()).toHaveAttribute('aria-disabled', 'true');
    expect(send()).toHaveAccessibleDescription(expect.stringContaining(why));
    enter();
    enter({ ctrlKey: true });
    fireEvent.click(send());
    expect(onSend).toHaveBeenCalledTimes(before);
    expect(send()).toHaveAccessibleDescription(`Not sent. ${why}`);
    expect(input()).toHaveValue(words);
  }

  beforeEach(() => { mocks.policy = LIMITS; });

  it('does not send its words alone until somebody says that they may go without the file', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('what is wrong here?');
    pick(png('private name.png'));
    await ready(1);
    const { onSend, stored } = reload(before);
    expect(stored).not.toMatch(/private name|image\/png|2048/);
    expect(input()).toHaveValue('what is wrong here?');
    expect(said()).toContain('Draft restored. Reattach your file before sending.');
    expect(send()).toHaveAccessibleDescription('1 file missing');
    expectHeld(onSend, '1 file missing');

    goOn();
    expect(onSend).not.toHaveBeenCalled();
    expect(input()).toHaveFocus();
    expect(screen.queryByText(/Reattach/)).toBeNull();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('what is wrong here?', undefined, undefined));

    // The answer was for that draft, and the next message is an ordinary one
    type('thanks');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  });

  it('is held whatever is done to its words, and after another reload', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('look');
    pick(png('a.png'), png('b.png'));
    await ready(2);
    const once = reload(before);
    type('look closer');
    expectHeld(once.onSend, '2 files missing');
    type('');
    type('look again');
    expectHeld(once.onSend, '2 files missing');
    const twice = reload(once.view);
    expect(input()).toHaveValue('look again');
    expectHeld(twice.onSend, '2 files missing');
    goOn();
    const { onSend } = reload(twice.view);
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('look again', undefined, undefined));
  });

  it('goes out once as many files are back as were lost, and not after the first of them', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('all three');
    pick(png('a.png'), png('b.png'), png('c.png'));
    await ready(3);
    const once = reload(before);
    pick(png('a.png'));
    await ready(1);
    expect(said()).toContain('Draft restored. Reattach your 3 files before sending. 1 of 3 attached.');
    expectHeld(once.onSend, '2 files missing');

    // The one that was back is lost again, and is not counted twice
    const { onSend } = reload(once.view);
    expectHeld(onSend, '3 files missing');
    pick(png('a.png'), png('b.png'));
    await ready(2);
    expectHeld(onSend, '1 file missing');
    pick(png('c.png'));
    await ready(3);
    expect(screen.queryByText(/Reattach/)).toBeNull();
    expect(send()).not.toHaveAttribute('aria-disabled');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['a.png', 'b.png', 'c.png']);
  });

  it('takes a file that was added twice for one', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('both');
    pick(png('a.png'), png('b.png'));
    await ready(2);
    const { onSend } = reload(before);
    const again = png('a.png');
    pick(again);
    pick(again);
    await ready(2);
    expect(said()).toContain('1 of 2 attached.');
    expectHeld(onSend, '1 file missing');
  });

  it('goes out with the files that are back when somebody says that these are enough', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('both');
    pick(png('a.png'), png('b.png'));
    await ready(2);
    const { onSend } = reload(before);
    pick(png('b.png'));
    await ready(1);
    expectHeld(onSend, '1 file missing');
    goOn('Continue as it is');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['b.png']);
  });

  it('does not count a file as back before it is ready, or when it failed', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('look');
    pick(png('a.png'));
    await ready(1);
    mocks.policy = null;
    const { onSend } = reload(before);
    pick(png('a.png'));
    await uploading();
    expect(send()).toHaveAccessibleDescription('1 uploading');
    await uploads[0].drop();
    expect(send()).toHaveAccessibleDescription('Retry or remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    expectHeld(onSend, '1 file missing');
  });

  it('is held when a file had been left out of it and nobody had answered for that', async () => {
    config = { ...config, inlineEnabled: false };
    const before = render(<InputBar onSend={sender()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Attach photos or files' })).toHaveAttribute('aria-disabled', 'true'));
    type('look');
    paste(png('shot.png'));
    const { onSend, stored } = reload(before);
    expect(stored).not.toContain('shot');
    expectHeld(onSend, '1 file missing');

    // Turned down once more, both are told, and each has an answer of its own
    await waitFor(() => expect(screen.getByRole('button', { name: 'Attach photos or files' })).toHaveAttribute('aria-disabled', 'true'));
    paste(png('shot.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue without it' }));
    expectHeld(onSend, '1 file missing');
    goOn();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('look', undefined, undefined));
  });

  it('does not take one file for all of them when nobody counted what was lost', async () => {
    sessionStorage.setItem(DRAFTS, JSON.stringify([[mocks.room, { text: 'from the version before', hadFiles: true }]]));
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    expect(said()).toContain('Draft restored. Reattach your files before sending.');
    expectHeld(onSend, 'Files missing');
    pick(png('a.png'));
    await ready(1);
    expectHeld(onSend, 'Files missing');
    goOn('Continue as it is');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(names(onSend)).toEqual(['a.png']);
  });

  it('is not held for the files of a message that turns out to have arrived', async () => {
    const before = render(<InputBar onSend={sender(LOST)} />);
    type('first');
    pick(png('a.png'), png('b.png'));
    await ready(2);
    enter();
    await screen.findByRole('button', { name: 'I checked chat' });
    type('first\n\nsecond');
    const { onSend } = reload(before);
    expect(send()).toHaveAccessibleDescription('2 files missing');
    arrived();
    expect(screen.queryByText(/Reattach/)).toBeNull();
    expect(send()).not.toHaveAttribute('aria-disabled');
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][2]).toBeUndefined();
  });

  it('is still held for files of its own when the message before it turns out to have arrived', async () => {
    const before = render(<InputBar onSend={sender(LOST)} />);
    type('first');
    pick(png('sent.png'));
    await ready(1);
    enter();
    await screen.findByRole('button', { name: 'I checked chat' });
    pick(png('own.png'));
    await ready(2);
    const first = reload(before);
    expect(send()).toHaveAccessibleDescription('2 files missing');

    // It cannot be told which of the two this one is, so it does not stand for the one that is still missing
    pick(png('sent.png'));
    await ready(1);
    arrived();
    type('second');
    expectHeld(first.onSend, 'Files missing');
    const { onSend } = reload(first.view);
    expectHeld(onSend, 'Files missing');
    goOn();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('second', undefined, undefined));
  });

  it('is held for the files also after somebody looked for its message in the chat', async () => {
    const before = render(<InputBar onSend={sender(LOST)} />);
    type('first');
    pick(png('a.png'));
    await ready(1);
    enter();
    await screen.findByRole('button', { name: 'I checked chat' });
    const { view, onSend } = reload(before);
    fireEvent.click(screen.getByRole('button', { name: 'I checked chat' }));
    expectHeld(onSend, '1 file missing');
    const again = reload(view);
    expectHeld(again.onSend, '1 file missing');
    goOn();
    enter();
    await waitFor(() => expect(again.onSend).toHaveBeenCalledExactlyOnceWith('first', undefined, undefined));
  });

  it('does not hold a draft that had no files, or the message of another chat', async () => {
    const before = render(<InputBar onSend={sender()} />);
    type('with a file');
    pick(png('a.png'));
    await ready(1);
    mocks.room = 'agent:other:main';
    before.rerender(<InputBar onSend={sender()} />);
    type('only words');
    const { view, onSend } = reload(before);
    expect(input()).toHaveValue('only words');
    expect(screen.queryByText(/Reattach/)).toBeNull();
    enter();
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('only words', undefined, undefined));
    mocks.room = 'agent:main:main';
    view.rerender(<InputBar onSend={onSend} />);
    expectHeld(onSend, '1 file missing');
  });

  it('is still held when a voice message sent beside it turns out to have arrived', async () => {
    sessionStorage.setItem(DRAFTS, JSON.stringify([[mocks.room, { text: '', hadFiles: false, sent: { text: 'behind a Deny', hadFiles: true, files: 1 } }]]));
    const onSend = sender(LOST);
    render(<InputBar onSend={onSend} />);
    await act(async () => mocks.spoken?.('spoken'));
    expect(onSend).toHaveBeenCalledExactlyOnceWith('[voice] spoken');
    expect(input()).toHaveValue('behind a Deny\n\nspoken');
    arrived();
    expect(input()).toHaveValue('behind a Deny');
    expectHeld(onSend, '1 file missing');
  });

  it.each([
    ['a reload lost its file', 'Continue without files', true],
    ['its file was not added', 'Continue without it', false],
  ])('does not become the answer to a question unasked when %s', async (_, choice, reloaded) => {
    if (!reloaded) config = { ...config, inlineEnabled: false };
    const before = render(<InputBar onSend={sender()} />);
    await idle();
    type('look');
    pick(png('a.png'));
    if (reloaded) await ready(1);
    const { view, onSend } = reloaded ? reload(before) : { view: before, onSend: sender() };
    const write = vi.fn();
    const question: FieldQuestion = {
      id: 'q', text: '', secret: false, busy: false, locked: false, ready: false, label: 'Submit answer', write, next: vi.fn(), take: () => true,
    };
    view.rerender(<InputBar onSend={onSend} question={question} />);
    const use = () => screen.getByRole('button', { name: 'Use for this question' });
    expect(use()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Write an answer instead' })).toBeEnabled();
    goOn(choice);
    fireEvent.click(use());
    expect(write).toHaveBeenCalledExactlyOnceWith('look');
  });
});

describe('the picker', () => {
  it('stays closed and says what to do instead when the server takes no files from the browser', async () => {
    config = { ...config, inlineEnabled: false };
    render(<InputBar onSend={sender()} />);
    const open = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const attach = screen.getByRole('button', { name: 'Attach photos or files' });
    await waitFor(() => expect(attach).toHaveAttribute('aria-disabled', 'true'));
    expect(attach).toHaveAccessibleDescription(/Browser uploads are disabled/);
    fireEvent.click(attach);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByText(/Attach a workspace file with "Add to chat"/)).toBeInTheDocument();
    // Nothing was chosen, so nothing is missing
    type('words');
    expect(send()).not.toHaveAttribute('aria-disabled');
  });

  it('opens otherwise', async () => {
    render(<InputBar onSend={sender()} />);
    await idle();
    const open = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const attach = screen.getByRole('button', { name: 'Attach photos or files' });
    expect(attach).not.toHaveAttribute('aria-disabled');
    fireEvent.click(attach);
    expect(open).toHaveBeenCalledOnce();
  });
});

describe('a file that is too large by itself', () => {
  it.each([
    ['for one attachment', { maxBytes: 19_999, maxImageBytes: 19_999, maxPayload: null }, '"big.pdf" is 20,000 bytes, over the Gateway\'s limit of 19,999 bytes for one attachment.'],
    ['for any request', { maxBytes: 20_000, maxImageBytes: 20_000, maxPayload: 20_000 }, 'too large for one message'],
  ])('%s is refused without being read', async (_, policy, words) => {
    mocks.policy = policy;
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer');
    const onSend = sender();
    render(<InputBar onSend={onSend} />);
    pick(pdf('big.pdf', 20_000));
    await idle();
    expect(read).not.toHaveBeenCalled();
    expect(states()).toEqual(['error']);
    expect(tile('big.pdf')).toHaveTextContent(words);
    expect(screen.queryByRole('button', { name: 'Retry big.pdf' })).toBeNull();
    enter();
    expect(onSend).not.toHaveBeenCalled();

    pick(pdf('small.pdf', 100));
    await waitFor(() => expect(states()).toEqual(['error', 'ready']));
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('the drop area', () => {
  it('shows while files are held over the box, also over a part of it', () => {
    render(<InputBar onSend={sender()} />);
    drag('dragOver');
    expect(screen.getByText('Drop files here', { selector: '.box-drop' })).toBeInTheDocument();
    drag('dragLeave', { relatedTarget: input() });
    expect(document.querySelector('.box-drop')).not.toBeNull();
    drag('dragLeave', { relatedTarget: document.body });
    expect(document.querySelector('.box-drop')).toBeNull();
  });

  it('leaves words that are dragged into the field to the browser', () => {
    render(<InputBar onSend={sender()} />);
    expect(drag('dragOver', { types: ['text/plain'] }).defaultPrevented).toBe(false);
    expect(document.querySelector('.box-drop')).toBeNull();
    expect(drag('drop', { types: ['text/plain'] }).defaultPrevented).toBe(false);
  });

  it('takes nothing while voice records, and the browser does not open the file either', () => {
    mocks.voiceState = 'recording';
    render(<InputBar onSend={sender()} />);
    drag('dragOver');
    expect(document.querySelector('.box-drop')).toBeNull();
    expect(drag('drop', { files: [png('a.png')] }).defaultPrevented).toBe(true);
    expect(tiles()).toHaveLength(0);
  });
});
