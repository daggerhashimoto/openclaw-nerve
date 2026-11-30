/**
 * Hand-written transcripts for the tests of loading history in pages. They keep the
 * real field names and nesting of what `chat.history` returns, with invented text.
 *
 * Each builder returns the raw entries of a whole conversation, oldest first. The
 * shapes are the ones that make a turn depend on entries a page boundary can cut
 * away: parallel tool calls whose results are later user entries, a prompt the
 * gateway recorded and the Claude CLI imported again, runs with and without run ids,
 * finals marked by `cli-assistant:<runId>` keys, heartbeats and forwarded messages.
 */
import type { ChatMessage } from '@/types';

export const T0 = Date.parse('2026-11-30T09:00:00Z');
const CACHE = '/home/agent/.openclaw/workspace/agent/.openclaw-cli-images';

/** Entries in a transcript, numbered in the order they are made. */
export class Entries {
  private n = 0;
  private clock = 0;

  /** The next entry id (`e001`, `e002`, ...) */
  nextId(): string {
    this.n += 1;
    return `e${String(this.n).padStart(3, '0')}`;
  }

  /** The next time, `seconds` after the last one */
  tick(seconds = 2): number {
    this.clock += seconds;
    return T0 + this.clock * 1000;
  }

  entry(message: Record<string, unknown>, meta: Record<string, unknown> = {}, seconds = 2): ChatMessage {
    return {
      ...message,
      timestamp: this.tick(seconds),
      __openclaw: { id: this.nextId(), ...meta },
    } as unknown as ChatMessage;
  }
}

const cliModel = { api: 'anthropic-messages', provider: 'claude-cli', model: 'claude-opus-5-5', stopReason: 'tool_use' };
const hiddenThinking = { type: 'thinking', thinking: '', signature: 'c2lnbmF0dXJl' };
const callBlock = (id: string, name: string, args: Record<string, unknown>) =>
  ({ type: 'toolcall', id, name, caller: { type: 'direct' }, arguments: args });
const resultBlock = (id: string, name: string, text: string) =>
  ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], name });
const imported = { importedFrom: 'claude-cli', cliSessionId: 'cli-1' };

/**
 * The conversation of a Claude CLI agent: imported entries with no run id, a prompt
 * recorded twice, parallel calls with their results as later user entries, a final
 * under a `cli-assistant:<runId>` key, an image prompt, a forwarded message, a
 * subagent completion, a heartbeat, a web search that learns its query from its result.
 */
