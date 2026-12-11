/** The day-brief slot on a gateway that writes no brief (no `agent`): no slot, so no Show/Hide control. */
import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishGatewayMethods } from '@/lib/gatewayMethods';
import { TodayView, type TodayParts } from './TodayView';
import { createInlineReplies } from '../useInlineReplies';
import { buildBoard } from '../buildBoard';

const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const LIVE = { state: 'live' as const, checkedAt: NOW };
const SOURCES = { tasks: LIVE, proposals: LIVE, crons: LIVE, sessions: LIVE };
const rpc = vi.fn(async () => ({}));
const subscribe = vi.fn(() => () => {});

vi.mock('../useAttentionSummaries', () => ({ useAttentionSummaries: () => ({}) }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ connectionState: 'connected', rpc, subscribe }) }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => ({ sessions: [], agentStatus: {}, busyState: {} }) }));
vi.mock('@/features/questions/QuestionsContext', () => ({ useQuestionsContext: () => null }));

function Harness() {
  const [store] = useState(() => createInlineReplies({ rpc, subscribe } as unknown as Parameters<typeof createInlineReplies>[0]));
  const board = buildBoard({
    now: NOW, lastLook: null, tasks: [], proposals: [], crons: [], cronRuns: [], sessions: [],
    agentStatus: {}, busyState: {}, sources: SOURCES, summaries: {}, agentNames: new Map(), seen: new Set(),
  } as unknown as Parameters<typeof buildBoard>[0]);
  return (
    <TodayView
      active compact={false} now={NOW} agentNames={new Map()}
      replies={{ store, connected: true, connecting: false, nameOf: (key: string) => key }}
      disconnectedSince={null} onOpen={() => {}} onRefresh={() => {}} refreshSignal={0}
      tasks={[]} crons={[]} sessions={[]} sources={SOURCES} agentStatus={{}} busyState={{}}
      board={board} counts={{ failing: 0, waiting: 0 }} summaries={{}}
      cronRuns={{ runs: {}, status: LIVE }}
      render={(parts: TodayParts) => <span data-testid="no-paragraph">{String(parts.noParagraph)}</span>}
    />
  );
}

describe('TodayView day-brief slot on a partial gateway (review thread 4)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  });
  afterEach(() => {
    act(() => publishGatewayMethods(null));
    vi.unstubAllGlobals();
  });

  it('has no slot when the gateway lists no agent method', async () => {
    act(() => publishGatewayMethods(new Set(['chat.send', 'sessions.list'])));
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('no-paragraph')).toHaveTextContent('true'));
  });

  it.each([['lists agent', new Set(['chat.send', 'sessions.list', 'agent'])], ['sends no list', null]])('keeps the slot while a brief may come when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    render(<Harness />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByTestId('no-paragraph')).toHaveTextContent('false');
  });
});
