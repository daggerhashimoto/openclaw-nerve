// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('node-pty', () => ({ default: {}, spawn: vi.fn() }));

const { default: app } = await import('./app.js');

describe('CORS policy', () => {
  it('lets an allowed origin send the run window header, and no other origin', async () => {
    const preflight = (origin: string) => app.request('/api/crons/job-1/runs', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-nerve-run-since' },
    });
    const allowed = await preflight('http://localhost:3080');
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:3080');
    expect(allowed.headers.get('access-control-allow-headers')?.toLowerCase().split(/,\s*/)).toContain('x-nerve-run-since');
    expect((await preflight('https://example.com')).headers.get('access-control-allow-origin')).toBeNull();
  });
});
