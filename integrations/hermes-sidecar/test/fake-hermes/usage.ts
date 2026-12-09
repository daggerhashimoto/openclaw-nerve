/**
 * Fake Hermes usage routes: seam for HS-06 (usage).
 *
 * Token columns already come with session rows (`inputTokens`, `outputTokens` on FakeSession; more
 * columns through `session.extra`). HS-06 registers any further route it calls here, keeping its
 * model in `fake.area('usage', ...)`, with payloads copied from real captures in test/fixtures.
 */
import type { FakeHermes } from './server.js';

export function register(fake: FakeHermes): void {
  void fake; // nothing yet
}
