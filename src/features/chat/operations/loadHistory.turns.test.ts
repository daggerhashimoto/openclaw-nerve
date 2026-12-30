/**
 * Turn boundaries and intermediate tagging over chat.history as a Claude CLI
 * session records it. The shapes follow real entries (field names and nesting);
 * the texts are invented.
 *
 * Imported CLI rows (`__openclaw.importedFrom: 'claude-cli'`) carry no runId. Only
 * the run's final reply has one, under the idempotency key `cli-assistant:<runId>`.
 * Assertions here are about turn boundaries, intermediate flags and terminal
 * replies, not about how a tool row is named.
 */
import { describe, expect, it } from 'vitest';
import { mergeFinalMessages } from '@/hooks/useChatMessages';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage, ContentBlock } from '@/types';
import { processChatMessages, splitIntoTurns, tagIntermediateMessages } from './loadHistory';

const T = 1_795_990_000_000;
let nextId = 0;

const blocks = (list: unknown[]) => list as ContentBlock[];
const entryId = () => `entry-${++nextId}`;

/** A gateway-recorded operator prompt: no runId, keyed `<chat.send key>:user`. */
function prompt(key: string, text: string, at: number): ChatMessage {
  return {
    role: 'user',
    content: text,
    timestamp: T + at,
    idempotencyKey: `${key}:user`,
    provenance: { kind: 'external_user' },
    __openclaw: { id: entryId(), idempotencyKey: `${key}:user` },
  };
}

/** The reply that ended a Claude CLI run: the only row of the run with a runId. */
function cliFinal(runId: string, text: string, at: number, key = `cli-assistant:${runId}`): ChatMessage {
  return {
    role: 'assistant',
    content: blocks([{ type: 'text', text }]),
    stopReason: 'stop',
    timestamp: T + at,
    idempotencyKey: key,
    __openclaw: { id: entryId(), importedFrom: 'claude-cli', runId, idempotencyKey: key },
  };
}

/** A tool call and its result as the CLI import writes them: lowercase `toolcall`, no runId. */
function importedTools(at: number, command = 'ls'): ChatMessage {
  const callId = `toolu_${entryId()}`;
  return {
    role: 'assistant',
    content: blocks([
      { type: 'toolcall', id: callId, name: 'exec', arguments: { command } },
      { type: 'tool_result', tool_use_id: callId, name: 'exec', content: [{ type: 'text', text: 'ok' }] },
    ]),
    stopReason: 'tool_use',
    timestamp: T + at,
    __openclaw: { id: entryId(), importedFrom: 'claude-cli' },
  };
}

/** One call of a parallel batch: the CLI writes each call as its own assistant entry. */
function importedCall(callId: string, at: number): ChatMessage {
  return {
    role: 'assistant',
    content: blocks([{ type: 'toolcall', id: callId, name: 'exec', arguments: { command: `run ${callId}` } }]),
    stopReason: 'tool_use',
    timestamp: T + at,
    __openclaw: { id: entryId(), importedFrom: 'claude-cli' },
  };
}

/** A tool result as the CLI records it: a user entry whose only content is the result block. */
function importedResult(callId: string, at: number): ChatMessage {
  return {
    role: 'user',
    content: blocks([{ type: 'tool_result', tool_use_id: callId, name: 'exec', content: [{ type: 'text', text: 'ok' }] }]),
    timestamp: T + at,
    __openclaw: { id: entryId(), importedFrom: 'claude-cli' },
  };
}

function importedThinking(at: number): ChatMessage {
  return {
    role: 'assistant',
    content: blocks([{ type: 'thinking', thinking: '', signature: 'sig' }]),
    stopReason: 'tool_use',
    timestamp: T + at,
    __openclaw: { id: entryId(), importedFrom: 'claude-cli' },
  };
}

/** Narration the CLI wrote between its own tool calls, imported without a runId. */
function importedNarration(text: string, at: number): ChatMessage {
  return {
    role: 'assistant',
    content: blocks([{ type: 'text', text }]),
    stopReason: 'tool_use',
    timestamp: T + at,
    __openclaw: { id: entryId(), importedFrom: 'claude-cli' },
  };
}

/** A message another agent sent with sessions_send, recorded as an assistant entry. */
function forwarded(key: string, text: string, at: number): ChatMessage {
  return {
    role: 'assistant',
    content: text,
    timestamp: T + at,
    idempotencyKey: `${key}:user`,
    provenance: { kind: 'inter_session', sourceSessionKey: 'agent:taylor:main', sourceTool: 'sessions_send' },
    __openclaw: { id: entryId(), idempotencyKey: `${key}:user` },
  };
}