export function claudeCliTranscript(): ChatMessage[] {
  const e = new Entries();
  const rows: ChatMessage[] = [];
  const add = (message: Record<string, unknown>, meta: Record<string, unknown> = {}, seconds = 2) => {
    rows.push(e.entry(message, meta, seconds));
  };
  const cliAssistant = (...content: unknown[]) => add({ role: 'assistant', ...cliModel, content }, imported);
  const cliUser = (...content: unknown[]) => add({ role: 'user', content }, imported);
  const cliFinal = (text: string, runId: string) => add(
    { role: 'assistant', ...cliModel, stopReason: 'stop', content: [{ type: 'text', text }], idempotencyKey: `cli-assistant:${runId}` },
    { ...imported, runId, idempotencyKey: `cli-assistant:${runId}` },
  );
  /** The gateway's record of a prompt, then (after the CLI has started) the CLI's imported copy of it */
  const gatewayPrompt = (key: string, text: string, seq: number) => add(
    { role: 'user', content: text, idempotencyKey: `${key}:user`, provenance: { kind: 'external_user' } },
    { idempotencyKey: `${key}:user`, seq },
  );
  const importedCopy = (text: string) => add({ role: 'user', content: text }, imported, 3);

  // Turn 1: a prompt, the CLI's copy of it, a call that holds its own result, a final
  gatewayPrompt('k1', 'Check the disk space on the build box', 1);
  cliAssistant(hiddenThinking);
  importedCopy('Check the disk space on the build box');
  cliAssistant({ type: 'text', text: 'Looking at the disks now.' });
  cliAssistant(
    callBlock('toolu_df', 'mcp__openclaw__exec', { command: 'df -h /srv' }),
    resultBlock('toolu_df', 'mcp__openclaw__exec', '/dev/sda1 120G 40G 80G 34% /srv'),
  );
  cliFinal('The build box has 80G free on /srv.', 'run-1');

  // Turn 2: three parallel calls, one entry each; their results come back as user entries
  gatewayPrompt('k2', 'Is the preview up, and what port is it on', 2);
  importedCopy('Is the preview up, and what port is it on');
  cliAssistant(hiddenThinking);
  cliAssistant({ type: 'text', text: 'I will check three things at once.' });
  cliAssistant(callBlock('toolu_a', 'mcp__openclaw__subagents', { action: 'list', recentMinutes: 30 }));
  cliAssistant(callBlock('toolu_b', 'mcp__openclaw__sessions_search', { query: 'preview server port' }));
  cliAssistant(callBlock('toolu_c', 'ToolSearch', { query: 'select:mcp__openclaw__gateway' }));
  cliUser(resultBlock('toolu_a', 'mcp__openclaw__subagents', '{"status":"ok","active":[]}'));
  cliUser(resultBlock('toolu_b', 'mcp__openclaw__sessions_search', '{"results":[]}'));
  cliUser({
    type: 'tool_result',
    tool_use_id: 'toolu_c',
    name: 'ToolSearch',
    content: [{ type: 'tool_reference', tool_name: 'mcp__openclaw__gateway' }],
  });
  cliAssistant({ type: 'text', text: 'Nothing running; one more look at the port.' });
  cliAssistant(callBlock('toolu_d', 'mcp__openclaw__exec', { command: 'ss -ltn' }));
  cliUser(resultBlock('toolu_d', 'mcp__openclaw__exec', 'LISTEN 0 511 0.0.0.0:3197'));
  cliFinal('The preview is up on port 3197.', 'run-2');

  // Turn 3: a prompt with an image; the CLI's copy lists the cached image files
  gatewayPrompt('k3', 'What does this screenshot show\n\n<nerve-upload-manifest>{"version":1,"attachments":[]}</nerve-upload-manifest>', 3);
  importedCopy(`What does this screenshot show\n@${CACHE}/${'1'.repeat(64)}.jpg\n@${CACHE}/${'1'.repeat(64)}.jpg`);
  cliAssistant(hiddenThinking);
  cliAssistant({ type: 'text', text: 'It shows the transcript with an older-messages divider.' });
  cliFinal('The screenshot shows the transcript with an older-messages divider.', 'run-3');

  // Turn 4: another agent forwards a message; the agent answers it with a call
  add(
    {
      role: 'assistant',
      content: 'Taylor says the report is ready.',
      idempotencyKey: 'fwd-1:user',
      provenance: { kind: 'inter_session', sourceSessionKey: 'agent:taylor:main', sourceTool: 'sessions_send' },
    },
    { idempotencyKey: 'fwd-1:user' },
  );
  cliAssistant({ type: 'text', text: 'Let me open the report.' });
  cliAssistant(callBlock('toolu_r', 'Read', { file_path: '/srv/report.md' }));
  cliUser(resultBlock('toolu_r', 'Read', '# Report\nAll green.'));
  cliFinal('The report is all green.', 'run-4');

  // Turn 5: a subagent finishes
  add({
    role: 'assistant',
    content: [{ type: 'subagent_completion' }],
    subagentCompletions: [{ runId: 'sub-run-1', sessionKey: 'agent:main:subagent:1', label: 'Build the report' }],
  });
  cliFinal('The subagent finished the report.', 'run-5');

  // Turn 6: a web search whose call does not know its query; the result says it
  gatewayPrompt('k6', 'Search the web for the release notes', 4);
  importedCopy('Search the web for the release notes');
  add({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'ws-1', name: 'web_search', arguments: { queryUnavailable: true } }],
    ...cliModel,
  }, imported);
  add({
    role: 'toolResult',
    toolCallId: 'ws-1',
    toolName: 'web_search',
    content: [{ type: 'text', text: JSON.stringify({ query: 'openclaw release notes', action: 'search' }) }],
  }, imported);
  cliFinal('The release notes are on the project site.', 'run-6');

  // Turn 7: a heartbeat the gateway hides (its call and result), then a visible reply
  add({
    role: 'assistant',
    ...cliModel,
    content: [callBlock('toolu_hb', 'mcp__openclaw__heartbeat_respond', { notify: false })],
  }, { ...imported, turnBoundary: true });
  cliUser(resultBlock('toolu_hb', 'mcp__openclaw__heartbeat_respond', 'recorded'));
  gatewayPrompt('k7', 'Thanks, that is all', 5);
  importedCopy('Thanks, that is all');
  cliFinal('You are welcome.', 'run-7');

  return rows;
}

