/**
 * Voice phrases API — per-language stop/cancel phrase management.
 *
 * GET  /api/voice-phrases?lang=fr  → effective phrases for that language (no English merge)
 * GET  /api/voice-phrases/:lang    → language-only phrases (no English merge)
 * PUT  /api/voice-phrases/:lang    → save custom phrases for a language
 * GET  /api/voice-phrases/status   → which languages have custom phrases configured
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../lib/config.js';
import { DEFAULT_VOICE_PHRASES, SUPPORTED_LANGUAGES } from '../lib/constants.js';
import {
  getVoicePhrases,
  getLanguagePhrases,
  hasCustomPhrases,
  setLanguagePhrases,
} from '../lib/voice-phrases.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const MAX_PHRASES_PER_LIST = 50;
const MAX_PHRASE_LENGTH = 100;

const phraseListSchema = z
  .array(z.string().max(MAX_PHRASE_LENGTH, `Phrase too long (max ${MAX_PHRASE_LENGTH} chars)`))
  .max(MAX_PHRASES_PER_LIST, `Too many phrases (max ${MAX_PHRASES_PER_LIST})`);

const updatePhrasesSchema = z.object({
  stopPhrases: phraseListSchema.optional(),
  cancelPhrases: phraseListSchema.optional(),
  wakePhrases: phraseListSchema.optional(),
});

const app = new Hono();

/**
 * GET /api/voice-phrases — effective phrases for current (or specified) language.
 * Client uses these for voice recognition matching.
 * Query param `lang` overrides the server config language.
 */
app.get('/api/voice-phrases', rateLimitGeneral, (c) => {
  const lang = (c.req.query('lang') || config.language || 'en').toLowerCase();
  return c.json(getVoicePhrases(lang));
});

/**
 * GET /api/voice-phrases/status — which languages have custom phrases.
 * Used by the UI to decide whether to show the configuration modal.
 */
app.get('/api/voice-phrases/status', rateLimitGeneral, (c) => {
  const status: Record<string, { configured: boolean; hasDefaults: boolean }> = {};
  for (const lang of SUPPORTED_LANGUAGES) {
    status[lang.code] = {
      configured: hasCustomPhrases(lang.code),
      hasDefaults: Object.hasOwn(DEFAULT_VOICE_PHRASES, lang.code),
    };
  }
  return c.json(status);
});

/**
 * GET /api/voice-phrases/:lang — phrases for a specific language (no English merge).
 * Returns custom phrases if set, otherwise defaults, otherwise null.
 */
app.get('/api/voice-phrases/:lang', rateLimitGeneral, (c) => {
  const lang = c.req.param('lang').toLowerCase();
  const custom = getLanguagePhrases(lang);
  if (custom) return c.json({ source: 'custom', ...custom });
  const defaults = Object.hasOwn(DEFAULT_VOICE_PHRASES, lang) ? DEFAULT_VOICE_PHRASES[lang] : undefined;
  if (defaults) return c.json({ source: 'defaults', ...defaults });
  return c.json({ source: 'none', stopPhrases: [], cancelPhrases: [] });
});

/**
 * PUT /api/voice-phrases/:lang — save custom phrases for a language.
 */
app.put('/api/voice-phrases/:lang', rateLimitGeneral, async (c) => {
  const lang = c.req.param('lang').toLowerCase();
  const valid = SUPPORTED_LANGUAGES.some(l => l.code === lang) || lang === 'en';
  if (!valid) return c.text(`Unsupported language: ${lang}`, 400);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.text('Invalid JSON body', 400);
  }

  const parsed = updatePhrasesSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.text(parsed.error.issues[0]?.message || 'Invalid phrases payload', 400);
  }

  const body = parsed.data;
  if (!body.stopPhrases && !body.cancelPhrases && !body.wakePhrases) {
    return c.text('At least one of stopPhrases, cancelPhrases, or wakePhrases required', 400);
  }

  try {
    const existing = getLanguagePhrases(lang)
      || (Object.hasOwn(DEFAULT_VOICE_PHRASES, lang) ? DEFAULT_VOICE_PHRASES[lang] : undefined)
      || { stopPhrases: [], cancelPhrases: [] };
    setLanguagePhrases(lang, {
      stopPhrases: body.stopPhrases ?? existing.stopPhrases,
      cancelPhrases: body.cancelPhrases ?? existing.cancelPhrases,
      wakePhrases: body.wakePhrases ?? existing.wakePhrases,
    });

    return c.json({ ok: true, lang });
  } catch (err) {
    console.error('[voice-phrases] save failed:', (err as Error).message);
    return c.text('Failed to save voice phrases', 500);
  }
});

export default app;
