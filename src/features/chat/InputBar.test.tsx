import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { InputBar, type InputBarHandle, resetInputBarComposerSnapshotForTests } from './InputBar';
import type { FieldQuestion } from './box/field';
import type { useInputHistory } from '@/hooks/useInputHistory';
import type { OutgoingUploadPayload, SendResult } from './types';
import { setVoiceCallActive } from '@/features/voice-call/voiceCallActive';
import { composerDraftFor } from './composerDrafts';
import { compressImage } from './image-compress';
import { xhrThroughFetch } from '@/test/xhrThroughFetch';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import { createBackNavigator, type BackNavigationWindow } from '@/pwa/backNavigation';

vi.mock('./image-compress', () => ({
  compressImage: vi.fn(async (file: File) => ({
    base64: `mock-${file.name}`,
    mimeType: file.type || 'application/octet-stream',
    preview: `data:${file.type};base64,mock-${file.name}`,
    width: 1024,
    height: 768,
    bytes: `mock-${file.name}`.length,
    iterations: 1,
    attempts: [],
    targetBytes: 29_491,
    maxBytes: 32_768,
    minDimension: 512,
  })),
}));

type MockVoiceState = 'idle' | 'listening' | 'recording' | 'transcribing';

const { voiceMock, settingsMock, resetVoiceAndSettingsMocks } = vi.hoisted(() => {
  const voiceMock = {
    room: 'agent:main:main',
    voiceState: 'idle' as MockVoiceState,
    isStarting: false,
    interimTranscript: '',
    error: null as string | null,
    onTranscription: null as ((text: string) => void) | null,
    startRecording: vi.fn(),
    stopAndTranscribe: vi.fn(),
    discardRecording: vi.fn(),
  };
  const settingsMock = { liveTranscriptionPreview: false };
  const resetVoiceAndSettingsMocks = () => {
    voiceMock.room = 'agent:main:main';
    voiceMock.voiceState = 'idle';
    voiceMock.isStarting = false;
    voiceMock.interimTranscript = '';
    voiceMock.error = null;
    voiceMock.onTranscription = null;
    voiceMock.startRecording.mockClear();
    voiceMock.stopAndTranscribe.mockClear();
    voiceMock.discardRecording.mockClear();
    settingsMock.liveTranscriptionPreview = false;
  };
  return { voiceMock, settingsMock, resetVoiceAndSettingsMocks };
});

vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: (onTranscription: (text: string) => void) => {
    voiceMock.onTranscription = onTranscription;
    return {
      voiceState: voiceMock.voiceState,
      isStarting: voiceMock.isStarting,
      interimTranscript: voiceMock.interimTranscript,
      startRecording: voiceMock.startRecording,
      stopAndTranscribe: voiceMock.stopAndTranscribe,
      discardRecording: voiceMock.discardRecording,
      wakeWordEnabled: false,
      toggleWakeWord: vi.fn(),
      error: voiceMock.error,
      clearError: vi.fn(),
    };
  },
}));

const { tabCompletionResetMock } = vi.hoisted(() => ({ tabCompletionResetMock: vi.fn() }));

vi.mock('@/hooks/useTabCompletion', () => ({
  useTabCompletion: () => ({
    handleKeyDown: vi.fn(() => false),
    reset: tabCompletionResetMock,
  }),
}));

const { mockUseInputHistory } = vi.hoisted(() => ({
  mockUseInputHistory: vi.fn<typeof useInputHistory>(() => ({
    addToHistory: vi.fn(),
    isNavigating: vi.fn(() => false),
    reset: vi.fn(() => ''),
    navigateUp: vi.fn(() => null),
    navigateDown: vi.fn(() => null),
  })),
}));

vi.mock('@/hooks/useInputHistory', () => ({
  useInputHistory: mockUseInputHistory,
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: [],
    agentName: 'Agent',
    currentSession: voiceMock.room,
  }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({
    liveTranscriptionPreview: settingsMock.liveTranscriptionPreview,
    sttInputMode: 'browser',
    sttProvider: 'browser',
  }),
}));

/** A synchronous history behind the real guard, so "back at the chat root" is observable. */
function createTestBackNavigator() {
  const entries: unknown[] = [null];
  let index = 0;
  let exited = false;
  const listeners = new Set<() => void>();
  const win: BackNavigationWindow = {
    history: {
      get state() {
        return entries[index] ?? null;
      },
      pushState(data: unknown) {
        entries.splice(index + 1);
        entries.push(data);
        index += 1;
      },
      replaceState(data: unknown) {
        entries[index] = data;
      },
      back() {
        if (index === 0) {
          exited = true;
          return;
        }
        index -= 1;
        for (const listener of listeners) listener();
      },
    },
    addEventListener(type, listener) {
      if (type === 'popstate') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'popstate') listeners.delete(listener);
    },
  };
  const navigator = createBackNavigator(win);
  navigator.attach();
  return {
    navigator,
    pressBack: () => act(() => { win.history.back(); }),
    exited: () => exited,
  };
}

/** The open question as the message box hands it to the field; its text lives with the question. */
function asked(id: string, more: Partial<FieldQuestion> = {}): FieldQuestion {
  return { id, text: '', secret: false, busy: false, locked: false, ready: false, label: 'Submit answer', write: vi.fn(), next: vi.fn(), take: vi.fn(() => true), ...more };
}

/** The name is there at once. The file goes along once its tile says that it is ready. */
const isReady = (...names: string[]) => waitFor(() => {
  for (const name of names) expect(screen.getByText(name).closest('li')).toHaveAttribute('data-attachment-state', 'ready');
});

