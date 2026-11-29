import { describe, expect, it } from 'vitest';
import { isAudioFile, isRawAssetFile, isVideoFile } from './fileTypes';

describe('media file types', () => {
  it('tells video from audio by extension, in any case', () => {
    for (const name of ['clip.mp4', 'CLIP.MOV', 'screen.webm', 'film.mkv', 'old.m4v']) {
      expect(isVideoFile(name)).toBe(true);
      expect(isAudioFile(name)).toBe(false);
    }
    for (const name of ['song.mp3', 'memo.M4A', 'take.wav', 'speech.opus', 'track.flac', 'loop.ogg']) {
      expect(isAudioFile(name)).toBe(true);
      expect(isVideoFile(name)).toBe(false);
    }
  });

  it('counts media with images and PDFs as files their viewers load raw', () => {
    for (const name of ['photo.png', 'spec.pdf', 'clip.mp4', 'song.mp3']) {
      expect(isRawAssetFile(name)).toBe(true);
    }
    for (const name of ['notes.md', 'main.ts', 'Makefile', 'archive.zip']) {
      expect(isRawAssetFile(name)).toBe(false);
    }
  });
});
