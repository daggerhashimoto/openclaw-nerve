/**
 * POST /api/tts — Text-to-speech synthesis.
 *
 * Supports OpenAI TTS, Replicate (Qwen, etc.), and Edge TTS (free, zero-config).
 * Body: { text: string, provider?: string, model?: string, voice?: string }
 * Response: audio/mpeg binary
 *
 * Provider selection priority:
 *  - Explicit provider choice is always honoured
 *  - "openai" → OpenAI TTS (requires OPENAI_API_KEY)
 *  - "replicate" → Replicate-hosted models (requires REPLICATE_API_TOKEN)
 *  - "edge" → Microsoft Edge Read-Aloud TTS (free, no key needed)
 *  - Auto fallback: openai (if key) → replicate (if key) → edge (always available)
 *
 * Backward compat: provider "qwen" is treated as replicate + model "qwen-tts".
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import crypto from 'node:crypto';
import { config } from '../lib/config.js';
import { getTTSConfig, resolveEdgeTTSVoice, resolveQwen3Language, updateTTSConfig } from '../lib/tts-config.js';
import { getTtsCache, setTtsCache } from '../services/tts-cache.js';
import { synthesizeOpenAI } from '../services/openai-tts.js';
import { OPENAI_REALTIME_TTS_MODEL } from '../services/openai-realtime-tts.js';
import { synthesizeReplicate } from '../services/replicate-tts.js';
import { synthesizeEdge } from '../services/edge-tts.js';
import { synthesizeXiaomi } from '../services/xiaomi-tts.js';
import { rateLimitTTS, rateLimitGeneral } from '../middleware/rate-limit.js';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

const app = new Hono();

const MAX_TEXT_LENGTH = 5000;

const ttsSchema = z.object({
  text: z
    .string()
    .min(1, 'Text is required')
    .max(MAX_TEXT_LENGTH, `Text too long (max ${MAX_TEXT_LENGTH} chars)`)
    .refine((s) => s.trim().length > 0, 'Text cannot be empty or whitespace'),
  voice: z.string().optional(),
  // Accept both old ("qwen") and new ("replicate") values
  provider: z.enum(['openai', 'replicate', 'qwen', 'edge', 'xiaomi']).optional(),
  model: z.string().optional(),
});

function audioResponse(buf: Buffer, contentType = 'audio/mpeg'): Response {
  return new Response(buf, {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
}

app.post(
  '/api/tts',
  rateLimitTTS,
  zValidator('json', ttsSchema, (result, c) => {
    if (!result.success) {
      return c.text(result.error.issues[0]?.message || 'Invalid request', 400);
    }
  }),
  async (c) => {
    try {
      const { text, voice: rawVoice, provider: rawProvider, model: rawModel } = c.req.valid('json');

      // Normalize "qwen" → "replicate" + model "qwen-tts" for backward compat
      const isLegacyQwen = rawProvider === 'qwen';
      const provider = isLegacyQwen ? 'replicate' : rawProvider;
      const model = rawModel || (isLegacyQwen ? 'qwen-tts' : undefined);

      // Voice is passed through — each provider resolves its own default from config
      const voice = rawVoice;

      // Resolve effective provider: explicit > openai (if key) > replicate (if key) > edge
      const useXiaomi = provider === 'xiaomi';
      const useReplicate =
        provider === 'replicate' ||
        (!provider && !config.openaiApiKey && !!config.replicateApiToken);
      const useEdge =
        provider === 'edge' ||
        (!provider && !config.openaiApiKey && !config.replicateApiToken);
      const effectiveProvider = useXiaomi
        ? 'xiaomi'
        : useEdge
          ? 'edge'
          : useReplicate
            ? 'replicate'
            : 'openai';
      console.log(`[tts] provider=${effectiveProvider} voice=${voice} text="${text.slice(0, 50)}..."`);

      const xiaomiConfig = effectiveProvider === 'xiaomi' ? getTTSConfig().xiaomi : null;
      const xiaomiStyle = xiaomiConfig?.style || '';

      // Resolve each provider's configured model and voice before caching, so a change in Settings never replays stale audio.
      const openaiConfig = effectiveProvider === 'openai' ? getTTSConfig().openai : null;
      const effectiveOpenAIModel = model || openaiConfig?.model || '';
      const effectiveOpenAIVoice = voice || (effectiveOpenAIModel === OPENAI_REALTIME_TTS_MODEL
        ? openaiConfig?.realtimeVoice
        : openaiConfig?.voice) || '';
      let cacheModel = model || '';
      let cacheVoice = voice || '';
      if (openaiConfig) {
        cacheModel = effectiveOpenAIModel;
        cacheVoice = effectiveOpenAIVoice;
      } else if (effectiveProvider === 'edge') {
        cacheVoice = voice || resolveEdgeTTSVoice().voice;
      } else if (xiaomiConfig) {
        cacheModel = model || xiaomiConfig.model;
        cacheVoice = voice || xiaomiConfig.voice;
      } else if (effectiveProvider === 'replicate') {
        // Qwen takes its voice from the whole qwen section and the resolved language, not from a voice id.
        cacheVoice = `${voice || ''}:${JSON.stringify([getTTSConfig().qwen, resolveQwen3Language().voice])}`;
      }
      const cacheStyle = openaiConfig?.instructions || xiaomiStyle;
      const hash = crypto
        .createHash('md5')
        .update(`${effectiveProvider}:${cacheModel}:${cacheVoice}:${cacheStyle}:${text}`)
        .digest('hex');

      const cached = getTtsCache(hash);
      if (cached) {
        // Detect WAV (starts with "RIFF") vs MP3 for correct content type
        const cachedCt = cached.length > 4 && cached.toString('ascii', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg';
        return audioResponse(cached, cachedCt);
      }

      let result;
      if (effectiveProvider === 'xiaomi') {
        result = await synthesizeXiaomi(text, { model, voice });
      } else if (effectiveProvider === 'edge') {
        result = await synthesizeEdge(text, voice);
      } else if (effectiveProvider === 'replicate') {
        result = await synthesizeReplicate(text, { model, voice });
      } else {
        result = await synthesizeOpenAI(text, voice, model);
      }

      if (!result.ok) {
        return c.text(result.message, result.status as ContentfulStatusCode);
      }

      const ct = 'contentType' in result ? (result as { contentType: string }).contentType : 'audio/mpeg';
      setTtsCache(hash, result.buf);
      return audioResponse(result.buf, ct);
    } catch (err) {
      console.error('[tts] error:', (err as Error).message || err);
      return c.text('TTS failed', 500);
    }
  },
);

// ---------------------------------------------------------------------------
// TTS voice config API — read & update tts-config.json
// ---------------------------------------------------------------------------

/** GET /api/tts/config — return current TTS voice config */
app.get('/api/tts/config', rateLimitGeneral, (c) => {
  return c.json(getTTSConfig());
});

