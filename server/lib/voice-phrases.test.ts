import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('voice-phrases store', () => {
  let tmpDir: string;
  let phrasesPath: string;
  const origEnv = process.env.NERVE_VOICE_PHRASES_PATH;

  beforeEach(() => {
    vi.resetModules();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-voice-phrases-'));
    phrasesPath = path.join(tmpDir, 'voice-phrases.json');
    process.env.NERVE_VOICE_PHRASES_PATH = phrasesPath;
  });

  afterEach(() => {
    if (origEnv === undefined) {
      delete process.env.NERVE_VOICE_PHRASES_PATH;
    } else {
      process.env.NERVE_VOICE_PHRASES_PATH = origEnv;
    }
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes atomically and does not mutate cache if disk write fails', async () => {
    const mod = await import('./voice-phrases.js');
    mod.setLanguagePhrases('en', { stopPhrases: ['send'], cancelPhrases: ['cancel'] });
    expect(mod.getLanguagePhrases('en')?.stopPhrases).toEqual(['send']);

    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    expect(() =>
      mod.setLanguagePhrases('en', { stopPhrases: ['corrupted'], cancelPhrases: ['cancel'] }),
    ).toThrow('disk full');
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(mod.getLanguagePhrases('en')?.stopPhrases).toEqual(['send']);
  });
});
