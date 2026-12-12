/**
 * An opt-in JSONL log of every frame in and out (HERMES_SIDECAR_FRAME_LOG), for debugging a session
 * against Nerve. Credentials are blanked before a line is written: fields named as credentials
 * (`token`, `password`, device `signature`, ...) and the configured secrets anywhere in a string.
 * The frames still hold conversation text: keep the file private. It stops growing at `maxBytes`,
 * counting what it held before this process opened it.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface FrameLog {
  write(dir: 'in' | 'out', connId: string, frame: unknown): void;
  close(): Promise<void>;
}

const SECRET_KEYS = new Set([
  'token', 'password', 'signature', 'authorization', 'apikey', 'api_key', 'secret',
  'devicetoken', 'bootstraptoken', 'approvalruntimetoken', 'agentruntimeidentitytoken',
]);

export function redactFrame(frame: unknown, secrets: readonly string[]): unknown {
  const live = secrets.filter((s) => s.length > 0);
  return JSON.parse(JSON.stringify(frame, (key, value: unknown) => {
    if (SECRET_KEYS.has(key.toLowerCase())) return '[redacted]';
    if (typeof value === 'string') {
      let out = value;
      for (const secret of live) if (out.includes(secret)) out = out.split(secret).join('[redacted]');
      return out;
    }
    return value;
  }) ?? 'null');
}

export function openFrameLog(file: string, secrets: readonly string[], maxBytes = 64 * 1024 * 1024): FrameLog {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Opened here, and set to 0600 also when it existed with a wider mode: a failure stops startup
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    fs.closeSync(fd);
    const code = (err as NodeJS.ErrnoException | null)?.code ?? 'error';
    throw new Error(`cannot make the frame log private (chmod 600 ${file}): ${code}`);
  }
  const stream = fs.createWriteStream(file, { fd, flags: 'a' });
  stream.on('error', () => { /* a debugging aid must never take the sidecar down */ });
  let written = 0;
  try {
    written = fs.statSync(file).size;
  } catch {
    // A new file
  }
  // Frames stop short of the limit by room for the one closing note, so the file never passes it
  const note = `${JSON.stringify({ t: new Date().toISOString(), note: 'frame log size limit reached; logging stopped' })}\n`;
  const frameLimit = maxBytes - Buffer.byteLength(note);
  let full = written >= frameLimit;
  let closed = false;
  return {
    write(dir, connId, frame) {
      if (full || closed) return;
      // Never throws: whether a frame is logged never decides whether it is answered
      let line: string;
      try {
        line = `${JSON.stringify({ t: new Date().toISOString(), dir, conn: connId, frame: redactFrame(frame, secrets) })}\n`;
      } catch (err) {
        const name = err instanceof Error ? err.name : 'error';
        line = `${JSON.stringify({ t: new Date().toISOString(), dir, conn: connId, note: `frame could not be logged (${name})` })}\n`;
      }
      const size = Buffer.byteLength(line);
      if (written + size > frameLimit) {
        full = true;
        written += Buffer.byteLength(note);
        stream.write(note);
        return;
      }
      written += size;
      stream.write(line);
    },
    close() {
      // A frame after close is dropped, not written to an ended stream
      closed = true;
      return new Promise((resolve) => stream.end(() => resolve()));
    },
  };
}