function subagentCompletion(runId: string, at: number): ChatMessage {
  return {
    role: 'assistant',
    content: blocks([{ type: 'subagent_completion' }]),
    timestamp: T + at,
    subagentCompletions: [{ runId, sessionKey: 'agent:lifestyle:subagent:1', label: 'Build the report' }],
    __openclaw: { id: entryId() },
  };
}

/** A cron result mirrored into the session: no runId, the automation block names the job. */
function cronDelivery(text: string, at: number): ChatMessage {
  const key = `outbound-delivery:cron-direct-delivery:v1:cron:job-1:${T + at}`;
  return {
    role: 'assistant',
    content: blocks([{ type: 'text', text }]),
    stopReason: 'stop',
    timestamp: T + at,
    idempotencyKey: key,
    openclawAutomation: { kind: 'cron', jobId: 'job-1', runId: 'cron-run-1' },
    __openclaw: { id: entryId(), idempotencyKey: key },
  };
}

/** A generated image the agent delivered: an image-only assistant row, no runId. */
function imageDelivery(at: number): ChatMessage {
  const key = `image_generate:tool:image_generate:${entryId()}:ok:agent-loop:generated-media-host-transcript`;
  return {
    role: 'assistant',
    content: blocks([{
      type: 'image',
      artifactId: 'artifact_managed_image_1',
      url: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/img-1/full',
      openUrl: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/img-1/full',
      alt: 'sheet.png',
      mimeType: 'image/png',
    }]),
    stopReason: 'stop',
    timestamp: T + at,
    idempotencyKey: key,
    __openclaw: { id: entryId(), idempotencyKey: key },
  };
}

const rowWith = (rows: ChatMsg[], text: string) => {
  const row = rows.find((m) => m.rawText === text);
  if (!row) throw new Error(`no row says "${text}"`);
  return row;
};
const intermediate = (rows: ChatMsg[]) => rows.filter((m) => m.intermediate).map((m) => m.rawText);

describe('a Claude CLI session re-read after a session switch', () => {
  // The Lifestyle sequence: the operator's prompt, the run's imported rows, the run's
  // final, a message Taylor forwarded, and the run that message started (tools, then
  // NO_REPLY, so nothing is recorded after them).
  const lifestyle = (): ChatMessage[] => [
    prompt('k-two', '2', 0),
    prompt('k-link', 'where is the control link', 10_000),
    importedTools(20_000),
    importedThinking(21_000),
    importedNarration('Checking the gateway config.', 22_000),
    importedTools(23_000, 'openclaw config get'),
    cliFinal('run-link', 'Taylor can still read and search the inbox.', 30_000),
    forwarded('k-forward', 'Done. I added a directive to USER.md.', 35_000),
    importedTools(36_000),
    importedTools(37_000),
    importedTools(38_000),
  ];

  it('keeps the run\'s final and the forwarded message out of the narration rows', () => {
    const rows = processChatMessages(lifestyle());

    expect(rowWith(rows, 'Taylor can still read and search the inbox.').intermediate).toBeFalsy();
    expect(rowWith(rows, 'Done. I added a directive to USER.md.').intermediate).toBeFalsy();
  });

  it('still reads the run\'s own narration between its tool calls as intermediate', () => {
    const rows = processChatMessages(lifestyle());

    expect(intermediate(rows)).toEqual(['Checking the gateway config.']);
  });

  it('reads the same on every re-read', () => {
    expect(processChatMessages(lifestyle()).map((m) => [m.rawText, m.intermediate])).toEqual(
      processChatMessages(lifestyle()).map((m) => [m.rawText, m.intermediate]),
    );
  });

  it('marks the final as the reply that ended its run', () => {
    const rows = processChatMessages(lifestyle());

    expect(rowWith(rows, 'Taylor can still read and search the inbox.').terminalRunId).toBe('run-link');
    expect(rowWith(rows, 'Checking the gateway config.').terminalRunId).toBeUndefined();
    expect(rowWith(rows, 'Done. I added a directive to USER.md.').terminalRunId).toBeUndefined();
  });

  it('starts the forwarded message\'s turn at the message, apart from the run it follows', () => {
    const turns = splitIntoTurns(lifestyle());

    // The first prompt, the second prompt with its run's rows and final, the forwarded message with its tools.
    expect(turns.map((turn) => turn.length)).toEqual([1, 6, 4]);
    expect(turns[1][turns[1].length - 1].idempotencyKey).toBe('cli-assistant:run-link');
    expect(turns[2][0].provenance?.kind).toBe('inter_session');
  });

  it('keeps a final plain when the next run starts with tools and no prompt at all', () => {
    // No forwarded message either: the run just goes on with imported tool rows.
    const rows = processChatMessages([
      prompt('k1', 'Summarise the repo', 0),
      importedNarration('Reading the readme.', 1000),
      importedTools(2000),
      cliFinal('run-1', 'The repo is a chat UI.', 3000),
      importedThinking(4000),
      importedTools(5000),
    ]);

    expect(rowWith(rows, 'The repo is a chat UI.').intermediate).toBeFalsy();
    expect(rowWith(rows, 'Reading the readme.').intermediate).toBe(true);
  });
});

