/** Decide whether the Gateway can start an OpenAI browser realtime call. */

import type { VoiceCatalog, VoiceCatalogProvider } from './types';

export interface RealtimeReadiness {
  ready: boolean;
  provider?: VoiceCatalogProvider;
  message: string;
}

const READY_MESSAGE = 'OpenAI realtime is ready.';
const NOT_READY_MESSAGE = "OpenAI realtime Talk isn't ready on the Gateway. Enable Talk realtime with the OpenAI provider, then try again.";

function findProvider(catalog: VoiceCatalog): VoiceCatalogProvider | undefined {
  return catalog.realtime?.providers?.find((provider) => {
    const aliases = provider.aliases ?? [];
    return provider.id.toLowerCase() === 'openai' || aliases.some((alias) => alias.toLowerCase() === 'openai');
  });
}

/**
 * Browser calls are client-owned WebRTC sessions, so require the OpenAI
 * provider to be listed, configured and browser-capable. The Gateway's
 * `realtime.ready` already checks credential availability.
 */
export function resolveRealtimeReadiness(catalog: VoiceCatalog | null | undefined): RealtimeReadiness {
  if (!catalog?.realtime) {
    return { ready: false, message: 'Could not read the Gateway voice settings.' };
  }
  if (catalog.realtime.ready !== true) {
    return { ready: false, message: NOT_READY_MESSAGE };
  }

  const provider = findProvider(catalog);
  if (!provider) {
    return { ready: false, message: 'The Gateway does not list an OpenAI realtime provider.' };
  }
  if (provider.configured === false) {
    return { ready: false, message: 'OpenAI realtime is not configured on the Gateway. Add an OpenAI API key or ChatGPT OAuth profile.' };
  }
  if (provider.modes && !provider.modes.includes('realtime')) {
    return { ready: false, message: 'The OpenAI realtime provider is not enabled for realtime calls.' };
  }
  if (provider.supportsBrowserSession === false) {
    return { ready: false, message: 'The OpenAI realtime provider cannot open browser sessions on this Gateway.' };
  }
  if (provider.transports && !provider.transports.includes('webrtc')) {
    return { ready: false, message: 'The OpenAI realtime provider does not offer WebRTC browser calls.' };
  }

  return { ready: true, provider, message: READY_MESSAGE };
}
