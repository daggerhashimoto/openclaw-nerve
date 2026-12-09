/**
 * Fake Hermes jobs routes: seam for HS-03 (crons).
 *
 * HS-03 registers `/api/jobs` CRUD plus pause, resume and run here
 * (gateway/platforms/api_server.py:1577-1584), keeping its job model in a file of its own and
 * copying payload shapes from real captures in test/fixtures.
 */
import type { FakeHermes } from './server.js';

export function register(fake: FakeHermes): void {
  void fake; // nothing yet
}