describe('a turn that starts without an operator message', () => {
  it('keeps the final before a subagent completion plain when the completion run uses tools', () => {
    const rows = processChatMessages([
      prompt('k1', 'Build the report', 0),
      cliFinal('run-1', 'The build is running in the background.', 1000),
      subagentCompletion('sub-run-1', 5000),
      importedNarration('Reading the build output.', 5500),
      importedTools(6000),
      cliFinal('announce', 'The report is ready.', 7000, 'cli-assistant:announce:v1:agent:lifestyle:subagent:1:sub-run-1'),
    ]);

    expect(rowWith(rows, 'The build is running in the background.').intermediate).toBeFalsy();
    expect(rowWith(rows, 'Reading the build output.').intermediate).toBe(true);
    expect(rowWith(rows, 'The report is ready.').intermediate).toBeFalsy();
  });

  it('splits turns at a subagent completion, a cron delivery and a forwarded message', () => {
    const sequences: ChatMessage[][] = [
      [prompt('k1', 'Go', 0), cliFinal('run-1', 'Started.', 1000), subagentCompletion('sub-1', 2000), importedTools(3000)],
      [prompt('k1', 'Go', 0), cliFinal('run-1', 'Started.', 1000), cronDelivery('Heads up.', 2000), importedTools(3000)],
      [prompt('k1', 'Go', 0), cliFinal('run-1', 'Started.', 1000), forwarded('k2', 'From Taylor.', 2000), importedTools(3000)],
    ];
    for (const sequence of sequences) {
      expect(splitIntoTurns(sequence).map((turn) => turn.length)).toEqual([2, 2]);
    }
  });

  it('splits a turn at a subagent completion even after rows that are not a final reply', () => {
    // No runId anywhere before it: only the entry itself says a new turn starts.
    const turns = splitIntoTurns([
      importedNarration('Working on it.', 0),
      importedTools(1000),
      subagentCompletion('sub-1', 2000),
      importedTools(3000),
    ]);

    expect(turns.map((turn) => turn.length)).toEqual([2, 2]);
  });

  it('splits a turn at a continuation marker alone, as the first entry of a woken run carries it', () => {
    // Neither a turn boundary nor a completion list: only the continuation says the gateway woke itself.
    const woken: ChatMessage = {
      ...importedNarration('Checking what finished.', 2000),
      __openclaw: { id: entryId(), importedFrom: 'claude-cli', continuation: { source: 'exec' } },
    };
    const turns = splitIntoTurns([importedNarration('Working on it.', 0), importedTools(1000), woken, importedTools(3000), importedTools(4000)]);

    expect(turns.map((turn) => turn.length)).toEqual([2, 3]);
  });

  it('keeps a cron delivery plain when tools follow it, and the final before it', () => {
    const rows = processChatMessages([
      prompt('k1', 'Check my calendar', 0),
      cliFinal('run-1', 'Your calendar is clear.', 1000),
      cronDelivery('Heads up: the derby is at 21:00.', 5000),
      importedThinking(6000),
      importedTools(7000),
      importedTools(8000),
    ]);

    expect(rowWith(rows, 'Your calendar is clear.').intermediate).toBeFalsy();
    expect(rowWith(rows, 'Heads up: the derby is at 21:00.').intermediate).toBeFalsy();
  });

  it('keeps the final before an exec wake plain, the wake being a turn of its own', () => {
    const wakeTools: ChatMessage = { ...importedTools(6000), __openclaw: { id: entryId(), importedFrom: 'claude-cli', turnBoundary: true, continuation: { source: 'exec' } } };
    const rows = processChatMessages([
      prompt('k1', 'Deploy it', 0),
      cliFinal('run-1', 'Deploying.', 1000),
      wakeTools,
      importedTools(7000),
    ]);

    expect(rowWith(rows, 'Deploying.').intermediate).toBeFalsy();
  });

  it('starts a new turn after a final for an entry with another run id, or none', () => {
    const turns = splitIntoTurns([
      prompt('k1', 'Go', 0),
      cliFinal('run-1', 'One.', 1000),
      importedTools(2000),
      cliFinal('run-2', 'Two.', 3000),
    ]);

    expect(turns.map((turn) => turn.length)).toEqual([2, 1, 1]);
  });

  it('keeps an entry of the same run in the turn of the final that closed the run', () => {
    const turns = splitIntoTurns([
      { role: 'user', content: 'Go', __openclaw: { id: 'u', runId: 'run-1' } },
      { role: 'assistant', content: 'Done.', __openclaw: { id: 'a', runId: 'run-1', runTerminal: true } },
      { role: 'toolResult', content: 'late', __openclaw: { id: 't', runId: 'run-1' } },
    ]);

    expect(turns.map((turn) => turn.length)).toEqual([3]);
  });
});

