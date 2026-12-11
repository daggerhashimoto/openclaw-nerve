/**
 * Fake Hermes models routes: seam for HS-02 (roster, models, status).
 *
 * HS-02 registers `GET /v1/models` and `GET /api/model/options` here
 * (gateway/platforms/api_server.py:2318, :2335), with payloads copied from real captures in
 * test/fixtures.
 */
import type { FakeHermes } from './server.js';

export function register(fake: FakeHermes): void {
  void fake; // nothing yet
}
