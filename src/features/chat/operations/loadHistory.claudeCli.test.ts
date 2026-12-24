/**
 * A Claude CLI agent's transcript (a session that runs `claude-cli/...`).
 *
 * Claude Code records tool calls its own way, and OpenClaw mirrors the entries:
 * each call is an assistant entry of its own (`toolcall`, lowercase, one entry per
 * parallel call); a call that stands alone holds its result in the same entry
 * (`[toolcall, tool_result]`); results of parallel calls come back later as `user`
 * entries (`tool_result`, naming the call by `tool_use_id` and the tool by `name`);
 * a ToolSearch result is `tool_reference` parts, not text; reasoning is a
 * `thinking` block with no text. Nerve used to read none of this: each call was an
 * empty reply bubble and each result a "tool result" row with no tool.
 *
 * The fixtures keep the real field names and nesting, with invented text.
 */
import { describe, it, expect } from 'vitest';
import type { ChatMessage, ChatEventPayload } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { isBlankAssistantRow } from '@/features/chat/types';
import { mergeFinalMessages } from '@/hooks/useChatMessages';
import { filterMessage, processChatMessages, splitToolCallMessage } from './loadHistory';
import { mergeRecoveredTail } from './mergeRecoveredTail';
import { extractFinalMessages } from './streamEventHandler';

const T0 = Date.parse('2026-11-29T21:49:00Z');

/** A transcript entry as the gateway returns it from chat.history. */
function entry(id: string, second: number, message: Record<string, unknown>): ChatMessage {
  return {
    ...message,
    timestamp: T0 + second * 1000,
    __openclaw: { id, importedFrom: 'claude-cli', cliSessionId: 'cli-1', externalId: id },
  } as unknown as ChatMessage;
}

const cliModel = { api: 'anthropic-messages', provider: 'claude-cli', model: 'claude-opus-5-5', stopReason: 'tool_use' };

const prompt = (id: string, second: number, text: string) => entry(id, second, { role: 'user', content: text });
const assistant = (id: string, second: number, ...content: unknown[]) =>
  entry(id, second, { role: 'assistant', ...cliModel, content });
const userResults = (id: string, second: number, ...content: unknown[]) =>
  entry(id, second, { role: 'user', content });

const hiddenThinking = { type: 'thinking', thinking: '', signature: 'c2lnbmF0dXJl' };
const call = (id: string, name: string, args: Record<string, unknown>) =>
  ({ type: 'toolcall', id, name, caller: { type: 'direct' }, arguments: args });
const result = (id: string, name: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], name, ...extra });
const finalText = (id: string, second: number, text: string) =>
  entry(id, second, { role: 'assistant', ...cliModel, stopReason: 'stop', content: [{ type: 'text', text }] });

/** A row that shows nothing: no words, images or charts. */
const blankReplies = (rows: ChatMsg[]) => rows.filter(isBlankAssistantRow);

/** The turn the card was written from: three parallel calls, then their results as user entries. */
function parallelTurn(): ChatMessage[] {
  return [
    prompt('u-1', 0, 'yes on the live preview build'),
    assistant('t-1', 1, hiddenThinking),
    assistant('c-1', 2, call('toolu_a', 'mcp__openclaw__subagents', { action: 'list', recentMinutes: 30 })),
    assistant('c-2', 3, call('toolu_b', 'mcp__openclaw__sessions_search', { query: 'preview server port' })),
    assistant('c-3', 4, call('toolu_c', 'ToolSearch', { query: 'select:mcp__openclaw__gateway,mcp__openclaw__exec' })),
    userResults('r-1', 5, result('toolu_a', 'mcp__openclaw__subagents', '{"status":"ok","active":[]}')),
    userResults('r-2', 6, result('toolu_b', 'mcp__openclaw__sessions_search', '{"results":[]}')),
    userResults('r-3', 7, {
      type: 'tool_result',
      tool_use_id: 'toolu_c',
      name: 'ToolSearch',
      content: [
        { type: 'tool_reference', tool_name: 'mcp__openclaw__gateway' },
        { type: 'tool_reference', tool_name: 'mcp__openclaw__exec' },
      ],
    }),
    finalText('a-1', 8, 'The preview is up on the test port.'),
  ];
}