describe('tool results the CLI records as user entries', () => {
  // Parallel calls: both calls first, then each result as a user entry holding only that result.
  // The assertions hold whether or not a result has been paired into its call's entry (a paired
  // entry stays behind with its content emptied).
  const parallel = (): ChatMessage[] => [
    prompt('k1', 'Compare the two files', 0),
    importedNarration('Reading both files.', 1000),
    importedCall('toolu_a', 2000),
    importedCall('toolu_b', 2001),
    importedResult('toolu_a', 2500),
    importedResult('toolu_b', 2501),
    importedNarration('Both files agree.', 3000),
    cliFinal('run-1', 'The files are identical.', 4000),
  ];

  it('keeps parallel calls and their results in the turn of the run', () => {
    expect(splitIntoTurns(parallel()).map((turn) => turn.length)).toEqual([8]);
  });

  it('keeps a result entry emptied by pairing in the turn of the run', () => {
    const paired = parallel().map((entry) => (entry.role === 'user' && Array.isArray(entry.content) && entry.content.some((b) => b.type === 'tool_result')
      ? { ...entry, content: [] }
      : entry));

    expect(splitIntoTurns(paired).map((turn) => turn.length)).toEqual([8]);
  });

  it('reads the narration before the calls as intermediate and the final as plain', () => {
    const rows = processChatMessages(parallel());

    expect(rowWith(rows, 'Reading both files.').intermediate).toBe(true);
    expect(rowWith(rows, 'The files are identical.').intermediate).toBeFalsy();
  });

  it('still starts a turn at a user entry with text or an image', () => {
    const withText: ChatMessage = { role: 'user', content: blocks([{ type: 'text', text: 'And the third?' }]), timestamp: T + 2200 };
    const withImage: ChatMessage = { role: 'user', content: blocks([{ type: 'image', url: '/api/chat/media/outgoing/s/1/full' }]), timestamp: T + 2200 };

    for (const entry of [withText, withImage]) {
      const turns = splitIntoTurns([prompt('k1', 'Go', 0), importedCall('toolu_a', 2000), entry, importedResult('toolu_a', 2500)]);
      expect(turns.map((turn) => turn.length)).toEqual([2, 2]);
    }
  });
});

describe('an embedded session', () => {
  const embedded = (runId: string, extra: Record<string, unknown> = {}) => ({ id: entryId(), runId, ...extra });

  it('keeps narration between tool calls intermediate and the final answer plain', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Summarise the report', __openclaw: embedded('run-a') },
      { role: 'assistant', content: blocks([{ type: 'text', text: 'Let me read the report.' }]), __openclaw: embedded('run-a') },
      { role: 'assistant', content: blocks([{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'report.md' } }]), __openclaw: embedded('run-a') },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: blocks([{ type: 'text', text: 'report body' }]), __openclaw: embedded('run-a') },
      { role: 'assistant', content: blocks([{ type: 'text', text: 'Revenue is up.' }]), __openclaw: embedded('run-a', { runTerminal: true }) },
      // The next run has its own prompt hidden: only its run id changes.
      { role: 'assistant', content: blocks([{ type: 'toolCall', id: 'c2', name: 'sessions_history', arguments: {} }]), __openclaw: embedded('run-b') },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'sessions_history', content: blocks([{ type: 'text', text: '[]' }]), __openclaw: embedded('run-b') },
    ]);

    expect(intermediate(rows)).toEqual(['Let me read the report.']);
    expect(rowWith(rows, 'Revenue is up.').terminalRunId).toBe('run-a');
  });

  it('does not take a post the run made along the way for the run\'s final reply, though it stays out of the narration rows', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Go', __openclaw: embedded('run-a') },
      { role: 'assistant', content: blocks([{ type: 'text', text: 'Posted an update.' }]), stopReason: 'stop', idempotencyKey: 'run-a:message-tool:abc', __openclaw: embedded('run-a', { idempotencyKey: 'run-a:message-tool:abc' }) },
      { role: 'assistant', content: blocks([{ type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } }]), __openclaw: embedded('run-a') },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'exec', content: blocks([{ type: 'text', text: 'ok' }]), __openclaw: embedded('run-a') },
    ]);

    // A message tool post is written to the operator: never narration, but not the run's last reply either
    const update = rowWith(rows, 'Posted an update.');
    expect(update.terminalRunId).toBeUndefined();
    expect(update.intermediate).toBeFalsy();
  });
});

