/**
 * GET /api/server-info — Server time and gateway uptime info.
 *
 * Returns `serverTime` (epoch ms), `gatewayStartedAt` (epoch ms), `timezone`,
 * and `agentName` so the frontend can show a real-time server clock and true
 * gateway uptime. Gateway start time is derived from `/proc` on Linux and
 * from `ps -o lstart` on platforms like macOS, then cached for 30 s. The process is found by
 * the port in the gateway URL when that is this machine, else by its name.
 * @module
 */

import { Hono } from 'hono';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { config } from '../lib/config.js';
import { getDefaultAgentWorkspaceRoot } from '../lib/openclaw-config.js';
import { GATEWAY_COMM_PREFIX } from '../lib/gateway-process.js';
import { gatewayLocator } from '../lib/gateway-locator.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const app = new Hono();

const isLinux = os.platform() === 'linux';

/** Tick rate on Linux — SC_CLK_TCK is virtually always 100 */
const CLK_TCK = 100;

// Cache gateway start time (including null misses when no local gateway exists)
let gatewayStartedAtCache: number | null = null;
let hasCachedGatewayStart = false;
let cacheTs = 0;
const CACHE_TTL = 30_000;

async function execFileText(file: string, args: string[]): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: 2000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } },
      (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout.trim());
      },
    );
  });
}

async function getGatewayPidFromPgrep(): Promise<string> {
  const stdout = await execFileText('pgrep', ['-f', GATEWAY_COMM_PREFIX]);
  return stdout.split('\n')[0] || '';
}

async function getGatewayPidFromPs(): Promise<string> {
  const stdout = await execFileText('ps', ['-axo', 'pid=,comm=']);
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const [, pid, comm] = match;
    if (comm === 'openclaw-gateway' || comm.startsWith(GATEWAY_COMM_PREFIX)) return pid;
  }
  return '';
}

async function getGatewayPid(): Promise<string> {
  // The process that listens on the gateway's port: the one mark that works when every Node
  // process is named `MainThread`. Where the gateway URL is not this machine it finds nothing.
  const listening = await gatewayLocator.find();
  if (listening !== null) return String(listening);

  if (isLinux) {
    try {
      const pid = await getGatewayPidFromPgrep();
      if (pid) return pid;
    } catch {
      // Fall through to ps-based lookup below.
    }
  }

  return await getGatewayPidFromPs();
}

async function getGatewayStartedAtLinux(pidStr: string): Promise<number | null> {
  const stat = await fs.promises.readFile(`/proc/${pidStr}/stat`, 'utf8');
  // Parse starttime (field 22, 0-indexed 21) after the comm field.
  // comm can contain spaces/parens, so find the last ')' first.
  const closeParen = stat.lastIndexOf(')');
  if (closeParen === -1) return null;
  const afterComm = stat.slice(closeParen + 2);
  const startTimeTicks = parseInt(afterComm.split(' ')[19], 10);

  const procStat = await fs.promises.readFile('/proc/stat', 'utf8');
  const btimeLine = procStat.split('\n').find((l) => l.startsWith('btime'));
  if (!btimeLine) return null;
  const btime = parseInt(btimeLine.split(' ')[1], 10);

  const startSecs = btime + startTimeTicks / CLK_TCK;
  return Number.isFinite(startSecs) ? Math.round(startSecs * 1000) : null;
}

async function getGatewayStartedAtPs(pidStr: string): Promise<number | null> {
  const lstart = await execFileText('ps', ['-p', pidStr, '-o', 'lstart=']);
  if (!lstart) return null;
  const startedAt = new Date(lstart).getTime();
  return Number.isFinite(startedAt) ? startedAt : null;
}

/**
 * Determine when the OpenClaw gateway process started.
 *
 * Uses `pgrep` to find the gateway PID, then reads `/proc/<pid>/stat` on
 * Linux or `ps -p <pid> -o lstart=` elsewhere. Result is cached for 30 s.
 *
 * @returns Epoch ms of gateway start, or `null` if not running / unavailable.
 */
async function getGatewayStartedAt(): Promise<number | null> {
  const now = Date.now();
  if (hasCachedGatewayStart && now - cacheTs < CACHE_TTL) return gatewayStartedAtCache;

  try {
    const pidStr = await getGatewayPid();
    const startedAt = pidStr
      ? (isLinux
        ? await getGatewayStartedAtLinux(pidStr)
        : await getGatewayStartedAtPs(pidStr))
      : null;

    gatewayStartedAtCache = startedAt;
    hasCachedGatewayStart = true;
    cacheTs = now;
    return startedAt;
  } catch {
    if (!hasCachedGatewayStart) {
      gatewayStartedAtCache = null;
      hasCachedGatewayStart = true;
    }
    cacheTs = now;
    return gatewayStartedAtCache;
  }
}

app.get('/api/server-info', rateLimitGeneral, async (c) => {
  return c.json({
    serverTime: Date.now(),
    gatewayStartedAt: await getGatewayStartedAt(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    agentName: config.agentName,
    defaultAgentWorkspaceRoot: getDefaultAgentWorkspaceRoot(),
  });
});

export default app;
