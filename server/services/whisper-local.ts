/**
 * Local Whisper transcription via @fugood/whisper.node.
 *
 * Keeps a singleton WhisperContext alive for the server's lifetime.
 * Converts incoming audio to 16kHz mono WAV via ffmpeg, then transcribes.
 * @module
 */

import { execFile, execFileSync, execSync } from 'node:child_process';
import {
  accessSync,
  createWriteStream,
  mkdirSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { basename, delimiter as pathDelimiter, join } from 'node:path';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { initWhisper } from '@fugood/whisper.node';
import type { WhisperContext, TranscribeOptions } from '@fugood/whisper.node';
import { config } from '../lib/config.js';
import { WHISPER_MODEL_FILES, WHISPER_MODELS_BASE_URL } from '../lib/constants.js';
import { resolveLanguage } from '../lib/language.js';

const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  'webm',
  'mp3',
  'mp4',
  'm4a',
  'wav',
  'ogg',
  'flac',
  'aac',
  'opus',
]);

const MIME_TO_AUDIO_EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp3': 'mp3',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

function getModelFilename(model: string): string | undefined {
  return Object.hasOwn(WHISPER_MODEL_FILES, model) ? WHISPER_MODEL_FILES[model] : undefined;
}

function resolveSafeAudioExtension(filename: string, mimeType?: string): string {
  if (mimeType) {
    const baseMime = mimeType.split(';', 1)[0].trim().toLowerCase();
    if (Object.hasOwn(MIME_TO_AUDIO_EXT, baseMime)) {
      return MIME_TO_AUDIO_EXT[baseMime];
    }
  }

  const base = basename(filename);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1).toLowerCase();
    if (ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
      return ext;
    }
  }

  return 'bin';
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface TranscribeLocalResult {
  ok: true;
  text: string;
}

export interface TranscribeLocalError {
  ok: false;
  status: number;
  message: string;
}

// ── Singleton context ────────────────────────────────────────────────────────

let whisperContext: WhisperContext | null = null;
let contextInitializing: Promise<WhisperContext | null> | null = null;
let releaseInProgress: Promise<void> | null = null;
let contextGeneration = 0;
let activeTranscriptions = 0;
let drainResolvers: Array<() => void> = [];
let activeModel: string = config.whisperModel;
let modelSwitchSeq = 0;

/** Resolve the full path to a Whisper model file. */
function modelPath(model?: string): string {
  const m = model || activeModel;
  const filename = getModelFilename(m);
  if (!filename) throw new Error(`Unknown Whisper model: ${m}`);
  return join(config.whisperModelDir, filename);
}

/** Get the currently active model name. */
export function getActiveModel(): string {
  return activeModel;
}

/** Check if a Whisper model file exists. */
export function isModelAvailable(model?: string): boolean {
  try {
    accessSync(modelPath(model));
    return true;
  } catch {
    return false;
  }
}

function waitForActiveTranscriptions(): Promise<void> {
  if (activeTranscriptions === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    drainResolvers.push(resolve);
  });
}

