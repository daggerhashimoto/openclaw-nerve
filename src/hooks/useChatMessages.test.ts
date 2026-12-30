/** Tests for the pure message helpers in useChatMessages. */
import { describe, it, expect } from 'vitest';
import { isLikelyDuplicateMessage, markLiveFinal, mergeFinalMessages } from './useChatMessages';
import { processChatMessages } from '@/features/chat/operations/loadHistory';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage } from '@/types';

const T = 1_700_000_015_000;

/** A row as chat.history yields it: the gateway gave its transcript entry an id. */
function historyRow(role: ChatMessage['role'], text: string, id: string, ts: number): ChatMsg {
  const [row] = processChatMessages([{ role, content: text, timestamp: ts, __openclaw: { id } }]);
  return row;
}

/** A row from a live chat final: the gateway sends no transcript id with it. */
function liveRow(text: string, ts: number): ChatMsg {
  const [row] = processChatMessages([{ role: 'assistant', content: text, timestamp: ts }]);
  return row;
}

const texts = (msgs: ChatMsg[]) => msgs.map((m) => m.rawText);

/**
 * A visible row history records after a reply. #376 hit this with a compaction row;
 * those are hidden since #374, so the tests use a row that still shows.
 */
const LATER_ROW = 'Model switched to gpt-5.5';

