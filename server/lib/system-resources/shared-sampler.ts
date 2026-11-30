/**
 * The sampler the route shares among every reader, wired to this server's gateway.
 * @module
 */

import { gatewayLocator } from '../gateway-locator.js';
import { createSampler, type Sampler } from './sampler.js';

let shared: Sampler | null = null;

/** The sampler the route shares among every reader. */
export function getSharedSampler(): Sampler {
  shared ??= createSampler({ gatewayLocator });
  return shared;
}

/** Stop and forget the shared sampler (tests, shutdown). */
export function resetSharedSampler(): void {
  shared?.stop();
  shared = null;
}
