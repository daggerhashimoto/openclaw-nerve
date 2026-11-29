import { describe, expect, it } from 'vitest';
import type { GranularAgentState } from '@/types';
import {
  getSessionPaneState,
  getStatusBadgeClasses,
  getStatusBadgeText,
  getStatusMeta,
  getStatusPaneState,
  nextGranularState,
} from './statusUtils';

const at = (state: Omit<GranularAgentState, 'since'>): GranularAgentState => ({ since: 0, ...state });

describe('statusUtils', () => {
  it('maps granular states to pane states', () => {
    expect(getStatusPaneState(at({ status: 'THINKING' }))).toBe('live');
    expect(getStatusPaneState(at({ status: 'STREAMING' }))).toBe('live');
    expect(getStatusPaneState(at({ status: 'THINKING', toolName: 'exec' }))).toBe('live');
    expect(getStatusPaneState(at({ status: 'ERROR' }))).toBe('error');
    expect(getStatusPaneState(at({ status: 'DONE' }))).toBe('off');
    expect(getStatusPaneState(at({ status: 'IDLE' }))).toBe('off');
  });

  it('uses plain sentence-case text instead of caps badges', () => {
    expect(getStatusBadgeText(at({ status: 'THINKING' }))).toBe('thinking');
    expect(getStatusBadgeText(at({ status: 'STREAMING', toolName: 'web_search' }))).toBe('web_search');
    expect(getStatusBadgeText(at({ status: 'IDLE' }))).toBe('idle');
  });

  it('returns text colours without pulsing pill classes', () => {
    expect(getStatusBadgeClasses(at({ status: 'STREAMING' }))).toBe('text-live-text');
    expect(getStatusBadgeClasses(at({ status: 'ERROR' }))).toBe('text-destructive');
    expect(getStatusBadgeClasses(at({ status: 'DONE' }))).toBe('text-muted-foreground');
    for (const status of ['IDLE', 'THINKING', 'STREAMING', 'DONE', 'ERROR'] as const) {
      expect(getStatusBadgeClasses(at({ status }))).not.toMatch(/animate-pulse|bg-/);
    }
  });

  it('resolves a session pane: error beats live beats waiting on you', () => {
    expect(getSessionPaneState({ running: true })).toBe('live');
    expect(getSessionPaneState({ running: false, unread: true })).toBe('operator');
    expect(getSessionPaneState({ running: false })).toBe('off');
    expect(getSessionPaneState({ running: true, unread: true, granularStatus: at({ status: 'ERROR' }) })).toBe('error');
    expect(getSessionPaneState({ running: true, unread: true, granularStatus: at({ status: 'STREAMING' }) })).toBe('live');
    expect(getSessionPaneState({ running: false, unread: true, granularStatus: at({ status: 'DONE' }) })).toBe('operator');
    expect(getSessionPaneState({ running: true, granularStatus: at({ status: 'IDLE' }) })).toBe('off');
  });
});

describe('getStatusMeta', () => {
  it('names the tool and what it does, or the status word', () => {
    expect(getStatusMeta(at({ status: 'THINKING', toolName: 'read', toolDescription: 'Reading src/types.ts' })))
      .toEqual({ name: 'read', text: 'Reading src/types.ts' });
    expect(getStatusMeta(at({ status: 'THINKING', toolName: 'exec' }))).toEqual({ name: 'exec', text: '' });
    expect(getStatusMeta(at({ status: 'THINKING' }))).toEqual({ text: 'thinking' });
    expect(getStatusMeta(at({ status: 'STREAMING' }))).toEqual({ text: 'streaming' });
  });
});

describe('nextGranularState', () => {
  const call = (toolDescription?: string, toolName = 'read') => at({ status: 'THINKING', toolName, toolDescription });

  it('counts every tool start, also a second call to the same tool', () => {
    const first = nextGranularState(at({ status: 'THINKING' }), call('Reading a.ts'), true);
    expect(first).toMatchObject({ toolName: 'read', toolDescription: 'Reading a.ts', toolSeq: 1 });
    // The result comes back, then the same tool is called again with the same words
    const result = nextGranularState(first!, at({ status: 'THINKING' }));
    expect(result?.toolSeq).toBe(1);
    expect(result?.toolName).toBeUndefined();
    const second = nextGranularState(result!, call('Reading a.ts'));
    expect(second?.toolSeq).toBe(2);
    // Two starts in a row with no result between still differ, and so does the next description
    const third = nextGranularState(second!, call('Reading b.ts'));
    expect(third).toMatchObject({ toolSeq: 3, toolDescription: 'Reading b.ts' });
    const fourth = nextGranularState(third!, call('Reading b.ts'));
    expect(fourth?.toolSeq).toBe(4);
  });

  it('skips a state that changes nothing the row shows', () => {
    const thinking = nextGranularState(undefined, at({ status: 'THINKING' }), true)!;
    expect(nextGranularState(thinking, at({ status: 'THINKING' }))).toBeNull();
    const streaming = nextGranularState(thinking, at({ status: 'STREAMING' }))!;
    expect(streaming.status).toBe('STREAMING');
    expect(nextGranularState(streaming, at({ status: 'STREAMING' }))).toBeNull();
    // The count rides along through the text that follows a call, so it is no change either
    const afterCall = nextGranularState(nextGranularState(thinking, call('Reading a.ts'))!, at({ status: 'STREAMING' }))!;
    expect(afterCall.toolSeq).toBe(1);
    expect(nextGranularState(afterCall, at({ status: 'STREAMING' }))).toBeNull();
  });

  it('starts the count over with a run, and after a run that finished', () => {
    const running = nextGranularState(nextGranularState(undefined, at({ status: 'THINKING' }), true)!, call('Reading a.ts'))!;
    const again = nextGranularState(running, call('Reading b.ts'))!;
    expect(again.toolSeq).toBe(2);
    // A run start resets it, even while the session still shows a tool
    const restarted = nextGranularState(again, at({ status: 'THINKING' }), true)!;
    expect(restarted.toolSeq).toBeUndefined();
    expect(nextGranularState(restarted, call('Reading c.ts'))?.toolSeq).toBe(1);
    // A terminal state drops it, and a tool that follows one is the first of a new run
    const done = nextGranularState(again, at({ status: 'DONE' }))!;
    expect(done.toolSeq).toBeUndefined();
    expect(nextGranularState(done, call('Reading d.ts'))?.toolSeq).toBe(1);
  });
});
