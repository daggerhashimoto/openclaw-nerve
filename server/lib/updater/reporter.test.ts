import { EventEmitter } from 'node:events';
import { describe, expect, it, vi, beforeEach } from 'vitest';

class FakeReadline extends EventEmitter {
  questionCallback: ((answer: string) => void) | null = null;
  closed = false;

  question(_prompt: string, cb: (answer: string) => void): void {
    this.questionCallback = cb;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

let activeRl: FakeReadline;
const createInterfaceMock = vi.fn(() => {
  activeRl = new FakeReadline();
  return activeRl;
});

vi.mock('node:readline', () => ({
  createInterface: createInterfaceMock,
}));

const { createReporter } = await import('./reporter.js');

describe('createReporter confirm()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes prompts to process.stderr and resolves true on y', async () => {
    const reporter = createReporter(false);
    const pending = reporter.confirm('Continue?');

    expect(createInterfaceMock).toHaveBeenCalledWith({
      input: process.stdin,
      output: process.stderr,
    });
    activeRl.questionCallback?.('y');
    await expect(pending).resolves.toBe(true);
    expect(activeRl.closed).toBe(true);
  });

  it('resolves false on EOF (close event without answer) instead of hanging', async () => {
    const reporter = createReporter(false);
    const pending = reporter.confirm('Continue?');

    activeRl.close();
    await expect(pending).resolves.toBe(false);
  });
});