describe('claude-cli tool calls', () => {
  it('shows parallel calls and their user results as one group that names each tool and carries each result', () => {
    const rows = processChatMessages(parallelTurn());

    expect(rows.map((row) => row.role)).toEqual(['user', 'tool', 'assistant']);
    const group = rows[1];
    expect(group.html).toBe('Used 3 tools');
    expect(group.toolGroup?.map((entryRow) => entryRow.preview)).toEqual([
      'using subagents',
      'searching sessions: preview server port',
      'using ToolSearch: select:mcp__openclaw__gateway,mcp__openclaw__exec',
    ]);
    expect(group.toolGroup?.map((entryRow) => entryRow.result)).toEqual([
      '{"status":"ok","active":[]}',
      '{"results":[]}',
      'Loaded tools: gateway, exec',
    ]);
    expect(rows[2].rawText).toBe('The preview is up on the test port.');
    expect(rows.some((row) => row.role === 'toolResult')).toBe(false);
    expect(blankReplies(rows)).toEqual([]);
  });

  it('shows a lone call with its result in the same entry as one named tool row', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'what is in the folder'),
      assistant(
        'c-1',
        1,
        call('toolu_a', 'mcp__openclaw__exec', { command: 'ls -la /srv/app', title: 'List the folder' }),
        result('toolu_a', 'mcp__openclaw__exec', 'README.md\npackage.json'),
      ),
    ]);

    expect(rows.map((row) => row.role)).toEqual(['user', 'tool']);
    expect(rows[1].html).toBe('exec: ls -la /srv/app');
    expect(rows[1].rawText.startsWith('**tool:** `exec`\n')).toBe(true);
    expect(rows[1].toolResult).toBe('README.md\npackage.json');
    expect(rows[1].toolError).toBeUndefined();
  });

  it('shows no row for a reply of only hidden reasoning', () => {
    const entryOfThinking = assistant('t-1', 1, hiddenThinking);

    expect(splitToolCallMessage(entryOfThinking)).toEqual([]);
    expect(processChatMessages([prompt('u-1', 0, 'think about it'), entryOfThinking]).map((row) => row.role)).toEqual(['user']);
  });

  it('shows a call with no result as a tool row, never a reply bubble', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'restart it'),
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__exec', { command: 'systemctl restart app' })),
    ]);

    expect(rows.map((row) => row.role)).toEqual(['user', 'tool']);
    expect(rows[1].html).toBe('restarting service: app');
    expect(rows[1].toolResult).toBeUndefined();
    expect(blankReplies(rows)).toEqual([]);
  });

  it('shows a ToolSearch result as the names of the tools it loaded', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'find the tools'),
      assistant(
        'c-1',
        1,
        call('toolu_a', 'ToolSearch', { query: 'select:mcp__openclaw__cron' }),
        {
          type: 'tool_result',
          tool_use_id: 'toolu_a',
          name: 'ToolSearch',
          content: [{ type: 'tool_reference', tool_name: 'mcp__openclaw__cron' }],
        },
      ),
    ]);

    expect(rows[1].toolResult).toBe('Loaded tools: cron');
  });

  it('marks a call whose result says it failed', () => {
    const failing = [
      prompt('u-1', 0, 'read the setting'),
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__gateway', { action: 'config.get', path: 'agents.defaults.media' })),
      userResults('r-1', 2, {
        type: 'tool_result',
        tool_use_id: 'toolu_a',
        content: 'config path not found: agents.defaults.media',
        is_error: true,
        name: 'mcp__openclaw__gateway',
      }),
    ];

    const rows = processChatMessages(failing);

    expect(rows.map((row) => row.role)).toEqual(['user', 'tool']);
    expect(rows[1].toolResult).toBe('config path not found: agents.defaults.media');
    expect(rows[1].toolError).toBe(true);

    const inGroup = processChatMessages([
      failing[0],
      failing[1],
      assistant('c-2', 2, call('toolu_b', 'mcp__openclaw__exec', { command: 'true' })),
      failing[2],
      userResults('r-2', 3, result('toolu_b', 'mcp__openclaw__exec', 'ok')),
    ]);
    expect(inGroup[1].toolGroup?.map((entryRow) => entryRow.error)).toEqual([true, undefined]);
  });

  it('names the tool on a result whose call is not in the read', () => {
    const rows = processChatMessages([
      userResults('r-1', 0, result('toolu_gone', 'mcp__openclaw__exec', 'late output\nsecond line')),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('toolResult');
    expect(rows[0].html).toBe('exec result: late output second line');
    expect(rows[0].toolResult).toBe('late output\nsecond line');
  });

  it('keeps the text of an entry that also holds a result for an earlier call', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'go'),
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__exec', { command: 'cat notes.md' })),
      userResults('r-1', 2, result('toolu_a', 'mcp__openclaw__exec', 'notes body'), { type: 'text', text: 'Carry on' }),
    ]);

    expect(rows.map((row) => [row.role, row.toolResult ?? row.rawText])).toEqual([
      ['user', 'go'],
      ['tool', 'notes body'],
      ['user', 'Carry on'],
    ]);
  });

  it('pairs a result with the call of its id, not the one before it', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'go'),
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__exec', { command: 'cat a.md' })),
      assistant('c-2', 2, call('toolu_b', 'mcp__openclaw__exec', { command: 'cat b.md' })),
      userResults('r-2', 3, result('toolu_b', 'mcp__openclaw__exec', 'B body')),
      userResults('r-1', 4, result('toolu_a', 'mcp__openclaw__exec', 'A body')),
    ]);

    expect(rows[1].toolGroup?.map((entryRow) => [entryRow.preview, entryRow.result])).toEqual([
      ['reading a.md', 'A body'],
      ['reading b.md', 'B body'],
    ]);
  });

  it('answers a call once: a second result of the same id stays a result row', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'go'),
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__exec', { command: 'cat a.md' })),
      userResults('r-1', 2, result('toolu_a', 'mcp__openclaw__exec', 'first')),
      userResults('r-2', 3, result('toolu_a', 'mcp__openclaw__exec', 'second')),
    ]);

    // The result-only user entries belong to the run, so the call and the stray
    // second result group as one "Used 2 tools" row: the call keeps the first answer,
    // the second stays an entry of its own
    expect(rows.map((row) => row.role)).toEqual(['user', 'tool']);
    expect(rows[1].toolGroup?.map((entry) => entry.result)).toEqual(['first', 'second']);
  });

  describe('ids that start again with every reply', () => {
    const run = (id: string, at: number, command: string, answer: string | null, failed = false) => [
      assistant(`c-${at}`, at, call(id, 'exec', { command })),
      ...(answer === null ? [] : [userResults(`r-${at}`, at + 1, { ...result(id, 'exec', answer), is_error: failed })]),
    ];
    const told = (rows: ReturnType<typeof processChatMessages>) => rows.filter((row) => row.role === 'tool').map((row) => [/make \w+/.exec(row.rawText)?.[0], row.toolResult, row.toolError]);

    it('gives every call the result that came after it', () => {
      const rows = processChatMessages([
        prompt('u-1', 0, 'one'), ...run('exec:0', 1, 'make a', 'built a'), finalText('a-1', 3, 'Done.'),
        prompt('u-2', 4, 'two'), ...run('exec:0', 5, 'make b', 'error b', true), finalText('a-2', 7, 'No.'),
        prompt('u-3', 8, 'three'), ...run('exec:0', 9, 'make c', 'error c', true), finalText('a-3', 11, 'No.'),
      ]);
      expect(told(rows)).toEqual([['make a', 'built a', undefined], ['make b', 'error b', true], ['make c', 'error c', true]]);
    });

    it('leaves a call that never came back without a result, also when the next one has its id', () => {
      const rows = processChatMessages([
        prompt('u-1', 0, 'one'), ...run('exec:0', 1, 'make a', null),
        prompt('u-2', 4, 'two'), ...run('exec:0', 5, 'make b', 'built b'), finalText('a-2', 7, 'Done.'),
      ]);
      expect(told(rows)).toEqual([['make a', undefined, undefined], ['make b', 'built b', undefined]]);
    });

    it('pairs parallel calls of one reply, and keeps a result whose call is above the page to itself', () => {
      const rows = processChatMessages([
        userResults('r-0', 0, result('exec:1', 'exec', 'from above')),
        prompt('u-1', 1, 'go'),
        assistant('c-1', 2, call('exec:0', 'exec', { command: 'make a' }), call('exec:1', 'exec', { command: 'make b' })),
        userResults('r-1', 3, result('exec:1', 'exec', 'built b')),
        userResults('r-2', 4, result('exec:0', 'exec', 'built a')),
      ]);
      const group = rows.find((row) => row.toolGroup)?.toolGroup;
      expect(group?.map((entry) => [/make \w/.exec(entry.rawText)?.[0], entry.result])).toEqual([['make a', 'built a'], ['make b', 'built b']]);
      expect(rows[0].toolResult ?? rows[0].rawText).toContain('from above');
    });
  });

  it('knows that a write came back although its result says nothing the file does not show', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'go'),
      assistant('c-1', 1, call('toolu_a', 'write', { path: 'a.md', content: 'x' })),
      { role: 'toolResult', toolCallId: 'toolu_a', toolName: 'write', content: 'Successfully wrote 1 bytes to a.md.', timestamp: 2 } as unknown as ChatMessage,
    ]);
    expect(rows[1]).toMatchObject({ toolCameBack: true });
    expect(rows[1].toolResult).toBeUndefined();
  });

  it('keeps each tool block id key working: tool_use_id, toolUseId, tool_call_id and toolCallId', () => {
    for (const key of ['tool_use_id', 'toolUseId', 'tool_call_id', 'toolCallId']) {
      const rows = processChatMessages([
        prompt('u-1', 0, 'go'),
        assistant('c-1', 1, { type: 'tool_call', id: 'x', name: 'read', arguments: { path: 'a.md' } }),
        userResults('r-1', 2, { type: 'toolresult', [key]: 'x', content: 'body' }),
      ]);
      expect(rows.map((row) => [row.role, row.toolResult])).toEqual([['user', undefined], ['tool', 'body']]);
    }
  });

  it('describes mcp__openclaw__<tool> as the tool, and leaves other MCP servers alone', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'go'),
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__memory_search', { query: 'preview port' })),
      assistant('c-2', 2, call('toolu_b', 'mcp__other__lookup', { query: 'thing' })),
    ]);

    expect(rows[1].toolGroup?.map((entryRow) => entryRow.preview)).toEqual([
      'searching memory: preview port',
      'using mcp__other__lookup: thing',
    ]);
  });
});