function finishTranscription(): void {
  activeTranscriptions = Math.max(0, activeTranscriptions - 1);
  if (activeTranscriptions === 0 && drainResolvers.length > 0) {
    const resolvers = drainResolvers;
    drainResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

/**
 * Get or initialize the singleton WhisperContext.
 * The context loads the model into memory once and reuses it for all requests.
 * This avoids ~2-3 second model loading time on every transcription.
 */
async function getContext(): Promise<WhisperContext | null> {
  if (whisperContext) return whisperContext;

  if (contextInitializing) return contextInitializing;

  const initGen = contextGeneration;
  const targetModel = activeModel;
  const targetPath = modelPath(targetModel);

  // useGpu is meaningful on macOS (triggers Metal) and on Linux when a Vulkan
  // ICD is present; on Linux without Vulkan we must keep useGpu false too so
  // initWhisper doesn't fall into "useGpu=true + backend=undefined" territory
  // and probe on its own. `detectGpu()` is too permissive for the backend
  // gate — it returns true on CUDA-only NVIDIA containers where nvidia-smi
  // works but no Vulkan ICD is installed, and forcing 'vulkan' in that case
  // makes initWhisper throw at context init.
  const useGpu = process.platform !== 'linux' || hasVulkanBackend();
  const backend = process.platform === 'linux' && useGpu ? 'vulkan' : undefined;

  // initWhisper throws synchronously inside the promise if the requested
  // backend can't initialize (e.g., the ICD manifest probe matched a stale
  // JSON whose driver library isn't loadable). Fall back to CPU once if the
  // Vulkan path fails — the probes are heuristics, not load-time guarantees.
  const initWithFallback = async (): Promise<WhisperContext> => {
    try {
      return await initWhisper({ filePath: targetPath, useGpu }, backend);
    } catch (err) {
      if (backend !== 'vulkan') throw err;
      console.warn(
        `[whisper-local] Vulkan init failed, retrying on CPU: ${(err as Error).message}`,
      );
      vulkanBackendAvailable = false;
      gpuDetected = null;
      return initWhisper({ filePath: targetPath, useGpu: false });
    }
  };

  const initPromise = initWithFallback()
    .then(async (ctx) => {
      if (initGen !== contextGeneration) {
        try {
          await ctx.release();
        } catch {
          // Ignore stale context release failures during model switch.
        }
        return null;
      }
      whisperContext = ctx;
      console.log(`[whisper-local] Model loaded: ${targetModel}`);
      return ctx;
    })
    .finally(() => {
      if (contextInitializing === initPromise) {
        contextInitializing = null;
      }
    });

  contextInitializing = initPromise;
  return initPromise;
}

async function acquireWhisperContext(): Promise<WhisperContext> {
  while (true) {
    if (releaseInProgress) {
      await releaseInProgress;
    }
    const gen = contextGeneration;
    const ctx = await getContext();
    if (!ctx || releaseInProgress || gen !== contextGeneration || ctx !== whisperContext) {
      continue;
    }
    activeTranscriptions += 1;
    return ctx;
  }
}

async function releaseAndMaybeSwitch(nextModel?: string): Promise<void> {
  while (releaseInProgress) {
    await releaseInProgress;
  }

  const doRelease = async (): Promise<void> => {
    contextGeneration += 1;

    const pendingInit = contextInitializing;
    if (pendingInit) {
      await pendingInit.catch(() => undefined);
    }

    await waitForActiveTranscriptions();

    if (whisperContext) {
      const ctx = whisperContext;
      whisperContext = null;
      await ctx.release();
      console.log('[whisper-local] Context released');
    }

    if (nextModel) {
      activeModel = nextModel;
    }
  };

  const run = doRelease().finally(() => {
    if (releaseInProgress === run) {
      releaseInProgress = null;
    }
  });
  releaseInProgress = run;
  await run;
}

/** Release the Whisper context (call on server shutdown). */
export async function releaseWhisperContext(): Promise<void> {
  await releaseAndMaybeSwitch();
}

// ── Model download ───────────────────────────────────────────────────────────

interface DownloadProgress {
  model: string;
  downloading: boolean;
  bytesDownloaded: number;
  totalBytes: number;
  percent: number;
  error?: string;
}

let currentDownload: DownloadProgress | null = null;
let currentDownloadAbort: AbortController | null = null;

/** Get current download progress (null if no download active). */
export function getDownloadProgress(): DownloadProgress | null {
  return currentDownload;
}

/**
 * Download a Whisper model from HuggingFace.
 * Tracks progress in `currentDownload` for the UI to poll.
 */
async function downloadModel(model: string): Promise<{ ok: boolean; message: string }> {
  const filename = getModelFilename(model);
  if (!filename) return { ok: false, message: `Unknown model: ${model}` };

  const destPath = modelPath(model);
  const tmpPath = destPath + '.downloading';

  mkdirSync(config.whisperModelDir, { recursive: true });

  const url = `${WHISPER_MODELS_BASE_URL}/${filename}`;
  console.log(`[whisper-local] Downloading model: ${model} from ${url}`);

  const progress: DownloadProgress = { model, downloading: true, bytesDownloaded: 0, totalBytes: 0, percent: 0 };
  currentDownload = progress;

  const controller = new AbortController();
  currentDownloadAbort = controller;

  let timedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let writer: ReturnType<typeof createWriteStream> | null = null;

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetIdleTimer = (): void => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, DOWNLOAD_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };

  try {
    resetIdleTimer();
    const response = await fetch(url, { redirect: 'follow', signal: controller.signal });
    if (!response.ok || !response.body) {
      if (currentDownload === progress) {
        progress.downloading = false;
        progress.error = `HTTP ${response.status}`;
      }
      return { ok: false, message: `Download failed: HTTP ${response.status}` };
    }

    const totalBytes = Number(response.headers.get('content-length') || 0);
    progress.totalBytes = totalBytes;

    writer = createWriteStream(tmpPath);
    let bytesDownloaded = 0;

    const progressStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        resetIdleTimer();
        bytesDownloaded += chunk.byteLength;
        progress.bytesDownloaded = bytesDownloaded;
        progress.percent = totalBytes > 0 ? Math.round((bytesDownloaded / totalBytes) * 100) : 0;
        callback(null, chunk);
      },
    });

    const sourceStream = Readable.fromWeb(response.body as unknown as WebReadableStream);
    await pipeline(sourceStream, progressStream, writer, { signal: controller.signal });
    clearIdleTimer();

    renameSync(tmpPath, destPath);

    if (currentDownload === progress) {
      progress.downloading = false;
      progress.percent = 100;
    }
    console.log(`[whisper-local] Model downloaded: ${model} (${(bytesDownloaded / 1024 / 1024).toFixed(0)}MB)`);

    const clearTimer = setTimeout(() => {
      if (currentDownload === progress) currentDownload = null;
    }, 3000);
    clearTimer.unref?.();

    return { ok: true, message: `Downloaded ${model}` };
  } catch (err) {
    clearIdleTimer();
    if (writer && !writer.destroyed) {
      writer.destroy();
    }

    const isAbort = !timedOut && (controller.signal.aborted || (err as { name?: string })?.name === 'AbortError');
    const msg = timedOut
      ? 'Download timed out'
      : isAbort
        ? 'Download cancelled'
        : (err as Error).message;
    if (!isAbort) {
      console.error('[whisper-local] Download failed:', msg);
    }

    if (currentDownload === progress) {
      progress.downloading = false;
      progress.error = msg;
    }

    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors for partial downloads.
    }

    const clearTimer = setTimeout(() => {
      if (currentDownload === progress) currentDownload = null;
    }, isAbort ? 1200 : 5000);
    clearTimer.unref?.();

    return { ok: false, message: isAbort ? `${model} download cancelled` : `Download failed: ${msg}` };
  } finally {
    clearIdleTimer();
    if (currentDownloadAbort === controller) {
      currentDownloadAbort = null;
    }
  }
}

