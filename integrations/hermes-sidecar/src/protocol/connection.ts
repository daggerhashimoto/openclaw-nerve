/**
 * One client connection: its handshake state, its event sequence and its outbound backpressure.
 *
 * Event frames are numbered per connection from 1, after hello-ok, the way an OpenClaw gateway
 * numbers them (Nerve's ChatContext treats a gap in `seq` as lost frames and reads history again).
 * A client that stops reading is not buffered for without bound: once more than
 * `maxBufferedBytes` would be queued on its socket, the connection is closed (1013) and its socket
 * cut at once (a peer that does not read never answers a close), and Nerve
 * reconnects and reads history.
 */
import type { WebSocket } from 'ws';
import type { DeviceVerdict } from './device.js';
import type { EventFrame, OutboundFrame } from './frames.js';
import type { FrameLog } from './frameLog.js';

export type ConnectionPhase = 'challenged' | 'ready' | 'closed';

export interface ConnectionOptions {
  maxBufferedBytes: number;
  frameLog?: FrameLog | null;
}

export class Connection {
  readonly id: string;
  readonly ws: WebSocket;
  readonly nonce: string;
  readonly openedAt = Date.now();
  phase: ConnectionPhase = 'challenged';
  scopes: ReadonlySet<string> = new Set();
  clientId = 'unknown';
  instanceId: string | null = null;
  /** The peer the socket came from (Nerve's server, through its proxy), for logs and HS-10's rules. */
  remoteAddress: string | null = null;
  /** The upgrade request's Origin header: Nerve's proxy forwards the browser page's. */
  origin: string | null = null;
  /** The device block the connect carried (unverified until HS-10), or why there is none. */
  device: DeviceVerdict = { status: 'absent' };
  /** Requests this connection has open. */
  inFlight = 0;
  /** Answered the last heartbeat ping. */
  alive = true;
  private readonly extensions = new Map<string, unknown>();
  private seq = 0;
  private readonly options: ConnectionOptions;

  constructor(id: string, ws: WebSocket, nonce: string, options: ConnectionOptions) {
    this.id = id;
    this.ws = ws;
    this.nonce = nonce;
    this.options = options;
  }

  get ready(): boolean {
    return this.phase === 'ready';
  }

  /**
   * Per-connection state of one owner (a method group, the hardening): made by `init` on first use,
   * dropped with the connection. Owners keep to their own name.
   */
  data<T>(owner: string, init: () => T): T {
    if (!this.extensions.has(owner)) this.extensions.set(owner, init());
    return this.extensions.get(owner) as T;
  }

  /** The seq the next event frame gets (tests). */
  get nextSeq(): number {
    return this.seq + 1;
  }

  /** Send an event. After hello-ok it takes the next seq; the challenge before it has none. */
  sendEvent(event: string, payload: unknown): boolean {
    const frame: EventFrame = this.ready
      ? { type: 'event', event, payload, seq: this.seq + 1 }
      : { type: 'event', event, payload };
    const sent = this.send(frame);
    if (sent && this.ready) this.seq += 1;
    return sent;
  }

  /** Send a frame, or close the connection when its socket is backed up past the limit. */
  send(frame: OutboundFrame): boolean {
    if (this.phase === 'closed' || this.ws.readyState !== 1 /* OPEN */) return false;
    let data: string;
    try {
      data = JSON.stringify(frame);
    } catch {
      return false;
    }
    if (this.ws.bufferedAmount + Buffer.byteLength(data) > this.options.maxBufferedBytes) {
      // A peer that does not read never answers the close handshake either: cut the socket, so its
      // hub slot frees now rather than when the handshake times out
      this.close(1013, 'backlog exceeded');
      this.ws.terminate();
      return false;
    }
    this.options.frameLog?.write('out', this.id, frame);
    this.ws.send(data);
    return true;
  }

  close(code: number, reason: string): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
  }
}