describe('subagent completion entries', () => {
  const completion = (id: string, second: number, completions: unknown[] | undefined) =>
    entry(id, second, {
      role: 'assistant',
      phase: 'commentary',
      display: true,
      content: [{ type: 'subagent_completion' }],
      ...(completions ? { subagentCompletions: completions } : {}),
    });

  it('shows as the system notification strip with the subagent label, never an empty reply', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'run the smoke test'),
      completion('s-1', 1, [{ runId: 'run-9', sessionKey: 'agent:main:subagent:abc', label: 'search smoke test' }]),
    ]);

    expect(rows.map((row) => row.role)).toEqual(['user', 'system']);
    expect(rows[1].isSystemNotification).toBe(true);
    expect(rows[1].systemLabel).toBe('Subagent completed: search smoke test');
    expect(rows[1].rawText).toBe(
      'Subagent completed: search smoke test\nSession: agent:main:subagent:abc\nRun: run-9',
    );
    expect(blankReplies(rows)).toEqual([]);
  });

  it('shows one strip for each run the entry reports', () => {
    const rows = processChatMessages([
      completion('s-1', 1, [{ label: 'first' }, { label: 'second' }]),
    ]);

    expect(rows.map((row) => row.systemLabel)).toEqual(['Subagent completed: first', 'Subagent completed: second']);
  });

  it('still shows a strip when the entry names no run', () => {
    const rows = processChatMessages([completion('s-1', 1, undefined)]);

    expect(rows.map((row) => row.systemLabel)).toEqual(['Subagent completed: subagent']);
  });

  it('keeps the text that comes with the completion as a reply of its own', () => {
    const rows = processChatMessages([
      entry('s-1', 1, {
        role: 'assistant',
        content: [{ type: 'subagent_completion' }, { type: 'text', text: 'The subagent found nothing.' }],
        subagentCompletions: [{ label: 'lookup' }],
      }),
    ]);

    expect(rows.map((row) => [row.role, row.systemLabel ?? row.rawText])).toEqual([
      ['system', 'Subagent completed: lookup'],
      ['assistant', 'The subagent found nothing.'],
    ]);
  });
});

