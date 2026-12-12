import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ root: '', head: 'a'.repeat(40), next: 'b'.repeat(40) }));
vi.mock('./installer.js', () => ({ checkoutRevision: () => fixture.head }));
vi.mock('node:child_process', () => ({ execFileSync: () => fixture.next }));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: () => fixture.root,
}));

describe('interrupted update recovery', () => {
  beforeEach(() => {
    vi.resetModules();
    fixture.root = mkdtempSync(join(tmpdir(), 'nerve-snapshot-'));
    fixture.head = 'a'.repeat(40);
    fixture.next = 'b'.repeat(40);
    writeFileSync(join(fixture.root, 'package.json'), '{"version":"1.0.0"}');
  });
  afterEach(() => rmSync(fixture.root, { recursive: true, force: true }));

  it.each([true, false])('recovers only the revision actually left behind (moved=%s)', async moved => {
    const { createSnapshot, publishSnapshot, reconcileCheckout, loadSnapshot } = await import('./snapshot.js');
    createSnapshot(fixture.root, 'v2');
    fixture.head = fixture.next;
    publishSnapshot(fixture.root);
    fixture.next = 'c'.repeat(40);
    createSnapshot(fixture.root, 'v3');
    if (moved) fixture.head = fixture.next;
    expect(reconcileCheckout(fixture.root)).toBe(moved);
    expect(loadSnapshot()?.ref).toBe((moved ? 'b' : 'a').repeat(40));
    expect(reconcileCheckout(fixture.root)).toBe(false);
  });
});
