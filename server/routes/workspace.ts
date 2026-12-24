/**
 * Workspace file API Routes
 *
 * GET  /api/workspace/:key  — Read a workspace file by key
 * PUT  /api/workspace/:key  — Write a workspace file by key
 *
 * Strict allowlist of keys → files. No directory traversal.
 *
 * When the workspace directory is not locally accessible (e.g. Nerve on
 * DGX host, workspace inside OpenShell sandbox), falls back to gateway
 * RPC via `agents.files.get/set/list`.
 */

import { Hono, type Context } from 'hono';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FILE_CHANGED_ERROR, findSaveConflict, saveTextVersioned, writeTextAtomically, type SaveConflict } from '../lib/files.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { InvalidAgentIdError, resolveAgentWorkspace } from '../lib/agent-workspace.js';
import { invalidateWorkspaceDetectCache, isWorkspaceLocal } from '../lib/workspace-detect.js';
import { gatewayFilesList, gatewayFilesGet, gatewayFilesSet, type GatewayFileWithContent } from '../lib/gateway-rpc.js';
import { gatewayLacks, gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';
import { createChatPathLinksTemplate } from '../lib/chat-path-links-config.js';

const app = new Hono();

/** Strict allowlist mapping key → filename */
const FILE_MAP: Record<string, string> = {
  soul: 'SOUL.md',
  tools: 'TOOLS.md',
  identity: 'IDENTITY.md',
  user: 'USER.md',
  agents: 'AGENTS.md',
  heartbeat: 'HEARTBEAT.md',
  chatPathLinks: 'CHAT_PATH_LINKS.json',
};

function getWorkspaceRoot(agentId?: string): { agentId: string; workspaceRoot: string } {
  const workspace = resolveAgentWorkspace(agentId);
  return { agentId: workspace.agentId, workspaceRoot: workspace.workspaceRoot };
}

function handleAgentWorkspaceError(c: Context, err: unknown) {
  if (err instanceof InvalidAgentIdError) {
    return c.json({ ok: false, error: err.message }, 400);
  }
  const message = err instanceof Error ? err.message : 'Invalid workspace request';
  return c.json({ ok: false, error: message }, 500);
}

/** A file's text and its version, which `PUT` here and `PUT /api/files/write` take back as `expectedMtime`. */
async function readVersion(filePath: string): Promise<{ content: string; mtime: number }> {
  // The time first: text that lands between the two reads then has an older version, and a save asks again.
  const { mtimeMs } = await fs.stat(filePath);
  return { content: await fs.readFile(filePath, 'utf8'), mtime: Math.floor(mtimeMs) };
}

/** 409 for a save over another version. A file made since the caller found none is answered like a changed one. */
function refuseSave(c: Context, { error, currentMtime }: SaveConflict) {
  return c.json({ ok: false, error: currentMtime === undefined ? error : FILE_CHANGED_ERROR, currentMtime }, 409);
}

/**
 * The version of a text the gateway has just written. A gateway that keeps the workspace in a sandbox
 * acknowledges the write without its time, so the file is read again, and its time counts only while
 * the text is still the one saved. null when that cannot be told: sent back as `expectedMtime` it
 * stands for "no file", so the next save asks instead of writing over somebody else's text.
 */
async function savedGatewayVersion(
  agentId: string, filename: string, content: string, written: GatewayFileWithContent | undefined,
): Promise<number | null | undefined> {
  if (typeof written?.updatedAtMs === 'number') return written.updatedAtMs;
  try {
    const file = await gatewayFilesGet(agentId, filename);
    return file?.content === (written?.content ?? content) ? file.updatedAtMs : null;
  } catch {
    return null;
  }
}

app.get('/api/workspace/:key', rateLimitGeneral, async (c) => {
  let workspace: { agentId: string; workspaceRoot: string };
  try {
    workspace = getWorkspaceRoot(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const key = c.req.param('key');
  const filename = Object.hasOwn(FILE_MAP, key) ? FILE_MAP[key] : undefined;
  if (!filename) return c.json({ ok: false, error: 'Unknown file key' }, 400);

  const filePath = path.join(workspace.workspaceRoot, filename);
  const workspaceIsLocal = await isWorkspaceLocal(workspace.workspaceRoot);

  if (workspaceIsLocal) {
    try {
      return c.json({ ok: true, ...await readVersion(filePath) });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return c.json({ ok: false, error: 'Could not read the workspace file. Try again.' }, 500);
      }
      if (key === 'chatPathLinks') {
        const content = createChatPathLinksTemplate({
          platform: process.platform,
          homeDir: process.env.HOME,
          username: process.env.USER ?? process.env.LOGNAME,
          workspaceRoot: workspace.workspaceRoot,
        });

        try {
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          // Readers must see the whole template or the operator's winning file.
          await writeTextAtomically(filePath, content, true);
          invalidateWorkspaceDetectCache(workspace.workspaceRoot);
          console.warn(`[workspace] Missing ${filename}; regenerated local default template at ${filePath}`);
          return c.json({ ok: true, ...await readVersion(filePath) });
        } catch (writeErr) {
          if ((writeErr as NodeJS.ErrnoException).code === 'EEXIST') {
            // Another read or an operator created the file after our first check.
            try {
              return c.json({ ok: true, ...await readVersion(filePath) });
            } catch {
              return c.json({ ok: false, error: 'Could not read the workspace file. Try again.' }, 500);
            }
          }
          console.warn('[workspace] Failed to regenerate local chat path links config:', (writeErr as Error).message);
          return c.json({ ok: false, error: 'Could not create the default file. Try again.' }, 500);
        }
      }
    }
  }

  // A remote workspace on a gateway without agents.files.get cannot be read at all.
  if (!workspaceIsLocal && await gatewayLacks('agents.files.get')) {
    return gatewayUnsupportedRead(c, 'agents.files.get', { remoteWorkspace: true });
  }

  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    // A local workspace can still have a gateway-provided template. Bound this
    // optional read so an unavailable gateway cannot block local creation.
    const read = gatewayFilesGet(workspace.agentId, filename);
    const file = workspaceIsLocal ? await Promise.race([
      read, new Promise<null>(resolve => { deadline = setTimeout(() => resolve(null), 1500); }),
    ]) : await read;
    if (file) {
      const readOnly = !workspaceIsLocal && await gatewayLacks('agents.files.set');
      // The gateway's template for a file a local workspace does not have yet is no version of it.
      const mtime = workspaceIsLocal ? null : file.updatedAtMs;
      return c.json({ ok: true, content: file.content, mtime, remoteWorkspace: true, ...(readOnly ? { readOnly: true } : {}) });
    }
  } catch (err) {
    if (workspaceIsLocal) return c.json({ ok: false, error: 'File not found' }, 404);
    const missing = unsupportedRequirement(err);
    if (missing) return gatewayUnsupportedRead(c, missing, { remoteWorkspace: !workspaceIsLocal });
    // Hermes only serves a subset of the config files. Keep its 404 distinct
    // from a missing, creatable file and leave other workspace tabs available.
    if (err instanceof Error && err.name === 'GatewayRpcResponseError' && err.message === `unsupported file "${filename}"`) {
      return c.json({ ok: false, error: `This gateway does not support ${filename}.`, code: 'UNSUPPORTED_FILE' }, 404);
    }
    console.warn('[workspace] Gateway fallback failed:', (err as Error).message);
    return c.json({ ok: false, error: 'Could not read the workspace file. Try again.' }, 502);
  } finally {
    clearTimeout(deadline);
  }

  return c.json({ ok: false, error: 'File not found', ...(workspaceIsLocal ? {} : { remoteWorkspace: true }) }, 404);
});

app.put('/api/workspace/:key', rateLimitGeneral, async (c) => {
  let body: { content?: string; agentId?: string; expectedMtime?: number | null };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  let workspace: { agentId: string; workspaceRoot: string };
  try {
    workspace = getWorkspaceRoot(body.agentId ?? c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const key = c.req.param('key');
  const filename = Object.hasOwn(FILE_MAP, key) ? FILE_MAP[key] : undefined;
  if (!filename) return c.json({ ok: false, error: 'Unknown file key' }, 400);

  if (typeof body.content !== 'string') {
    return c.json({ ok: false, error: 'Missing content field' }, 400);
  }
  if (Buffer.byteLength(body.content, 'utf8') > 100_000) {
    return c.json({ ok: false, error: 'Content too large (max 100KB)' }, 400);
  }

  // The version the caller read. 0 and null both say there was no file. Without one nothing is compared.
  const { expectedMtime } = body;
  const expected = typeof expectedMtime === 'number' || expectedMtime === null ? expectedMtime || null : undefined;

  const filePath = path.join(workspace.workspaceRoot, filename);

  // Try local first
  if (await isWorkspaceLocal(workspace.workspaceRoot)) {
    try {
      const saved = await saveTextVersioned(filePath, body.content, expected);
      if (!saved.ok) {
        return saved.status === 409 ? refuseSave(c, saved) : c.json({ ok: false, error: saved.error }, saved.status);
      }
      invalidateWorkspaceDetectCache(workspace.workspaceRoot);
      return c.json({ ok: true, mtime: saved.mtime });
    } catch (err) {
      console.error('[workspace] PUT local error:', (err as Error).message);
      return c.json({ ok: false, error: 'Failed to write file' }, 500);
    }
  }

  // Gateway fallback
  try {
    let expectedHash: string | undefined;
    if (expected !== undefined) {
      const current = await gatewayFilesGet(workspace.agentId, filename);
      const conflict = findSaveConflict(expected, current ? current.updatedAtMs : null);
      if (conflict) return refuseSave(c, conflict);
      expectedHash = current?.hash;
    }
    const written = expectedHash
      ? await gatewayFilesSet(workspace.agentId, filename, body.content, expectedHash)
      : await gatewayFilesSet(workspace.agentId, filename, body.content);
    const mtime = await savedGatewayVersion(workspace.agentId, filename, body.content, written);
    // Hermes writes a memory file down in its own form
    const rewritten = written?.content !== undefined && written.content !== body.content;
    return c.json({ ok: true, remoteWorkspace: true, mtime, ...(rewritten ? { content: written.content } : {}) });
  } catch (err) {
    // Somebody wrote between the check and the save, and the gateway kept their text
    if (err instanceof Error && 'fileConflict' in err && err.fileConflict === true) {
      const current = await gatewayFilesGet(workspace.agentId, filename).catch(() => undefined);
      const conflict = current === undefined ? null : findSaveConflict(expected ?? null, current ? current.updatedAtMs : null);
      return refuseSave(c, conflict ?? { error: FILE_CHANGED_ERROR });
    }
    const missing = unsupportedRequirement(err);
    if (missing) return gatewayUnsupportedAction(c, missing, { remoteWorkspace: true });
    console.error('[workspace] PUT gateway error:', (err as Error).message);
    return c.json({ ok: false, error: 'Failed to write file' }, 500);
  }
});

/** List available workspace file keys and their existence status */
app.get('/api/workspace', rateLimitGeneral, async (c) => {
  let workspace: { agentId: string; workspaceRoot: string };
  try {
    workspace = getWorkspaceRoot(c.req.query('agentId'));
  } catch (err) {
    return handleAgentWorkspaceError(c, err);
  }

  const files: Array<{ key: string; filename: string; exists: boolean }> = [];
  let isRemote = false;

  // Try local first
  if (await isWorkspaceLocal(workspace.workspaceRoot)) {
    for (const [key, filename] of Object.entries(FILE_MAP)) {
      const filePath = path.join(workspace.workspaceRoot, filename);
      let exists = false;
      try {
        await fs.access(filePath);
        exists = true;
      } catch {
        // not found
      }
      files.push({ key, filename, exists });
    }
  } else {
    // Gateway fallback
    isRemote = true;
    try {
      const remoteFiles = await gatewayFilesList(workspace.agentId);
      const remoteByName = new Map(remoteFiles.map((f) => [f.name, f]));

      for (const [key, filename] of Object.entries(FILE_MAP)) {
        const remote = remoteByName.get(filename);
        files.push({ key, filename, exists: !!remote && !remote.missing });
      }
    } catch (err) {
      if (!unsupportedRequirement(err)) console.warn('[workspace] Gateway list fallback failed:', (err as Error).message);
      // Return all as non-existent
      for (const [key, filename] of Object.entries(FILE_MAP)) {
        files.push({ key, filename, exists: false });
      }
    }
  }

  return c.json({ ok: true, files, ...(isRemote ? { remoteWorkspace: true } : {}) });
});

export default app;