describe('narration after a tool that returned an image', () => {
  it('stays a full bubble, with the image the tool result carried', () => {
    const meta = (extra: Record<string, unknown> = {}) => ({ id: entryId(), runId: 'run-a', ...extra });
    const rows = processChatMessages([
      { role: 'user', content: 'Check the page', __openclaw: meta() },
      { role: 'assistant', content: blocks([{ type: 'text', text: 'Taking a screenshot.' }]), __openclaw: meta() },
      { role: 'assistant', content: blocks([{ type: 'toolCall', id: 'c1', name: 'screenshot', arguments: {} }]), __openclaw: meta() },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'screenshot', content: blocks([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]), __openclaw: meta() },
      { role: 'assistant', content: blocks([{ type: 'text', text: 'The page looks right.' }]), __openclaw: meta() },
      { role: 'assistant', content: blocks([{ type: 'toolCall', id: 'c2', name: 'exec', arguments: {} }]), __openclaw: meta() },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'exec', content: blocks([{ type: 'text', text: 'done' }]), __openclaw: meta() },
      { role: 'assistant', content: blocks([{ type: 'text', text: 'All done.' }]), __openclaw: meta({ runTerminal: true }) },
    ]);

    // The narration view shows text only, so the screenshot would have been dropped.
    expect(rowWith(rows, 'Taking a screenshot.').intermediate).toBe(true);
    const after = rowWith(rows, 'The page looks right.');
    expect(after.intermediate).toBeFalsy();
    expect(after.images).toHaveLength(1);
  });
});

describe('tagIntermediateMessages', () => {
  const at = new Date(T);
  const row = (extra: Partial<ChatMsg> & { rawText: string }): ChatMsg => ({ role: 'assistant', html: '', timestamp: at, ...extra });
  const tool = (): ChatMsg => ({ role: 'tool', html: '', rawText: 'result', timestamp: at });

  it('leaves the reply that ended its run plain, whatever tool rows follow it', () => {
    const tagged = tagIntermediateMessages([row({ rawText: 'Done.', terminalRunId: 'run-1' }), tool()]);

    expect(tagged[0].intermediate).toBeFalsy();
  });

  it('does not read tool rows after a final reply as belonging to the narration before it', () => {
    const tagged = tagIntermediateMessages([
      row({ rawText: 'Looking.' }),
      row({ rawText: 'Done.', terminalRunId: 'run-1' }),
      tool(),
    ]);

    expect(tagged.map((m) => m.intermediate)).toEqual([undefined, undefined, undefined]);
  });

  it('leaves a forwarded message, a completion report and an automation result plain', () => {
    const tagged = tagIntermediateMessages([row({ rawText: 'From Taylor.', delivered: true }), tool()]);

    expect(tagged[0].intermediate).toBeFalsy();
  });

  it('leaves rows with images plain, as it does rows with charts', () => {
    const image = { url: '/api/chat-media?path=x', alt: 'sheet.png' };
    const tagged = tagIntermediateMessages([
      row({ rawText: '', extractedImages: [image] }),
      row({ rawText: 'Here is the chart.', charts: [{ type: 'bar', title: 't', labels: [], series: [] } as never] }),
      row({ rawText: 'Pasted.', images: [{ mimeType: 'image/png', content: '', preview: 'data:image/png;base64,', name: 'image' }] }),
      row({ rawText: 'Plain narration.' }),
      tool(),
    ]);

    expect(tagged.map((m) => Boolean(m.intermediate))).toEqual([false, false, false, true, false]);
  });
});