/**
 * Switch to a different Whisper model at runtime.
 * If the model isn't downloaded, triggers download automatically.
 * `onSwitched` runs once the model is actually active: right away for a
 * downloaded model, or after a background download finishes.
 */
export async function setWhisperModel(
  model: string,
  onSwitched?: (model: string) => Promise<void>,
): Promise<{ ok: boolean; message: string; downloading?: boolean }> {
  if (!getModelFilename(model)) {
    return { ok: false, message: `Unknown model: ${model}. Available: ${Object.keys(WHISPER_MODEL_FILES).join(', ')}` };
  }

  // If model not available, start downloading
  if (!isModelAvailable(model)) {
    if (currentDownload?.downloading) {
      if (currentDownload.model === model) {
        return { ok: true, message: `Already downloading ${currentDownload.model}`, downloading: true };
      }
      // User switched model while another download is running.
      // Cancel stale download and start requested model instead.
      currentDownloadAbort?.abort();
    }

    const switchSeq = ++modelSwitchSeq;

    // Fire and forget — download runs in background
    downloadModel(model).then((result) => {
      if (result.ok && switchSeq === modelSwitchSeq) {
        // Auto-switch after successful download
        releaseAndMaybeSwitch(model).then(async () => {
          console.log(`[whisper-local] Switched to downloaded model: ${model}`);
          await onSwitched?.(model);
        }).catch((err) => {
          console.error(`[whisper-local] Switch to downloaded model ${model} failed:`, err);
        });
      }
    });
    return { ok: true, message: `Downloading ${model}...`, downloading: true };
  }

  modelSwitchSeq += 1;

  // If switching to an already-available model while another download is in progress,
  // cancel the stale background download to avoid confusing progress UI.
  if (currentDownload?.downloading && currentDownload.model !== model) {
    currentDownloadAbort?.abort();
  }

  if (model === activeModel && whisperContext) {
    return { ok: true, message: `Already using ${model}` };
  }

  // Release current context — next request will init with new model
  await releaseAndMaybeSwitch(model);
  console.log(`[whisper-local] Switched to model: ${model}`);
  await onSwitched?.(model);
  return { ok: true, message: `Switched to ${model}` };
}