describe('InputBar', () => {
  const originalFetch = global.fetch;
  const originalRequestAnimationFrame = global.requestAnimationFrame;
  const originalCancelAnimationFrame = global.cancelAnimationFrame;
  const originalCreateObjectUrl = global.URL.createObjectURL;
  const originalRevokeObjectUrl = global.URL.revokeObjectURL;
  const originalMatchMedia = window.matchMedia;

  function setCoarsePointer(matches: boolean) {
    window.matchMedia = vi.fn((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    } as unknown as MediaQueryList)) as unknown as typeof window.matchMedia;
  }

  let uploadConfigResponse: {
    twoModeEnabled: boolean;
    inlineEnabled: boolean;
    fileReferenceEnabled: boolean;
    inlineAttachmentMaxMb: number;
  };
  let uploadReferenceGate: Promise<void> | null = null;

  beforeEach(() => {
    resetInputBarComposerSnapshotForTests();
    resetVoiceAndSettingsMocks();
    xhrThroughFetch();
    uploadReferenceGate = null;

    uploadConfigResponse = {
      twoModeEnabled: true,
      inlineEnabled: true,
      fileReferenceEnabled: true,
      inlineAttachmentMaxMb: 1,
    };

    vi.mocked(compressImage).mockImplementation(async (file: File) => ({
      base64: `mock-${file.name}`,
      mimeType: file.type || 'application/octet-stream',
      preview: `data:${file.type};base64,mock-${file.name}`,
      width: 1024,
      height: 768,
      bytes: `mock-${file.name}`.length,
      iterations: 1,
      attempts: [],
      targetBytes: 29_491,
      maxBytes: 32_768,
      minDimension: 512,
    }));

    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/upload-config')) {
        return {
          ok: true,
          json: async () => uploadConfigResponse,
        } as Response;
      }
      if (url.includes('/api/upload-reference/resolve')) {
        const headers = init?.headers;
        const contentType = headers instanceof Headers
          ? (headers.get('Content-Type') || headers.get('content-type') || '')
          : Array.isArray(headers)
            ? (headers.find(([key]) => key.toLowerCase() === 'content-type')?.[1] || '')
            : (headers as Record<string, string> | undefined)?.['Content-Type']
              ?? (headers as Record<string, string> | undefined)?.['content-type']
              ?? '';

        if (contentType.includes('application/json')) {
          const payload = typeof init?.body === 'string'
            ? JSON.parse(init.body) as { path?: string }
            : {};
          const targetPath = payload.path || '';
          return {
            ok: true,
            json: async () => ({
              ok: true,
              items: [{
                kind: 'direct_workspace_reference',
                canonicalPath: targetPath,
                absolutePath: `/workspace/${targetPath}`,
                uri: `file:///workspace/${targetPath}`,
                mimeType: targetPath.endsWith('.png') ? 'image/png' : 'text/plain',
                sizeBytes: targetPath.endsWith('.png') ? 2048 : 1234,
                originalName: targetPath.split('/').pop() || targetPath,
              }],
            }),
          } as Response;
        }

        const formData = init?.body as FormData | undefined;
        const files = formData ? formData.getAll('files').filter((value): value is File => value instanceof File) : [];
        // A test can hold the browser upload open to exercise the staging/send race.
        if (uploadReferenceGate) await uploadReferenceGate;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            items: files.map((file, index) => ({
              kind: 'imported_workspace_reference',
              canonicalPath: `.temp/nerve-uploads/2026/03/21/${index + 1}-${file.name}`,
              absolutePath: `/workspace/.temp/nerve-uploads/2026/03/21/${index + 1}-${file.name}`,
              uri: `file:///workspace/.temp/nerve-uploads/2026/03/21/${index + 1}-${file.name}`,
              mimeType: file.type || 'application/octet-stream',
              sizeBytes: file.size,
              originalName: file.name,
            })),
          }),
        } as Response;
      }
      if (url.includes('/api/files/tree')) {
        const parsed = new URL(url, 'http://localhost');
        const dirPath = parsed.searchParams.get('path') || '';
        const entries = dirPath === 'docs'
          ? [{ name: 'nested.txt', path: 'docs/nested.txt', type: 'file', size: 1234, binary: false }]
          : [
            { name: 'docs', path: 'docs', type: 'directory', children: null },
            { name: 'attach-me.png', path: 'attach-me.png', type: 'file', size: 2048, binary: false },
          ];
        return {
          ok: true,
          json: async () => ({
            ok: true,
            root: dirPath || '.',
            entries,
            workspaceInfo: {
              isCustomWorkspace: false,
              rootPath: '/workspace',
            },
          }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({ language: 'en' }),
      } as Response;
    }) as typeof fetch;

    global.URL.createObjectURL = vi.fn(() => 'blob:preview');
    global.URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    global.requestAnimationFrame = originalRequestAnimationFrame;
    global.cancelAnimationFrame = originalCancelAnimationFrame;
    global.URL.createObjectURL = originalCreateObjectUrl;
    global.URL.revokeObjectURL = originalRevokeObjectUrl;
    if (originalMatchMedia) {
      window.matchMedia = originalMatchMedia;
    } else {
      delete (window as unknown as { matchMedia?: typeof window.matchMedia }).matchMedia;
    }
    resetVoiceAndSettingsMocks();
    vi.restoreAllMocks();
  });

  it('re-runs textarea resize after injected text when layout settles', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    global.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    global.cancelAnimationFrame = vi.fn((id: number) => {
      if (id > 0 && id <= rafQueue.length) {
        rafQueue[id - 1] = () => {};
      }
    }) as typeof cancelAnimationFrame;

    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={vi.fn()} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    let scrollHeightValue = 42;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeightValue,
    });

    ref.current?.injectText('Plan context:\n- Title: Mobile composer polish', 'append');

    expect(textarea.style.height).toBe('42px');

    scrollHeightValue = 96;

    const firstFrame = rafQueue.shift();
    expect(firstFrame).toBeDefined();
    firstFrame?.(16);

    const secondFrame = rafQueue.shift();
    expect(secondFrame).toBeDefined();
    secondFrame?.(32);

    await waitFor(() => {
      expect(textarea.style.height).toBe('96px');
    });
  });

  it('measures the field when its words change, not on every render', () => {
    const history = {
      addToHistory: vi.fn(), isNavigating: vi.fn(() => false), reset: vi.fn(() => ''),
      navigateUp: vi.fn(() => null), navigateDown: vi.fn(() => null),
    };
    mockUseInputHistory.mockReturnValue(history);
    onTestFinished(() => { mockUseInputHistory.mockReset(); });
    const onSend = vi.fn();
    const { rerender } = render(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    const measure = vi.fn(() => 40);
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: measure });

    // An agent that works renders the box again and again while nobody types
    for (let i = 0; i < 5; i += 1) rerender(<InputBar onSend={onSend} />);
    expect(measure).not.toHaveBeenCalled();

    fireEvent.input(input, { target: { value: 'more words' } });
    expect(measure).toHaveBeenCalled();
  });

  it('opens the command palette from the bar, and says its key while the field is empty', () => {
    const onOpenCommandPalette = vi.fn();
    const { rerender } = render(<InputBar onSend={vi.fn()} onOpenCommandPalette={onOpenCommandPalette} />);
    const commands = screen.getByRole('button', { name: 'Commands' });
    expect(screen.getByText('⌘K')).toBeInTheDocument();
    fireEvent.click(commands);
    expect(onOpenCommandPalette).toHaveBeenCalledOnce();
    fireEvent.input(screen.getByLabelText('Message input'), { target: { value: 'a draft' } });
    expect(screen.queryByText('⌘K')).not.toBeInTheDocument();
    expect(screen.getByText('⇧ Enter')).toBeInTheDocument();
    // On a phone it stands in the menu with the other things, and Send is its arrow
    rerender(<InputBar onSend={vi.fn()} onOpenCommandPalette={onOpenCommandPalette} column="slim" />);
    expect(screen.getByRole('button', { name: 'Send message' })).toHaveTextContent('');
    expect(screen.queryByRole('button', { name: 'Commands' })).not.toBeInTheDocument();
  });

  it.each(['Tab', 'Enter'])('keeps the multiline draft after a slash command completed with %s', async (key) => {
    const onSend = vi.fn();
    render(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    const question = 'How should we test this?\nKeep both lines.';
    fireEvent.input(input, { target: { value: `/bt ${question}`, selectionStart: 3, selectionEnd: 3 } });

    fireEvent.keyDown(input, { key });
    expect(input.value).toBe(`/btw ${question}`);
    expect(input.selectionStart).toBe('/btw '.length);
    expect(input.selectionEnd).toBe(input.selectionStart);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe(`/btw ${question}`);
  });

  it.each([
    ['/mo', '/model '],
    ['/moodel\n  example', '/model\n  example'],
  ])('replaces the whole command token but not its arguments when picking /model in %j', async (draft, expected) => {
    render(<InputBar onSend={vi.fn()} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: draft, selectionStart: 3, selectionEnd: 3 } });

    fireEvent.click(await screen.findByRole('option', { name: '/model' }));
    expect(input).toHaveFocus();
    expect(input.value).toBe(expected);
    expect(input.selectionStart).toBe('/model '.length);
  });

  it('closes the slash menu when a refused message comes back before the slash draft', async () => {
    const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'Not connected' });
    render(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: 'Please keep this' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.input(input, { target: { value: '/mo' } });
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    await waitFor(() => expect(input.value).toBe('Please keep this\n\n/mo'));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('keeps the selected slash command visible while navigating with arrow keys', async () => {
    render(<InputBar onSend={vi.fn()} />);

    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: '/' } });

    const menu = await screen.findByRole('listbox', { name: 'Slash commands' });
    const options = screen.getAllByRole('option');

    Object.defineProperty(menu, 'clientHeight', { configurable: true, value: 64 });
    Object.defineProperty(menu, 'scrollTop', { configurable: true, writable: true, value: 0 });
    menu.getBoundingClientRect = vi.fn(() => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 64,
      right: 240,
      width: 240,
      height: 64,
      toJSON: () => {},
    } as DOMRect));

    options.forEach((option, index) => {
      option.getBoundingClientRect = vi.fn(() => {
        const top = index * 32 - menu.scrollTop;
        return {
          x: 0,
          y: top,
          top,
          left: 0,
          bottom: top + 32,
          right: 240,
          width: 240,
          height: 32,
          toJSON: () => {},
        } as DOMRect;
      });
    });

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(options[1]).toHaveAttribute('aria-selected', 'true'));
    expect(menu.scrollTop).toBe(0);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(options[2]).toHaveAttribute('aria-selected', 'true'));
    expect(menu.scrollTop).toBe(32);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    await waitFor(() => expect(options[1]).toHaveAttribute('aria-selected', 'true'));
    expect(menu.scrollTop).toBe(32);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    await waitFor(() => expect(options[0]).toHaveAttribute('aria-selected', 'true'));
    expect(menu.scrollTop).toBe(0);
  });

  it('dismisses the slash menu on Back at the chat root without sending or exiting', async () => {
    const { navigator, pressBack, exited } = createTestBackNavigator();
    const onSend = vi.fn();
    render(
      <BackNavigationContext.Provider value={navigator}>
        <InputBar onSend={onSend} />
      </BackNavigationContext.Provider>,
    );

    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: '/' } });

    const menu = await screen.findByRole('listbox', { name: 'Slash commands' });
    expect(menu).toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(1);

    pressBack();

    expect(screen.queryByRole('listbox', { name: 'Slash commands' })).not.toBeInTheDocument();
    expect(input.value).toBe('/');
    expect(onSend).not.toHaveBeenCalled();
    // The first Back closed the menu; it did not leave the app.
    expect(exited()).toBe(false);
    await waitFor(() => expect(navigator.handlerCount()).toBe(0));

    pressBack();
    expect(exited()).toBe(true);
  });

  it('does not take back for a slash menu hidden under another view', async () => {
    const { navigator } = createTestBackNavigator();
    render(
      <BackNavigationContext.Provider value={navigator}>
        <InputBar onSend={vi.fn()} backEnabled={false} />
      </BackNavigationContext.Provider>,
    );

    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: '/' } });

    expect(await screen.findByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);
  });

  it('uses one attach button and one picker for photos and files on touch layouts', async () => {
    setCoarsePointer(true);
    render(<InputBar onSend={vi.fn()} />);

    // One hidden input on every layout: no camera-only, capture picker.
    const fileInputs = document.querySelectorAll('input[type="file"]');
    expect(fileInputs).toHaveLength(1);
    const fileInput = fileInputs[0] as HTMLInputElement;
    expect(fileInput.multiple).toBe(true);
    expect(fileInput.hasAttribute('capture')).toBe(false);

    const clickSpy = vi.spyOn(fileInput, 'click');
    fireEvent.click(await screen.findByLabelText('Attach photos or files'));

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Take a photo')).not.toBeInTheDocument();
    expect(screen.queryByRole('menu', { name: 'Attachment actions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Browse by path/i })).not.toBeInTheDocument();
  });

  it('stages a photo picked through the single attach picker on touch layouts', async () => {
    setCoarsePointer(true);
    render(<InputBar onSend={vi.fn()} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, 'click');
    fireEvent.click(await screen.findByLabelText('Attach photos or files'));
    expect(clickSpy).toHaveBeenCalledTimes(1);

    const photo = new File([new Uint8Array(2048)], 'camera-photo.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [photo] } });

    await isReady('camera-photo.jpg');
    expect(screen.getByText('2.0 KB')).toBeInTheDocument();
  });

  it('does not send a draft while a photo is staging, then sends it with the photo', async () => {
    setCoarsePointer(true);
    let releaseUpload!: () => void;
    uploadReferenceGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const onSend = vi.fn<(text: string, attachments?: unknown, uploadPayload?: OutgoingUploadPayload) => Promise<SendResult>>(async () => ({ ok: true }));
    render(<InputBar onSend={onSend} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'send with photo' } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const photo = new File([new Uint8Array(2048)], 'staged-photo.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [photo] } });

    // The photo shows at once and its upload is held open: Enter and Send must both be no-ops.
    expect(screen.getByText('staged-photo.jpg')).toBeInTheDocument();
    const pendingSend = screen.getByRole('button', { name: 'Send message' });
    expect(pendingSend).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.click(pendingSend);
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => {
      releaseUpload();
      await Promise.resolve();
    });

    await isReady('staged-photo.jpg');
    // The early press is not kept for later
    expect(onSend).not.toHaveBeenCalled();
    const send = screen.getByRole('button', { name: 'Send message' });
    expect(send).toBeEnabled();

    fireEvent.click(send);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    const [text, attachments, uploadPayload] = onSend.mock.calls[0];
    expect(text).toBe('send with photo');
    expect(attachments).toBeUndefined();
    expect(uploadPayload?.descriptors?.[0]?.name).toBe('staged-photo.jpg');
  });

  it('sends a message with files once when Enter is pressed again while it is still going out', async () => {
    let finishSend!: (result: SendResult) => void;
    const onSend = vi.fn((text: string): Promise<SendResult> | SendResult => (text === 'read this'
      ? new Promise<SendResult>((resolve) => { finishSend = resolve; })
      : { ok: true }));
    render(<InputBar onSend={onSend} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'read this' } });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pdf = new File([new Uint8Array(4096)], 'report.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput, { target: { files: [pdf] } });
    await isReady('report.pdf');

    // Two Enters in the same frame: the second runs before React re-renders.
    act(() => {
      fireEvent.keyDown(textarea, { key: 'Enter' });
      fireEvent.keyDown(textarea, { key: 'Enter' });
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    // The send is still going out: the file chip is still in the composer and the
    // textarea is empty. Enter again (the phone's return key) and the Send button
    // must not send the file a second time.
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(textarea.value).toBe('');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Sending message' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishSend({ ok: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByText('report.pdf')).not.toBeInTheDocument());

    // Once the send answers, the composer sends again.
    fireEvent.input(textarea, { target: { value: 'next' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    const [firstText, , firstPayload] = onSend.mock.calls[0] as unknown as [
      string,
      unknown,
      { descriptors?: Array<{ name: string }> } | undefined,
    ];
    expect(firstText).toBe('read this');
    expect(firstPayload?.descriptors?.map((descriptor) => descriptor.name)).toEqual(['report.pdf']);
    const [secondText, , secondPayload] = onSend.mock.calls[1] as unknown as [string, unknown, unknown];
    expect(secondText).toBe('next');
    expect(secondPayload).toBeUndefined();
  });

  it('keeps the one attach button when only workspace references are enabled', async () => {
    setCoarsePointer(true);
    uploadConfigResponse.inlineEnabled = false;
    uploadConfigResponse.fileReferenceEnabled = true;

    render(<InputBar onSend={vi.fn()} />);

    // Wait for the reference-only config to land (the default config allows inline).
    const fileInputs = document.querySelectorAll('input[type="file"]');
    expect(fileInputs).toHaveLength(1);
    const fileInput = fileInputs[0] as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    // No second, camera-only picker appears on touch layouts.
    expect(screen.queryByLabelText('Take a photo')).not.toBeInTheDocument();
    // The one attach button still stages what the server allows.
    expect(screen.getByLabelText('Attach photos or files')).toBeEnabled();
  });

  it('keeps the draft and says nothing was sent when the browser is offline', async () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    try {
      const onSend = vi.fn();
      render(<InputBar onSend={onSend} />);

      const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(textarea, { target: { value: 'this must not vanish' } });
      fireEvent.click(screen.getByLabelText('Send message'));

      expect(onSend).not.toHaveBeenCalled();
      expect(textarea.value).toBe('this must not vanish');
      expect(screen.getByRole('alert')).toHaveTextContent('You are offline. This message was not sent.');
    } finally {
      delete (window.navigator as unknown as { onLine?: boolean }).onLine;
    }
  });

  it('appends an editable multiline quote without losing indentation, blank lines or an existing draft', () => {
    const onSend = vi.fn();
    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={onSend} />);
    const input = screen.getByLabelText('Message input');
    fireEvent.input(input, { target: { value: '  original  \n' } });
    act(() => ref.current?.compose?.({ kind: 'quote', text: '**first**\r\n\r\n  second' }, voiceMock.room));
    expect(input).toHaveValue('  original  \n\n> **first**\n> \n>   second\n\n');
    expect(input).toHaveFocus();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps a reply in the original room, recovering context separately from edits after a refusal', async () => {
    const ref = createRef<InputBarHandle>();
    const { promise, resolve: finish } = Promise.withResolvers<SendResult>();
    const onSend = vi.fn(() => promise);
    const view = () => <InputBar ref={ref} onSend={onSend} />;
    const { rerender } = render(view());
    const input = screen.getByLabelText('Message input');
    fireEvent.input(input, { target: { value: 'Which one?' } });
    const room = voiceMock.room;
    act(() => ref.current?.compose?.({ kind: 'reply', reply: { sender: 'Bo', excerpt: 'Two options' } }, room));
    expect(input).toHaveValue('Which one?');
    expect(screen.getByText('Replying to Bo')).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('> Replying to Bo: Two options\n\nWhich one?', undefined, undefined);
    fireEvent.input(input, { target: { value: 'more text' } });
    voiceMock.room = 'other';
    rerender(view());
    act(() => ref.current?.compose?.({ kind: 'quote', text: 'old room' }, room));
    await act(async () => finish({ ok: false, error: 'Refused' }));
    expect(input).toHaveValue('');
    expect(screen.queryByText('Replying to Bo')).toBeNull();
    voiceMock.room = room;
    rerender(view());
    expect(input).toHaveValue('Which one?\n\nmore text');
    expect(screen.getByText('Replying to Bo')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Cancel reply'));
    expect(screen.queryByText('Replying to Bo')).toBeNull();
    expect(input).toHaveValue('Which one?\n\nmore text');
  });

  it('leaves a staged reply out of private answers and slash commands', async () => {
    const onSend = vi.fn();
    const ref = createRef<InputBarHandle>();
    const view = (question?: FieldQuestion) => <InputBar ref={ref} onSend={onSend} question={question} />;
    const { rerender } = render(view());
    act(() => ref.current?.compose?.({ kind: 'reply', reply: { sender: 'Ada', excerpt: 'Check this' } }));
    const privateQuestion = asked('private', { secret: true, text: 'private', ready: true });
    rerender(view(privateQuestion));
    expect(screen.queryByText('Replying to Ada')).toBeNull();
    expect(ref.current?.compose).toBeUndefined();
    fireEvent.keyDown(screen.getByLabelText('Private answer'), { key: 'Enter' });
    expect(privateQuestion.next).toHaveBeenCalledWith(undefined);
    expect(onSend).not.toHaveBeenCalled();
    rerender(view(asked('locked', { locked: true })));
    expect(ref.current?.compose).toBeUndefined();
    voiceMock.voiceState = 'recording';
    rerender(view());
    expect(ref.current?.compose).toBeUndefined();
    voiceMock.voiceState = 'idle';
    rerender(view());
    const input = screen.getByLabelText('Message input');
    fireEvent.input(input, { target: { value: '/status' } });
    await act(async () => { fireEvent.click(screen.getByLabelText('Send message')); });
    expect(onSend).toHaveBeenLastCalledWith('/status', undefined, undefined);
    expect(screen.getByText('Replying to Ada')).toBeVisible();
    fireEvent.input(input, { target: { value: 'All good' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(onSend).toHaveBeenLastCalledWith('> Replying to Ada: Check this\n\nAll good', undefined, undefined);
    expect(screen.queryByLabelText('Cancel reply')).toBeNull();
  });

  it('sends a spoken message with the reply it was meant for, and brings both back when it is refused', async () => {
    const onSend = vi.fn<(text: string) => Promise<SendResult>>().mockResolvedValue({ ok: true });
    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={onSend} />);
    const input = screen.getByLabelText('Message input');
    const reply = () => act(() => ref.current?.compose?.({ kind: 'reply', reply: { sender: 'Ada', excerpt: 'Check this' } }));

    reply();
    fireEvent.input(input, { target: { value: 'a draft beside it' } });
    await act(async () => { voiceMock.onTranscription!('looks good'); });
    expect(onSend).toHaveBeenLastCalledWith('[voice] > Replying to Ada: Check this\n\nlooks good');
    expect(screen.queryByText('Replying to Ada')).toBeNull();
    expect(input).toHaveValue('a draft beside it');
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(onSend).toHaveBeenLastCalledWith('a draft beside it', undefined, undefined);

    reply();
    onSend.mockResolvedValueOnce({ ok: false, error: 'Refused' });
    await act(async () => { voiceMock.onTranscription!('once more'); });
    expect(input).toHaveValue('once more');
    expect(screen.getByText('Replying to Ada')).toBeVisible();
  });

  it('recovers dictation only in the original room, without answering another room’s question', () => {
    const onSend = vi.fn();
    const question = asked('q2');
    const { rerender } = render(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input');
    fireEvent.input(input, { target: { value: 'original text' } });
    const finish = voiceMock.onTranscription!;
    voiceMock.room = 'agent:other:main';
    rerender(<InputBar onSend={onSend} question={question} />);
    fireEvent.input(input, { target: { value: 'other text' } });
    act(() => { finish('original speech'); });
    expect(input).toHaveValue('other text');
    expect(question.write).toHaveBeenLastCalledWith('other text');
    expect(question.take).not.toHaveBeenCalled();
    voiceMock.room = 'agent:main:main';
    rerender(<InputBar onSend={onSend} />);
    expect(input).toHaveValue('original text\n\noriginal speech');
    expect(screen.getByText(/Voice draft saved here/)).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(['Escape', 'ArrowDown'])('keeps recovered speech after leaving history with %s', async (key) => {
    let navigating = false;
    mockUseInputHistory.mockReturnValue({
      addToHistory: vi.fn(),
      isNavigating: () => navigating,
      reset: () => { navigating = false; return ''; },
      navigateUp: () => { navigating = true; return 'recalled'; },
      navigateDown: () => '',
    } as ReturnType<typeof useInputHistory>);
    const onSend = vi.fn(async () => ({ ok: false as const, error: 'Not connected' }));
    render(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('recalled');
    await act(async () => { voiceMock.onTranscription!('saved speech'); });
    fireEvent.keyDown(input, { key });
    expect(input).toHaveValue('recalled\n\nsaved speech');
  });

  it('keeps speech for the original prompt separate from the next typed answer', () => {
    const question = asked('a');
    const other = asked('b', { text: 'for B', ready: true });
    const show = (q: FieldQuestion) => <InputBar onSend={vi.fn()} question={q} />;
    const { rerender } = render(show(question));
    const finish = voiceMock.onTranscription!;
    rerender(show(asked('b')));
    act(() => { finish('first'); });
    // Nothing was written for B, but words for A are no answer to it: they wait in a line of their own once more come
    expect(screen.getByLabelText('Message input')).toHaveValue('first');
    expect(screen.getByText(/The question changed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Write an answer instead' }));
    rerender(show(other));
    expect(screen.getByLabelText('Message input')).toHaveValue('for B');
    fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Enter' });
    expect(other.next).toHaveBeenCalledWith('for B');
    expect(question.take).not.toHaveBeenCalled();
  });

  it('offers a recording to its own prompt only, when other words were in the way', () => {
    const question = asked('a');
    const { rerender } = render(<InputBar onSend={vi.fn()} question={question} />);
    const finish = voiceMock.onTranscription!;
    rerender(<InputBar onSend={vi.fn()} />);
    const input = screen.getByLabelText('Message input');
    fireEvent.input(input, { target: { value: 'a message' } });
    act(() => { finish('first'); finish('second'); });
    expect(input).toHaveValue('a message');
    expect(screen.getByText('Recording for another question')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit recovered answer' })).toBeNull();
    fireEvent.input(input, { target: { value: '' } });
    rerender(<InputBar onSend={vi.fn()} question={question} />);
    expect(screen.getByLabelText('Recovered voice answer')).toHaveValue('first second');
    fireEvent.click(screen.getByRole('button', { name: 'Submit recovered answer' }));
    expect(question.take).toHaveBeenCalledWith('first second');
    expect(screen.queryByLabelText('Recovered voice answer')).toBeNull();
  });

  it('keeps a late private transcript out of the regular composer, and masked', () => {
    const onSend = vi.fn();
    const question = asked('private', { secret: true });
    const { rerender } = render(<InputBar onSend={onSend} question={question} />);
    const finish = voiceMock.onTranscription!;
    rerender(<InputBar onSend={onSend} />);
    act(() => finish('private-example'));
    expect(screen.getByLabelText('Message input')).toHaveValue('');
    expect(screen.getByLabelText('Recovered private answer')).toHaveAttribute('type', 'password');
    expect(document.body.innerHTML).not.toContain('private-example');
    expect(screen.queryByRole('button', { name: 'Submit private answer' })).toBeNull();
    rerender(<InputBar onSend={onSend} question={question} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit private answer' }));
    expect(question.take).toHaveBeenCalledWith('private-example');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('restores two private recordings only with their own prompts', () => {
    const q = (id: string) => <InputBar onSend={vi.fn()} question={asked(id, { secret: true })} />;
    const { rerender } = render(q('a'));
    const first = voiceMock.onTranscription!;
    rerender(q('b'));
    const second = voiceMock.onTranscription!;
    act(() => first('one'));
    rerender(q('a'));
    act(() => second('two'));
    expect(screen.getByLabelText('Recovered private answer')).toHaveValue('one');
    rerender(q('b'));
    expect(screen.getByLabelText('Recovered private answer')).toHaveValue('two');
    expect(screen.getByLabelText('Private answer')).toHaveValue('');
  });

  it('sends nothing to the chat for a question that is busy, and none of its words after it is over', () => {
    const onSend = vi.fn();
    const busy = asked('q1', { text: 'my second answer', busy: true, ready: true });
    const { rerender } = render(<InputBar onSend={onSend} question={busy} />);
    const input = screen.getByLabelText('Message input');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(busy.next).not.toHaveBeenCalled();
    act(() => { composerDraftFor(voiceMock.room).update({ text: 'my second answer', answering: 'q1' }); });
    rerender(<InputBar onSend={onSend} />);
    expect(input).toHaveValue('my second answer');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use as a new message' }));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('my second answer', undefined, undefined);
  });

  it('stages workspace file add-to-chat requests as server_path file references for the active workspace agent', async () => {
    const onSend = vi.fn();
    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={onSend} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    await (ref.current as InputBarHandle & {
      addWorkspacePath: (path: string, kind: 'file' | 'directory', agentId?: string) => Promise<void>;
    } | null)?.addWorkspacePath('attach-me.png', 'file', 'agent-research');

    await waitFor(() => {
      expect(screen.getAllByText('attach-me.png')).toHaveLength(1);
      expect(screen.getByText('Local file')).toBeInTheDocument();
      expect(screen.queryByText('Path Ref')).not.toBeInTheDocument();
    });
    const preview = screen.getByRole('img', { name: 'attach-me.png' });
    expect(preview).toHaveAttribute('src', '/api/files/raw?path=attach-me.png&agentId=agent-research');
    fireEvent.error(preview);
    expect(screen.getByText('Preview unavailable')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    const [, attachments, uploadPayload] = onSend.mock.calls[0] as [
      string,
      Array<{ mimeType: string; content: string; name: string }>?,
      {
        descriptors: Array<{
          origin: string;
          mode: string;
          reference?: { kind: string; path: string; uri: string };
        }>;
      }?,
    ];

    expect(attachments).toBeUndefined();
    expect(uploadPayload?.descriptors[0]).toMatchObject({
      origin: 'server_path',
      mode: 'file_reference',
      name: 'attach-me.png',
      mimeType: 'image/png',
      reference: {
        kind: 'local_path',
        path: '/workspace/attach-me.png',
        uri: 'file:///workspace/attach-me.png',
      },
    });

    const resolveCall = vi.mocked(global.fetch).mock.calls.find(([input]) => String(input).includes('/api/upload-reference/resolve'));
    expect(resolveCall).toBeDefined();
    expect(JSON.parse(String((resolveCall?.[1] as RequestInit | undefined)?.body ?? '{}'))).toMatchObject({
      path: 'attach-me.png',
      agentId: 'agent-research',
    });

    const fetchUrls = vi.mocked(global.fetch).mock.calls.map(([input]) => String(input));
    expect(fetchUrls.some((url) => url.includes('/api/upload-reference/resolve'))).toBe(true);
    expect(fetchUrls.some((url) => url.includes('/api/files/resolve'))).toBe(false);
  });

  it('adds workspace directories to chat as path context', async () => {
    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={vi.fn()} />);

    await ref.current?.addWorkspacePath('src/features/chat', 'directory');

    expect(screen.getByDisplayValue(/Workspace context:/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue(/Path: src\/features\/chat/i)).toBeInTheDocument();
  });

  it('stages browser uploads as uploads without exposing a file-reference chooser', async () => {
    render(<InputBar onSend={vi.fn()} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const smallImage = new File([new Uint8Array(100_000)], 'small.png', { type: 'image/png' });
    const pdf = new File([new Uint8Array(400_000)], 'notes.pdf', { type: 'application/pdf' });

    fireEvent.change(fileInput, {
      target: { files: [smallImage, pdf] },
    });

    await isReady('small.png', 'notes.pdf');

    expect(screen.queryByLabelText('Upload mode for small.png')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Upload mode for notes.pdf')).not.toBeInTheDocument();
    expect(screen.queryByText('File Reference')).not.toBeInTheDocument();
  });

  it('rejects oversized non-image browser uploads and says to choose a smaller file', async () => {
    const onSend = vi.fn();
    render(<InputBar onSend={onSend} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const archive = new File([new Uint8Array(2 * 1024 * 1024)], 'too-big.zip', { type: 'application/zip' });

    fireEvent.change(fileInput, {
      target: { files: [archive] },
    });

    await waitFor(() => {
      expect(screen.getByText(/too large to send as a browser upload/i)).toBeInTheDocument();
      expect(screen.getByText(/choose a smaller file, or attach it with "Add to chat" in the file browser\./i)).toBeInTheDocument();
    });
    // It stays until it is taken out, so that no message leaves without it unnoticed
    expect(screen.getByText('too-big.zip').closest('li')).toHaveAttribute('data-attachment-state', 'error');
    fireEvent.click(screen.getByLabelText('Send message'));
    expect(onSend).not.toHaveBeenCalled();
    expect(vi.mocked(global.fetch).mock.calls.filter(([input]) => String(input).includes('/api/upload-reference/resolve'))).toHaveLength(0);
  });

  it('posts each picked photo in its own request so the group is not bound by one request body limit', async () => {
    render(<InputBar onSend={vi.fn()} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const photos = ['one.jpg', 'two.jpg', 'three.jpg'].map(
      (name) => new File([new Uint8Array(100_000)], name, { type: 'image/jpeg' }),
    );
    fireEvent.change(fileInput, { target: { files: photos } });

    await waitFor(() => {
      expect(screen.getByText('one.jpg')).toBeInTheDocument();
      expect(screen.getByText('two.jpg')).toBeInTheDocument();
      expect(screen.getByText('three.jpg')).toBeInTheDocument();
    });

    const uploadCalls = vi.mocked(global.fetch).mock.calls.filter(
      ([input, init]) => String(input).includes('/api/upload-reference/resolve') && init?.body instanceof FormData,
    );
    expect(uploadCalls).toHaveLength(3);
    for (const [, init] of uploadCalls) {
      expect((init!.body as FormData).getAll('files')).toHaveLength(1);
    }
  });

  it('keeps the photos that uploaded and names the one the server refused as too large', async () => {
    const defaultFetch = global.fetch;
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const files = init?.body instanceof FormData ? init.body.getAll('files') : [];
      if (String(input).includes('/api/upload-reference/resolve') && files.some((file) => file instanceof File && file.name === 'huge.jpg')) {
        // The body limit answers with plain text, which is not JSON
        return {
          ok: false,
          status: 413,
          json: async () => { throw new SyntaxError('Unexpected token R'); },
        } as unknown as Response;
      }
      return defaultFetch(input, init);
    }) as typeof fetch;

    render(<InputBar onSend={vi.fn()} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const photos = [
      new File([new Uint8Array(100_000)], 'first.jpg', { type: 'image/jpeg' }),
      new File([new Uint8Array(100_000)], 'huge.jpg', { type: 'image/jpeg' }),
      new File([new Uint8Array(100_000)], 'last.jpg', { type: 'image/jpeg' }),
    ];
    fireEvent.change(fileInput, { target: { files: photos } });

    await isReady('first.jpg', 'last.jpg');
    expect(screen.getByText('huge.jpg').closest('li')).toHaveAttribute('data-attachment-state', 'error');
    expect(screen.getByText('"huge.jpg" is too large to upload (about 13 MB per file).')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to import browser uploads/)).not.toBeInTheDocument();
  });

  it('stages browser uploads into file-reference descriptors before send', async () => {
    const onSend = vi.fn();
    render(<InputBar onSend={onSend} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'hello' } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const smallImage = new File([new Uint8Array(80_000)], 'shot.png', { type: 'image/png' });
    fireEvent.change(fileInput, {
      target: { files: [smallImage] },
    });

    await isReady('shot.png');

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    expect(compressImage).not.toHaveBeenCalled();

    const [text, attachments, uploadPayload] = onSend.mock.calls[0] as [
      string,
      Array<{ mimeType: string; content: string; name: string }>?,
      {
        descriptors: Array<{
          origin: string;
          mode: string;
          reference?: { kind: string; path: string; uri: string };
          preparation?: {
            outcome: string;
          };
        }>;
      }?,
    ];
    expect(text).toBe('hello');
    expect(attachments).toBeUndefined();
    expect(uploadPayload?.descriptors).toHaveLength(1);
    expect(uploadPayload?.descriptors[0]).toMatchObject({
      origin: 'upload',
      mode: 'file_reference',
      reference: {
        kind: 'local_path',
        path: '/workspace/.temp/nerve-uploads/2026/03/21/1-shot.png',
        uri: 'file:///workspace/.temp/nerve-uploads/2026/03/21/1-shot.png',
      },
      preparation: {
        outcome: 'file_reference_ready',
      },
    });

    const fetchUrls = vi.mocked(global.fetch).mock.calls.map(([input]) => String(input));
    expect(fetchUrls.some((url) => url.includes('/api/upload-reference/resolve'))).toBe(true);
    expect(fetchUrls.some((url) => url.includes('/api/upload-stage'))).toBe(false);
  });

  it('keeps large browser-uploaded images on the staged file-reference path', async () => {
    const onSend = vi.fn();

    render(<InputBar onSend={onSend} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'handle safely' } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const image = new File([new Uint8Array(2 * 1024 * 1024)], 'oversized-inline.png', { type: 'image/png' });

    fireEvent.change(fileInput, {
      target: { files: [image] },
    });

    await isReady('oversized-inline.png');

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(onSend.mock.calls[0][1]).toBeUndefined();
    expect(onSend.mock.calls[0][2].descriptors[0]).toMatchObject({
      origin: 'upload',
      mode: 'file_reference',
      reference: {
        path: '/workspace/.temp/nerve-uploads/2026/03/21/1-oversized-inline.png',
      },
    });
  });

  it('does not re-inline staged browser uploads during send preparation', async () => {
    const onSend = vi.fn();
    vi.mocked(compressImage).mockImplementation(async (file: File) => ({
      base64: 'x'.repeat(200_000),
      mimeType: file.type || 'application/octet-stream',
      preview: `data:${file.type};base64,oversized-${file.name}`,
      width: 512,
      height: 512,
      bytes: 150_000,
      iterations: 8,
      attempts: [],
      targetBytes: 29_491,
      maxBytes: 32_768,
      minDimension: 512,
    }));

    render(<InputBar onSend={onSend} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'ship staged upload' } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const image = new File([new Uint8Array(80_000)], 'oversized-inline.png', { type: 'image/png' });

    fireEvent.change(fileInput, {
      target: { files: [image] },
    });

    await isReady('oversized-inline.png');

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(compressImage).not.toHaveBeenCalled();
    expect(onSend.mock.calls[0][2].descriptors[0].mode).toBe('file_reference');
  });

  it('keeps browser uploads on the staged file-reference transport path', async () => {
    const onSend = vi.fn();
    render(<InputBar onSend={onSend} />);

    const textarea = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'ship this file' } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const doc = new File([new Uint8Array(40_000)], 'notes.txt', { type: 'text/plain' });

    fireEvent.change(fileInput, {
      target: { files: [doc] },
    });

    await waitFor(() => {
      expect(screen.getByText('notes.txt')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    const [text, attachments, uploadPayload] = onSend.mock.calls[0] as [
      string,
      Array<{ mimeType: string; content: string; name: string }>?,
      {
        descriptors: Array<{
          origin: string;
          mode: string;
          inline?: { base64: string };
          reference?: { kind: string; path: string; uri: string };
        }>;
      }?,
    ];

    expect(text).toBe('ship this file');
    expect(attachments).toBeUndefined();
    expect(uploadPayload?.descriptors).toHaveLength(1);
    expect(uploadPayload?.descriptors[0]).toMatchObject({
      origin: 'upload',
      mode: 'file_reference',
      reference: {
        kind: 'local_path',
        path: '/workspace/.temp/nerve-uploads/2026/03/21/1-notes.txt',
        uri: 'file:///workspace/.temp/nerve-uploads/2026/03/21/1-notes.txt',
      },
    });
  });

  it('hides manual forwarding controls and forwards workspace path attachments by default', async () => {
    const onSend = vi.fn();
    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={onSend} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    await ref.current?.addWorkspacePath('attach-me.png', 'file');

    await waitFor(() => {
      expect(screen.getAllByText('attach-me.png').length).toBeGreaterThan(0);
    });

    expect(screen.queryByLabelText(/Allow forwarding .* to subagents/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][2].descriptors[0].policy.forwardToSubagents).toBe(true);
    expect(onSend.mock.calls[0][2].manifest.allowSubagentForwarding).toBe(true);
  });

  it('forwards inline uploads by default without a forwarding toggle', async () => {
    const onSend = vi.fn();
    render(<InputBar onSend={onSend} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const smallImage = new File([new Uint8Array(120_000)], 'inline-forwardable.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [smallImage] } });

    await waitFor(() => {
      expect(screen.getByText('inline-forwardable.png')).toBeInTheDocument();
    });

    expect(screen.queryByLabelText(/Allow forwarding .* to subagents/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Send message'));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][2].descriptors[0].origin).toBe('upload');
    expect(onSend.mock.calls[0][2].descriptors[0].mode).toBe('file_reference');
    expect(onSend.mock.calls[0][2].descriptors[0].policy.forwardToSubagents).toBe(true);
    expect(onSend.mock.calls[0][2].manifest.allowSubagentForwarding).toBe(true);
  });

  it('disables the attachment menu when both upload modes are disabled', async () => {
    uploadConfigResponse.inlineEnabled = false;
    uploadConfigResponse.fileReferenceEnabled = false;

    render(<InputBar onSend={vi.fn()} />);

    const attachButton = await screen.findByLabelText('Uploads disabled by configuration');
    expect(attachButton).toBeDisabled();
  });

  it('rejects browser uploads when inline uploads are disabled and points at the file browser\'s Add to chat', async () => {
    uploadConfigResponse.inlineEnabled = false;
    uploadConfigResponse.fileReferenceEnabled = true;

    render(<InputBar onSend={vi.fn()} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const image = new File([new Uint8Array(100_000)], 'vision-off.png', { type: 'image/png' });

    fireEvent.change(fileInput, { target: { files: [image] } });

    await waitFor(() => {
      expect(screen.getByText(/browser uploads are disabled by configuration/i)).toBeInTheDocument();
      expect(screen.getByText(/attach a workspace file with "Add to chat" in the file browser/i)).toBeInTheDocument();
      expect(screen.queryByText(/browse by path/i)).not.toBeInTheDocument();
    });
    expect(screen.queryByText('vision-off.png')).not.toBeInTheDocument();
  });

  it('allows large images onto the upload path when only inline mode is enabled', async () => {
    uploadConfigResponse.inlineEnabled = true;
    uploadConfigResponse.fileReferenceEnabled = false;
    uploadConfigResponse.inlineAttachmentMaxMb = 1;

    render(<InputBar onSend={vi.fn()} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const largeImage = new File([new Uint8Array(2 * 1024 * 1024)], 'too-large-inline.png', { type: 'image/png' });

    fireEvent.change(fileInput, { target: { files: [largeImage] } });

    await isReady('too-large-inline.png');
    expect(screen.queryByText(/too large to send as a browser upload/i)).not.toBeInTheDocument();
  });

  it('restores in-progress text and staged uploads after remount', async () => {
    const onSend = vi.fn();
    const firstRender = render(<InputBar onSend={onSend} />);

    const textarea = firstRender.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'keep this draft alive' } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => {
      expect(fileInput.accept).toBe('*/*');
    });

    const image = new File([new Uint8Array(50_000)], 'persist-me.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [image] } });

    await isReady('persist-me.png');
    expect(firstRender.getByDisplayValue('keep this draft alive')).toBeInTheDocument();

    firstRender.unmount();

    render(<InputBar onSend={onSend} />);

    expect(screen.getByDisplayValue('keep this draft alive')).toBeInTheDocument();
    expect(screen.getByText('persist-me.png').closest('li')).toHaveAttribute('data-attachment-state', 'ready');
  });

  describe('voice input keeps the typed draft', () => {
    type VoicePatch = Partial<Pick<typeof voiceMock, 'voiceState' | 'interimTranscript' | 'error'>>;

    function renderComposer(onSend = vi.fn()) {
      // A fresh element on every rerender, so InputBar re-runs and reads the new mock state.
      const composer = () => <InputBar onSend={onSend} />;
      const view = render(composer());
      const textarea = view.getByLabelText('Message input') as HTMLTextAreaElement;
      const setVoice = (patch: VoicePatch) => {
        Object.assign(voiceMock, patch);
        view.rerender(composer());
      };
      return { ...view, onSend, textarea, setVoice };
    }

    function typeDraft(textarea: HTMLTextAreaElement, value: string) {
      fireEvent.input(textarea, { target: { value } });
    }

    async function flushPendingSends() {
      await act(async () => {
        await Promise.resolve();
      });
    }

    afterEach(() => {
      mockUseInputHistory.mockReset();
    });

    it('keeps the draft in the textarea and shows the live preview in its own element while recording', () => {
      settingsMock.liveTranscriptionPreview = true;
      const { textarea, setVoice } = renderComposer();
      typeDraft(textarea, 'my typed draft');

      setVoice({ voiceState: 'recording', interimTranscript: '' });
      expect(textarea.value).toBe('my typed draft');
      expect(document.querySelector('[aria-live="polite"]')).toBeNull();

      setVoice({ interimTranscript: 'hello from the mic' });
      expect(textarea.value).toBe('my typed draft');
      expect(textarea.style.fontStyle).toBe('');
      expect(textarea.style.opacity).toBe('');

      const preview = screen.getByText('hello from the mic');
      expect(preview).not.toBe(textarea);
      expect(preview).toHaveAttribute('aria-live', 'polite');
      expect(textarea.parentElement).toBe(preview.parentElement);

      setVoice({ voiceState: 'transcribing' });
      expect(screen.queryByText('hello from the mic')).not.toBeInTheDocument();
      expect(textarea.value).toBe('my typed draft');
    });

    it('renders no preview element when live preview is off', () => {
      const { textarea, setVoice } = renderComposer();
      typeDraft(textarea, 'my typed draft');

      setVoice({ voiceState: 'recording', interimTranscript: 'hello from the mic' });

      expect(screen.queryByText('hello from the mic')).not.toBeInTheDocument();
      expect(document.querySelector('[aria-live="polite"]')).toBeNull();
      expect(textarea.value).toBe('my typed draft');
    });

    it.each([
      ['on', true],
      ['off', false],
    ])('sends a transcription as its own [voice] message and keeps the draft and attachments (preview %s)', async (_label, preview) => {
      settingsMock.liveTranscriptionPreview = preview;
      const addToHistory = vi.fn();
      mockUseInputHistory.mockReturnValue({
        addToHistory,
        isNavigating: vi.fn(() => false),
        reset: vi.fn(),
        navigateUp: vi.fn(() => null),
        navigateDown: vi.fn(() => null),
      } as ReturnType<typeof useInputHistory>);

      const onSend = vi.fn();
      const { textarea, setVoice, unmount } = renderComposer(onSend);
      typeDraft(textarea, 'half-written thought');

      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      await waitFor(() => {
        expect(fileInput.accept).toBe('*/*');
      });
      fireEvent.change(fileInput, {
        target: { files: [new File([new Uint8Array(10_000)], 'keep-me.png', { type: 'image/png' })] },
      });
      await screen.findByText('keep-me.png');

      setVoice({ voiceState: 'recording', interimTranscript: 'turn on the lights' });
      setVoice({ voiceState: 'transcribing', interimTranscript: '' });
      // The hook delivers the transcription while it is still transcribing.
      act(() => {
        voiceMock.onTranscription?.('turn on the lights');
      });
      setVoice({ voiceState: 'idle' });
      await flushPendingSends();

      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend.mock.calls[0]).toEqual(['[voice] turn on the lights']);
      expect(addToHistory).not.toHaveBeenCalled();
      expect(textarea.value).toBe('half-written thought');
      expect(textarea.readOnly).toBe(false);
      expect(screen.getByText('keep-me.png')).toBeInTheDocument();

      // The persisted composer snapshot still holds the draft and the attachment.
      unmount();
      render(<InputBar onSend={onSend} />);
      expect(screen.getByLabelText('Message input')).toHaveValue('half-written thought');
      expect(screen.getByText('keep-me.png')).toBeInTheDocument();

      // And they are still the composer's next message.
      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => {
        expect(onSend).toHaveBeenCalledTimes(2);
      });
      expect(onSend.mock.calls[1][0]).toBe('half-written thought');
      expect(onSend.mock.calls[1][2].descriptors[0]).toMatchObject({ name: 'keep-me.png' });
      expect(addToHistory).toHaveBeenCalledWith('half-written thought');
    });

    it('keeps a spoken message the send refused, after the typed draft, and says why', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'Not connected' });
      const { textarea } = renderComposer(onSend);
      typeDraft(textarea, 'half-written thought');
      tabCompletionResetMock.mockClear();

      act(() => {
        voiceMock.onTranscription?.('turn on the lights');
      });
      await flushPendingSends();

      expect(onSend.mock.calls[0]).toEqual(['[voice] turn on the lights']);
      expect(textarea.value).toBe('half-written thought\n\nturn on the lights');
      // A Tab completion from before cannot put its old text back over the recovered words.
      expect(tabCompletionResetMock).toHaveBeenCalled();
      expect(screen.getByText('The Gateway did not take this message: Not connected')).toBeInTheDocument();
    });

    it('closes a slash menu over a refused spoken message, so Enter cannot replace the recovered words', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'Not connected' });
      const { textarea } = renderComposer(onSend);
      typeDraft(textarea, '/mo');
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      act(() => {
        voiceMock.onTranscription?.('turn on the lights');
      });
      await flushPendingSends();

      expect(textarea.value).toBe('/mo\n\nturn on the lights');
      expect(screen.queryByRole('listbox', { name: 'Slash commands' })).not.toBeInTheDocument();
      // Enter sends the recovered draft as typed; no command is applied over it.
      onSend.mockResolvedValue({ ok: true });
      fireEvent.keyDown(textarea, { key: 'Enter' });
      await flushPendingSends();
      expect(onSend.mock.calls[1][0]).toBe('/mo\n\nturn on the lights');
    });

    it.each([
      ['on', true],
      ['off', false],
    ])('keeps the draft when a recording is cancelled (preview %s)', async (_label, preview) => {
      settingsMock.liveTranscriptionPreview = preview;
      const { textarea, setVoice, onSend, unmount } = renderComposer();
      typeDraft(textarea, 'do not lose me');

      setVoice({ voiceState: 'recording', interimTranscript: 'actually forget it' });
      expect(textarea.value).toBe('do not lose me');

      setVoice({ voiceState: 'idle', interimTranscript: '' });
      await flushPendingSends();

      expect(onSend).not.toHaveBeenCalled();
      expect(textarea.value).toBe('do not lose me');
      expect(textarea.readOnly).toBe(false);
      expect(screen.queryByText('actually forget it')).not.toBeInTheDocument();

      unmount();
      render(<InputBar onSend={vi.fn()} />);
      expect(screen.getByLabelText('Message input')).toHaveValue('do not lose me');
    });

    it('keeps the draft when transcription fails', async () => {
      settingsMock.liveTranscriptionPreview = true;
      const { textarea, setVoice, onSend } = renderComposer();
      typeDraft(textarea, 'draft survives a failure');

      setVoice({ voiceState: 'recording', interimTranscript: 'something' });
      setVoice({ voiceState: 'transcribing', interimTranscript: '' });
      setVoice({ voiceState: 'idle', error: 'Transcription failed: boom' });
      await flushPendingSends();

      expect(screen.getByRole('alert')).toHaveTextContent('Transcription failed: boom');
      expect(onSend).not.toHaveBeenCalled();
      expect(textarea.value).toBe('draft survives a failure');
      expect(textarea.readOnly).toBe(false);
    });

    it('leaves the draft editable and sendable while transcribing, so a stalled transcription cannot hold it', async () => {
      const { textarea, setVoice, onSend } = renderComposer();
      typeDraft(textarea, 'typed while transcribing');

      setVoice({ voiceState: 'transcribing' });
      expect(textarea.readOnly).toBe(false);
      expect(screen.getByLabelText('Send message')).not.toBeDisabled();

      fireEvent.keyDown(textarea, { key: 'Enter' });
      await waitFor(() => {
        expect(onSend).toHaveBeenCalledTimes(1);
      });
      expect(onSend.mock.calls[0][0]).toBe('typed while transcribing');
    });

    it.each([
      ['recording', 'idle'],
      ['recording', 'listening'],
    ] as const)('locks the draft while %s and unlocks it once voice is %s', async (busyState, restState) => {
      const { textarea, setVoice, onSend } = renderComposer();
      typeDraft(textarea, 'locked draft');

      setVoice({ voiceState: busyState });
      const sendButton = screen.getByLabelText('Send message');
      expect(textarea.readOnly).toBe(true);
      expect(sendButton).toBeDisabled();

      // fireEvent returns false when the handler called preventDefault.
      expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(false);
      fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
      fireEvent.click(sendButton);
      await flushPendingSends();

      expect(onSend).not.toHaveBeenCalled();
      expect(textarea.value).toBe('locked draft');

      setVoice({ voiceState: restState });
      expect(textarea.readOnly).toBe(false);
      expect(sendButton).not.toBeDisabled();

      typeDraft(textarea, 'locked draft, edited');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      await waitFor(() => {
        expect(onSend).toHaveBeenCalledTimes(1);
      });
      expect(onSend.mock.calls[0][0]).toBe('locked draft, edited');
    });

    it('scrolls the selected slash command back into view when the menu returns after recording', async () => {
      // jsdom has no layout: give every listbox and option a box, and every element a scroll offset
      const scrollTops = new WeakMap<Element, number>();
      const box = (top: number, height: number) => ({
        x: 0, y: top, top, left: 0, bottom: top + height, right: 240, width: 240, height, toJSON: () => {},
      } as DOMRect);
      const spies = [
        vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
          return scrollTops.get(this) ?? 0;
        }),
        vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
          scrollTops.set(this, value);
        }),
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
          const role = this.getAttribute('role');
          if (role === 'listbox') return box(0, 64);
          const menu = role === 'option' ? this.closest('[role="listbox"]') : null;
          if (!menu) return box(0, 0);
          const index = [...menu.querySelectorAll('[role="option"]')].indexOf(this);
          return box(index * 32 - menu.scrollTop, 32);
        }),
      ];
      try {
        const { textarea, setVoice } = renderComposer();
        typeDraft(textarea, '/');
        await screen.findByRole('listbox', { name: 'Slash commands' });
        fireEvent.keyDown(textarea, { key: 'ArrowDown' });
        fireEvent.keyDown(textarea, { key: 'ArrowDown' });
        await waitFor(() => expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true'));
        expect(screen.getByRole('listbox', { name: 'Slash commands' }).scrollTop).toBe(32);

        setVoice({ voiceState: 'recording' });
        expect(screen.queryByRole('listbox', { name: 'Slash commands' })).not.toBeInTheDocument();
        setVoice({ voiceState: 'idle' });

        const returned = screen.getByRole('listbox', { name: 'Slash commands' });
        expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true');
        expect(returned.scrollTop).toBe(32);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    it('hides the slash menu and leaves a slash draft untouched while recording', () => {
      const { textarea, setVoice } = renderComposer();
      typeDraft(textarea, '/mo');
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      setVoice({ voiceState: 'recording' });
      expect(screen.queryByRole('listbox', { name: 'Slash commands' })).not.toBeInTheDocument();
      fireEvent.keyDown(textarea, { key: 'Enter' });
      fireEvent.keyDown(textarea, { key: 'Tab' });
      expect(textarea.value).toBe('/mo');

      setVoice({ voiceState: 'idle' });
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();
      expect(textarea.value).toBe('/mo');
    });

    it('keeps focus and the caret in place across the read-only lock', () => {
      const { textarea, setVoice } = renderComposer();
      typeDraft(textarea, 'caret stays here');
      textarea.focus();
      textarea.setSelectionRange(5, 5);

      setVoice({ voiceState: 'recording' });
      expect(screen.getByLabelText('Message input')).toBe(textarea);
      expect(document.activeElement).toBe(textarea);
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([5, 5]);

      setVoice({ voiceState: 'transcribing' });
      setVoice({ voiceState: 'idle' });
      expect(document.activeElement).toBe(textarea);
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([5, 5]);
      expect(textarea.readOnly).toBe(false);
      expect(textarea.value).toBe('caret stays here');
    });
  });

  describe('mobile voice controls', () => {
    function renderComposer() {
      const composer = () => <InputBar onSend={vi.fn()} />;
      const view = render(composer());
      return { ...view, rerenderComposer: () => view.rerender(composer()) };
    }

    it.each([true, false])('has a microphone in the bar with a finger and with a mouse (touch: %s)', (touch) => {
      setCoarsePointer(touch);
      renderComposer();
      expect(screen.getByRole('button', { name: 'Start voice input' })).toBeEnabled();
    });

    it.each([[true, 'Tap the microphone to send'], [false, 'Left Shift sends it, twice in a row discards it']])('says how a recording is sent (touch: %s)', (touch, words) => {
      setCoarsePointer(touch);
      voiceMock.voiceState = 'recording';
      renderComposer();
      expect(screen.getByText('Recording')).toBeInTheDocument();
      expect(screen.getByText(words)).toBeInTheDocument();
    });

    it('starts recording on tap and stops/sends on the second tap', () => {
      setCoarsePointer(true);
      const { rerenderComposer } = renderComposer();

      fireEvent.click(screen.getByRole('button', { name: 'Start voice input' }));
      expect(voiceMock.startRecording).toHaveBeenCalledTimes(1);

      voiceMock.voiceState = 'recording';
      rerenderComposer();

      const stopButton = screen.getByRole('button', { name: 'Stop voice input and send' });
      expect(stopButton).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(stopButton);
      expect(voiceMock.stopAndTranscribe).toHaveBeenCalledTimes(1);
    });

    it('cancels a recording without sending', () => {
      setCoarsePointer(true);
      voiceMock.voiceState = 'recording';
      renderComposer();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel voice recording' }));

      expect(voiceMock.discardRecording).toHaveBeenCalledTimes(1);
      expect(voiceMock.stopAndTranscribe).not.toHaveBeenCalled();
    });

    it('disables the microphone and labels the transcribing state', () => {
      setCoarsePointer(true);
      voiceMock.voiceState = 'transcribing';
      renderComposer();

      expect(screen.getByRole('button', { name: 'Transcribing voice input' })).toBeDisabled();
    });

    it('shows the live interim transcript on mobile even when the preview preference is off', () => {
      setCoarsePointer(true);
      voiceMock.voiceState = 'recording';
      voiceMock.interimTranscript = 'hello from my phone';
      renderComposer();

      expect(screen.getByText('hello from my phone')).toHaveAttribute('aria-live', 'polite');
    });
  });
});

describe('InputBar ArrowUp behavior', () => {
  beforeEach(() => { resetInputBarComposerSnapshotForTests(); });

  it('moves caret to start on single-line input before recalling history', async () => {
    const navigateUp = vi.fn(() => 'previous command');
    mockUseInputHistory.mockReturnValue({
      addToHistory: vi.fn(),
      isNavigating: vi.fn(() => false),
      reset: vi.fn(),
      navigateUp,
      navigateDown: vi.fn(() => null),
    } as ReturnType<typeof useInputHistory>);

    render(<InputBar onSend={vi.fn()} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'current draft' } });
    input.setSelectionRange(input.value.length, input.value.length);

    fireEvent.keyDown(input, { key: 'ArrowUp' });

    expect(navigateUp).not.toHaveBeenCalled();
    expect(input.value).toBe('current draft');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(0);
  });

  it('recalls history when caret is already at start on single-line input', async () => {
    const navigateUp = vi.fn(() => 'previous command');
    mockUseInputHistory.mockReturnValue({
      addToHistory: vi.fn(),
      isNavigating: vi.fn(() => false),
      reset: vi.fn(),
      navigateUp,
      navigateDown: vi.fn(() => null),
    } as ReturnType<typeof useInputHistory>);

    render(<InputBar onSend={vi.fn()} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'current draft' } });
    input.setSelectionRange(0, 0);

    fireEvent.keyDown(input, { key: 'ArrowUp' });

    expect(navigateUp).toHaveBeenCalledWith('current draft');
    expect(input.value).toBe('previous command');
  });

  it('sends from the Send button while the agent is answering, as Enter does', async () => {
    const onSend = vi.fn(async () => ({ ok: true as const }));
    render(<InputBar onSend={onSend} state="working" />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: 'also check the tests' } });

    const send = screen.getByRole('button', { name: 'Send message' });
    expect(send).toBeEnabled();
    expect(send).not.toHaveAttribute('aria-busy', 'true');
    fireEvent.click(send);

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('also check the tests', undefined, undefined));
  });

  it('lets a plain Escape through to the app, which stops a running reply with it', () => {
    render(<InputBar onSend={vi.fn()} state="working" />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'next question' } });
    const seen: boolean[] = [];
    const app = (event: KeyboardEvent) => {
      if (event.key === 'Escape') seen.push(event.defaultPrevented);
    };
    window.addEventListener('keydown', app);
    try {
      fireEvent.keyDown(input, { key: 'Escape' });
    } finally {
      window.removeEventListener('keydown', app);
    }
    expect(seen).toEqual([false]);
    expect(input.value).toBe('next question');
  });

  it('keeps private answers out of persistent history and Arrow Up recall', async () => {
    const actual = await vi.importActual<typeof import('@/hooks/useInputHistory')>('@/hooks/useInputHistory');
    mockUseInputHistory.mockImplementation(actual.useInputHistory);
    localStorage.setItem('nerve-input-history', JSON.stringify(['previous command']));
    onTestFinished(() => {
      mockUseInputHistory.mockReset();
      localStorage.removeItem('nerve-input-history');
    });
    const question = asked('q', { secret: true, text: '/private-example', ready: true });
    const onSend = vi.fn();
    const { rerender } = render(<InputBar onSend={onSend} question={question} />);
    const masked = screen.getByLabelText('Private answer');
    fireEvent.keyDown(masked, { key: 'Enter' });
    expect(question.next).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    expect(localStorage.getItem('nerve-input-history')).toBe(JSON.stringify(['previous command']));
    rerender(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('previous command');
    fireEvent.input(input, { target: { value: 'ordinary message' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('ordinary message', undefined, undefined));
    expect(localStorage.getItem('nerve-input-history')).toBe(JSON.stringify(['ordinary message', 'previous command']));
  });

  it('puts the typed draft back when Escape leaves history', async () => {
    const actual = await vi.importActual<typeof import('@/hooks/useInputHistory')>('@/hooks/useInputHistory');
    mockUseInputHistory.mockImplementation(actual.useInputHistory);
    localStorage.setItem('nerve-input-history', JSON.stringify(['previous command']));
    onTestFinished(() => {
      mockUseInputHistory.mockReset();
      localStorage.removeItem('nerve-input-history');
    });

    render(<InputBar onSend={vi.fn()} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'half-written draft' } });
    input.setSelectionRange(input.value.length, input.value.length);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('previous command');

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      input.dispatchEvent(escape);
    });
    expect(input.value).toBe('half-written draft');
    expect(escape.defaultPrevented).toBe(true);
  });

  it('keeps native behavior for multi-line input', async () => {
    const navigateUp = vi.fn(() => 'previous command');
    mockUseInputHistory.mockReturnValue({
      addToHistory: vi.fn(),
      isNavigating: vi.fn(() => false),
      reset: vi.fn(),
      navigateUp,
      navigateDown: vi.fn(() => null),
    } as ReturnType<typeof useInputHistory>);

    render(<InputBar onSend={vi.fn()} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'line 1\nline 2' } });
    input.setSelectionRange(input.value.length, input.value.length);
    const beforeCaret = input.selectionStart;

    fireEvent.keyDown(input, { key: 'ArrowUp' });

    expect(navigateUp).not.toHaveBeenCalled();
    expect(input.value).toBe('line 1\nline 2');
    expect(input.selectionStart).toBe(beforeCaret);
  });

  it('waits for initial /api/upload-config before staging a workspace file reference', async () => {
    let resolveUploadConfig!: (res: Response) => void;
    const uploadConfigPending = new Promise<Response>((resolve) => {
      resolveUploadConfig = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url === '/api/upload-config') return uploadConfigPending;
      if (url === '/api/upload-reference/resolve') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            items: [{
              canonicalPath: 'docs/note.md',
              absolutePath: '/workspace/docs/note.md',
              originalName: 'note.md',
              sizeBytes: 42,
              mimeType: 'text/markdown',
            }],
          }),
        } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as Response);
    });
    onTestFinished(() => fetchSpy.mockRestore());

    const ref = createRef<InputBarHandle>();
    render(<InputBar ref={ref} onSend={vi.fn()} />);

    // Call addWorkspacePath immediately while /api/upload-config is still in flight.
    const addPromise = ref.current!.addWorkspacePath('docs/note.md', 'file', 'main');

    resolveUploadConfig({
      ok: true,
      json: async () => ({
        twoModeEnabled: true,
        inlineEnabled: true,
        fileReferenceEnabled: true,
        inlineAttachmentMaxMb: 4,
      }),
    } as Response);

    await act(async () => {
      await addPromise;
    });

    expect(screen.queryByText('Workspace path attachments are disabled by configuration.')).not.toBeInTheDocument();
    expect(screen.getByText('note.md')).toBeInTheDocument();
  });

  it('starts and deduplicates /api/upload-config when addWorkspacePath runs synchronously inside a mount-time ref callback', async () => {
    let uploadConfigCalls = 0;
    let resolveUploadConfig!: (res: Response) => void;
    const uploadConfigPending = new Promise<Response>((resolve) => {
      resolveUploadConfig = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url === '/api/upload-config') {
        uploadConfigCalls += 1;
        return uploadConfigPending;
      }
      if (url === '/api/upload-reference/resolve') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            items: [{
              canonicalPath: 'docs/early.md',
              absolutePath: '/workspace/docs/early.md',
              originalName: 'early.md',
              sizeBytes: 64,
              mimeType: 'text/markdown',
            }],
          }),
        } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as Response);
    });
    onTestFinished(() => fetchSpy.mockRestore());

    let pendingAdd: Promise<void> | null = null;
    const refCallback = (handle: InputBarHandle | null) => {
      if (handle && !pendingAdd) {
        pendingAdd = handle.addWorkspacePath('docs/early.md', 'file', 'main');
      }
    };

    render(<InputBar ref={refCallback} onSend={vi.fn()} />);

    // Both the ref callback and mount useEffect must share the single /api/upload-config request.
    expect(uploadConfigCalls).toBe(1);

    resolveUploadConfig({
      ok: true,
      json: async () => ({
        twoModeEnabled: true,
        inlineEnabled: true,
        fileReferenceEnabled: true,
        inlineAttachmentMaxMb: 4,
      }),
    } as Response);

    await act(async () => {
      await pendingAdd;
    });

    expect(screen.queryByText('Workspace path attachments are disabled by configuration.')).not.toBeInTheDocument();
    expect(screen.getByText('early.md')).toBeInTheDocument();
  });

  it('disables the voice button while a realtime voice call is active', () => {
    resetInputBarComposerSnapshotForTests();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('pointer: coarse'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
    setVoiceCallActive(false);
    onTestFinished(() => {
      setVoiceCallActive(false);
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    });

    render(<InputBar onSend={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Start voice input' })).toBeEnabled();

    act(() => {
      setVoiceCallActive(true);
    });
    expect(screen.getByRole('button', { name: 'Voice input paused during call' })).toBeDisabled();

    act(() => {
      setVoiceCallActive(false);
    });
    expect(screen.getByRole('button', { name: 'Start voice input' })).toBeEnabled();
  });

  it('enforces MAX_ATTACHMENTS atomically across concurrent file staging batches and uploads no file over it', async () => {
    resetInputBarComposerSnapshotForTests();
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let blobSeq = 0;
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++blobSeq}`);
    const resolvers: Array<() => void> = [];
    let fileCounter = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url === '/api/upload-config') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            twoModeEnabled: true,
            inlineEnabled: true,
            fileReferenceEnabled: true,
            inlineAttachmentMaxMb: 4,
          }),
        } as Response);
      }
      if (url === '/api/upload-reference/resolve') {
        const idx = ++fileCounter;
        return new Promise<Response>((resolve) => {
          resolvers.push(() => resolve({
            ok: true,
            json: async () => ({
              ok: true,
              items: [{
                canonicalPath: `uploads/photo-${idx}.png`,
                absolutePath: `/workspace/uploads/photo-${idx}.png`,
                originalName: `photo-${idx}.png`,
                sizeBytes: 128,
                mimeType: 'image/png',
              }],
            }),
          } as Response));
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as Response);
    });
    onTestFinished(() => {
      revokeSpy.mockRestore();
      createSpy.mockRestore();
      fetchSpy.mockRestore();
      resetInputBarComposerSnapshotForTests();
    });

    const { container } = render(<InputBar onSend={vi.fn()} />);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => expect(fileInput).toBeTruthy());

    const makePng = (name: string) => new File(['png'], name, { type: 'image/png' });

    // Fire two concurrent batches of 3 files each (6 total > MAX_ATTACHMENTS = 4)
    fireEvent.change(fileInput, { target: { files: [makePng('a1.png'), makePng('a2.png'), makePng('a3.png')] } });
    fireEvent.change(fileInput, { target: { files: [makePng('b1.png'), makePng('b2.png'), makePng('b3.png')] } });

    // The first batch and one file of the second. The others are named, and nothing of them is uploaded or shown.
    await waitFor(() => expect(resolvers).toHaveLength(4));

    await act(async () => {
      for (const resolve of resolvers) resolve();
      await new Promise((r) => setTimeout(r, 0));
    });

    const removeButtons = screen.getAllByRole('button', { name: /remove/i });
    expect(removeButtons).toHaveLength(4);
    expect(createSpy).toHaveBeenCalledTimes(4);
    expect(screen.getByText('Only 4 files are allowed per message. Not added: b2.png, b3.png.')).toBeInTheDocument();
    fireEvent.click(removeButtons[0]);
    expect(revokeSpy).toHaveBeenCalledExactlyOnceWith('blob:test-1');
  });
});