/**
 * The conversation of an agent the gateway runs itself: run ids on every entry, a
 * call and its result in one entry or in a toolResult entry, finals marked
 * `runTerminal`, a heartbeat run with a turn boundary, a cron delivery.
 */
export function embeddedTranscript(): ChatMessage[] {
  const e = new Entries();
  const rows: ChatMessage[] = [];
  const add = (message: Record<string, unknown>, meta: Record<string, unknown> = {}) => {
    rows.push(e.entry(message, meta));
  };
  const prompt = (key: string, runId: string, text: string) =>
    add({ role: 'user', content: text, idempotencyKey: `${key}:user` }, { runId, idempotencyKey: `${key}:user` });
  const text = (runId: string, body: string, extra: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) =>
    add({ role: 'assistant', content: [{ type: 'text', text: body }], stopReason: 'stop', ...extra }, { runId, ...meta });
  const toolCall = (runId: string, id: string, name: string, args: Record<string, unknown>) =>
    add({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }], stopReason: 'toolUse' }, { runId });
  const toolResult = (runId: string, id: string, name: string, body: string) =>
    add({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: body }] }, { runId });

  prompt('s1', 'r1', 'List the open pull requests');
  text('r1', 'Checking GitHub.');
  toolCall('r1', 'c1', 'exec', { command: 'gh pr list' });
  toolResult('r1', 'c1', 'exec', '#12 Fix the header\n#13 Add paging');
  toolCall('r1', 'c2', 'exec', { command: 'gh pr view 13' });
  toolResult('r1', 'c2', 'exec', 'Add paging: open');
  text('r1', 'Two pull requests are open: 12 and 13.', {}, { runTerminal: true });

  prompt('s2', 'r2', 'Thanks. Is the build green?');
  add({
    role: 'assistant',
    content: [
      { type: 'text', text: 'Let me look.' },
      { type: 'toolCall', id: 'c3', name: 'exec', arguments: { command: 'gh run list' } },
      { type: 'toolResult', toolCallId: 'c3', content: [{ type: 'text', text: 'completed success' }] },
    ],
  }, { runId: 'r2' });
  text('r2', 'Yes, the build is green.', {}, { runTerminal: true });

  // A heartbeat run: the gateway hides the poll and marks where the visible turn starts
  toolCall('r3', 'hb-1', 'heartbeat_respond', { outcome: 'no_change' });
  toolResult('r3', 'hb-1', 'heartbeat_respond', 'recorded');
  add({ role: 'assistant', content: [{ type: 'text', text: 'Nothing new on the board.' }], stopReason: 'stop' }, { runId: 'r3', runTerminal: true, turnBoundary: true });

  // A cron job delivers a result into the session
  add({
    role: 'assistant',
    content: [{ type: 'text', text: 'Nightly backup finished: 3 files.' }],
    stopReason: 'stop',
    idempotencyKey: 'outbound-delivery:cron-direct-delivery:v1:cron:job-1:1',
    openclawAutomation: { kind: 'cron', jobId: 'job-1', runId: 'cron-run-1' },
  });

  prompt('s4', 'r4', 'Show me the diff');
  toolCall('r4', 'c4', 'edit', { path: 'a.ts' });
  toolResult('r4', 'c4', 'edit', 'Successfully replaced text in a.ts.');
  toolCall('r4', 'c5', 'exec', { command: 'git diff --stat' });
  toolResult('r4', 'c5', 'exec', 'a.ts | 2 +-');
  text('r4', 'The diff touches a.ts only.', {}, { runTerminal: true });

  return rows;
}

/** Both kinds of agent in one conversation, as a session that changed runtime holds. */
export function mixedTranscript(): ChatMessage[] {
  return [...embeddedTranscript(), ...laterEntries(claudeCliTranscript(), 1_000, 'cli')];
}

