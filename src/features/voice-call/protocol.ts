/** Parse OpenAI Realtime data-channel messages into small call actions. */

export interface ParsedToolCall {
  itemId?: string;
  callId: string;
  name: string;
  args: string;
}

export type RealtimeEvent =
  | { kind: 'transcript'; role: 'user' | 'assistant'; id?: string; text: string; final: boolean }
  | { kind: 'tool-calls'; calls: ParsedToolCall[] }
  | { kind: 'response-started' }
  | { kind: 'response-done'; status: string; message?: string }
  | { kind: 'speech-started' }
  | { kind: 'speech-stopped' }
  | { kind: 'error'; message: string; fatal: boolean; source?: 'transcription' }
  | { kind: 'ignored' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function itemIdOf(record: Record<string, unknown>): string | undefined {
  const id = textValue(record.item_id).trim() || textValue(record.itemId).trim();
  return id || undefined;
}

function responseStatus(record: Record<string, unknown>): string {
  const response = isRecord(record.response) ? record.response : undefined;
  return textValue(response?.status).trim() || 'completed';
}

function responseErrorMessage(record: Record<string, unknown>): string | undefined {
  const response = isRecord(record.response) ? record.response : undefined;
  const details = isRecord(response?.status_details) ? response.status_details : undefined;
  const error = isRecord(details?.error) ? details.error : undefined;
  const message = textValue(error?.message).trim() || textValue(details?.reason).trim();
  return message || undefined;
}

/** OpenAI GA reports completed function calls on the finished response. */
export function extractToolCalls(record: Record<string, unknown>): ParsedToolCall[] {
  const response = isRecord(record.response) ? record.response : undefined;
  if (!Array.isArray(response?.output)) return [];

  const calls: ParsedToolCall[] = [];
  for (const item of response.output) {
    if (!isRecord(item) || item.type !== 'function_call') continue;
    if (typeof item.status === 'string' && item.status !== 'completed') continue;
    const callId = textValue(item.call_id).trim();
    const name = textValue(item.name).trim();
    const args = typeof item.arguments === 'string'
      ? item.arguments
      : item.arguments === undefined
        ? ''
        : JSON.stringify(item.arguments);
    if (!callId || !name || !args.trim()) continue;
    calls.push({
      ...(textValue(item.id).trim() ? { itemId: textValue(item.id).trim() } : {}),
      callId,
      name,
      args: args.trim(),
    });
  }
  return calls;
}

/**
 * Convert one data-channel payload into zero or more call events. Unknown
 * provider events stay ignored so a newer Realtime protocol does not break an
 * active call.
 */
export function parseRealtimeMessage(raw: string): RealtimeEvent[] {
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return [{ kind: 'ignored' }];
  }
  if (!isRecord(record) || typeof record.type !== 'string') return [{ kind: 'ignored' }];

  const id = itemIdOf(record);
  switch (record.type) {
    case 'conversation.item.input_audio_transcription.delta': {
      const text = textValue(record.delta);
      return text ? [{ kind: 'transcript', role: 'user', ...(id ? { id } : {}), text, final: false }] : [{ kind: 'ignored' }];
    }
    case 'conversation.item.input_audio_transcription.completed': {
      const text = textValue(record.transcript);
      return text.trim()
        ? [{ kind: 'transcript', role: 'user', ...(id ? { id } : {}), text, final: true }]
        : [{ kind: 'ignored' }];
    }
    case 'conversation.item.input_audio_transcription.failed': {
      const error = isRecord(record.error) ? record.error : undefined;
      return [{ kind: 'error', message: textValue(error?.message) || 'The provider could not transcribe that speech.', fatal: false, source: 'transcription' }];
    }

    case 'response.audio_transcript.delta':
    case 'response.output_audio_transcript.delta':
    case 'response.output_text.delta':
    case 'response.text.delta': {
      const text = textValue(record.delta);
      return text ? [{ kind: 'transcript', role: 'assistant', ...(id ? { id } : {}), text, final: false }] : [{ kind: 'ignored' }];
    }
    case 'response.audio_transcript.done':
    case 'response.output_audio_transcript.done':
    case 'response.output_text.done':
    case 'response.text.done': {
      const text = textValue(record.transcript) || textValue(record.text);
      return text.trim()
        ? [{ kind: 'transcript', role: 'assistant', ...(id ? { id } : {}), text, final: true }]
        : [{ kind: 'ignored' }];
    }

    case 'response.created': {
      return [{ kind: 'response-started' }];
    }
    case 'response.cancelled': {
      return [{ kind: 'response-done', status: 'cancelled' }];
    }
    case 'response.done': {
      const status = responseStatus(record);
      const message = status === 'failed' || status === 'incomplete' ? responseErrorMessage(record) : undefined;
      const calls = status === 'completed' ? extractToolCalls(record) : [];
      const events: RealtimeEvent[] = [];
      if (calls.length) events.push({ kind: 'tool-calls', calls });
      events.push({ kind: 'response-done', status, ...(message ? { message } : {}) });
      return events;
    }

    case 'input_audio_buffer.speech_started':
      return [{ kind: 'speech-started' }];
    case 'input_audio_buffer.speech_stopped':
      return [{ kind: 'speech-stopped' }];

    case 'error': {
      const error = isRecord(record.error) ? record.error : undefined;
      const message = textValue(error?.message).trim()
        || textValue(record.message).trim()
        || 'The voice provider reported an error.';
      return [{ kind: 'error', message, fatal: false }];
    }

    // GPT-Live/verbatim transcript shapes; harmless if a GA provider never sends them.
    case 'input_transcript.added':
    case 'output_transcript.added': {
      const item = isRecord(record.item) ? record.item : undefined;
      const text = textValue(item?.text);
      const role = record.type === 'input_transcript.added' ? 'user' : 'assistant';
      return text.trim()
        ? [{ kind: 'transcript', role, ...(textValue(item?.id).trim() ? { id: textValue(item?.id).trim() } : {}), text, final: false }]
        : [{ kind: 'ignored' }];
    }
    case 'turn.done': {
      const turn = isRecord(record.turn) ? record.turn : undefined;
      const role = turn?.role === 'assistant' ? 'assistant' : 'user';
      const text = textValue(turn?.transcript);
      return text.trim()
        ? [{ kind: 'transcript', role, ...(textValue(turn?.id).trim() ? { id: textValue(turn?.id).trim() } : {}), text, final: true }]
        : [{ kind: 'ignored' }];
    }

    default:
      return [{ kind: 'ignored' }];
  }
}