// ── System info ──────────────────────────────────────────────────────────────

let gpuDetected: boolean | null = null;
let vulkanBackendAvailable: boolean | null = null;

/** Standard Vulkan loader ICD manifest directories per the Vulkan-Loader spec. */
const VULKAN_ICD_DIRS = [
  '/usr/share/vulkan/icd.d',
  '/usr/local/share/vulkan/icd.d',
  '/etc/vulkan/icd.d',
];

/**
 * Detect a Vulkan ICD via manifest enumeration — covers slim containers that ship
 * libvulkan + ICD JSONs but omit the `vulkan-tools` (`vulkaninfo`) CLI package.
 * Honors `VK_DRIVER_FILES` / `VK_ICD_FILENAMES` overrides as the loader does.
 */
function hasVulkanIcdManifest(): boolean {
  const checkPath = (p: string): boolean => {
    if (!p) return false;
    try { accessSync(p); return true; } catch { return false; }
  };
  const checkList = (raw: string | undefined): boolean =>
    // Loader splits these env vars on the OS path-list delimiter (`:` POSIX, `;` Win).
    // Hardcoding `:` would mangle Windows entries like `C:\drivers\nvidia.json`.
    raw ? raw.split(pathDelimiter).some(checkPath) : false;

  // VK_DRIVER_FILES / legacy VK_ICD_FILENAMES *replace* the loader's default search.
  const replace = (process.env.VK_DRIVER_FILES ?? process.env.VK_ICD_FILENAMES)?.trim();
  if (replace) return checkList(replace);

  // VK_ADD_DRIVER_FILES is *additive* on top of the default search.
  if (checkList(process.env.VK_ADD_DRIVER_FILES?.trim())) return true;

  return VULKAN_ICD_DIRS.some(dir => {
    try {
      return readdirSync(dir).some(f => f.endsWith('.json'));
    } catch {
      return false;
    }
  });
}

/**
 * Probe for a Vulkan ICD/runtime — the stricter check needed before passing 'vulkan'
 * to initWhisper. Prefers `vulkaninfo --summary` (most authoritative), then falls
 * back to ICD manifest enumeration so slim Linux containers with the runtime but
 * no CLI tools still light up the GPU path.
 */
function hasVulkanBackend(): boolean {
  if (vulkanBackendAvailable !== null) return vulkanBackendAvailable;
  try {
    execSync('vulkaninfo --summary', { stdio: 'pipe', timeout: 3000 });
    vulkanBackendAvailable = true;
    return vulkanBackendAvailable;
  } catch {
    /* fall through */
  }
  vulkanBackendAvailable = hasVulkanIcdManifest();
  return vulkanBackendAvailable;
}

/** Check if a GPU is available by looking at Vulkan/Metal/CUDA device presence. */
function detectGpu(): boolean {
  if (gpuDetected !== null) return gpuDetected;
  try {
    // Try nvidia-smi (CUDA)
    try { execSync('nvidia-smi', { stdio: 'pipe', timeout: 3000 }); gpuDetected = true; return true; } catch {
      /* no nvidia */
    }
    // Reuse the Vulkan probe so vulkaninfo is spawned at most once per process.
    if (hasVulkanBackend()) { gpuDetected = true; return true; }
    // macOS Metal is always available on Apple Silicon
    if (process.platform === 'darwin' && process.arch === 'arm64') { gpuDetected = true; return true; }
    gpuDetected = false;
    return false;
  } catch {
    gpuDetected = false;
    return false;
  }
}

/** Return system info relevant to STT performance. */
export function getSystemInfo(): { hasGpu: boolean; cpuCount: number } {
  return {
    hasGpu: detectGpu(),
    cpuCount: cpus().length,
  };
}

// ── ffmpeg ────────────────────────────────────────────────────────────────────

