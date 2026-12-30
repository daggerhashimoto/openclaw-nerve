/* @vitest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { rasterImageType, readFileHead } from './raster-image.js';

const box = (size: number, ...brands: string[]) => {
  const head = Buffer.alloc(size);
  head.writeUInt32BE(size, 0);
  head.write(`ftyp${brands[0]}`, 4, 'latin1');
  brands.slice(1).forEach((brand, index) => head.write(brand, 16 + index * 4, 'latin1'));
  return head;
};

describe('rasterImageType', () => {
  it.each([
    ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])],
    ['image/gif', Buffer.from('GIF87a..')],
    ['image/gif', Buffer.from('GIF89a..')],
    ['image/webp', Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1')],
    ['image/avif', box(20, 'avif', 'mif1')],
    ['image/avif', box(24, 'mif1', 'miaf', 'avif')],
  ])('reads %s from its first bytes', (type, head) => {
    expect(rasterImageType(head)).toBe(type);
  });

  it.each([
    ['nothing', Buffer.alloc(0)],
    ['a cut PNG signature', Buffer.from([0x89, 0x50, 0x4e])],
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['HTML', Buffer.from('<!doctype html><script>alert(1)</script>')],
    ['a WAV file', Buffer.from('RIFF\x10\0\0\0WAVEfmt ', 'latin1')],
    ['an MP4 file', box(20, 'isom', 'mp42')],
    ['a HEIC file', box(24, 'heic', 'mif1', 'heic')],
    ['a brand after the end of its box', Buffer.concat([box(16, 'isom'), Buffer.from('avif')])],
  ])('takes %s for no image', (_, head) => {
    expect(rasterImageType(head)).toBeNull();
  });
});

describe('readFileHead', () => {
  it('reads the start of a file, and all of a short one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-raster-'));
    try {
      fs.writeFileSync(path.join(dir, 'long'), Buffer.alloc(500, 1));
      fs.writeFileSync(path.join(dir, 'short'), 'abc');
      expect(await readFileHead(path.join(dir, 'long'))).toHaveLength(64);
      expect((await readFileHead(path.join(dir, 'short'))).toString()).toBe('abc');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
