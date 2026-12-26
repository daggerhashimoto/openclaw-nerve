/** What a part of the Desk is drawn with in a test: an environment that knows two agents and keeps what it was asked. */
import { vi } from 'vitest';
import { createInlineReplies } from '../useInlineReplies';
import type { DeskEnv, DeskPerson } from './deskEnv';

const PEOPLE: Record<string, DeskPerson> = {
  scout: { id: 'scout', name: 'Scout', letters: 'S' },
  forge: { id: 'forge', name: 'Forge', letters: 'F' },
};

export function testEnv(overrides: Partial<DeskEnv> = {}): DeskEnv {
  return {
    compact: false,
    actions: { kanbanEnabled: true, onDone: vi.fn(), connected: true },
    replies: {
      store: createInlineReplies({ rpc: vi.fn(async () => ({})), subscribe: () => () => {} }),
      connected: true,
      connecting: false,
      nameOf: (key) => PEOPLE[key.split(':')[1]]?.name,
    },
    onOpen: vi.fn(),
    showChat: vi.fn(),
    chatOpen: null,
    person: (id) => (id ? PEOPLE[id] : undefined),
    chatOf: (key) => ({ title: PEOPLE[key.split(':')[1]]?.name ?? key, kind: 'Chat', main: key.endsWith(':main') }),
    ...overrides,
  };
}
