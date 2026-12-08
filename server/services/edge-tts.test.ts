import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

class MockWebSocket extends EventEmitter {
  static instances: MockWebSocket[] = [];
  close = vi.fn();
  send = vi.fn((_msg: string, _opts: unknown, cb?: (err?: Error) => void) => {
    cb?.();
  });
  constructor() {
    super();
    MockWebSocket.instances.push(this);
  }
}

describe('edge-tts WebSocket close handling', () => {
  beforeEach(() => {
    vi.resetModules();
    MockWebSocket.instances = [];
    vi.doMock('ws', () => ({ WebSocket: MockWebSocket }));
    vi.doMock('../lib/tts-config.js', () => ({
      resolveEdgeTTSVoice: () => ({ voice: 'en-US-AriaNeural' }),
      getTTSConfig: () => ({ edge: { voice: 'en-US-AriaNeural' } }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects immediately when the WebSocket closes before turn.end instead of waiting 30s', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { synthesizeEdge } = await import('./edge-tts.js');
    const promise = synthesizeEdge('Hello world');

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    ws.emit('open');
    ws.emit('close', 1006, Buffer.from('upstream closed'));

    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.message).toContain('closed before turn.end');
    }

    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('resolves audio when turn.end arrives before close', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { synthesizeEdge } = await import('./edge-tts.js');
    const promise = synthesizeEdge('Hello world');

    const ws = MockWebSocket.instances[0];
    ws.emit('open');
    ws.emit('message', Buffer.concat([Buffer.from('header\r\nPath:audio\r\n'), Buffer.from('MP3DATA')]), true);
    ws.emit('message', Buffer.from('Path:turn.end\r\n'), false);
    ws.emit('close', 1000, Buffer.alloc(0));

    const result = await promise;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.buf.toString('utf8')).toBe('MP3DATA');
    }

    logSpy.mockRestore();
  });
});
