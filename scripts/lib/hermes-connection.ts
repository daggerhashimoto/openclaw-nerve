import { input, password } from '@inquirer/prompts';
import { isLoopback } from './access-plan.js';
import { dim, promptTheme, warn } from './banner.js';

export function validateSidecarUrl(value: string): true | string {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== '/' || /[?#]/.test(value)) {
      return 'Enter the sidecar origin only, without credentials, path, query or fragment';
    }
    if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) return true;
  } catch {
    // Same guidance for malformed URLs and unsafe transports.
  }
  return 'Use HTTP on loopback or HTTPS to a trusted sidecar proxy';
}

export function validateSidecarToken(value: string): true | string {
  // Setup writes GATEWAY_TOKEN as an unquoted dotenv assignment.
  if (!/^[!-~]{16,4096}$/.test(value) || /[#"'`]/.test(value)) {
    return 'Use a 16–4096 character sidecar token without spaces, quotes or # (try openssl rand -hex 32)';
  }
  if (value === process.env.HERMES_API_KEY || value === process.env.API_SERVER_KEY) {
    return 'Never use the Hermes API key as the sidecar token';
  }
  return true;
}

/** Never suggest a detected or existing OpenClaw credential to a different gateway. */
export async function collectHermesConnection() {
  dim('Start nerve-hermes-sidecar first (docs/HERMES.md). Use its HTTP address, not the Hermes API.');
  warn('Anyone with access to Nerve can drive Hermes, including shell tools. Protect network access with authentication.');
  const url = await input({
    theme: promptTheme,
    message: 'Hermes sidecar URL',
    default: 'http://127.0.0.1:18791',
    validate: validateSidecarUrl,
  });
  const token = await password({
    theme: promptTheme,
    message: 'HERMES_SIDECAR_TOKEN (not the Hermes API key)',
    validate: validateSidecarToken,
  });
  return { GATEWAY_URL: new URL(url).origin, GATEWAY_TOKEN: token };
}
