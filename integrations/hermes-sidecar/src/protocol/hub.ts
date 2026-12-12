/**
 * The open connections, and broadcast of an event to every connection that finished its handshake.
 *
 * Every operator connection gets every run frame: two Nerve tabs on one session see the same turn,
 * each with its own frame seq. Subscriptions for sessions started outside the sidecar
 * (`sessions.messages.subscribe`) belong to the events group: it keeps them per connection (`conn.data`), sends
 * with `broadcast(event, payload, filter)` or `sendTo`, and drops them in `onClose`.
 */
import type { Connection } from './connection.js';

export type ConnectionListener = (conn: Connection) => void;

export class ConnectionHub {
  private readonly connections = new Set<Connection>();
  private readonly readyListeners = new Set<ConnectionListener>();
  private readonly closeListeners = new Set<ConnectionListener>();
  private readonly readyIds = new Set<string>();
  private readyConnections = 0;

  get size(): number {
    return this.connections.size;
  }

  add(conn: Connection): void {
    this.connections.add(conn);
  }

  /** Forget a connection; listeners hear of it if it had finished its handshake. */
  delete(conn: Connection): void {
    if (!this.connections.delete(conn)) return;
    if (!this.readyIds.delete(conn.id)) return;
    this.readyConnections -= 1;
    this.notify(this.closeListeners, conn);
  }

  /** The endpoint calls this once hello-ok has gone out on a connection. */
  markReady(conn: Connection): void {
    if (!this.connections.has(conn) || this.readyIds.has(conn.id)) return;
    this.readyIds.add(conn.id);
    this.readyConnections += 1;
    this.notify(this.readyListeners, conn);
  }

  /** Connections that finished the handshake and are still open: 0 means nobody is watching. */
  get readyCount(): number {
    return this.readyConnections;
  }

  /** The open connection with this id, or null. */
  get(connId: string): Connection | null {
    for (const conn of this.connections) if (conn.id === connId) return conn;
    return null;
  }

  /** Send an event to one ready connection; false when it is gone or did not take it. */
  sendTo(connId: string, event: string, payload: unknown): boolean {
    const conn = this.get(connId);
    return Boolean(conn && conn.ready && conn.sendEvent(event, payload));
  }

  /** Hear of each connection that finishes its handshake; returns the unsubscribe. */
  onReady(listener: ConnectionListener): () => void {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }

  /** Hear of each ready connection that closes; returns the unsubscribe. */
  onClose(listener: ConnectionListener): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  private notify(listeners: Set<ConnectionListener>, conn: Connection): void {
    for (const listener of [...listeners]) {
      try {
        listener(conn);
      } catch {
        // A listener's failure is its own; the connection goes on
      }
    }
  }

  /** Connections that completed the handshake. */
  ready(): Connection[] {
    return [...this.connections].filter((conn) => conn.ready);
  }

  all(): Connection[] {
    return [...this.connections];
  }

  /** Send an event to every ready connection (that `filter` accepts); returns how many took it. */
  broadcast(event: string, payload: unknown, filter?: (conn: Connection) => boolean): number {
    let sent = 0;
    for (const conn of this.connections) {
      if (!conn.ready || (filter && !filter(conn))) continue;
      if (conn.sendEvent(event, payload)) sent += 1;
    }
    return sent;
  }
}
