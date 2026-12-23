/** Decide whether the Gateway can start an OpenAI browser realtime call. */

import type { VoiceCatalog, VoiceCatalogProvider } from './types';

export interface RealtimeReadiness {
  ready: boolean;
  provider?: VoiceCatalogProvider;
  message: string;
}

const READY_MESSAGE = 'Live voice is ready.';
const NOT_READY_MESSAGE = 'Live voice is not ready on the gateway. Turn on realtime Talk with the OpenAI provider, then call again.';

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
    return { ready: false, message: 'The voice settings of the gateway could not be read.' };
  }
  if (catalog.realtime.ready !== true) {
    return { ready: false, message: NOT_READY_MESSAGE };
  }

  const provider = findProvider(catalog);
  if (!provider) {
    return { ready: false, message: 'The gateway lists no OpenAI provider for live voice.' };
  }
  if (provider.configured === false) {
    return { ready: false, message: 'Live voice from OpenAI is not set up on the gateway. Add an OpenAI API key or a ChatGPT OAuth profile.' };
  }
  if (provider.modes && !provider.modes.includes('realtime')) {
    return { ready: false, message: 'The OpenAI provider on the gateway is not turned on for live calls.' };
  }
  if (provider.supportsBrowserSession === false) {
    return { ready: false, message: 'The OpenAI provider on this gateway cannot open calls from a browser.' };
  }
  if (provider.transports && !provider.transports.includes('webrtc')) {
    return { ready: false, message: 'The OpenAI provider on this gateway offers no WebRTC calls for browsers.' };
  }

  return { ready: true, provider, message: READY_MESSAGE };
}
