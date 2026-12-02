/**
 * GET /api/channels — List messaging channels configured in OpenClaw.
 *
 * Reads channel keys from the OpenClaw config (JSON5, at the path
 * OPENCLAW_CONFIG_PATH names, else ~/.openclaw/openclaw.json). Returns an
 * array of channel names (e.g. ["whatsapp", "discord"]).
 * A good answer is cached for 5 minutes to avoid repeated disk reads; a
 * config that cannot be read or parsed answers [] for that request only.
 */

import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import JSON5 from 'json5';
import { resolveOpenClawConfigPath } from '../lib/openclaw-config.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

interface ChannelsCache {
  channels: string[];
  checkedAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
let cache: ChannelsCache | null = null;

/** Read configured channel names from the OpenClaw config; null when it cannot be read or parsed. */
async function readConfiguredChannels(): Promise<string[] | null> {
  try {
    const raw = await readFile(resolveOpenClawConfigPath(), 'utf-8');
    const config = JSON5.parse(raw) as { channels?: Record<string, unknown> };
    if (!config.channels || typeof config.channels !== 'object') return [];
    return Object.keys(config.channels).filter(k => k !== 'webchat');
  } catch {
    return null;
  }
}

const app = new Hono();

app.get('/api/channels', rateLimitGeneral, async (c) => {
  const now = Date.now();
  if (cache && now - cache.checkedAt < CACHE_TTL_MS) {
    return c.json({ channels: cache.channels });
  }

  const channels = await readConfiguredChannels();
  // A failed read is not an answer: it must not hide the channels for the next 5 minutes
  if (!channels) return c.json({ channels: [] });
  cache = { channels, checkedAt: now };
  return c.json({ channels });
});

export default app;
