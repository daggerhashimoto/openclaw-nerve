/**
 * The open connections, and broadcast of an event to every connection that finished its handshake.
 *
 * Every operator connection gets every run frame: two Nerve tabs on one session see the same turn,
 * each with its own frame seq. Subscriptions for sessions started outside the sidecar
 * (`sessions.messages.subscribe`) are HS-07's.
 */
import type { Connection } from './connection.js';

export class ConnectionHub {
  private readonly connections = new Set<Connection>();

  get size(): number {
    return this.connections.size;
  }

  add(conn: Connection): void {
    this.connections.add(conn);
  }

  delete(conn: Connection): void {
    this.connections.delete(conn);
  }

  /** Connections that completed the handshake. */
  ready(): Connection[] {
    return [...this.connections].filter((conn) => conn.ready);
  }

  all(): Connection[] {
    return [...this.connections];
  }

  /** Send an event to every ready connection; returns how many took it. */
  broadcast(event: string, payload: unknown): number {
    let sent = 0;
    for (const conn of this.connections) {
      if (conn.ready && conn.sendEvent(event, payload)) sent += 1;
    }
    return sent;
  }
}
