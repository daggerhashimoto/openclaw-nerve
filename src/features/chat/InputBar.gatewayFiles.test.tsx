/**
 * The composer with a Gateway that advertises its attachment limits: any file can be
 * attached, images included, a file over a limit is refused before it is sent, and a
 * send the Gateway refuses keeps its draft. Without those limits (an older Gateway) the
 * staged-file path of InputBar.test.tsx stays as it was.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import type { OutgoingUploadPayload, SendResult } from './types';
import { InputBar, resetInputBarComposerSnapshotForTests } from './InputBar';

const MB = 1024 * 1024;

const { policyMock, roomMock, voiceStateMock } = vi.hoisted(() => ({
  policyMock: { value: null as GatewayAttachmentPolicy | null },
  roomMock: { value: 'agent:main:main' },
  voiceStateMock: { value: 'idle' as 'idle' | 'listening' | 'recording' | 'transcribing' },
}));

vi.mock('@/contexts/GatewayContext', () => ({
  useGatewayAttachmentPolicy: () => policyMock.value,
  useGatewayMethod: () => false,
  useGatewayOptional: () => null,
}));

vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: () => ({
    voiceState: voiceStateMock.value,
    isStarting: false,
    interimTranscript: '',
    startRecording: vi.fn(),
    stopAndTranscribe: vi.fn(),
    discardRecording: vi.fn(),
    wakeWordEnabled: false,
    toggleWakeWord: vi.fn(),
    error: null,
    clearError: vi.fn(),
  }),
}));

vi.mock('@/hooks/useTabCompletion', () => ({
  useTabCompletion: () => ({ handleKeyDown: vi.fn(() => false), reset: vi.fn() }),
}));

vi.mock('@/hooks/useInputHistory', () => ({
  useInputHistory: () => ({
    addToHistory: vi.fn(),
    isNavigating: vi.fn(() => false),
    reset: vi.fn(),
    navigateUp: vi.fn(() => null),
    navigateDown: vi.fn(() => null),
  }),
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [], agentName: 'Agent', currentSession: roomMock.value }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ liveTranscriptionPreview: false, sttInputMode: 'browser', sttProvider: 'browser' }),
}));

describe('InputBar with a Gateway that takes files', () => {
  const originalFetch = global.fetch;
  const originalCreateObjectUrl = global.URL.createObjectURL;
  const originalRevokeObjectUrl = global.URL.revokeObjectURL;
  let uploadConfig: Record<string, unknown>;

  beforeEach(() => {
    resetInputBarComposerSnapshotForTests();
    roomMock.value = 'agent:main:main';
    voiceStateMock.value = 'idle';
    policyMock.value = { maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: 25 * MB };
    // The server's defaults: no file-reference flags, so the old picker offered images only
    uploadConfig = { twoModeEnabled: false, inlineEnabled: true, fileReferenceEnabled: false, inlineAttachmentMaxMb: 4 };

    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/upload-config')) return { ok: true, json: async () => uploadConfig } as Response;
      if (url.includes('/api/upload-reference/resolve')) {
        const files = ((init?.body as FormData | undefined)?.getAll('files') ?? []).filter((v): v is File => v instanceof File);
        return {
          ok: true,
          json: async () => ({
            ok: true,
            items: files.map((file, index) => ({
              kind: 'imported_workspace_reference',
              canonicalPath: `.temp/nerve-uploads/${index + 1}-${file.name}`,
              absolutePath: `/workspace/.temp/nerve-uploads/${index + 1}-${file.name}`,
              uri: `file:///workspace/.temp/nerve-uploads/${index + 1}-${file.name}`,
              mimeType: file.type || 'application/octet-stream',
              sizeBytes: file.size,
              originalName: file.name,
            })),
          }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as typeof fetch;
    global.URL.createObjectURL = vi.fn(() => 'blob:preview');
    global.URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    global.URL.createObjectURL = originalCreateObjectUrl;
    global.URL.revokeObjectURL = originalRevokeObjectUrl;
    policyMock.value = null;
    vi.restoreAllMocks();
  });

  const fileInput = () => document.querySelector('input[type="file"]') as HTMLInputElement;
  const pick = (...files: File[]) => fireEvent.change(fileInput(), { target: { files } });
  const fileOf = (name: string, type: string, size: number) => new File([new Uint8Array(size)], name, { type });
  const resolveCalls = () => vi.mocked(global.fetch).mock.calls.filter(([input]) => String(input).includes('/api/upload-reference/resolve'));
  const sentPayload = (onSend: ReturnType<typeof vi.fn>) => onSend.mock.calls[0][2] as OutgoingUploadPayload;

  type ClipboardItemStub = { kind: string; file: File; text?: string };
  function pasteAt(target: EventTarget, ...items: ClipboardItemStub[]) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: items.map(({ kind, file }) => ({ kind, type: file.type, getAsFile: () => (kind === 'file' ? file : null) })),
        getData: (type: string) => items.find((item) => item.kind === 'string' && item.file.type === type)?.text ?? '',
      },
    });
    act(() => { target.dispatchEvent(event); });
    return event;
  }
  const paste = (...items: ClipboardItemStub[]) => pasteAt(document, ...items);

  describe('what it offers', () => {
    it('lets the picker choose any file when the Gateway advertises limits, whatever the server flags say', async () => {
      render(<InputBar onSend={vi.fn()} />);

      expect(fileInput().accept).toBe('*/*');
    });

    it('keeps the picker to images without limits and without the server flags, as before', async () => {
      policyMock.value = null;
      render(<InputBar onSend={vi.fn()} />);

      expect(fileInput().accept).toBe('image/*');
    });

    it('shows a picked PDF and CSV as chips with name, size and type, and uploads nothing to Nerve\'s server', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('report.pdf', 'application/pdf', 12_635), fileOf('data.csv', 'text/csv', 2_048));

      await waitFor(() => {
        expect(screen.getByText('report.pdf')).toBeInTheDocument();
        expect(screen.getByText('data.csv')).toBeInTheDocument();
      });
      expect(screen.getByText('PDF')).toBeInTheDocument();
      expect(screen.getByText('CSV')).toBeInTheDocument();
      expect(screen.getByText('12.3 KB')).toBeInTheDocument();
      expect(resolveCalls()).toHaveLength(0);
    });

    it('takes a file the browser gave no type for, by its extension', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('notes.md', '', 300));

      await waitFor(() => expect(screen.getByText('notes.md')).toBeInTheDocument());
      expect(screen.getByText('MD')).toBeInTheDocument();
    });

    it('lets a chip be removed', async () => {
      render(<InputBar onSend={vi.fn()} />);
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Remove report.pdf'));

      expect(screen.queryByText('report.pdf')).not.toBeInTheDocument();
    });

    it('takes an image by attachment beside a document, and uploads nothing to Nerve\'s server', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('shot.png', 'image/png', 50_000), fileOf('report.pdf', 'application/pdf', 100));

      await waitFor(() => {
        expect(screen.getByText('shot.png')).toBeInTheDocument();
        expect(screen.getByText('report.pdf')).toBeInTheDocument();
      });
      expect(screen.getByAltText('shot.png')).toHaveAttribute('src', 'blob:preview');
      expect(resolveCalls()).toHaveLength(0);
    });
  });

  describe('pasting', () => {
    it('attaches a pasted file of any type', async () => {
      render(<InputBar onSend={vi.fn()} />);

      const event = paste({ kind: 'file', file: fileOf('summary.pdf', 'application/pdf', 900) });

      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByText('summary.pdf')).toBeInTheDocument());
    });

    it('sends a pasted file as a paste', async () => {
      const onSend = vi.fn();
      render(<InputBar onSend={onSend} />);
      paste({ kind: 'file', file: fileOf('summary.pdf', 'application/pdf', 900) });
      await waitFor(() => expect(screen.getByText('summary.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      expect(sentPayload(onSend).gatewayFiles?.map((file) => file.origin)).toEqual(['paste']);
    });

    it('leaves a paste of text alone', () => {
      render(<InputBar onSend={vi.fn()} />);

      const event = paste({ kind: 'string', file: fileOf('x', 'text/plain', 1) });

      expect(event.defaultPrevented).toBe(false);
    });

    it('attaches a screenshot pasted into the composer, which has no text beside it', async () => {
      render(<InputBar onSend={vi.fn()} />);

      const event = pasteAt(screen.getByLabelText('Message input'), { kind: 'file', file: fileOf('screenshot.png', 'image/png', 900) });

      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByText('screenshot.png')).toBeInTheDocument());
    });

    it('pastes the text of cells copied from a spreadsheet and attaches no picture of them', async () => {
      render(<InputBar onSend={vi.fn()} />);

      // Excel and Numbers put the cells as text, as html and as a rendered picture on the clipboard
      const event = pasteAt(
        screen.getByLabelText('Message input'),
        { kind: 'string', file: fileOf('cells', 'text/plain', 12), text: 'Q1\t120\nQ2\t95' },
        { kind: 'string', file: fileOf('cells', 'text/html', 40) },
        { kind: 'file', file: fileOf('image.png', 'image/png', 900) },
      );

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('image.png')).not.toBeInTheDocument();
    });

    it('attaches a file copied in Finder, which puts the file name on the clipboard as text', async () => {
      render(<InputBar onSend={vi.fn()} />);

      const event = pasteAt(
        screen.getByLabelText('Message input'),
        { kind: 'string', file: fileOf('summary.pdf', 'text/plain', 11), text: 'summary.pdf' },
        { kind: 'file', file: fileOf('summary.pdf', 'application/pdf', 900) },
      );

      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByText('summary.pdf')).toBeInTheDocument());
    });

    it('attaches several files copied in Finder, whose names come one to a line', async () => {
      render(<InputBar onSend={vi.fn()} />);

      const event = pasteAt(
        screen.getByLabelText('Message input'),
        { kind: 'string', file: fileOf('names', 'text/plain', 20), text: 'summary.pdf\ndata.csv\n' },
        { kind: 'file', file: fileOf('summary.pdf', 'application/pdf', 900) },
        { kind: 'file', file: fileOf('data.csv', 'text/csv', 300) },
      );

      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByText('summary.pdf')).toBeInTheDocument();
        expect(screen.getByText('data.csv')).toBeInTheDocument();
      });
    });

    it('pastes as text a clipboard that only mentions a file name among other words', async () => {
      render(<InputBar onSend={vi.fn()} />);

      const event = pasteAt(
        screen.getByLabelText('Message input'),
        { kind: 'string', file: fileOf('words', 'text/plain', 30), text: 'see summary.pdf for the totals' },
        { kind: 'file', file: fileOf('summary.pdf', 'application/pdf', 900) },
      );

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('summary.pdf')).not.toBeInTheDocument();
    });

    it('leaves a paste into another field of the page alone', async () => {
      render(
        <>
          <input aria-label="Search" />
          <InputBar onSend={vi.fn()} />
        </>,
      );

      const event = pasteAt(screen.getByLabelText('Search'), { kind: 'file', file: fileOf('screenshot.png', 'image/png', 900) });

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('screenshot.png')).not.toBeInTheDocument();
    });

    it('takes only images from the clipboard when the Gateway sets no limits, as before', async () => {
      policyMock.value = null;
      render(<InputBar onSend={vi.fn()} />);

      const pdfPaste = paste({ kind: 'file', file: fileOf('summary.pdf', 'application/pdf', 900) });

      expect(pdfPaste.defaultPrevented).toBe(false);
    });

    it('does not hijack file pastes when Chat is inactive via backEnabled={false}', async () => {
      render(<InputBar onSend={vi.fn()} backEnabled={false} />);

      const event = paste({ kind: 'file', file: fileOf('screenshot.png', 'image/png', 900) });

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('screenshot.png')).not.toBeInTheDocument();
    });

    it('does not hijack file pastes when Chat is inside a hidden tab panel', async () => {
      render(
        <div className="hidden" role="tabpanel">
          <InputBar onSend={vi.fn()} />
        </div>,
      );

      const event = paste({ kind: 'file', file: fileOf('screenshot.png', 'image/png', 900) });

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('screenshot.png')).not.toBeInTheDocument();
    });

    it('does not hijack file pastes during voice recording', async () => {
      voiceStateMock.value = 'recording';
      render(<InputBar onSend={vi.fn()} />);

      const event = paste({ kind: 'file', file: fileOf('screenshot.png', 'image/png', 900) });

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('screenshot.png')).not.toBeInTheDocument();
    });

    it('does not hijack file pastes during a secret question', async () => {
      render(
        <InputBar
          onSend={vi.fn()}
         
          question={{ id: 'q-secret', text: '', label: 'Submit answer', secret: true, busy: false, locked: false, ready: false, write: vi.fn(), next: vi.fn(), take: vi.fn(() => true) }}
        />,
      );

      const event = paste({ kind: 'file', file: fileOf('screenshot.png', 'image/png', 900) });

      expect(event.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('screenshot.png')).not.toBeInTheDocument();
    });

    it('does not hijack file pastes while a modal dialog is open', async () => {
      const { rerender } = render(
        <>
          <InputBar onSend={vi.fn()} />
          <div role="dialog" aria-modal="true">Modal content</div>
        </>,
      );

      const ariaModalEvent = paste({ kind: 'file', file: fileOf('modal.png', 'image/png', 900) });
      expect(ariaModalEvent.defaultPrevented).toBe(false);

      rerender(
        <>
          <InputBar onSend={vi.fn()} />
          <dialog open>Native modal</dialog>
        </>,
      );

      const nativeDialogEvent = paste({ kind: 'file', file: fileOf('dialog.png', 'image/png', 900) });
      expect(nativeDialogEvent.defaultPrevented).toBe(false);

      rerender(
        <>
          <InputBar onSend={vi.fn()} />
          <div role="dialog" data-slot="dialog-content">Radix dialog, which does not say aria-modal</div>
        </>,
      );

      const radixDialogEvent = paste({ kind: 'file', file: fileOf('radix.png', 'image/png', 900) });
      expect(radixDialogEvent.defaultPrevented).toBe(false);
      await Promise.resolve();
      expect(screen.queryByText('radix.png')).not.toBeInTheDocument();
      expect(screen.queryByText('modal.png')).not.toBeInTheDocument();
      expect(screen.queryByText('dialog.png')).not.toBeInTheDocument();
    });
  });

  describe('sending', () => {
    it('hands the files to the send, which reads them, and the words are left as typed', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      fireEvent.input(screen.getByLabelText('Message input'), { target: { value: 'Read these two' } });
      const pdf = fileOf('report.pdf', 'application/pdf', 12_635);
      const csv = fileOf('data.csv', 'text/csv', 27);
      pick(pdf, csv);
      await waitFor(() => expect(screen.getByText('data.csv')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      const [text, images] = onSend.mock.calls[0] as [string, unknown];
      expect(text).toBe('Read these two');
      expect(images).toBeUndefined();
      const payload = sentPayload(onSend);
      expect(payload.descriptors.map((d) => [d.name, d.mode, d.mimeType, d.sizeBytes, d.reference])).toEqual([
        ['report.pdf', 'gateway_attachment', 'application/pdf', 12_635, undefined],
        ['data.csv', 'gateway_attachment', 'text/csv', 27, undefined],
      ]);
      expect(payload.gatewayFiles?.map((f) => [f.descriptorId, f.file, f.origin])).toEqual([
        [payload.descriptors[0].id, pdf, 'file'],
        [payload.descriptors[1].id, csv, 'file'],
      ]);
    });

    it('sends files with no words at all', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      expect(onSend.mock.calls[0][0]).toBe('');
    });

    it('sends an image and a document as attachments in one message', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      const shot = fileOf('shot.png', 'image/png', 50_000);
      const report = fileOf('report.pdf', 'application/pdf', 100);
      pick(shot, report);
      await waitFor(() => {
        expect(screen.getByText('shot.png')).toBeInTheDocument();
        expect(screen.getByText('report.pdf')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      const payload = sentPayload(onSend);
      expect(payload.descriptors.map((d) => [d.name, d.mode])).toEqual([
        ['shot.png', 'gateway_attachment'],
        ['report.pdf', 'gateway_attachment'],
      ]);
      expect(payload.gatewayFiles?.map((f) => f.file)).toEqual([shot, report]);
      expect(resolveCalls()).toHaveLength(0);
    });

    it('sends an image within the image limit as a Gateway attachment, with its preview and no server upload', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      const shot = fileOf('shot.png', 'image/png', 2 * MB);
      pick(shot);
      await waitFor(() => expect(screen.getByText('shot.png')).toBeInTheDocument());
      expect(screen.getByAltText('shot.png')).toHaveAttribute('src', 'blob:preview');
      expect(document.querySelector('[data-attachment-state="error"]')).toBeNull();

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      const payload = sentPayload(onSend);
      expect(payload.descriptors.map((d) => [d.name, d.mode, d.mimeType])).toEqual([
        ['shot.png', 'gateway_attachment', 'image/png'],
      ]);
      expect(payload.gatewayFiles?.map((f) => f.file)).toEqual([shot]);
      expect(resolveCalls()).toHaveLength(0);
    });

    it('empties the composer once the message is sent', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'here you go' } });
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.queryByText('report.pdf')).not.toBeInTheDocument());
      expect(input.value).toBe('');
    });

    it('clears only the files the message carried, not one attached while it was going out', async () => {
      let accept: (result: SendResult) => void = () => {};
      const onSend = vi.fn().mockReturnValue(new Promise<SendResult>((resolve) => { accept = resolve; }));
      render(<InputBar onSend={onSend} />);
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(onSend).toHaveBeenCalled());

      pick(fileOf('notes.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('notes.pdf')).toBeInTheDocument());
      await act(async () => { accept({ ok: true }); });

      await waitFor(() => expect(screen.queryByText('report.pdf')).not.toBeInTheDocument());
      expect(screen.getByText('notes.pdf')).toBeInTheDocument();
    });
  });

  describe('the Gateway\'s limits', () => {
    it('refuses a file over the per-file limit before any upload, naming the limit', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('big.zip', 'application/zip', 21 * MB));

      await waitFor(() => expect(screen.getAllByText(/over the Gateway's limit of 20 MB/).length).toBeGreaterThan(0));
      expect(screen.getAllByText(/"big.zip" is 21 MB/).length).toBeGreaterThan(0);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(resolveCalls()).toHaveLength(0);
    });

    it('refuses an image over the image limit, even under the file limit, and stages nothing', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('big.png', 'image/png', 7 * MB));

      await waitFor(() => expect(screen.getByText(/"big.png" is 7 MB, over the Gateway's limit of 6 MB for one image/)).toBeInTheDocument());
      expect(screen.queryByText('big.png')).not.toBeInTheDocument();
      expect(resolveCalls()).toHaveLength(0);
    });

    it('still refuses a non-image over the file limit', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('big.zip', 'application/zip', 21 * MB));

      await waitFor(() => expect(screen.getAllByText(/"big.zip" is 21 MB, over the Gateway's limit of 20 MB for one attachment/).length).toBeGreaterThan(0));
      expect(resolveCalls()).toHaveLength(0);
    });

    it('sends nothing while a refused file is in the composer, and sends once it is removed', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      fireEvent.input(screen.getByLabelText('Message input'), { target: { value: 'with a big one' } });
      pick(fileOf('big.zip', 'application/zip', 21 * MB), fileOf('ok.txt', 'text/plain', 10));
      await waitFor(() => expect(screen.getByText('ok.txt')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.getByText(/Remove the attachments marked in red/)).toBeInTheDocument());
      expect(onSend).not.toHaveBeenCalled();
      expect((screen.getByLabelText('Message input') as HTMLTextAreaElement).value).toBe('with a big one');

      fireEvent.click(screen.getByLabelText('Remove big.zip'));
      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPayload(onSend).gatewayFiles?.map((f) => f.file.name)).toEqual(['ok.txt']);
    });

    it('refuses a file that fits the limit but not the request, as base64, beside the first, naming the request limit', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('one.bin', 'application/octet-stream', 12 * MB), fileOf('two.bin', 'application/octet-stream', 8 * MB));

      await waitFor(() => expect(screen.getByText('two.bin')).toBeInTheDocument());
      expect(screen.getAllByText(/the Gateway reads at most 25 MB in a request/).length).toBeGreaterThan(0);
      const chips = [...document.querySelectorAll('[data-attachment-state="error"]')];
      expect(chips).toHaveLength(1);
      expect(chips[0].textContent).toContain('two.bin');
    });

    it('clears the too-large mark of a file once the file that pushed it over is removed, and sends it', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);

      pick(fileOf('one.pdf', 'application/pdf', 10 * MB), fileOf('two.pdf', 'application/pdf', 10 * MB));
      await waitFor(() => expect(document.querySelectorAll('[data-attachment-state="error"]')).toHaveLength(1));

      fireEvent.click(screen.getByLabelText('Remove one.pdf'));

      await waitFor(() => expect(document.querySelectorAll('[data-attachment-state="error"]')).toHaveLength(0));
      expect(screen.queryByText(/too large for one message/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPayload(onSend).gatewayFiles?.map((f) => f.file.name)).toEqual(['two.pdf']);
    });

    it('sends a file once the text that pushed it over the request limit is gone, though it was marked beside that text', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      pick(fileOf('big.bin', 'application/octet-stream', 18 * MB), fileOf('note.txt', 'text/plain', 10));
      await waitFor(() => expect(screen.getByText('note.txt')).toBeInTheDocument());
      expect(document.querySelectorAll('[data-attachment-state="error"]')).toHaveLength(0);

      // 2 MB of text no longer leaves the 18 MB file room in the request, so removing the other file marks it
      fireEvent.input(screen.getByLabelText('Message input'), { target: { value: 'x'.repeat(2 * MB) } });
      fireEvent.click(screen.getByLabelText('Remove note.txt'));
      await waitFor(() => expect(document.querySelectorAll('[data-attachment-state="error"]')).toHaveLength(1));

      fireEvent.input(screen.getByLabelText('Message input'), { target: { value: '' } });
      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(/Remove the attachments marked in red/)).not.toBeInTheDocument();
      expect(sentPayload(onSend).gatewayFiles?.map((f) => f.file.name)).toEqual(['big.bin']);
    });

    it('marks the file that no longer fits beside text typed after it was staged, and sends nothing', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: true });
      render(<InputBar onSend={onSend} />);
      pick(fileOf('big.bin', 'application/octet-stream', 18 * MB));
      await waitFor(() => expect(screen.getByText('big.bin')).toBeInTheDocument());

      fireEvent.input(screen.getByLabelText('Message input'), { target: { value: 'x'.repeat(2 * MB) } });
      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.getByText(/Remove the attachments marked in red/)).toBeInTheDocument());
      expect(onSend).not.toHaveBeenCalled();
      expect(document.querySelectorAll('[data-attachment-state="error"]')).toHaveLength(1);
    });

    it('keeps a file marked when it still does not fit beside the files left', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(
        fileOf('one.bin', 'application/octet-stream', 12 * MB),
        fileOf('two.bin', 'application/octet-stream', 1 * MB),
        fileOf('three.bin', 'application/octet-stream', 8 * MB),
      );
      await waitFor(() => expect(screen.getByText('three.bin')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Remove two.bin'));

      await waitFor(() => expect(screen.queryByText('two.bin')).not.toBeInTheDocument());
      const chips = [...document.querySelectorAll('[data-attachment-state="error"]')];
      expect(chips).toHaveLength(1);
      expect(chips[0].textContent).toContain('three.bin');
    });

    it('allows a file as large as the limit says when the frame has room', async () => {
      policyMock.value = { maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: null };
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('video.mp4', 'video/mp4', 20 * MB));

      await waitFor(() => expect(screen.getByText('video.mp4')).toBeInTheDocument());
      expect(document.querySelector('[data-attachment-state="error"]')).toBeNull();
    });

    it('no longer holds a document to Nerve\'s own 4 MB cap', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(fileOf('deck.pptx', '', 9 * MB));

      await waitFor(() => expect(screen.getByText('deck.pptx')).toBeInTheDocument());
      expect(document.querySelector('[data-attachment-state="error"]')).toBeNull();
      expect(screen.queryByText(/too large to send as a browser upload/i)).not.toBeInTheDocument();
    });

    it('still stops at the limit on the attachment count', async () => {
      render(<InputBar onSend={vi.fn()} />);

      pick(...['a', 'b', 'c', 'd', 'e'].map((n) => fileOf(`${n}.txt`, 'text/plain', 10)));

      await waitFor(() => expect(screen.getByText('d.txt')).toBeInTheDocument());
      expect(screen.queryByText('e.txt')).not.toBeInTheDocument();
      expect(screen.getByText(/Only 4 files are allowed per message/)).toBeInTheDocument();
    });
  });

  describe('a send the Gateway refuses', () => {
    it('brings back the draft and its files, and says why', async () => {
      const refused: SendResult = { ok: false, error: 'attachments_invalid_name' };
      const onSend = vi.fn().mockResolvedValue(refused);
      render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'please read it' } });
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.getByText(/did not take this message: attachments_invalid_name/)).toBeInTheDocument());
      expect(input.value).toBe('please read it');
      expect(screen.getByText('report.pdf')).toBeInTheDocument();
    });

    it('can send again after the refusal', async () => {
      const onSend = vi.fn()
        .mockResolvedValueOnce({ ok: false, error: 'busy' } satisfies SendResult)
        .mockResolvedValueOnce({ ok: true } satisfies SendResult);
      render(<InputBar onSend={onSend} />);
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(screen.getByText(/did not take this message: busy/)).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText('report.pdf')).not.toBeInTheDocument());
    });

    it('brings back a plain message the Gateway refused, so it can be sent again without retyping', async () => {
      const onSend = vi.fn()
        .mockResolvedValueOnce({ ok: false, error: 'Not connected' } satisfies SendResult)
        .mockResolvedValueOnce({ ok: true } satisfies SendResult);
      render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'just words' } });

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.getByText(/did not take this message: Not connected/)).toBeInTheDocument());
      expect(input.value).toBe('just words');

      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
      expect(onSend.mock.calls[1][0]).toBe('just words');
      await waitFor(() => expect(input.value).toBe(''));
      await waitFor(() => expect(screen.queryByText(/did not take this message/)).not.toBeInTheDocument());
    });

    it('says a message whose answer was lost may have gone through, instead of that the Gateway did not take it', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'WebSocket disconnected', unconfirmed: true } satisfies SendResult);
      render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'just words' } });

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.getByText(/Delivery unknown · Check chat before resending/)).toBeInTheDocument());
      expect(screen.queryByText(/did not take this message/)).not.toBeInTheDocument();
      expect(input.value).toBe('just words');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'I checked chat' }));
      expect(screen.getByLabelText('Send message')).toBeEnabled();
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    it('keeps a pasted screenshot and its text in the composer', async () => {
      const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'Not connected' } satisfies SendResult);
      render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'what is wrong here?' } });
      paste({ kind: 'file', file: fileOf('screenshot.png', 'image/png', 100) });
      await waitFor(() => expect(screen.getByText('screenshot.png')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(screen.getByText(/did not take this message: Not connected/)).toBeInTheDocument());
      expect(input.value).toBe('what is wrong here?');
      expect(screen.getByText('screenshot.png')).toBeInTheDocument();
    });

    it('recovers a refused draft and its file only in the original room, preserving the other draft', async () => {
      let refuse: (result: SendResult) => void = () => {};
      const onSend = vi.fn().mockReturnValue(new Promise<SendResult>((resolve) => { refuse = resolve; }));
      const { rerender } = render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'for the first room' } });
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(onSend).toHaveBeenCalled());

      roomMock.value = 'agent:other:main';
      rerender(<InputBar onSend={onSend} isGenerating />);
      fireEvent.input(input, { target: { value: 'for the second room' } });
      pick(fileOf('notes.pdf', 'application/pdf', 100));
      await act(async () => { refuse({ ok: false, error: 'Not connected' }); });

      await waitFor(() => expect(screen.queryByText('report.pdf')).not.toBeInTheDocument());
      expect(input.value).toBe('for the second room');
      expect(screen.queryByText(/did not take this message/)).not.toBeInTheDocument();
      roomMock.value = 'agent:main:main';
      rerender(<InputBar onSend={onSend} />);
      expect(input.value).toBe('for the first room');
      expect(screen.getByText('report.pdf')).toBeInTheDocument();
      expect(screen.queryByText('notes.pdf')).not.toBeInTheDocument();
      expect(screen.getByText(/did not take this message: Not connected/)).toBeInTheDocument();
      roomMock.value = 'agent:other:main';
      rerender(<InputBar onSend={onSend} isGenerating />);
      expect(input.value).toBe('for the second room');
      expect(screen.getByText('notes.pdf')).toBeInTheDocument();
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    it('sends a message with files to its own chat when another one opens while the files are read', async () => {
      const toFirst = vi.fn(async () => ({ ok: true as const }));
      const toSecond = vi.fn();
      const { rerender } = render(<InputBar onSend={toFirst} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'for the first room' } });
      await waitFor(() => expect(fileInput().accept).toBe('*/*'));
      pick(fileOf('one.png', 'image/png', 1000));
      await waitFor(() => expect(screen.getByText('one.png')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));
      roomMock.value = 'agent:other:main';
      rerender(<InputBar onSend={toSecond} />);
      fireEvent.input(input, { target: { value: 'for the second room' } });

      await waitFor(() => expect(toFirst).toHaveBeenCalledOnce());
      expect(sentPayload(toFirst).descriptors.map(({ name }) => name)).toEqual(['one.png']);
      expect(toSecond).not.toHaveBeenCalled();
      expect(input.value).toBe('for the second room');

      roomMock.value = 'agent:main:main';
      rerender(<InputBar onSend={toFirst} />);
      expect(input.value).toBe('');
      expect(screen.queryByText('one.png')).toBeNull();
    });

    it('leaves a file attached in the other room alone when the first room\'s refusal arrives', async () => {
      let refuse: (result: SendResult) => void = () => {};
      const onSend = vi.fn().mockReturnValue(new Promise<SendResult>((resolve) => { refuse = resolve; }));
      const { rerender } = render(<InputBar onSend={onSend} />);
      pick(fileOf('report.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('report.pdf')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(onSend).toHaveBeenCalled());

      roomMock.value = 'agent:other:main';
      rerender(<InputBar onSend={onSend} isGenerating />);
      pick(fileOf('notes.pdf', 'application/pdf', 100));
      await waitFor(() => expect(screen.getByText('notes.pdf')).toBeInTheDocument());
      await act(async () => { refuse({ ok: false, error: 'Not connected' }); });

      await waitFor(() => expect(screen.queryByText('report.pdf')).not.toBeInTheDocument());
      expect(screen.getByText('notes.pdf')).toBeInTheDocument();
    });

    it('keeps what the operator typed while the send was out, after the message that came back', async () => {
      let refuse: (result: SendResult) => void = () => {};
      const onSend = vi.fn().mockReturnValue(new Promise<SendResult>((resolve) => { refuse = resolve; }));
      render(<InputBar onSend={onSend} />);
      const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: 'the first message' } });
      fireEvent.click(screen.getByLabelText('Send message'));
      await waitFor(() => expect(onSend).toHaveBeenCalled());

      fireEvent.input(input, { target: { value: 'a second thought' } });
      await act(async () => { refuse({ ok: false, error: 'Not connected' }); });

      await waitFor(() => expect(input.value).toBe('the first message\n\na second thought'));
      expect(input.selectionStart).toBe(input.value.length);
      expect(input.selectionEnd).toBe(input.value.length);
    });
  });

  describe('a Gateway that advertises no limits', () => {
    beforeEach(() => {
      policyMock.value = null;
      uploadConfig = { twoModeEnabled: true, inlineEnabled: true, fileReferenceEnabled: true, inlineAttachmentMaxMb: 1 };
    });

    it('stages a document through the server and lists it in the manifest, as before', async () => {
      const onSend = vi.fn();
      render(<InputBar onSend={onSend} />);
      await waitFor(() => expect(fileInput().accept).toBe('*/*'));
      pick(fileOf('notes.pdf', 'application/pdf', 400_000));
      await waitFor(() => expect(screen.getByText('notes.pdf')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      const payload = sentPayload(onSend);
      expect(payload.descriptors.map((d) => [d.mode, d.reference?.path])).toEqual([['file_reference', '/workspace/.temp/nerve-uploads/1-notes.pdf']]);
      expect(payload.gatewayFiles).toBeUndefined();
      expect(resolveCalls()).toHaveLength(1);
    });

    it('still stages an image by path when the Gateway advertises no limits', async () => {
      const onSend = vi.fn();
      render(<InputBar onSend={onSend} />);
      await waitFor(() => expect(fileInput().accept).toBe('*/*'));
      pick(fileOf('shot.png', 'image/png', 50_000));
      await waitFor(() => expect(screen.getByText('shot.png')).toBeInTheDocument());

      fireEvent.click(screen.getByLabelText('Send message'));

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      const payload = sentPayload(onSend);
      expect(payload.descriptors.map((d) => [d.mode, d.reference?.path])).toEqual([
        ['file_reference', '/workspace/.temp/nerve-uploads/1-shot.png'],
      ]);
      expect(payload.gatewayFiles).toBeUndefined();
      expect(resolveCalls()).toHaveLength(1);
    });

    it('still holds a document to the inline cap', async () => {
      render(<InputBar onSend={vi.fn()} />);
      await waitFor(() => expect(fileInput().accept).toBe('*/*'));

      pick(fileOf('too-big.zip', 'application/zip', 2 * MB));

      await waitFor(() => expect(screen.getByText(/too large to send as a browser upload/i)).toBeInTheDocument());
    });
  });

  describe('with uploads turned off on the server', () => {
    it('attaches nothing, whatever the Gateway allows', async () => {
      uploadConfig = { twoModeEnabled: false, inlineEnabled: false, fileReferenceEnabled: false, inlineAttachmentMaxMb: 4 };
      render(<InputBar onSend={vi.fn()} />);
      await waitFor(() => expect(vi.mocked(global.fetch)).toHaveBeenCalled());
      await act(async () => { await Promise.resolve(); });

      pick(fileOf('report.pdf', 'application/pdf', 100));

      await waitFor(() => expect(screen.getByText(/Uploads are disabled by configuration/)).toBeInTheDocument());
      expect(screen.queryByText('report.pdf')).not.toBeInTheDocument();
    });
  });
});