describe('mergeFinalMessages', () => {
  it('keeps one copy when history already showed the reply and a later row after it', () => {
    // The shape behind #376: a recovery read history after the reply was recorded and
    // a later row followed it, before the live final arrived.
    const existing = [
      historyRow('user', 'Audit task 10', 'e1', T),
      historyRow('assistant', 'Task 10 audit is verified complete.', 'e2', T + 18_000),
      historyRow('system', LATER_ROW, 'e3', T + 40_000),
    ];

    const result = mergeFinalMessages(existing, [liveRow('Task 10 audit is verified complete.', T + 45_000)]);

    expect(result).toEqual(existing);
  });

  it('keeps one copy when a tool result follows the reply in its turn', () => {
    const existing = processChatMessages([
      { role: 'user', content: 'Check it', timestamp: T, __openclaw: { id: 'e1' } },
      { role: 'assistant', content: 'Checked, all good.', timestamp: T + 2000, __openclaw: { id: 'e2' } },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'c1', name: 'exec', input: { command: 'ls' } }],
        timestamp: T + 3000,
        __openclaw: { id: 'e3' },
      },
    ]);

    const result = mergeFinalMessages(existing, [liveRow('Checked, all good.', T + 4000)]);

    expect(texts(result).filter((t) => t === 'Checked, all good.')).toHaveLength(1);
    expect(result).toHaveLength(existing.length);
  });

  it('keeps one copy when a system line follows the reply', () => {
    const existing = [
      historyRow('user', 'Question', 'e1', T),
      historyRow('assistant', 'Answer', 'e2', T + 1000),
      { ...historyRow('system', 'Send error: Timeout', 'e3', T + 2000), msgId: 'm-local-error' },
    ];

    const result = mergeFinalMessages(existing, [liveRow('Answer', T + 3000)]);

    expect(texts(result)).toEqual(['Question', 'Answer', 'Send error: Timeout']);
  });

  it('replaces a live copy earlier in the turn in place', () => {
    const existing = [
      historyRow('user', 'Question', 'e1', T),
      liveRow('Answer', T + 1000),
      historyRow('system', LATER_ROW, 'e2', T + 2000),
    ];
    const incoming = liveRow('Answer', T + 1500);

    const result = mergeFinalMessages(existing, [incoming]);

    expect(texts(result)).toEqual(['Question', 'Answer', LATER_ROW]);
    expect(result[1]).toBe(incoming);
  });

  it('looks past a prompt typed after the reply that is still sending', () => {
    const existing = [
      historyRow('user', 'Question', 'e1', T),
      historyRow('assistant', 'Answer', 'e2', T + 1000),
      { ...historyRow('user', 'Follow-up', 'x', T + 5000), msgId: 'm-local', tempId: 'k1', pending: true },
    ];

    const result = mergeFinalMessages(existing, [liveRow('Answer', T + 2000)]);

    expect(texts(result)).toEqual(['Question', 'Answer', 'Follow-up']);
  });

  it('keeps the same reply in a new turn as a second row', () => {
    const existing = [
      historyRow('user', 'First request', 'e1', T),
      historyRow('assistant', 'Done.', 'e2', T + 1000),
      historyRow('user', 'Second request', 'e3', T + 3000),
    ];

    const result = mergeFinalMessages(existing, [liveRow('Done.', T + 5000)]);

    expect(texts(result)).toEqual(['First request', 'Done.', 'Second request', 'Done.']);
  });

  it('keeps the same reply minutes later as a second row when no prompt separates them', () => {
    // A heartbeat run's prompt is hidden, so its reply lands in the previous turn.
    const existing = [
      historyRow('user', 'Status?', 'e1', T),
      historyRow('assistant', 'All quiet.', 'e2', T + 1000),
    ];

    const result = mergeFinalMessages(existing, [liveRow('All quiet.', T + 5 * 60_000)]);

    expect(texts(result)).toEqual(['Status?', 'All quiet.', 'All quiet.']);
  });

  it('does not let one row stand in for two incoming replies', () => {
    const existing = [historyRow('user', 'Question', 'e1', T), historyRow('assistant', 'Done.', 'e2', T + 1000)];

    const result = mergeFinalMessages(existing, [
      ...processChatMessages([{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }], timestamp: T + 2000 }]),
      historyRow('system', LATER_ROW, 'e3', T + 2500),
      liveRow('Done.', T + 3000),
    ]);

    expect(texts(result)).toEqual(['Question', 'Done.', LATER_ROW, 'Done.']);
  });

  describe('a live final and the reply history recorded as its run\'s terminal one', () => {
    /** A reply as chat.history yields it, recorded by run `runId`; `terminal` marks the run's last reply. */
    function runReply(text: string, id: string, ts: number, runId: string, terminal = true): ChatMsg {
      const [row] = processChatMessages([{
        role: 'assistant',
        content: text,
        timestamp: ts,
        __openclaw: { id, runId, ...(terminal ? { runTerminal: true } : {}) },
      }]);
      return row;
    }

    it('keeps one copy when the final arrives after the next prompt is on screen', () => {
      // A history read showed the reply, the operator sent the next prompt, then the final came.
      const existing = [
        historyRow('user', 'Audit task 10', 'e1', T),
        runReply('Task 10 audit is verified complete.', 'e2', T + 18_000, 'run-1'),
        historyRow('user', 'Thanks, next one', 'e3', T + 25_000),
      ];

      const result = mergeFinalMessages(existing, [liveRow('Task 10 audit is verified complete.', T + 26_000)], 'run-1');

      expect(result).toEqual(existing);
    });

    it('keeps one copy when the final arrives minutes after the reply was recorded', () => {
      // A compaction ran between the reply and the end of the run, so the final is 85s late.
      const existing = [
        historyRow('user', 'Audit task 10', 'e1', T),
        runReply('Task 10 audit is verified complete.', 'e2', T + 18_000, 'run-1'),
      ];

      const result = mergeFinalMessages(existing, [liveRow('Task 10 audit is verified complete.', T + 103_000)], 'run-1');

      expect(result).toEqual(existing);
    });

    it('keeps the history copy, with the image only history has', () => {
      const [withImage] = processChatMessages([{
        role: 'assistant',
        content: [
          { type: 'text', text: 'Here it is.' },
          { type: 'image', url: '/api/chat/media/outgoing/s/1/full', alt: 'image.png' },
        ],
        timestamp: T + 1000,
        __openclaw: { id: 'e2', runId: 'run-1', runTerminal: true },
      }]);
      const existing = [historyRow('user', 'Make an image', 'e1', T), withImage, historyRow('user', 'Nice', 'e3', T + 5000)];

      const result = mergeFinalMessages(existing, [liveRow('Here it is.', T + 6000)], 'run-1');

      expect(result).toEqual(existing);
    });

    it('keeps the same reply from another run as a second row', () => {
      const existing = [
        historyRow('user', 'First request', 'e1', T),
        runReply('Done.', 'e2', T + 1000, 'run-1'),
        historyRow('user', 'Second request', 'e3', T + 3000),
      ];

      const result = mergeFinalMessages(existing, [liveRow('Done.', T + 5000)], 'run-2');

      expect(texts(result)).toEqual(['First request', 'Done.', 'Second request', 'Done.']);
    });

    it('does not take an interim reply of the run for its final', () => {
      const existing = [
        historyRow('user', 'Write about clouds', 'e1', T),
        runReply('Clouds form.', 'e2', T + 1000, 'run-1', false),
        historyRow('user', 'And rain?', 'e3', T + 3000),
      ];

      const result = mergeFinalMessages(existing, [liveRow('Clouds form.', T + 5000)], 'run-1');

      expect(texts(result)).toEqual(['Write about clouds', 'Clouds form.', 'And rain?', 'Clouds form.']);
    });

    it('takes the run\'s final reply for the final when the frame words it differently', () => {
      const existing = [
        historyRow('user', 'Write about clouds', 'e1', T),
        runReply('Rain falls.', 'e2', T + 1000, 'run-1'),
        historyRow('user', 'And snow?', 'e3', T + 3000),
      ];

      const result = mergeFinalMessages(existing, [liveRow('Rain falls. Done.', T + 5000)], 'run-1');

      expect(result).toEqual(existing);
    });

    it('takes the current turn\'s recorded ending reply for the final when the frame names another run, however late it is', () => {
      const existing = [
        historyRow('user', 'Audit task 10', 'e1', T),
        runReply('Task 10 audit is verified complete.', 'e2', T + 18_000, 'run-1'),
      ];

      const late = liveRow('Task 10 audit is verified complete.', T + 103_000);
      expect(mergeFinalMessages(existing, [late], 'client-run-9')).toEqual(existing);
      // A frame that names no run at all
      expect(mergeFinalMessages(existing, [late])).toEqual(existing);
      // The words are what tell it from another reply
      expect(texts(mergeFinalMessages(existing, [liveRow('Task 10 audit failed.', T + 20_000)], 'client-run-9')))
        .toEqual(['Audit task 10', 'Task 10 audit is verified complete.', 'Task 10 audit failed.']);
    });

    it('gives the recorded copy the images of the live final when history\'s has none', () => {
      const existing = [
        historyRow('user', 'Make an image', 'e1', T),
        runReply('Here it is.', 'e2', T + 1000, 'run-1'),
      ];
      const image = { mimeType: 'image/png', content: 'AAAA', preview: 'data:,', name: 'image' };
      const live = { ...liveRow('Here it is.', T + 2000), images: [image] };

      for (const [name, runId, row] of [
        ['the same run', 'run-1', live],
        ['the same run, worded differently', 'run-1', { ...live, rawText: 'Here it is!' }],
        ['another run, the same words, minutes late', 'client-run-9', { ...live, timestamp: new Date(T + 200_000) }],
      ] as const) {
        const result = mergeFinalMessages(existing, [row], runId);
        expect(result, name).toHaveLength(2);
        expect(result[1].images, name).toEqual([image]);
        expect(result[1].msgId, name).toBe(existing[1].msgId);
      }
    });

    it('gives the run id alone to the reply that ends the run, the last of the frame, and matches the others by their words', () => {
      const existing = [
        historyRow('user', 'Check the logs', 'e1', T),
        runReply('Done.', 'e2', T + 1000, 'run-1'),
      ];

      const result = mergeFinalMessages(existing, [liveRow('I checked the logs.', T + 2000), liveRow('Done.', T + 2500)], 'run-1');

      // "Done." is the recorded reply; the narration before it is a row of its own, not the recorded reply's copy
      expect(texts(result).filter((text) => text === 'Done.')).toHaveLength(1);
      expect(texts(result)).toContain('I checked the logs.');
      expect(result.find((row) => row.rawText === 'Done.')?.msgId).toBe(existing[1].msgId);
    });

    it('does not take a user row of a multi-message final for the recorded reply with the same words', () => {
      const existing = [
        historyRow('user', 'Say it', 'e1', T),
        runReply('Done.', 'e2', T + 1000, 'run-1'),
      ];
      const user = { ...liveRow('Done.', T + 2000), role: 'user' as const };

      const result = mergeFinalMessages(existing, [user], 'client-run-9');

      expect(result.map((row) => [row.role, row.rawText])).toEqual([['user', 'Say it'], ['assistant', 'Done.'], ['user', 'Done.']]);
    });

    it('does not take an earlier turn\'s ending reply with the same words for a final of the current turn', () => {
      const existing = [
        historyRow('user', 'First request', 'e1', T),
        runReply('Done.', 'e2', T + 1000, 'run-1'),
        historyRow('user', 'Second request', 'e3', T + 3000),
      ];

      const result = mergeFinalMessages(existing, [liveRow('Done.', T + 120_000)], 'client-run-9');

      expect(texts(result)).toEqual(['First request', 'Done.', 'Second request', 'Done.']);
    });

    it('matches image-only ending replies by image signature without collapsing distinct image-only replies', () => {
      const shotA = { url: '/api/chat-media?path=%2Fapi%2Fchat%2Fmedia%2Foutgoing%2Fsess%2Fa%2Ffull', alt: 'A' };
      const shotB = { url: '/api/chat-media?path=%2Fapi%2Fchat%2Fmedia%2Foutgoing%2Fsess%2Fb%2Ffull', alt: 'B' };
      const recorded: ChatMsg = {
        ...runReply('placeholder', 'e2', T + 1000, 'run-1'),
        html: '',
        rawText: '',
        extractedImages: [shotA],
      };
      const existing = [
        historyRow('user', 'Show shot', 'e1', T),
        recorded,
      ];

      const sameImage: ChatMsg = {
        ...liveRow('placeholder', T + 120_000),
        html: '',
        rawText: '',
        extractedImages: [shotA],
      };
      expect(mergeFinalMessages(existing, [sameImage], 'client-run-9')).toEqual(existing);

      const otherImage: ChatMsg = {
        ...liveRow('placeholder', T + 120_000),
        html: '',
        rawText: '',
        extractedImages: [shotB],
      };
      expect(mergeFinalMessages(existing, [otherImage], 'client-run-9')).toHaveLength(3);
    });

    it('prefers the primary terminal row over an earlier split fragment when matching by runId', () => {
      const existing = [
        historyRow('user', 'Run check', 'e1', T),
        { ...runReply('Part one', 'e2', T + 1000, 'run-1'), msgId: 'h-e2-0', terminalPart: 0 },
        { ...runReply('Final part', 'e2', T + 1000, 'run-1'), msgId: 'h-e2-1' },
      ];
      const image = { mimeType: 'image/png', content: 'AAAA', preview: 'data:image/png;base64,AAAA', name: 'shot.png' };
      const live = { ...liveRow('Final part (reworded)', T + 2000), images: [image] };

      const result = mergeFinalMessages(existing, [live], 'run-1');
      expect(result).toHaveLength(3);
      expect(result[1].images).toBeUndefined();
      expect(result[2].images).toEqual([image]);
    });
  });
});