describe('replies with nothing to show', () => {
  it('drops an assistant entry of blocks no renderer knows', () => {
    const unknown = entry('x-1', 1, { role: 'assistant', content: [{ type: 'attachment', attachment: { label: 'report.html' } }] });

    expect(filterMessage(unknown)).toBe(false);
    expect(splitToolCallMessage(unknown)).toEqual([]);
    expect(processChatMessages([prompt('u-1', 0, 'hi'), unknown]).map((row) => row.role)).toEqual(['user']);
  });

  it('drops an assistant entry whose text is only blank', () => {
    expect(processChatMessages([entry('x-1', 1, { role: 'assistant', content: '  \n ' })])).toEqual([]);
    expect(processChatMessages([entry('x-2', 1, { role: 'assistant', content: [{ type: 'text', text: ' ' }, hiddenThinking] })])).toEqual([]);
  });

  it('keeps the text of an entry that carries a block no renderer knows', () => {
    const rows = processChatMessages([
      entry('x-1', 1, {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Both files are attached.' },
          { type: 'attachment', attachment: { label: 'report.html' } },
        ],
      }),
    ]);

    expect(rows.map((row) => row.rawText)).toEqual(['Both files are attached.']);
  });

  it('keeps an image-only reply', () => {
    const rows = processChatMessages([
      entry('x-1', 1, {
        role: 'assistant',
        content: [{ type: 'image', url: '/api/chat/media/outgoing/agent%3Amain/abc/full', alt: 'shot.png' }],
      }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].extractedImages).toEqual([{ url: '/api/chat-media?path=%2Fapi%2Fchat%2Fmedia%2Foutgoing%2Fagent%253Amain%2Fabc%2Ffull', alt: 'shot.png' }]);
  });

  it('keeps a chart-only reply in an entry that also holds a call, as the plain path does', () => {
    const chart = { type: 'bar', data: { labels: ['A'], values: [1] } };
    const marker = `[chart:${JSON.stringify(chart)}]`;
    const rows = processChatMessages([
      assistant('c-1', 1, { type: 'text', text: marker }, call('toolu_a', 'mcp__openclaw__exec', { command: 'ls' })),
      assistant('c-2', 2, call('toolu_b', 'mcp__openclaw__exec', { command: 'pwd' }), { type: 'text', text: marker }),
      finalText('a-1', 3, marker),
    ]);

    const replies = rows.filter((row) => row.role === 'assistant');
    expect(replies).toHaveLength(3);
    expect(replies.every((row) => row.rawText === '' && row.charts?.length === 1)).toBe(true);
    expect(replies[0].charts?.[0]).toMatchObject(chart);
    expect(blankReplies(rows)).toEqual([]);
  });

  it('knows a blank assistant row from one with something in it', () => {
    const row = (patch: Partial<ChatMsg>): ChatMsg => ({ role: 'assistant', html: '', rawText: '', timestamp: new Date(), ...patch });

    expect(isBlankAssistantRow(row({}))).toBe(true);
    expect(isBlankAssistantRow(row({ rawText: '  ', html: '<p> </p>' }))).toBe(true);
    expect(isBlankAssistantRow(row({ rawText: 'Hello' }))).toBe(false);
    expect(isBlankAssistantRow(row({ extractedImages: [{ url: '/a.png' }] }))).toBe(false);
    expect(isBlankAssistantRow(row({ isThinking: true }))).toBe(false);
    expect(isBlankAssistantRow(row({ isSystemNotification: true }))).toBe(false);
    expect(isBlankAssistantRow(row({ role: 'tool' }))).toBe(false);
  });
});

