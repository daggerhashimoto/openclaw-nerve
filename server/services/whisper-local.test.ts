/** Tests for switching the local Whisper model at runtime. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('setWhisperModel', () => {
  let modelDir: string;

  beforeEach(() => {
    vi.resetModules();
    modelDir = mkdtempSync(join(tmpdir(), 'nerve-whisper-models-'));
    vi.doMock('../lib/config.js', () => ({
      config: { whisperModel: 'base', whisperModelDir: modelDir },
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