describe('images the agent delivered', () => {
  it('keeps an image-only delivery plain when the run goes on with tools', () => {
    const rows = processChatMessages([
      prompt('k1', 'Make an avatar sheet', 0),
      importedNarration('Generating the sheet.', 1000),
      imageDelivery(2000),
      importedThinking(3000),
      importedTools(4000),
      cliFinal('run-1', 'Here are your four options.', 5000),
    ]);

    const image = rows.find((m) => m.extractedImages?.length);
    expect(image).toBeDefined();
    expect(image!.intermediate).toBeFalsy();
    expect(rowWith(rows, 'Generating the sheet.').intermediate).toBe(true);
    expect(rowWith(rows, 'Here are your four options.').intermediate).toBeFalsy();
  });

  it('keeps a delivery with text and images plain', () => {
    const withImages: ChatMessage = {
      ...cliFinal('run-1', 'Your profile kit is ready.', 1000),
      stopReason: 'tool_use',
      idempotencyKey: undefined,
      __openclaw: { id: entryId(), importedFrom: 'claude-cli' },
      content: blocks([
        { type: 'text', text: 'Your profile kit is ready.' },
        ...[1, 2, 3, 4].map((n) => ({ type: 'image', url: `/api/chat/media/outgoing/agent%3Ataylor%3Amain/img-${n}/full`, alt: `img-${n}.png`, mimeType: 'image/png' })),
      ]),
    };
    const rows = processChatMessages([prompt('k1', 'Make the kit', 0), withImages, importedTools(2000)]);

    const kit = rowWith(rows, 'Your profile kit is ready.');
    expect(kit.intermediate).toBeFalsy();
    expect(kit.extractedImages).toHaveLength(4);
  });
});

describe('a live final and the reply history recorded for a Claude CLI run', () => {
  const finalText = 'Taylor can still read and search the inbox.';
  /** The live chat final carries the reply text and no transcript id. */
  const liveFinal = (at: number) => processChatMessages([{ role: 'assistant', content: blocks([{ type: 'text', text: finalText }]), timestamp: T + at }]);

  it('keeps one copy when the final arrives long after the recorded reply, behind the next prompt', () => {
    const existing = processChatMessages([
      prompt('k1', 'where is the control link', 0),
      importedTools(5000),
      cliFinal('run-link', finalText, 30_000),
      prompt('k2', 'thanks, one more thing', 40_000),
    ]);

    const result = mergeFinalMessages(existing, liveFinal(30_000 + 5 * 60_000), 'run-link');

    expect(result).toEqual(existing);
  });

  it('keeps the same reply of another run as a second row', () => {
    const existing = processChatMessages([
      prompt('k1', 'where is the control link', 0),
      cliFinal('run-link', finalText, 30_000),
      prompt('k2', 'and again', 40_000),
    ]);

    const result = mergeFinalMessages(existing, liveFinal(30_000 + 5 * 60_000), 'run-again');

    expect(result.map((m) => m.rawText)).toEqual(['where is the control link', finalText, 'and again', finalText]);
  });
});

describe('what the transcript needs to know of a row', () => {
  const words = (rows: ChatMsg[]) => rows.filter((row) => row.role === 'assistant' && row.rawText.trim());

  it('says where a message came from that nobody asked for', () => {
    const [cron] = words(processChatMessages([cronDelivery('The brief.', 0)]));
    expect(cron).toMatchObject({ delivered: true, delivery: { from: 'cron' } });
    const helper = processChatMessages([{
      ...subagentCompletion('r', 0), content: blocks([{ type: 'text', text: 'The report is there.' }]),
      subagentCompletions: [{ runId: 'r', sessionKey: 'agent:one:subagent:1', label: 'Build the report' }],
    }]).find((row) => row.delivery);
    expect(helper?.delivery).toEqual({ from: 'subagent', sessionKey: 'agent:one:subagent:1', name: 'Build the report' });
  });

  it('keeps with each call of a group its own id, time and result', () => {
    const call = (id: string, path: string, at: number): ChatMessage => ({
      role: 'assistant', timestamp: T + at, __openclaw: { id: entryId() },
      content: blocks([{ type: 'toolCall', id, name: 'read', arguments: { path } }]),
    });
    const result = (id: string, text: string, at: number): ChatMessage => ({
      role: 'toolResult', toolCallId: id, toolName: 'read', timestamp: T + at, __openclaw: { id: entryId() },
      content: blocks([{ type: 'text', text }]),
    } as ChatMessage);
    const rows = processChatMessages([
      prompt('p', 'Go', 0), call('call-a', 'a.ts', 1_000), result('call-a', 'words of a', 2_000), call('call-b', 'b.ts', 3_000), result('call-b', 'words of b', 4_000),
    ]);
    const calls = rows.filter((row) => row.role === 'tool').flatMap((row) => row.toolGroup ?? [{ callId: row.callId, at: row.timestamp.getTime(), result: row.toolResult }]);
    expect(calls.map(({ callId, result: text }) => [callId, text])).toEqual([['call-a', 'words of a'], ['call-b', 'words of b']]);
    expect(rows.some((row) => row.role === 'toolResult')).toBe(false);
  });
});

