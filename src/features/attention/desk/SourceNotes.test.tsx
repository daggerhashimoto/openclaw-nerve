import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NOT_CONNECTED } from '../briefCopy';
import type { AttentionSources, SourceStatus } from '../types';
import { InDesk } from './InDesk';
import { SourceNotes } from './SourceNotes';
import { loadingWords } from './sourceWords';
import { testEnv } from './testEnv';

const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const LIVE: SourceStatus = { state: 'live', checkedAt: NOW };
const sources = (over: Partial<AttentionSources> = {}): AttentionSources => ({ tasks: LIVE, proposals: LIVE, crons: LIVE, sessions: LIVE, approvals: LIVE, asks: LIVE, ...over });
const failed = (error?: string): SourceStatus => ({ state: 'error', error });

function show(over: Partial<ComponentProps<typeof SourceNotes>> = {}) {
  const env = testEnv();
  const onRetry = vi.fn();
  render(
    <InDesk env={env}>
      <SourceNotes
        sources={sources()} cronRuns={LIVE} later={LIVE} seen={LIVE} summariesFailed={false} pluginsFailed={false}
        offline={false} lostSince={null} now={NOW} onRetry={onRetry} {...over}
      />
    </InDesk>,
  );
  return { env, onRetry, line: () => screen.queryByTestId('attention-source-line') };
}

describe('what could not be read', () => {
  it('is not mentioned while everything was', () => {
    expect(show().line()).toBeNull();
  });

  it('is named with its reason, each source by itself, with the way to where it lives', () => {
    const { env, line } = show({ sources: sources({ tasks: failed('HTTP 500'), crons: failed() }), later: failed('down'), summariesFailed: true, pluginsFailed: true });
    expect(line()).toHaveTextContent('Tasks (HTTP 500), crons, chats, requests of plugins and what is set aside (down) could not be read, so something may be missing here.');
    fireEvent.click(screen.getByRole('button', { name: 'Open Tasks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Crons' }));
    expect(env.onOpen).toHaveBeenCalledWith({ type: 'source', source: 'tasks' });
    expect(env.onOpen).toHaveBeenCalledWith({ type: 'source', source: 'crons' });
  });

  it('names the history of the crons only when their list is there', () => {
    const first = show({ cronRuns: failed('Health ping') });
    expect(first.line()).toHaveTextContent('Cron runs (Health ping) could not be read');
    document.body.innerHTML = '';
    expect(show({ cronRuns: failed(), sources: sources({ crons: failed() }) }).line()).not.toHaveTextContent('cron runs');
  });

  it('says of the agents how old the list is, and tries again', () => {
    const { line, onRetry } = show({ agentsError: 'The agents could not be read', agentsReadAt: NOW - 5 * 60_000 });
    expect(line()).toHaveTextContent('The agents could not be read. This is the list from 14:55. Try again');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('is one line for all of them when the line is down or the browser is offline', () => {
    show({ lostSince: NOW - 60_000, sources: sources({ sessions: failed(NOT_CONNECTED), tasks: failed('HTTP 500') }) });
    expect(screen.getByRole('status')).toHaveTextContent(/^Not connected since 14:59\. This is what was last known\.$/);
    document.body.innerHTML = '';
    show({ offline: true, lostSince: NOW });
    expect(screen.getByRole('status')).toHaveTextContent(/^You are offline\. This is what was last known\.$/);
  });

  it('is not said of a source that only waits for the line', () => {
    expect(show({ sources: sources({ sessions: failed(NOT_CONNECTED), approvals: failed(NOT_CONNECTED) }) }).line()).toBeNull();
  });

  it('says that tasks are off, once', () => {
    expect(show({ sources: sources({ tasks: { state: 'off' }, proposals: { state: 'off' } }) }).line()).toHaveTextContent(/^Tasks are turned off\.$/);
  });
});

describe('what is still being read', () => {
  it('is named, and proposals only where there are tasks', () => {
    const loading: SourceStatus = { state: 'loading' };
    expect(loadingWords(sources())).toBeUndefined();
    expect(loadingWords(sources({ tasks: loading, approvals: loading, sessions: loading }))).toBe('Loading tasks, agents and commands to allow.');
    expect(loadingWords(sources({ tasks: { state: 'off' }, proposals: loading }))).toBeUndefined();
  });
});
