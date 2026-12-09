/**
 * Fake Hermes skills routes: seam for a wave 1 card that needs `GET /v1/skills` or
 * `GET /v1/toolsets` (gateway/platforms/api_server.py:2383).
 */
import type { FakeHermes } from './server.js';

export function register(fake: FakeHermes): void {
  void fake; // nothing yet
}