/** Allowed top-level keys and their allowed child keys (all must be strings) */
const TTS_CONFIG_SCHEMA: Record<string, string[]> = {
  qwen: ['mode', 'language', 'speaker', 'voiceDescription', 'styleInstruction'],
  openai: ['model', 'voice', 'realtimeVoice', 'instructions'],
  edge: ['voice'],
  xiaomi: ['model', 'voice', 'style'],
};

/** Validate TTS config patch — only allow known keys with string values */
function validateTTSPatch(patch: unknown): string | null {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return 'Body must be a JSON object';
  }
  for (const [key, val] of Object.entries(patch as Record<string, unknown>)) {
    if (!Object.hasOwn(TTS_CONFIG_SCHEMA, key)) return `Unknown section: "${key}"`;
    if (typeof val !== 'object' || val === null || Array.isArray(val)) {
      return `"${key}" must be an object`;
    }
    const allowed = TTS_CONFIG_SCHEMA[key];
    for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
      if (!allowed.includes(subKey)) return `Unknown key: "${key}.${subKey}"`;
      if (typeof subVal !== 'string') return `"${key}.${subKey}" must be a string`;
      if (subVal.length > 2000) return `"${key}.${subKey}" exceeds max length (2000)`;
    }
  }
  return null;
}

/** PUT /api/tts/config — partial update TTS voice config */
app.put('/api/tts/config', rateLimitGeneral, async (c) => {
  let patch: unknown;
  try {
    patch = await c.req.json();
  } catch (err) {
    console.error('[tts-config] parse error:', (err as Error).message);
    return c.text('Invalid config', 400);
  }
  const err = validateTTSPatch(patch);
  if (err) return c.text(err, 400);
  try {
    const updated = updateTTSConfig(patch as Record<string, unknown>);
    return c.json(updated);
  } catch (saveErr) {
    console.error('[tts-config] save error:', (saveErr as Error).message);
    return c.text('Failed to save TTS config', 500);
  }
});

export default app;
