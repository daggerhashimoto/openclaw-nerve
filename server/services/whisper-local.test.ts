/** Tests for local Whisper model management, safe temp files, and context synchronization. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('setWhisperModel', () => {
  let modelDir: string;

  beforeEach(() => {
    vi.resetModules();
    modelDir = mkdtempSync(join(tmpdir(), 'nerve-whisper-models-'));
    vi.doMock('../lib/config.js', () => ({
      config: { whisperModel: 'base', whisperModelDir: modelDir, language: 'en' },
    }));
    vi.doMock('@fugood/whisper.node', () => ({ initWhisper: vi.fn() }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(modelDir, { recursive: true, force: true });
  });

  it('reports the switch right away for a model that is already downloaded', async () => {
    writeFileSync(join(modelDir, 'ggml-tiny.bin'), 'model');
    const { setWhisperModel, getActiveModel } = await import('./whisper-local.js');
    const onSwitched = vi.fn(async () => {});

    const result = await setWhisperModel('tiny', onSwitched);

    expect(result).toMatchObject({ ok: true });
    expect(result.downloading).toBeUndefined();
    expect(getActiveModel()).toBe('tiny');
    expect(onSwitched).toHaveBeenCalledWith('tiny');
  });

  it('rejects Object.prototype property names as model ids', async () => {
    const { setWhisperModel } = await import('./whisper-local.js');
    const result = await setWhisperModel('toString');
    expect(result.ok).toBe(false);
  });

  it('reports the switch only after a background download finishes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('model', { headers: { 'content-length': '5' } })));
    const { setWhisperModel, getActiveModel } = await import('./whisper-local.js');
    const onSwitched = vi.fn(async () => {});

    const result = await setWhisperModel('small', onSwitched);

    expect(result).toMatchObject({ ok: true, downloading: true });
    expect(onSwitched).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onSwitched).toHaveBeenCalledWith('small'));
    expect(getActiveModel()).toBe('small');
  });

  it('does not report a switch when the download fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    const { setWhisperModel, getActiveModel, getDownloadProgress } = await import('./whisper-local.js');
    const onSwitched = vi.fn(async () => {});

    await setWhisperModel('small', onSwitched);

    await vi.waitFor(() => expect(getDownloadProgress()?.error).toBe('HTTP 404'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onSwitched).not.toHaveBeenCalled();
    expect(getActiveModel()).toBe('base');
  });
});

describe('transcribeLocal safety and concurrency', () => {
  let modelDir: string;
  let victimDir: string;

  beforeEach(() => {
    vi.resetModules();
    modelDir = mkdtempSync(join(tmpdir(), 'nerve-whisper-models-'));
    victimDir = mkdtempSync(join(tmpdir(), 'nerve-whisper-victim-'));
    writeFileSync(join(modelDir, 'ggml-base.bin'), 'model-base');
    writeFileSync(join(modelDir, 'ggml-tiny.bin'), 'model-tiny');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(modelDir, { recursive: true, force: true });
    rmSync(victimDir, { recursive: true, force: true });
  });

  it('never interpolates attacker-controlled filenames into temp paths and uses async execFile', async () => {
    const victimPath = join(victimDir, 'secret.env');
    writeFileSync(victimPath, 'KEEP_ME=1');

    const seenInputPaths: string[] = [];
    const execFileMock = vi.fn(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => {
        const inputArg = args[1];
        const outputArg = args[args.length - 1];
        seenInputPaths.push(inputArg);
        writeFileSync(outputArg, 'wav-data');
        cb(null, '', '');
      },
    );
    const execFileSyncMock = vi.fn((_cmd: string, args: string[]) => {
      if (args[0] === '-version') return Buffer.from('ffmpeg version 7');
      throw new Error('convertToWav must not call execFileSync');
    });

    vi.doMock('../lib/config.js', () => ({
      config: { whisperModel: 'base', whisperModelDir: modelDir, language: 'en' },
    }));
    vi.doMock('node:child_process', () => ({
      execFile: execFileMock,
      execFileSync: execFileSyncMock,
      execSync: vi.fn(() => {
        throw new Error('no gpu');
      }),
    }));
    vi.doMock('@fugood/whisper.node', () => ({
      initWhisper: vi.fn(async () => ({
        transcribeFile: vi.fn(() => ({
          promise: Promise.resolve({ isAborted: false, result: 'hello world' }),
        })),
        release: vi.fn(async () => {}),
      })),
    }));

    const { transcribeLocal } = await import('./whisper-local.js');
    const traversalName = `/../../../../../../../../..${victimPath}`;
    const res = await transcribeLocal(Buffer.from('attacker-bytes'), traversalName, 'en', 'audio/webm;codecs=opus');

    expect(res).toEqual({ ok: true, text: 'hello world' });
    expect(existsSync(victimPath)).toBe(true);
    expect(readFileSync(victimPath, 'utf8')).toBe('KEEP_ME=1');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(seenInputPaths).toHaveLength(1);
    expect(dirname(seenInputPaths[0])).toBe(tmpdir());
    expect(basename(seenInputPaths[0])).toMatch(/^nerve-stt-in-[0-9a-f-]+\.webm$/);
  });

  it('drains active transcriptions before releasing context during model switch', async () => {
    const events: string[] = [];
    let finishTranscribe!: () => void;
    const transcribeGate = new Promise<void>((resolve) => {
      finishTranscribe = resolve;
    });
    let transcribeStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      transcribeStarted = resolve;
    });

    vi.doMock('../lib/config.js', () => ({
      config: { whisperModel: 'base', whisperModelDir: modelDir, language: 'en' },
    }));
    vi.doMock('node:child_process', () => ({
      execFile: vi.fn(
        (
          _cmd: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null) => void,
        ) => {
          writeFileSync(args[args.length - 1], 'wav');
          cb(null);
        },
      ),
      execFileSync: vi.fn(() => Buffer.from('ffmpeg version 7')),
      execSync: vi.fn(() => {
        throw new Error('no gpu');
      }),
    }));
    vi.doMock('@fugood/whisper.node', () => ({
      initWhisper: vi.fn(async () => ({
        transcribeFile: vi.fn(() => ({
          promise: (async () => {
            events.push('transcribe:start');
            transcribeStarted();
            await transcribeGate;
            events.push('transcribe:end');
            return { isAborted: false, result: 'done' };
          })(),
        })),
        release: vi.fn(async () => {
          events.push('context:release');
        }),
      })),
    }));

    const { transcribeLocal, setWhisperModel } = await import('./whisper-local.js');

    const transcribePromise = transcribeLocal(Buffer.from('audio'), 'clip.webm', 'en');
    await startedGate;

    const switchPromise = setWhisperModel('tiny');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['transcribe:start']);

    finishTranscribe();
    const [txRes, swRes] = await Promise.all([transcribePromise, switchPromise]);

    expect(txRes).toEqual({ ok: true, text: 'done' });
    expect(swRes.ok).toBe(true);
    expect(events).toEqual(['transcribe:start', 'transcribe:end', 'context:release']);
  });

  it('releases stale context if model switches while initWhisper is in flight', async () => {
    let resolveInit!: (ctx: { transcribeFile: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }) => void;
    const staleRelease = vi.fn(async () => {});
    const freshRelease = vi.fn(async () => {});
    const initWhisperMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInit = resolve;
          }),
      )
      .mockImplementationOnce(async () => ({
        transcribeFile: vi.fn(() => ({
          promise: Promise.resolve({ isAborted: false, result: 'from-tiny' }),
        })),
        release: freshRelease,
      }));

    vi.doMock('../lib/config.js', () => ({
      config: { whisperModel: 'base', whisperModelDir: modelDir, language: 'en' },
    }));
    vi.doMock('node:child_process', () => ({
      execFile: vi.fn(
        (
          _cmd: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null) => void,
        ) => {
          writeFileSync(args[args.length - 1], 'wav');
          cb(null);
        },
      ),
      execFileSync: vi.fn(() => Buffer.from('ffmpeg version 7')),
      execSync: vi.fn(() => {
        throw new Error('no gpu');
      }),
    }));
    vi.doMock('@fugood/whisper.node', () => ({
      initWhisper: initWhisperMock,
    }));

    const { transcribeLocal, setWhisperModel, getActiveModel } = await import('./whisper-local.js');

    const firstTx = transcribeLocal(Buffer.from('audio'), 'clip.webm', 'en');
    await vi.waitFor(() => expect(initWhisperMock).toHaveBeenCalledTimes(1));

    const switchPromise = setWhisperModel('tiny');
    resolveInit({
      transcribeFile: vi.fn(() => ({
        promise: Promise.resolve({ isAborted: false, result: 'from-base' }),
      })),
      release: staleRelease,
    });

    const [swRes, txRes] = await Promise.all([switchPromise, firstTx]);
    expect(swRes.ok).toBe(true);
    expect(getActiveModel()).toBe('tiny');
    expect(staleRelease).toHaveBeenCalledTimes(1);
    expect(txRes).toEqual({ ok: true, text: 'from-tiny' });
    expect(freshRelease).not.toHaveBeenCalled();
  });
});
