/**
 * The one gateway locator the server shares: `server-info` uses it for the gateway's start
 * time and the host readout for its process row. It is built from the gateway URL once.
 * @module
 */

import { config } from './config.js';
import { createGatewayLocator, gatewayPortFromUrl } from './gateway-process.js';

export const gatewayLocator = createGatewayLocator({ port: gatewayPortFromUrl(config.gatewayUrl) });