describe('what stays as it was', () => {
  it('still shows a pi-ai toolCall as a tool row and hides the toolResult entry that answers it', () => {
    const rows = processChatMessages([
      prompt('u-1', 0, 'go'),
      entry('c-1', 1, {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.md' } }],
      }),
      entry('r-1', 2, { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text: 'A body' }] }),
      finalText('a-1', 3, 'Read it.'),
    ]);

    expect(rows.map((row) => [row.role, row.html])).toEqual([
      ['user', 'go'],
      ['tool', 'reading a.md'],
      ['assistant', 'Read it.'],
    ]);
  });

  it('strips a heartbeat call a claude-cli agent makes through the OpenClaw MCP server, with its result', () => {
    const rows = processChatMessages([
      assistant('c-1', 1, call('toolu_hb', 'mcp__openclaw__heartbeat_respond', { notify: false })),
      userResults('r-1', 2, result('toolu_hb', 'mcp__openclaw__heartbeat_respond', 'recorded')),
    ]);

    expect(rows).toEqual([]);
  });
});

describe('a claude-cli run read while it goes, then again when it is over', () => {
  /** Rows as the panel shows them: id and, for tool rows, which calls hold a result. */
  const shape = (rows: ChatMsg[]) => rows.map((row) => [
    row.msgId,
    row.role,
    row.toolGroup ? row.toolGroup.map((entryRow) => (entryRow.result === undefined ? 'open' : 'done')).join(',') : row.toolResult === undefined ? '' : 'done',
  ]);

  it('swaps the calls of a mid-run read for the same rows with their results, with no row twice', () => {
    const whole = parallelTurn();
    // The run is read after its three calls were written and before their results were
    const midRun = processChatMessages(whole.slice(0, 5));
    expect(midRun.map((row) => row.role)).toEqual(['user', 'tool']);
    expect(midRun[1].toolGroup?.map((entryRow) => entryRow.preview)).toEqual([
      'using subagents',
      'searching sessions: preview server port',
      'using ToolSearch: select:mcp__openclaw__gateway,mcp__openclaw__exec',
    ]);
    expect(midRun[1].toolGroup?.map((entryRow) => entryRow.result)).toEqual([undefined, undefined, undefined]);

    const done = processChatMessages(whole);
    const merged = mergeRecoveredTail(midRun, done);

    expect(shape(merged)).toEqual(shape(done));
    expect(merged.map((row) => row.role)).toEqual(['user', 'tool', 'assistant']);
    expect(merged[1].toolGroup?.map((entryRow) => entryRow.result !== undefined)).toEqual([true, true, true]);
    expect(blankReplies(merged)).toEqual([]);
  });

  it('gives the same rows however far into the run the first read got', () => {
    const whole = [
      ...parallelTurn().slice(0, 8),
      assistant('t-2', 8, hiddenThinking),
      assistant('c-4', 9, call('toolu_d', 'mcp__openclaw__exec', { command: 'cat /etc/hostname' }), result('toolu_d', 'mcp__openclaw__exec', 'host-1')),
      finalText('a-1', 10, 'The preview is up on the test port.'),
    ];
    const done = processChatMessages(whole);

    for (let cut = 2; cut < whole.length; cut += 1) {
      const merged = mergeRecoveredTail(processChatMessages(whole.slice(0, cut)), done);
      expect(shape(merged)).toEqual(shape(done));
      expect(blankReplies(merged)).toEqual([]);
    }
  });

  it('keeps a live final from adding a row the history read already holds', () => {
    const whole = parallelTurn();
    const history = processChatMessages(whole);
    const runId = 'run-live';

    // The run's chat final carries the closing reply; one that carries the whole run's entries too
    const replyOnly = { sessionKey: 'agent:main:main', runId, state: 'final', message: whole[8] } as unknown as ChatEventPayload;
    const wholeRun = { sessionKey: 'agent:main:main', runId, state: 'final', messages: whole.slice(2) } as unknown as ChatEventPayload;

    for (const payload of [replyOnly, wholeRun]) {
      const finalRows = processChatMessages(extractFinalMessages(payload));
      expect(blankReplies(finalRows)).toEqual([]);
      const merged = mergeFinalMessages(history, finalRows, runId);
      expect(merged.map((row) => row.role)).toEqual(['user', 'tool', 'assistant']);
      expect(merged.map((row) => row.msgId)).toEqual(history.map((row) => row.msgId));
    }
  });

  it('shows a final that holds only calls as tool rows, and one that holds nothing as no rows, so recovery runs', () => {
    const callsOnly = { sessionKey: 'agent:main:main', state: 'final', message: assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__exec', { command: 'ls' })) } as unknown as ChatEventPayload;
    const nothing = { sessionKey: 'agent:main:main', state: 'final', message: assistant('t-1', 1, hiddenThinking) } as unknown as ChatEventPayload;

    expect(processChatMessages(extractFinalMessages(callsOnly)).map((row) => [row.role, row.html])).toEqual([['tool', 'exec: ls']]);
    expect(processChatMessages(extractFinalMessages(nothing))).toEqual([]);
  });
});