const TOOL_CALL_TYPES = new Set(['toolcall', 'toolCall', 'tool_use']);

/** A tool id of one copy of a transcript: another copy's calls and results never pair with it. */
const inCopy = (id: unknown, prefix: string) => (typeof id === 'string' ? `${prefix}-${id}` : id);

/** A key of one copy: `k1:user` becomes `k1-c2:user`, `cli-assistant:run-1` becomes `cli-assistant:run-1-c2`. */
const keyInCopy = (key: unknown, prefix: string) => {
  if (typeof key !== 'string') return key;
  return key.endsWith(':user') ? `${key.slice(0, -':user'.length)}-${prefix}:user` : `${key}-${prefix}`;
};

/**
 * An entry for one copy of a transcript: its tool calls and the results that answer them have ids of their
 * own, and each result's text names the call it answers (so a result that pairs with another copy's call shows),
 * its run and its send key are the copy's too.
 */
function inCopyOf(row: ChatMessage, prefix: string): ChatMessage {
  const entry = row as unknown as Record<string, unknown>;
  const meta = (entry.__openclaw ?? {}) as Record<string, unknown>;
  const content = Array.isArray(entry.content)
    ? entry.content.map((block: Record<string, unknown>) => {
      const isCall = TOOL_CALL_TYPES.has(String(block.type)) && block.id !== undefined;
      const callId = isCall ? inCopy(block.id, prefix) : inCopy(block.tool_use_id ?? block.toolCallId, prefix);
      const answers = !isCall && callId !== undefined;
      return {
        ...block,
        ...(isCall ? { id: callId, ...(block.arguments ? { arguments: { ...(block.arguments as object), callId } } : {}) } : {}),
        ...(block.tool_use_id !== undefined ? { tool_use_id: callId } : {}),
        ...(block.toolCallId !== undefined ? { toolCallId: callId } : {}),
        ...(answers && Array.isArray(block.content)
          ? { content: (block.content as Array<Record<string, unknown>>).map((part) => (part.type === 'text' && typeof part.text === 'string' ? { ...part, text: `${part.text} [${callId}]` } : part)) }
          : {}),
      };
    })
    : entry.content;
  const answeredId = entry.toolCallId !== undefined ? inCopy(entry.toolCallId, prefix) : undefined;
  return {
    ...entry,
    content: answeredId !== undefined && Array.isArray(content)
      ? (content as Array<Record<string, unknown>>).map((part) => (part.type === 'text' && typeof part.text === 'string' ? { ...part, text: `${part.text} [${answeredId}]` } : part))
      : content,
    ...(answeredId !== undefined ? { toolCallId: answeredId } : {}),
    ...(entry.idempotencyKey !== undefined ? { idempotencyKey: keyInCopy(entry.idempotencyKey, prefix) } : {}),
    ...(entry.subagentCompletions ? { subagentCompletions: (entry.subagentCompletions as Array<Record<string, unknown>>).map((done) => ({ ...done, runId: inCopy(done.runId, prefix) })) } : {}),
    __openclaw: {
      ...meta,
      id: `${prefix}-${meta.id}`,
      ...(meta.runId !== undefined ? { runId: `${String(meta.runId)}-${prefix}` } : {}),
      ...(meta.idempotencyKey !== undefined ? { idempotencyKey: keyInCopy(meta.idempotencyKey, prefix) } : {}),
    },
  } as unknown as ChatMessage;
}

/** The entries again, with ids and times that follow an earlier transcript, and tool calls, runs and keys of their own. */
function laterEntries(rows: ChatMessage[], seconds: number, prefix: string): ChatMessage[] {
  return rows.map((row) => ({ ...inCopyOf(row, prefix), timestamp: Number(row.timestamp) + seconds * 1000 })) as ChatMessage[];
}

/** A long conversation: the same turns repeated under new ids, as a room with thousands of entries holds them. */
export function longTranscript(copies: number): ChatMessage[] {
  return Array.from({ length: copies }, (_, i) => laterEntries(mixedTranscript(), i * 10_000 + 1, `c${i}`)).flat();
}
