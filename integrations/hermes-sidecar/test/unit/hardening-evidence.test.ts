/**
 * Security hardening: the captured behaviour the threat model (docs/security.md) rests on, pinned to its fixture.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SseParser } from '../../src/hermes/sse.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('Hermes approvals in its default smart mode', () => {
  it('ran rm -r with no approval.request on the run stream, so Nerve had nothing to show', () => {
    const parser = new SseParser();
    const events = parser.push(readFileSync(path.join(here, '../fixtures/security-approvals-smartmode-autoapproved.sse'), 'utf8'))
      .map((m) => JSON.parse(m.data) as { event: string; tool?: string; preview?: string; error?: boolean });
    parser.end();
    expect(events.map((e) => e.event)).toEqual(['tool.started', 'tool.completed', 'message.delta', 'message.delta', 'message.delta', 'run.completed']);
    expect(events[0]).toMatchObject({ tool: 'terminal', preview: expect.stringMatching(/^rm -r /) });
    expect(events[1]).toMatchObject({ tool: 'terminal', error: false });
    expect(events.some((e) => e.event.startsWith('approval.'))).toBe(false);
  });
});
