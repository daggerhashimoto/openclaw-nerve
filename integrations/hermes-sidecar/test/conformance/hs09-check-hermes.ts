/**
 * HS-09: check a Hermes API server against what this sidecar was tested with, without starting
 * the sidecar or Nerve.
 *
 *   HERMES_URL=http://127.0.0.1:8642 HERMES_API_KEY=… npx tsx integrations/hermes-sidecar/test/conformance/hs09-check-hermes.ts
 *
 * It reads `/health` for the version, then asks the routes in `ROUTE_PROBES` their questions (see
 * src/probes.ts) and prints one line per route. `POST /v1/runs` is asked only with `--always`, as
 * the sidecar asks it only with `HERMES_SIDECAR_PROBES_ROUTES=always`. It prints neither
 * the key nor anything Hermes answered beyond a status and an error code. It exits 1 when a route
 * the chat needs is missing or answers otherwise, 2 when it cannot ask at all.
 */
import { createHermesClient } from '../../src/hermes/client.js';
import { checkVersion, probesFor, TESTED_HERMES } from '../../src/probes.js';

async function main(): Promise<number> {
  const base = process.env.HERMES_URL || 'http://127.0.0.1:8642';
  const apiKey = process.env.HERMES_API_KEY ?? '';
  if (!apiKey) {
    process.stderr.write('HERMES_API_KEY is required (Hermes\' API_SERVER_KEY)\n');
    return 2;
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    process.stderr.write('HERMES_URL is not a URL\n');
    return 2;
  }
  const hermes = createHermesClient({ baseUrl: url, apiKey, timeoutMs: 10_000 });
  try {
    let version: string | null = null;
    try {
      version = (await hermes.capabilities.health()).version;
    } catch {
      process.stderr.write(`Hermes did not answer /health at ${url.origin}\n`);
      return 2;
    }
    const check = checkVersion(version);
    process.stdout.write(`Hermes ${check.reported ?? '(no version)'}: ${check.verdict} (tested: ${check.tested}, commit ${TESTED_HERMES.commit})\n`);
    let chatBroken = false;
    for (const probe of probesFor(process.argv.includes('--always') ? 'always' : 'auto')) {
      const result = await hermes.capabilities.probeRoute(probe, { timeoutMs: 10_000 });
      if (probe.feature === 'chat' && result.verdict !== 'ok') chatBroken = true;
      const got = result.status === null ? 'no answer' : `${result.status}${result.code ? ` ${result.code}` : ''}`;
      const want = `${probe.expect.status}${probe.expect.code ? ` ${probe.expect.code}` : ''}`;
      process.stdout.write(`  ${result.verdict.padEnd(12)} ${probe.feature.padEnd(10)} ${probe.route}  (got ${got}; tested ${want})\n`);
    }
    return chatBroken ? 1 : 0;
  } finally {
    hermes.close();
  }
}

main().then((code) => process.exit(code), (err: unknown) => {
  process.stderr.write(`check failed: ${err instanceof Error ? err.name : 'error'}\n`);
  process.exit(2);
});
