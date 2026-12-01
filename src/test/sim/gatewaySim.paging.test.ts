import { describe, it, expect } from 'vitest';
import { SimGateway } from './gatewaySim';

/** Ask the simulated gateway one question and take its answer. */
async function ask(gateway: SimGateway, params: Record<string, unknown>) {
  const answer = gateway.rpc('chat.history', params);
  gateway.handleOne();
  gateway.answerOne();
  gateway.deliverNext();
  return answer as Promise<{ messages: Array<{ __openclaw: { id: string } }>; olderCursor?: string; hasMore?: boolean }>;
}

const entry = (id: string, text: string) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: 1,
  __openclaw: { id },
});

describe('the simulated gateway\'s page budget', () => {
  it('counts the bytes of an entry as UTF-8, not UTF-16 units', async () => {
    const gateway = new SimGateway(1, [], { defaultMaxBytes: 450 });
    // 100 characters of two bytes each: two of them are under the budget as UTF-16 units and over it as bytes
    gateway.transcript.push(entry('a', 'é'.repeat(100)) as never, entry('b', 'é'.repeat(100)) as never);
    expect(JSON.stringify(gateway.transcript).length).toBeLessThan(450);
    expect(new TextEncoder().encode(JSON.stringify(gateway.transcript)).length).toBeGreaterThan(450);

    const page = await ask(gateway, { sessionKey: 'k', limit: 100 });
    expect(page.messages.map((m) => m.__openclaw.id)).toEqual(['b']);
    expect(page.olderCursor).toBeDefined();
  });

  it('always gives an entry, however large, and takes the page before it with the cursor', async () => {
    const gateway = new SimGateway(1, [], { defaultMaxBytes: 100 });
    gateway.transcript.push(entry('a', 'x'.repeat(300)) as never, entry('b', 'y'.repeat(300)) as never);
    const first = await ask(gateway, { sessionKey: 'k', limit: 100 });
    expect(first.messages.map((m) => m.__openclaw.id)).toEqual(['b']);
    const second = await ask(gateway, { sessionKey: 'k', limit: 100, cursor: first.olderCursor });
    expect(second.messages.map((m) => m.__openclaw.id)).toEqual(['a']);
    expect(second.olderCursor).toBeUndefined();
  });
});
