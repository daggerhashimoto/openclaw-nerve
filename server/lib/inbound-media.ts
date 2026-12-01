/**
 * Files that came with chat prompts, read from the OpenClaw media store.
 *
 * A prompt sent with files (`chat.send` attachments) is recorded with
 * `media://inbound/<id>` references. The Gateway documents no call that returns the
 * bytes of one to a client, so Nerve reads the file itself, which works only when it
 * runs on the machine the Gateway's state directory is on (`<state dir>/media/inbound/`,
 * or `NERVE_INBOUND_MEDIA_DIR`). Everything here stays inside that one flat directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { resolveOpenClawStateDir } from './openclaw-config.js';

const INBOUND_PREFIX = 'media://inbound/';

/**
 * The id inside a `media://inbound/<id>` reference, or null when the reference is not
 * exactly that: a different store, a nested path, a query, or an id that is not one name.
 * Mirrors how OpenClaw reads the same reference.
 */
export function parseInboundMediaRef(ref: string): string | null {
  if (!ref.startsWith(INBOUND_PREFIX)) return null;
  const encoded = ref.slice(INBOUND_PREFIX.length);
  if (!encoded || /[?#]/.test(encoded)) return null;
  let id: string;
  try {
    id = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (!id || id === '.' || id === '..' || id.startsWith('.')) return null;
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return null;
  return id;
}

/** The directory the Gateway keeps inbound files in. */
export function inboundMediaDir(): string {
  const override = process.env.NERVE_INBOUND_MEDIA_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveOpenClawStateDir(), 'media', 'inbound');
}

/** Whether the Gateway URL points at this machine (and so at this machine's OpenClaw state). */
function gatewayIsLocal(): boolean {
  try {
    const host = new URL(config.gatewayUrl.replace(/^ws(s?):/, 'http$1:')).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Whether Nerve can serve inbound files: it was told where they are, or the Gateway is on
 * this machine and its media directory exists. A Gateway on another host leaves this false,
 * and files stay listed in the chat without a download.
 */
export function inboundDownloadsAvailable(): boolean {
  if (!process.env.NERVE_INBOUND_MEDIA_DIR?.trim() && !gatewayIsLocal()) return false;
  try {
    return fs.statSync(inboundMediaDir()).isDirectory();
  } catch {
    return false;
  }
}

export type InboundMediaFile =
  | { ok: true; id: string; filePath: string; size: number }
  | { ok: false; reason: 'invalid' | 'not-found' };

/**
 * The file a reference names, only if it is a regular file directly inside the inbound
 * directory once symlinks are resolved. Anything else is refused as if it were not there.
 */
export async function resolveInboundMediaFile(ref: string): Promise<InboundMediaFile> {
  const id = parseInboundMediaRef(ref);
  if (!id) return { ok: false, reason: 'invalid' };
  try {
    const root = await fs.promises.realpath(inboundMediaDir());
    const candidate = path.join(root, id);
    const link = await fs.promises.lstat(candidate);
    if (link.isSymbolicLink() || !link.isFile()) return { ok: false, reason: 'not-found' };
    const real = await fs.promises.realpath(candidate);
    if (path.dirname(real) !== root) return { ok: false, reason: 'not-found' };
    return { ok: true, id, filePath: real, size: link.size };
  } catch {
    return { ok: false, reason: 'not-found' };
  }
}