let ffmpegAvailable: boolean | null = null;

/** Check if ffmpeg is available (cached after first call). */
function hasFfmpeg(): boolean {
  if (ffmpegAvailable !== null) return ffmpegAvailable;
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'pipe', timeout: 5000 });
    ffmpegAvailable = true;
  } catch {
    ffmpegAvailable = false;
  }
  return ffmpegAvailable;
}

/** Convert audio to 16kHz mono WAV using ffmpeg. */
function convertToWav(inputPath: string, outputPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      'ffmpeg',
      [
        '-i', inputPath,
        '-ar', '16000',
        '-ac', '1',
        '-sample_fmt', 's16',
        '-f', 'wav',
        '-y',
        outputPath,
      ],
      { timeout: 30_000, maxBuffer: 1024 * 1024 },
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

// ── Main transcription function ──────────────────────────────────────────────

/**
 * Transcribe audio using the local Whisper model.
 *
 * Flow:
 *   1. Save uploaded buffer to temp file
 *   2. ffmpeg convert to 16kHz mono WAV
 *   3. whisper context.transcribeFile() → TranscribeResult
 *   4. Extract result.result (full text string)
 *   5. Clean up temp files
 */
export async function transcribeLocal(
  fileData: Buffer,
  filename: string,
  language?: string,
  mimeType?: string,
): Promise<TranscribeLocalResult | TranscribeLocalError> {
  if (!isModelAvailable()) {
    return {
      ok: false,
      status: 500,
      message: `Speech model not found at ${modelPath()}. Re-run the installer or set STT_PROVIDER=openai with an OPENAI_API_KEY.`,
    };
  }

  if (!hasFfmpeg()) {
    return {
      ok: false,
      status: 500,
      message: 'ffmpeg not found. Install it: apt install ffmpeg (Linux) or brew install ffmpeg (macOS)',
    };
  }

  const effectiveLang = language || config.language;
  const safeExt = resolveSafeAudioExtension(filename, mimeType);
  const id = randomUUID();
  const inputTmp = join(tmpdir(), `nerve-stt-in-${id}.${safeExt}`);
  const wavTmp = join(tmpdir(), `nerve-stt-${id}.wav`);

  try {
    await writeFile(inputTmp, fileData);

    try {
      await convertToWav(inputTmp, wavTmp);
    } catch (err) {
      console.error('[whisper-local] ffmpeg conversion failed:', (err as Error).message);
      return { ok: false, status: 500, message: 'Audio format conversion failed' };
    }

    const ctx = await acquireWhisperContext();
    let result;
    try {
      const isEnModel = activeModel.endsWith('.en');
      if (effectiveLang !== 'en' && isEnModel) {
        console.warn(
          `[whisper-local] Language "${effectiveLang}" requested but model "${activeModel}" is English-only. ` +
          'Falling back to English. Switch to a multilingual model (e.g. "base") for better non-English support.',
        );
      }

      const whisperLang = isEnModel ? 'en' : (resolveLanguage(effectiveLang)?.whisperCode || effectiveLang);
      const transcribeOpts: TranscribeOptions = {
        temperature: 0.0,
        language: whisperLang,
        // availableParallelism honors cgroup CPU quota on Linux (libuv reads
        // cgroup v1/v2 CFS limits + sched_getaffinity); cpus().length over-allocates
        // worker threads inside containers with a CPU quota smaller than the host.
        maxThreads: availableParallelism(),
      };
      const { promise } = ctx.transcribeFile(wavTmp, transcribeOpts);
      result = await promise;
    } finally {
      finishTranscription();
    }

    if (result.isAborted) {
      return { ok: false, status: 500, message: 'Transcription was aborted' };
    }

    const text = result.result?.trim() || '';
    if (!text) {
      return { ok: false, status: 500, message: 'Transcription returned empty result' };
    }

    return { ok: true, text };
  } catch (err) {
    console.error('[whisper-local] Transcription failed:', (err as Error).message);
    return { ok: false, status: 500, message: 'Local transcription failed: ' + (err as Error).message };
  } finally {
    try {
      await unlink(inputTmp);
    } catch {
      // Ignore temp file cleanup errors.
    }
    try {
      await unlink(wavTmp);
    } catch {
      // Ignore temp file cleanup errors.
    }
  }
}
