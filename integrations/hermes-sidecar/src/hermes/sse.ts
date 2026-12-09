/**
 * An incremental parser for text/event-stream, per the HTML standard's "event stream
 * interpretation": lines end in CRLF, LF or CR (a CR at the end of one chunk and an LF at the start
 * of the next are one line end), `:` lines are comments, `data` lines join with "\n", a blank line
 * dispatches, and an event cut off by the end of the stream is dropped.
 *
 * Hermes' run stream sends `: open`, `: keepalive` and `: stream closed` comments and frames of
 * `id: <seq>` plus one `data: <json>` line (gateway/platforms/api_server.py:212 `_sse_frame`).
 */

export interface SseMessage {
  /** The `event:` field, or "message" when there was none. */
  event: string;
  data: string;
  /** The last event id seen when this message was dispatched (sticky, as the standard has it). */
  id: string | null;
}

export class SseParseError extends Error {}

export class SseParser {
  private buffer = '';
  private pendingCR = false;
  private started = false;
  private data: string[] = [];
  private dataBytes = 0;
  private eventType = '';
  /** The id the next dispatched event carries (the standard's "last event ID buffer"). */
  private idBuffer: string | null = null;
  /** The id of the last event dispatched. */
  private lastId: string | null = null;
  /** Comment lines seen so far (keepalives). */
  comments = 0;
  private readonly maxEventBytes: number;

  constructor(options: { maxEventBytes?: number } = {}) {
    this.maxEventBytes = options.maxEventBytes ?? 8 * 1024 * 1024;
  }

  /** Feed decoded text; returns the events it completed. */
  push(text: string): SseMessage[] {
    let chunk = text;
    if (!this.started && chunk.length > 0) {
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    if (this.pendingCR) {
      this.pendingCR = false;
      if (chunk.startsWith('\n')) chunk = chunk.slice(1);
    }
    const out: SseMessage[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk.charCodeAt(i);
      if (ch !== 0x0a && ch !== 0x0d) continue;
      const line = this.buffer + chunk.slice(start, i);
      this.buffer = '';
      if (ch === 0x0d) {
        if (i + 1 < chunk.length) {
          if (chunk.charCodeAt(i + 1) === 0x0a) i += 1;
        } else {
          this.pendingCR = true;
        }
      }
      start = i + 1;
      const message = this.line(line);
      if (message) out.push(message);
    }
    this.buffer += chunk.slice(start);
    if (this.buffer.length > this.maxEventBytes) throw new SseParseError('event stream line too long');
    return out;
  }

  /**
   * The stream ended: an event without its blank line is dropped, per the standard, and so is an
   * id it carried (the event never happened).
   */
  end(): void {
    this.buffer = '';
    this.pendingCR = false;
    this.data = [];
    this.dataBytes = 0;
    this.eventType = '';
    this.idBuffer = this.lastId;
  }

  /** The id of the last event that carried one. */
  get lastEventId(): string | null {
    return this.lastId;
  }

  private line(line: string): SseMessage | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) {
      this.comments += 1;
      return null;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        this.eventType = value;
        break;
      case 'data':
        this.dataBytes += value.length + 1;
        if (this.dataBytes > this.maxEventBytes) throw new SseParseError('event stream event too large');
        this.data.push(value);
        break;
      case 'id':
        if (!value.includes('\u0000')) this.idBuffer = value;
        break;
      default:
        // `retry` and unknown fields: nothing for this client to do
        break;
    }
    return null;
  }

  private dispatch(): SseMessage | null {
    const data = this.data;
    const type = this.eventType;
    this.data = [];
    this.dataBytes = 0;
    this.eventType = '';
    this.lastId = this.idBuffer;
    if (data.length === 0) return null;
    return { event: type || 'message', data: data.join('\n'), id: this.idBuffer };
  }
}
