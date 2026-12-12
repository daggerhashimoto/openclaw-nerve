/**
 * HS-09: what Nerve's chat view gets from `useGateway()` (connection state, `rpc`, `subscribe`),
 * backed by a real protocol v4 connection to the sidecar instead of Nerve's simulator
 * (src/test/sim/gatewaySim.ts). It answers as Nerve's `useWebSocket` does: a refusal rejects with
 * a `GatewayRequestError`, a request out when the socket drops rejects with a plain `Error`, a
 * request on no connection rejects at once.
 *
 * The test drives the connection the way the simulator's controls do: `drop()` cuts the socket
 * (frames and answers still out are lost, requests out reject), `reconnect()` opens a new one,
 * whose frames are numbered from 1 again.
 */
import WebSocket from 'ws';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import type { GatewayEvent } from '@/types';
import { TEST_TOKEN } from '../helpers/harness.js';

type Pending = { method: string; params: Record<string, unknown>; resolve: (value: unknown) => void; reject: (reason: unknown) => void; timer: ReturnType<typeof setTimeout> | null };

interface Hold {
  match: (method: string, params: Record<string, unknown>) => boolean;
  /** Release once an answer to another request of the same method was delivered. */
  untilNext: boolean;
  frame: ResFrame | null;
  id: string | null;
  arrived: () => void;
}

type ResFrame = { type: string; id?: string; ok?: boolean; payload?: unknown; error?: { code: string; message: string; details?: unknown } };

export class LiveGateway {
  connectionState: 'connected' | 'reconnecting' | 'disconnected' = 'disconnected';
  /** Every request sent, in order, as sent. */
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  /** Frames and answers received, and requests sent: a test waits for this to stop moving. */
  activity = 0;
  private ws: WebSocket | null = null;
  private handler: ((msg: GatewayEvent) => void) | null = null;
  private readonly pending = new Map<string, Pending>();
  private hold: Hold | null = null;
  /** Answers of `chat.history`, in the order they reached the view (the cursor read or not, and its flags). */
  readonly historyAnswers: Array<{ cursor: boolean; windowReset: boolean; count: number; olderCursor: boolean }> = [];
  private nextId = 0;
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  get inFlight(): number {
    return this.pending.size;
  }

  /** Requests of one method sent so far. */
  sent(method: string): Array<Record<string, unknown>> {
    return this.requests.filter((r) => r.method === method).map((r) => r.params);
  }

  readonly rpc = (method: string, params: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<unknown> => {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.connectionState !== 'connected') return Promise.reject(new Error('Not connected'));
    const id = `lg-${++this.nextId}`;
    this.requests.push({ method, params: structuredClone(params) });
    this.activity += 1;
    return new Promise((resolve, reject) => {
      const timer = options.timeoutMs ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Timeout'));
      }, options.timeoutMs) : null;
      this.pending.set(id, { method, params, resolve, reject, timer });
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  };

  readonly subscribe = (handler: (msg: GatewayEvent) => void): (() => void) => {
    this.handler = handler;
    return () => {
      if (this.handler === handler) this.handler = null;
    };
  };

  /** Open a connection and complete the handshake. */
  async connect(): Promise<void> {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    let challenged: () => void;
    const challenge = new Promise<void>((resolve) => { challenged = resolve; });
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as ResFrame & { event?: string };
      if (ws !== this.ws) return;
      this.activity += 1;
      if (frame.type === 'event' && frame.event === 'connect.challenge') {
        challenged();
        return;
      }
      if (frame.type === 'res' && frame.id) {
        const pending = this.pending.get(frame.id);
        if (!pending) return;
        const hold = this.hold;
        if (hold && !hold.frame && pending.method !== 'connect' && hold.match(pending.method, pending.params)) {
          // On the wire, not yet read: it stays out (and rejects if the connection drops first)
          hold.frame = frame;
          hold.id = frame.id;
          hold.arrived();
          return;
        }
        this.answer(frame.id, frame);
        if (hold?.frame && hold.untilNext && pending.method === this.pending.get(hold.id!)?.method) {
          setTimeout(() => this.release(), 30);
        }
        return;
      }
      if (frame.type === 'event') this.handler?.(frame as unknown as GatewayEvent);
    });
    ws.on('close', () => {
      if (ws !== this.ws) return;
      this.lost('WebSocket disconnected');
    });
    ws.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await challenge;
    const hello = new Promise<void>((resolve, reject) => {
      this.pending.set('connect', { method: 'connect', params: {}, resolve: () => resolve(), reject, timer: null });
    });
    ws.send(JSON.stringify({
      type: 'req',
      id: 'connect',
      method: 'connect',
      params: {
        minProtocol: 4,
        maxProtocol: 4,
        client: { id: 'openclaw-control-ui', version: '0.1.0', platform: 'web', mode: 'webchat', instanceId: 'hs09' },
        role: 'operator',
        scopes: ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals'],
        auth: { token: TEST_TOKEN },
        caps: ['tool-events'],
      },
    }));
    await hello;
    this.connectionState = 'connected';
  }

  private answer(id: string, frame: ResFrame): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.method === 'chat.history' && frame.ok) {
      const payload = frame.payload as { windowReset?: boolean; messages?: unknown[]; olderCursor?: string };
      this.historyAnswers.push({ cursor: Boolean(pending.params.cursor), windowReset: payload.windowReset === true, count: payload.messages?.length ?? 0, olderCursor: Boolean(payload.olderCursor) });
    }
    if (frame.ok) pending.resolve(frame.payload);
    else pending.reject(new GatewayRequestError(frame.error?.message ?? 'request failed', frame.error?.code, frame.error?.details));
  }

  /**
   * Hold the answer of the next request `match` accepts: it has come back but the view has not
   * read it. `untilNext` lets it through once an answer to a later request of the same method
   * was delivered (the older answer arrives last); otherwise `release()` does, or a drop rejects it.
   */
  holdNext(match: Hold['match'], options: { untilNext?: boolean } = {}): { arrived: Promise<void> } {
    let arrived!: () => void;
    const promise = new Promise<void>((resolve) => { arrived = resolve; });
    this.hold = { match, untilNext: options.untilNext ?? false, frame: null, id: null, arrived };
    return { arrived: promise };
  }

  /** Deliver a held answer now. */
  release(): void {
    const hold = this.hold;
    this.hold = null;
    if (hold?.frame && hold.id) this.answer(hold.id, hold.frame);
  }

  /** Whether a held answer is waiting. */
  get holding(): boolean {
    return Boolean(this.hold?.frame);
  }

  /** The socket drops: what was out is lost, as on a real network. */
  drop(): void {
    const ws = this.ws;
    this.ws = null;
    this.lost('WebSocket disconnected');
    ws?.terminate();
  }

  async reconnect(): Promise<void> {
    await this.connect();
  }

  close(): void {
    this.drop();
    this.connectionState = 'disconnected';
  }

  private lost(reason: string): void {
    this.connectionState = 'reconnecting';
    this.hold = null;
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pending.delete(id);
    }
  }
}