describe('markLiveFinal', () => {
  it('marks the replies of a final frame with the run it names, and leaves thinking and other rows alone', () => {
    const reply = liveRow('Done.', T);
    const thinking = { ...liveRow('hmm', T), isThinking: true };
    const user = historyRow('user', 'Hi', 'e1', T);
    const [marked, think, prompt] = markLiveFinal([reply, thinking, user], 'run-1');
    expect(marked.liveFinal).toEqual({ runId: 'run-1' });
    expect(think).toBe(thinking);
    expect(prompt).toBe(user);
    expect(markLiveFinal([reply])[0].liveFinal).toEqual({});
  });
});

describe('isLikelyDuplicateMessage', () => {
  it('treats identical live replies within a minute as one', () => {
    expect(isLikelyDuplicateMessage(liveRow('Working on it.', T), liveRow('Working on it.', T + 5000))).toBe(true);
  });

  it('treats identical replies further apart as two', () => {
    expect(isLikelyDuplicateMessage(liveRow('Working on it.', T), liveRow('Working on it.', T + 61_000))).toBe(false);
  });
});

describe('a live final beside a reply with the same words', () => {
  const shot = (content: string) => ({ mimeType: 'image/png', content, preview: `data:image/png;base64,${content}`, name: 'image' });
  const recorded = (text: string, id: string, ts: number, meta: Record<string, unknown>): ChatMsg =>
    processChatMessages([{ role: 'assistant', content: text, stopReason: 'stop', timestamp: ts, __openclaw: { id, ...meta } }])[0];
  const localPrompt = (key: string, ts: number, state: Partial<ChatMsg>): ChatMsg => ({
    msgId: `m-${key}`, role: 'user', html: '', rawText: 'Again', timestamp: new Date(ts), tempId: key, ...state,
  });

  it('keeps the live final of another run', () => {
    const [first] = markLiveFinal([liveRow('Done.', T)], 'run-1');
    const existing = [historyRow('user', 'Go', 'e1', T - 1000), first];

    const result = mergeFinalMessages(existing, markLiveFinal([liveRow('Done.', T + 5000)], 'run-2'), 'run-2');

    expect(result.slice(1).map((row) => row.liveFinal?.runId)).toEqual(['run-1', 'run-2']);
  });

  it('keeps the answer that beat the acknowledgement of its own prompt', () => {
    const existing = [
      historyRow('user', 'Go', 'e1', T),
      recorded('Done.', 'e2', T + 1000, { runId: 'internal-1', runTerminal: true }),
      localPrompt('run-2', T + 3000, { pending: true }),
    ];

    expect(texts(mergeFinalMessages(existing, [liveRow('Done.', T + 5000)], 'run-2'))).toEqual(['Go', 'Done.', 'Again', 'Done.']);
  });

  it('tells two inline screenshots under one caption apart', () => {
    const one = { ...liveRow('Here it is.', T), images: [shot('AAAA')] };
    const two = { ...liveRow('Here it is.', T + 4000), images: [shot('BBBB')] };

    expect(isLikelyDuplicateMessage(one, two)).toBe(false);
    expect(isLikelyDuplicateMessage(one, { ...one, timestamp: new Date(T + 4000) })).toBe(true);
    expect(mergeFinalMessages([historyRow('user', 'Show both', 'e1', T - 1000), one], [two])).toHaveLength(3);
  });

  it('does not give the final to words of its run from before a tool call', () => {
    const narration = recorded('Checking GitHub.', 'e2', T + 1000, { runId: 'run-1' });
    const existing = [historyRow('user', 'Open pull requests?', 'e1', T), narration];

    const result = mergeFinalMessages(existing, [liveRow('Two are open.', T + 9000)], 'run-1');

    expect(texts(result)).toEqual(['Open pull requests?', 'Checking GitHub.', 'Two are open.']);
    // A frame that repeats the recorded words with more around them is still that reply
    expect(mergeFinalMessages(existing, [liveRow('Checking GitHub. Done.', T + 2000)], 'run-1')).toEqual(existing);
  });
});