describe('recognising terminal replies across runtimes', () => {
  it('marks an ACP (acpx/antigravity) final reply with terminalRunId despite missing runTerminal', () => {
    const runId = '35ce64cb-1bd0-4f5f-8739-5422a6037d4f';
    const userId = '819acecf-e496-4c9e-8e3d-2393208c4464';
    const turnId = '8b292d87-fc1a-4be9-928b-399afd00903f';
    const rows = processChatMessages([
      prompt(runId, 'do it again', 0),
      {
        role: 'assistant',
        content: blocks([{ type: 'toolCall', id: 'call_1', name: 'execute', arguments: { CommandLine: 'npm test' } }]),
        stopReason: 'toolUse',
        timestamp: T + 1_000,
        idempotencyKey: `${userId}:acp:${turnId}:acp:tool:call_1:call`,
        __openclaw: { id: entryId(), runId, idempotencyKey: `${userId}:acp:${turnId}:acp:tool:call_1:call` },
      },
      {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'execute',
        content: blocks([{ type: 'text', text: 'Command exited with code 0.' }]),
        timestamp: T + 2_000,
        idempotencyKey: `${userId}:acp:${turnId}:acp:tool:call_1:result`,
        __openclaw: { id: entryId(), runId, idempotencyKey: `${userId}:acp:${turnId}:acp:tool:call_1:result` },
      },
      {
        role: 'assistant',
        content: blocks([
          { type: 'thinking', thinking: 'All tests passed.' },
          { type: 'text', text: '\n\nDone — 314/314 tests passed and lint is clean. How did that look live?' },
        ]),
        stopReason: 'stop',
        timestamp: T + 3_000,
        idempotencyKey: `${userId}:acp:${turnId}:acp:assistant`,
        __openclaw: { id: entryId(), runId, idempotencyKey: `${userId}:acp:${turnId}:acp:assistant` },
      },
    ]);

    const answer = rowWith(rows, 'Done — 314/314 tests passed and lint is clean. How did that look live?');
    expect(answer.terminalRunId).toBe(runId);
    expect(answer.intermediate).toBeFalsy();
    const thinking = rows.find((m) => m.isThinking);
    expect(thinking?.terminalRunId).toBeUndefined();
  });

  it('marks an embedded pi-agent final reply with stopReason=stop, while keeping Codex commentary non-terminal', () => {
    const embeddedRows = processChatMessages([
      prompt('run-emb', 'Check status', 0),
      {
        role: 'assistant',
        content: blocks([{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.md' } }]),
        stopReason: 'toolUse',
        timestamp: T + 1_000,
        __openclaw: { id: entryId(), runId: 'run-emb' },
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: blocks([{ type: 'text', text: 'ok' }]),
        timestamp: T + 1_500,
        __openclaw: { id: entryId(), runId: 'run-emb' },
      },
      {
        role: 'assistant',
        content: blocks([{ type: 'text', text: 'All green.' }]),
        stopReason: 'stop',
        timestamp: T + 2_000,
        __openclaw: { id: entryId(), runId: 'run-emb' },
      },
    ]);
    expect(rowWith(embeddedRows, 'All green.').terminalRunId).toBe('run-emb');

    const codexRows = processChatMessages([
      prompt('run-codex', 'Make it dark', 0),
      {
        role: 'assistant',
        content: blocks([{ type: 'text', text: 'Updating the CSS now.' }]),
        stopReason: 'stop',
        timestamp: T + 1_000,
        idempotencyKey: 'codex-app-server:s1:t1:commentary:m1',
        openclawStreamFallback: { source: 'segment' },
        __openclaw: { id: entryId(), runId: 'run-codex', mirrorOrigin: 'codex-app-server', idempotencyKey: 'codex-app-server:s1:t1:commentary:m1' },
      },
      {
        role: 'assistant',
        content: blocks([{ type: 'toolCall', id: 'c2', name: 'exec', arguments: { command: 'ls' } }]),
        stopReason: 'toolUse',
        timestamp: T + 2_000,
        __openclaw: { id: entryId(), runId: 'run-codex', mirrorOrigin: 'codex-app-server' },
      },
      {
        role: 'assistant',
        content: blocks([{ type: 'text', text: 'Dark mode is live.' }]),
        stopReason: 'stop',
        timestamp: T + 3_000,
        idempotencyKey: 'codex-app-server:s1:t1:assistant',
        __openclaw: { id: entryId(), runId: 'run-codex', mirrorOrigin: 'codex-app-server', runTerminal: true, idempotencyKey: 'codex-app-server:s1:t1:assistant' },
      },
    ]);
    expect(rowWith(codexRows, 'Updating the CSS now.').terminalRunId).toBeUndefined();
    expect(rowWith(codexRows, 'Updating the CSS now.').intermediate).toBe(true);
    expect(rowWith(codexRows, 'Dark mode is live.').terminalRunId).toBe('run-codex');
    expect(rowWith(codexRows, 'Dark mode is live.').intermediate).toBeFalsy();
  });

  it('does not mark Claude CLI interim narration as terminal', () => {
    const runId = '4b2a9137-c3b8-40e7-b913-137d6e2d218e';
    const interimKey = `cli-assistant:${runId}:interim:4cdb3281:26bc1abb`;
    const rows = processChatMessages([
      prompt(runId, 'Audit the PR', 0),
      {
        role: 'assistant',
        content: blocks([{ type: 'text', text: 'Checking the diff first.' }]),
        timestamp: T + 1_000,
        idempotencyKey: interimKey,
        __openclaw: { id: entryId(), runId, idempotencyKey: interimKey },
      },
      importedTools(2_000),
      cliFinal(runId, 'PR looks clean.', 3_000),
    ]);

    expect(rowWith(rows, 'Checking the diff first.').terminalRunId).toBeUndefined();
    expect(rowWith(rows, 'Checking the diff first.').intermediate).toBe(true);
    expect(rowWith(rows, 'PR looks clean.').terminalRunId).toBe(runId);
    expect(rowWith(rows, 'PR looks clean.').intermediate).toBeFalsy();
  });
});

describe('an ending the gateway does not state', () => {
  const words = (runId: string, text: string, at: number, more: Partial<ChatMessage> = {}, meta: Record<string, unknown> = {}): ChatMessage => ({
    role: 'assistant', content: blocks([{ type: 'text', text }]), stopReason: 'stop', timestamp: T + at, __openclaw: { id: entryId(), runId, ...meta }, ...more,
  });
  const call = (runId: string, at: number): ChatMessage => ({
    role: 'assistant', content: blocks([{ type: 'toolCall', id: `c-${at}`, name: 'exec', arguments: { command: 'ls' } }]), stopReason: 'toolUse', timestamp: T + at, __openclaw: { id: entryId(), runId },
  });
  const endings = (entries: ChatMessage[]) => processChatMessages(entries)
    .filter((row) => row.terminalRunId)
    .map((row) => [row.rawText, Boolean(row.terminalInferred)]);

  it('is the last reply of the run read so far, and says that it is inferred', () => {
    expect(endings([prompt('k', 'Check', 0), words('r', 'Looking.', 1_000)])).toEqual([['Looking.', true]]);
    expect(endings([prompt('k', 'Check', 0), words('r', 'Looking.', 1_000), call('r', 2_000), words('r', 'All green.', 3_000)])).toEqual([['All green.', true]]);
  });

  it('is none once the run went on, and the words are narration', () => {
    const rows = processChatMessages([prompt('k', 'Check', 0), words('r', 'Looking.', 1_000), call('r', 2_000)]);
    expect(rowWith(rows, 'Looking.')).toMatchObject({ intermediate: true });
    expect(rowWith(rows, 'Looking.').terminalRunId).toBeUndefined();
  });

  it('is none when the run went on after a prompt steered into it', () => {
    expect(endings([prompt('k', 'Check', 0), words('r', 'Looking.', 1_000), prompt('k2', 'The logs too', 1_500), words('r', 'All green.', 3_000)]))
      .toEqual([['All green.', true]]);
  });

  it('gives way to the reply the gateway names, which is not inferred', () => {
    expect(endings([prompt('k', 'Check', 0), words('r', 'Looking.', 1_000), words('r', 'All green.', 3_000, {}, { runTerminal: true })])).toEqual([['All green.', false]]);
    expect(endings([prompt('k', 'Check', 0), cliFinal('r', 'All green.', 3_000)])).toEqual([['All green.', false]]);
  });

  it('stays when only a post or another run follows it', () => {
    const post = words('r', 'Posted.', 4_000, { idempotencyKey: 'r:message-tool:1' });
    expect(endings([prompt('k', 'Check', 0), words('r', 'All green.', 3_000), post])).toEqual([['All green.', true]]);
    expect(endings([prompt('k', 'Check', 0), words('r', 'All green.', 3_000), prompt('k2', 'More', 5_000), call('r2', 6_000)])).toEqual([['All green.', true]]);
  });
});
