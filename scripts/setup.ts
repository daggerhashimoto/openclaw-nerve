/**
 * Interactive setup wizard for Nerve.
 * Guides users through first-time configuration.
 *
 * Usage:
 *   npm run setup               # Interactive setup
 *   npm run setup -- --check    # Validate existing config
 *   npm run setup -- --defaults # Non-interactive with defaults
 */

/** Mask a token for display, with a guard for short tokens. */
// Show token in prompts so users can verify what they entered

import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { input, password, confirm, select } from '@inquirer/prompts';
import { printBanner, section, success, warn, fail, info, dim, promptTheme } from './lib/banner.js';
import { checkPrerequisites, type PrereqResult } from './lib/prereq-check.js';
import {
  isValidUrl,
  normalizeGatewayUrl,
  isValidPort,
  isPortAvailable,
  chooseFreePort,
  testGatewayConnection,
  isValidOpenAIKey,
  isValidReplicateToken,
} from './lib/validators.js';
import {
  writeEnvFile,
  backupExistingEnv,
  loadExistingEnv,
  cleanupTmp,
  DEFAULTS,
  type EnvConfig,
} from './lib/env-writer.js';
import { generateSelfSignedCert } from './lib/cert-gen.js';
import {
  detectGatewayConfig,
  getEnvGatewayToken,
  getInstallerGatewayToken,
  getInstallerGatewayUrl,
  chooseSetupGatewayToken,
  chooseSetupGatewayUrl,
  hasLocalOpenClaw,
} from './lib/gateway-detect.js';
import { type GatewayLocation, gatewayHostLabel, locateGateway, readGatewayLocationOverride, readLocalMachine } from './lib/gateway-locality.js';
import { detectedTokenNotice, detectedTokenPrompt, manualTokenHint, runGatewayConfigStep } from './lib/gateway-config-step.js';
import {
  applyAccessPlanToConfig,
  buildAccessPlan,
  buildDefaultsAccessPlan,
  isLoopback,
  isWildcardHost,
  requiresAuthentication,
  serveTargetPort,
  type AccessPlan,
  type InstallerAccessProfile,
} from './lib/access-plan.js';
import { getTailscaleState, type TailscaleState } from './lib/tailscale.js';
import { detectAgentDisplayNameDefault } from './lib/agent-name-default.js';
import { printDeploymentGuides, shouldPrintDeploymentGuides } from './lib/deployment-guides.js';
import { printNextSteps } from './lib/next-steps.js';
import { installBundledSkills } from './lib/openclaw-skills.js';
import { collectHermesConnection } from './lib/hermes-connection.js';
import { MISSING_ACCESS_MODE_LINES, NO_TTY_LINES, resolveSetupMode } from './lib/setup-mode.js';

const PROJECT_ROOT = resolve(process.cwd());
const ENV_PATH = resolve(PROJECT_ROOT, '.env');
const CERT_PATH = resolve(PROJECT_ROOT, 'certs', 'cert.pem');
const KEY_PATH = resolve(PROJECT_ROOT, 'certs', 'key.pem');
const SKILLS_SRC = resolve(PROJECT_ROOT, 'skills');
const TOTAL_SECTIONS = 6;

const args = process.argv.slice(2);
const setupMode = resolveSetupMode(args, Boolean(process.stdin.isTTY));
const isHelp = setupMode === 'help';
const isCheck = setupMode === 'check';
// --access-mode implies --defaults: it is the non-interactive access choice.
const isDefaults = setupMode === 'defaults';

if (setupMode === 'missing-access-mode') {
  fail(MISSING_ACCESS_MODE_LINES[0]);
  for (const line of MISSING_ACCESS_MODE_LINES.slice(1)) console.log(`  ${line}`);
  process.exit(1);
}

type AccessMode = 'local' | 'network' | 'custom' | 'tailscale-ip' | 'tailscale-serve';

function getArgValue(flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

function normalizeAccessMode(value?: string | null): AccessMode | undefined {
  if (!value) return undefined;

  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'tailscale') return 'tailscale-ip';

  if (normalized === 'local' || normalized === 'network' || normalized === 'custom' || normalized === 'tailscale-ip' || normalized === 'tailscale-serve') {
    return normalized;
  }

  fail(`Invalid --access-mode value: ${value}`);
  console.log('  Supported values: local, network, custom, tailscale-ip, tailscale-serve');
  process.exit(1);
}

const requestedAccessMode = normalizeAccessMode(getArgValue('--access-mode'));

function detectPrimaryIpv4(): string | null {
  const nets = networkInterfaces();
  for (const addrs of Object.values(nets)) {
    for (const addr of addrs ?? []) {
      if (!addr.internal && addr.family === 'IPv4') return addr.address;
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms));
}

// ── Ctrl+C handler ───────────────────────────────────────────────────

process.on('SIGINT', () => {
  cleanupTmp(ENV_PATH);
  console.log('\n\n  Setup cancelled.\n');
  process.exit(130);
});

// ── Skill installation ───────────────────────────────────────────────

/** Whether the certificate pair exists. */
function hasHttpsCerts(): boolean {
  return existsSync(CERT_PATH) && existsSync(KEY_PATH);
}

/**
 * Whether the HTTPS listener will start for this config, matching
 * server/lib/https-listener.ts: certificates start it unless SSL_PORT is empty.
 */
function httpsListenerWillStart(config: EnvConfig): boolean {
  return hasHttpsCerts() && config.SSL_PORT !== '';
}

/**
 * Install the bundled skills into OpenClaw's shared skills directory (see
 * scripts/lib/openclaw-skills.ts). install.sh and the updater run the same step
 * themselves, so under the installer there is nothing left to do here.
 */
function installSkills(isRemoteGateway: boolean): void {
  if (isRemoteGateway) {
    info('Remote gateway detected: run `npm run skills:install` on the gateway host (or copy skills/ into its OpenClaw skills directory) so remote agents receive the bundled skills.');
  }
  if (process.env.NERVE_INSTALLER) return;
  installBundledSkills({
    sourceDir: SKILLS_SRC,
    env: process.env,
    osHome: homedir(),
    log: { ok: success, info, warn },
  });
}

// ── Main ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (isHelp) {
    console.log(`
  Usage: npm run setup [options]

  Options:
    --check                   Validate existing .env config and test gateway connection
    --defaults                Non-interactive setup using auto-detected values
    --access-mode <mode>      Explicit non-interactive access mode (implies --defaults)
    --help, -h                Show this help message

  Access modes:
    local             Localhost only
    network           LAN-reachable
    custom            Manual bind and HTTPS choices
    tailscale-ip      Direct tailnet IP access
    tailscale-serve   Loopback + Tailscale Serve hostname

  The setup wizard guides you through 6 steps:
    1. Gateway Connection — OpenClaw gateway or Hermes sidecar
    2. Agent Identity     — set your agent's display name
    3. Access Mode        — local, Tailscale IP, Tailscale Serve, LAN, or custom
    4. Authentication     — password protection (network mode)
    5. TTS Configuration  — optional text-to-speech API keys
    6. Advanced Settings  — custom file paths (most users skip this)

  Examples:
    npm run setup                                     # Interactive setup
    npm run setup -- --check                          # Validate existing config
    npm run setup -- --defaults                       # Auto-configure with detected values
    npm run setup -- --defaults --access-mode tailscale-serve
`);
    return;
  }

  if (setupMode === 'no-tty') {
    fail(NO_TTY_LINES[0]);
    for (const line of NO_TTY_LINES.slice(1)) console.log(`  ${line}`);
    console.log('');
    process.exit(1);
  }

  printBanner();

  // Clean up stale .env.tmp from previous interrupted runs
  cleanupTmp(ENV_PATH);

  // Prerequisite checks (skip verbose output when called from installer — already checked)
  const prereqs = checkPrerequisites({ quiet: !!process.env.NERVE_INSTALLER });
  if (!prereqs.nodeOk) {
    console.log('');
    fail('Node.js ≥ 22 is required. Please upgrade and try again.');
    process.exit(1);
  }

  // Load existing config as defaults
  const hasExisting = existsSync(ENV_PATH);
  const existing: EnvConfig = hasExisting ? loadExistingEnv(ENV_PATH) : {};

  if (hasExisting) {
    info('Found existing .env configuration');
  } else {
    info('No existing .env found — starting fresh setup');
  }

  // --check mode: validate and exit
  if (isCheck) {
    await runCheck(existing, prereqs);
    return;
  }

  // --defaults mode: non-interactive
  if (isDefaults) {
    await runDefaults(existing, prereqs);
    return;
  }

  // If .env exists, ask whether to update or start fresh
  // (Skip this when called from install.sh — the installer already asked)
  let startFresh = false;
  if (hasExisting && existing.GATEWAY_TOKEN && !process.env.NERVE_INSTALLER) {
    const action = await select({
    theme: promptTheme,
      message: 'What would you like to do?',
      choices: [
        { name: 'Update existing configuration', value: 'update' },
        { name: 'Start fresh', value: 'fresh' },
        { name: 'Cancel', value: 'cancel' },
      ],
    });
    if (action === 'cancel') {
      console.log('\n  Setup cancelled.\n');
      return;
    }
    if (action === 'fresh') {
      Object.keys(existing).forEach((k) => delete (existing as Record<string, unknown>)[k]);
      startFresh = true;
    }
  }

  // Run interactive setup
  const { config, openClaw } = await collectInteractive(existing, prereqs);

  // Write .env
  if (hasExisting) {
    const backupPath = backupExistingEnv(ENV_PATH);
    info(`Previous config backed up to ${backupPath.replace(PROJECT_ROOT + '/', '')}`);
  }
  // "Start fresh" also drops the keys setup does not manage; they stay in the backup.
  writeEnvFile(ENV_PATH, config, { preserveUnmanaged: !startFresh });

  console.log('');
  success('Configuration written to .env');

  if (openClaw) {
    installSkills(openClaw.locality === 'remote');
  } else {
    info('Set NERVE_WORKSPACE_REMOTE=true in .env to use the sidecar instead of a local OpenClaw workspace.');
  }

  printSummary(config);

  // When invoked from install.sh, build is already done — skip misleading "next steps"
  if (!process.env.NERVE_INSTALLER) {
    printNextSteps(config.PORT || DEFAULTS.PORT);
    if (openClaw) printDeploymentGuides();
  }
}

// ── Interactive setup ────────────────────────────────────────────────

async function collectOpenClawConnection(config: EnvConfig, existing: EnvConfig, prereqs: PrereqResult): Promise<GatewayLocation> {
  dim('Nerve connects to your OpenClaw gateway.');
  dim('Make sure the gateway is running before continuing.');
  console.log('');

  // Auto-detect gateway config
  const detected = detectGatewayConfig();
  const envToken = getEnvGatewayToken();
  const tokenChoice = chooseSetupGatewayToken({
    installerToken: getInstallerGatewayToken(),
    existingToken: existing.GATEWAY_TOKEN,
    detectedToken: detected.token,
    envToken,
  });

  const defaultToken = tokenChoice.token || '';
  const defaultUrl = chooseSetupGatewayUrl({
    installerUrl: getInstallerGatewayUrl(),
    existingUrl: existing.GATEWAY_URL,
    detectedUrl: detected.url,
  }) || DEFAULTS.GATEWAY_URL;

  if (tokenChoice.source === 'detected') {
    success('Auto-detected gateway token from local gateway config');
  }
  if (tokenChoice.source === 'env') {
    success('Found OPENCLAW_GATEWAY_TOKEN in environment');
  }

  config.GATEWAY_URL = normalizeGatewayUrl(await input({
    theme: promptTheme,
    message: 'Gateway URL',
    default: defaultUrl,
    validate: (val) => {
      if (!isValidUrl(val)) return 'Please enter a valid HTTP(S) URL';
      return true;
    },
  }));

  // A gateway on another machine is configured there, not through this machine's ~/.openclaw
  const gatewayLocation = locateGateway(config.GATEWAY_URL, {
    machine: readLocalMachine([prereqs.tailscale.dnsName]),
    override: readGatewayLocationOverride(),
    hasLocalOpenClaw: hasLocalOpenClaw(),
  });

  // If we have an auto-detected token, offer to use it
  if (defaultToken && (tokenChoice.source === 'installer' || !existing.GATEWAY_TOKEN)) {
    const tokenPrompt = detectedTokenPrompt({ source: tokenChoice.source, token: defaultToken, location: gatewayLocation });
    const useDetected = await confirm({
    theme: promptTheme,
      message: tokenPrompt.message,
      default: tokenPrompt.default,
    });
    if (useDetected) {
      config.GATEWAY_TOKEN = defaultToken;
    } else {
      config.GATEWAY_TOKEN = await password({
    theme: promptTheme,
        message: 'Gateway Auth Token (required)',
        validate: (val) => {
          if (!val || !val.trim()) return 'Gateway token is required';
          return true;
        },
      });
    }
  } else if (existing.GATEWAY_TOKEN) {
    // Existing token — offer to keep it
    const keepExisting = await confirm({
    theme: promptTheme,
      message: `Keep existing gateway token (${existing.GATEWAY_TOKEN})?`,
      default: true,
    });
    if (keepExisting) {
      config.GATEWAY_TOKEN = existing.GATEWAY_TOKEN;
    } else {
      config.GATEWAY_TOKEN = await password({
    theme: promptTheme,
        message: 'Gateway Auth Token (required)',
        validate: (val) => {
          if (!val || !val.trim()) return 'Gateway token is required';
          return true;
        },
      });
    }
  } else {
    for (const line of manualTokenHint(gatewayLocation, detected.tokenIsSecretRef)) {
      dim(line);
    }
    config.GATEWAY_TOKEN = await password({
    theme: promptTheme,
      message: 'Gateway Auth Token (required)',
      validate: (val) => {
        if (!val || !val.trim()) return 'Gateway token is required';
        return true;
      },
    });
  }

  return gatewayLocation;
}

async function collectInteractive(
  existing: EnvConfig,
  prereqs: PrereqResult,
): Promise<{ config: EnvConfig; openClaw: GatewayLocation | null }> {
  const config: EnvConfig = { ...existing };

  // ── 1/5: Gateway Connection ──────────────────────────────────────

  section(1, TOTAL_SECTIONS, 'Gateway Connection');
  // install.sh configures OpenClaw itself. Only standalone setup offers the sidecar.
  const hermes = !process.env.NERVE_INSTALLER && await select({
    theme: promptTheme,
    message: 'Connect Nerve to',
    choices: [
      { name: 'OpenClaw gateway', value: false },
      { name: 'Hermes Agent via the sidecar (preview)', value: true },
    ],
  });
  const openClaw = hermes ? null : await collectOpenClawConnection(config, existing, prereqs);
  if (hermes) Object.assign(config, await collectHermesConnection());
  if (config.GATEWAY_URL) config.GATEWAY_URL = normalizeGatewayUrl(config.GATEWAY_URL);

  // Test connection
  const rail = `  \x1b[2m│\x1b[0m`;
  const testPrefix = process.env.NERVE_INSTALLER ? `${rail}  ` : '  ';
  process.stdout.write(`${testPrefix}Testing connection... `);
  const gwTest = await testGatewayConnection(config.GATEWAY_URL!, config.GATEWAY_TOKEN);
  if (gwTest.ok) {
    console.log(`\x1b[32m✓\x1b[0m ${gwTest.message}`);
  } else {
    console.log(`\x1b[31m✗\x1b[0m ${gwTest.message}`);
    if (!openClaw) {
      fail('Check the sidecar URL and HERMES_SIDECAR_TOKEN. See docs/HERMES.md.');
      process.exit(1);
    }
    dim(openClaw.locality === 'remote'
      ? `  Start it on ${gatewayHostLabel(openClaw)} with: openclaw gateway start`
      : '  Start it with: openclaw gateway start');
    console.log('\n  Setup could not verify your gateway token. Fix the gateway or token, then re-run setup.\n');
    process.exit(1);
  }

  // ── 2/5: Agent Identity ──────────────────────────────────────────

  section(2, TOTAL_SECTIONS, 'Agent Identity');

  config.AGENT_NAME = await input({
    theme: promptTheme,
    message: 'Agent display name',
    default: hermes ? 'Hermes' : detectAgentDisplayNameDefault(existing.AGENT_NAME, DEFAULTS.AGENT_NAME),
  });

  // ── 3/5: Access Mode ──────────────────────────────────────────────

  section(3, TOTAL_SECTIONS, 'How will you access Nerve?');

  const accessChoices: { name: string; value: AccessMode; description: string }[] = [
    { name: 'This machine only (localhost)', value: 'local', description: 'Safest, only accessible from this computer' },
    {
      name: prereqs.tailscale.ipv4 ? `Via Tailscale tailnet IP (${prereqs.tailscale.ipv4})` : 'Via Tailscale tailnet IP',
      value: 'tailscale-ip',
      description: prereqs.tailscale.installed
        ? 'Direct access from other devices on your tailnet'
        : 'Requires Tailscale on this machine',
    },
    {
      name: prereqs.tailscale.dnsName ? `Via Tailscale Serve (${prereqs.tailscale.dnsName})` : 'Via Tailscale Serve',
      value: 'tailscale-serve',
      description: 'Private by default, Nerve stays on 127.0.0.1 and is exposed through *.ts.net',
    },
    { name: 'From other devices on my network', value: 'network', description: 'Opens to LAN, you may need to configure your firewall' },
    { name: 'Custom setup (I know what I\'m doing)', value: 'custom', description: 'Manual port, bind address, HTTPS, CORS configuration' },
  ];

  const accessMode = await select<AccessMode>({
    theme: promptTheme,
    message: 'How will you connect to Nerve?',
    choices: accessChoices,
  });

  const validExistingPort = existing.PORT && isValidPort(Number(existing.PORT.trim()))
    ? String(Number(existing.PORT.trim()))
    : undefined;
  let port = validExistingPort || DEFAULTS.PORT;
  if (accessMode !== 'custom') {
    // Custom setup asks for the port itself; the other modes write the default without asking.
    port = await chooseFreePort({
      port,
      existingPort: validExistingPort,
      ask: async (takenPort) => {
        warn(`Port ${takenPort} is already in use`);
        return input({
          theme: promptTheme,
          message: 'HTTP port',
          // The whole answer must be a number: chooseFreePort reads it with Number(), and "3090abc" would become NaN.
          validate: (val) => (isValidPort(Number(val.trim())) ? true : 'Please enter a valid port (1–65535)'),
        });
      },
    });
  }
  config.PORT = port;
  let sslPort: string | undefined;
  let accessPlan = buildAccessPlan({ profile: 'local', port });
  let tailscaleState: TailscaleState = prereqs.tailscale;

  function printFollowUpSteps(steps: string[]): void {
    if (steps.length === 0) return;
    for (const step of steps) {
      dim(`  • ${step}`);
    }
  }

  async function offerHttpsSetup(remoteHost: string): Promise<string | undefined> {
    console.log('');
    warn('Voice input (microphone) requires HTTPS on non-localhost connections.');
    dim('Browsers block microphone access over plain HTTP for security.');
    console.log('');

    const enableHttps = await confirm({
      theme: promptTheme,
      message: 'Enable HTTPS? (recommended for voice input)',
      default: true,
    });

    if (!enableHttps) {
      dim('Voice input will only work when accessing Nerve from localhost');
      return undefined;
    }

    let certsReady = false;
    if (prereqs.opensslOk) {
      const certResult = generateSelfSignedCert(PROJECT_ROOT);
      if (certResult.ok) {
        success(certResult.message);
        certsReady = true;
      } else {
        fail(certResult.message);
      }
    } else {
      warn('openssl not found, cannot generate self-signed certificate');
      dim('Install openssl and run: mkdir -p certs && openssl req -x509 -newkey rsa:2048 \\');
      dim('  -keyout certs/key.pem -out certs/cert.pem -days 365 -nodes -subj "/CN=localhost"');
    }

    if (!certsReady) {
      warn('HTTPS disabled, voice input will only work on localhost');
      return undefined;
    }

    const selectedSslPort = String(Number((await input({
      theme: promptTheme,
      message: 'SSL port',
      default: existing.SSL_PORT || DEFAULTS.SSL_PORT,
      validate: (val) => {
        const n = Number(val.trim());
        if (!isValidPort(n)) return 'Please enter a valid port (1–65535)';
        if (n === Number(port)) return 'SSL port must differ from HTTP port';
        return true;
      },
    })).trim()));

    success(`HTTPS will be available at https://${remoteHost}:${selectedSslPort}`);
    dim('Note: Self-signed certs will show a browser warning on first visit, click "Advanced" then "Proceed"');
    return selectedSslPort;
  }

  async function ensureInteractiveTailscale(): Promise<TailscaleState> {
    let state = tailscaleState;

    if (!state.installed) {
      console.log('');
      warn('Tailscale is not installed on this machine.');
      dim('Install it first, then complete browser login with: tailscale up');
      dim('Download: https://tailscale.com/download/linux');
      console.log('\n  Re-run: \x1b[36mnpm run setup\x1b[0m\n');
      process.exit(1);
    }

    if (state.authenticated) {
      return state;
    }

    console.log('');
    warn('Tailscale is installed but not connected.');
    dim('In another terminal, start the browser URL login flow with: tailscale up');
    console.log('');

    const nextAction = await select<'wait' | 'exit'>({
      theme: promptTheme,
      message: 'How should setup continue?',
      choices: [
        { name: 'Wait and continue automatically once Tailscale is connected', value: 'wait' },
        { name: 'Exit and re-run setup later', value: 'exit' },
      ],
    });

    if (nextAction === 'exit') {
      console.log('\n  Finish login with: \x1b[36mtailscale up\x1b[0m');
      console.log('  Then re-run: \x1b[36mnpm run setup\x1b[0m\n');
      process.exit(1);
    }

    process.stdout.write('  Waiting for Tailscale login... ');
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(2000);
      state = getTailscaleState();
      if (state.authenticated) {
        tailscaleState = state;
        console.log(`\x1b[32m✓\x1b[0m ${state.dnsName || state.ipv4 || 'Connected'}`);
        return state;
      }
    }

    console.log('\x1b[31m✗\x1b[0m Timed out waiting for Tailscale login');
    dim('Finish login with: tailscale up');
    console.log('');
    process.exit(1);
  }

  if (accessMode === 'local') {
    accessPlan = buildAccessPlan({ profile: 'local', port });
    success(`Nerve will be available at http://localhost:${port}`);

  } else if (accessMode === 'tailscale-ip') {
    tailscaleState = await ensureInteractiveTailscale();
    if (tailscaleState.ipv4) {
      sslPort = await offerHttpsSetup(tailscaleState.ipv4);
    }
    accessPlan = buildAccessPlan({ profile: 'tailscale-ip', port, sslPort, tailscale: tailscaleState });
    if (accessPlan.followUpSteps.length > 0) {
      warn('Tailscale tailnet IP access is not ready yet.');
      printFollowUpSteps(accessPlan.followUpSteps);
      console.log('');
      process.exit(1);
    }
    success(`Nerve will be available at ${accessPlan.browserOrigins[0]}`);
    dim('Accessible from any device on your Tailscale network');

  } else if (accessMode === 'tailscale-serve') {
    tailscaleState = await ensureInteractiveTailscale();

    console.log('');
    const configureServe = await confirm({
      theme: promptTheme,
      message: `Configure Tailscale Serve now? (tailscale serve --bg http://127.0.0.1:${port})`,
      default: true,
    });

    if (configureServe) {
      try {
        execFileSync('tailscale', ['serve', '--bg', `http://127.0.0.1:${port}`], { stdio: 'pipe', timeout: 15000, encoding: 'utf8' });
        success(`Tailscale Serve configured for http://127.0.0.1:${port}`);
      } catch (err) {
        const execErr = err as {
          stderr?: string | Buffer;
          message?: string;
          status?: number;
          signal?: string | null;
        };
        const stderr = typeof execErr.stderr === 'string'
          ? execErr.stderr.trim()
          : Buffer.isBuffer(execErr.stderr)
            ? execErr.stderr.toString('utf8').trim()
            : '';
        const status = typeof execErr.status === 'number'
          ? ` (exit ${execErr.status})`
          : execErr.signal
            ? ` (signal ${execErr.signal})`
            : '';
        const detail = stderr || execErr.message || String(err);
        const detailWithStatus = status && !detail.includes(status.trim()) ? `${detail}${status}` : detail;
        warn(`Failed to configure Tailscale Serve automatically: ${detailWithStatus}`);
      }
    } else {
      dim(`Run later: tailscale serve --bg http://127.0.0.1:${port}`);
    }

    tailscaleState = getTailscaleState();
    // An existing Serve endpoint may proxy to Nerve's HTTPS listener rather
    // than the HTTP port. Match it here and keep that listener on below,
    // since SSL_PORT is otherwise cleared for this mode.
    const serveHttpsPort = httpsListenerWillStart(config) ? config.SSL_PORT || DEFAULTS.SSL_PORT : undefined;
    accessPlan = buildAccessPlan({
      profile: 'tailscale-serve',
      port,
      sslPort: serveHttpsPort,
      httpsEnabled: Boolean(serveHttpsPort),
      tailscale: tailscaleState,
    });

    if (accessPlan.followUpSteps.length > 0) {
      console.log('');
      warn('Could not confirm a usable Tailscale Serve hostname.');
      printFollowUpSteps(accessPlan.followUpSteps);
      console.log('');

      const fallback = await select<'tailscale-ip' | 'stop'>({
        theme: promptTheme,
        message: 'How should setup continue?',
        choices: [
          { name: 'Continue with tailnet IP access instead', value: 'tailscale-ip' },
          { name: 'Stop setup and finish Tailscale Serve manually', value: 'stop' },
        ],
      });

      if (fallback === 'stop') {
        console.log('\n  Finish Tailscale Serve setup, then re-run: \x1b[36mnpm run setup\x1b[0m\n');
        process.exit(1);
      }

      // The fallback is a non-loopback tailnet URL, so offer HTTPS just like
      // choosing tailnet IP directly; otherwise microphone access stops working.
      if (tailscaleState.ipv4) {
        sslPort = await offerHttpsSetup(tailscaleState.ipv4);
      }
      accessPlan = buildAccessPlan({ profile: 'tailscale-ip', port, sslPort, tailscale: tailscaleState });
      if (accessPlan.followUpSteps.length > 0) {
        warn('Tailnet IP fallback is also unavailable.');
        printFollowUpSteps(accessPlan.followUpSteps);
        console.log('');
        process.exit(1);
      }

      success(`Falling back to tailnet IP access at ${accessPlan.browserOrigins[0]}`);
    } else {
      if (serveHttpsPort && serveTargetPort(tailscaleState, [port, serveHttpsPort]) === serveHttpsPort) {
        sslPort = serveHttpsPort;
      }
      success(`Nerve will be available at ${accessPlan.browserOrigins[0]}`);
      dim('Nerve will stay private on 127.0.0.1 and be reached through Tailscale Serve');
    }

  } else if (accessMode === 'network') {
    const detectedIp = detectPrimaryIpv4();
    const lanIp = await input({
      theme: promptTheme,
      message: 'Your LAN IP address',
      default: detectedIp || '',
      validate: (val) => {
        if (!val.trim()) return 'IP address is required for network access';
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(val.trim())) return 'Enter a valid IPv4 address';
        return true;
      },
    });
    const ip = lanIp.trim();
    sslPort = await offerHttpsSetup(ip);
    accessPlan = buildAccessPlan({ profile: 'network', port, remoteHost: ip, sslPort });
    success(`Nerve will be available at http://${ip}:${port}`);
    dim(`Make sure your firewall allows traffic on port ${port}`);
    dim('Need access from multiple devices? Add more origins to ALLOWED_ORIGINS in .env');

  } else {
    port = String(Number((await input({
      theme: promptTheme,
      message: 'HTTP port',
      default: validExistingPort || DEFAULTS.PORT,
      validate: (val) => {
        const n = Number(val.trim());
        if (!isValidPort(n)) return 'Please enter a valid port (1–65535)';
        return true;
      },
    })).trim()));
    config.PORT = port;

    const customHost = (await input({
      theme: promptTheme,
      message: 'Bind address (127.0.0.1 = local only, 0.0.0.0 = all interfaces)',
      default: existing.HOST || DEFAULTS.HOST,
    })).trim() || DEFAULTS.HOST;

    let reachableHost = customHost;
    if (isWildcardHost(customHost)) {
      const detectedIp = detectPrimaryIpv4();
      const enteredHost = await input({
        theme: promptTheme,
        message: 'Reachable hostname or IP address for browsers (for ALLOWED_ORIGINS)',
        default: detectedIp || '',
        validate: (val) => {
          const trimmed = val.trim();
          if (!trimmed) return 'Hostname or IP address is required when binding to a wildcard address';
          if (isWildcardHost(trimmed)) return 'Enter a reachable hostname or IP address, not a wildcard bind address';
          if (/\s|\/|@/.test(trimmed)) return 'Enter a hostname or IP address only (without scheme or path)';
          return true;
        },
      });
      reachableHost = enteredHost.trim();
    }

    if (!isLoopback(customHost)) {
      sslPort = await offerHttpsSetup(reachableHost);
    } else {
      config.SSL_PORT = '';
    }

    accessPlan = buildAccessPlan({
      profile: 'custom',
      port,
      bindHost: customHost,
      remoteHost: reachableHost,
      sslPort,
    });
    const displayOrigin = accessPlan.browserOrigins[0]
      || `http://${customHost.includes(':') && !customHost.startsWith('[') ? `[${customHost}]` : customHost}:${port}`;
    success(`Nerve will be available at ${displayOrigin}`);
  }

  delete config.ALLOWED_ORIGINS;
  delete config.CSP_CONNECT_EXTRA;
  config.SSL_PORT = '';
  // WS_ALLOWED_HOSTS is intentionally NOT cleared here. applyAccessPlanToConfig
  // merges plan-derived hosts, the user's existing entries, and the remote-gateway
  // host from GATEWAY_URL, so clearing first would drop user-added allowlist values.
  Object.assign(config, applyAccessPlanToConfig(config, accessPlan));
  if (sslPort) config.SSL_PORT = sslPort;

  // ── Gateway config updates ─────────────────────────────────────────

  if (openClaw) await runGatewayConfigStep({
    location: openClaw,
    allowedOrigins: accessPlan.gatewayAllowedOrigins,
    gatewayToken: config.GATEWAY_TOKEN,
    port,
    confirm: (message) => confirm({ theme: promptTheme, message, default: true }),
  });

  // ── 4/6: Authentication ───────────────────────────────────────────

  // Always generate a session secret if not already set
  if (!config.NERVE_SESSION_SECRET) {
    config.NERVE_SESSION_SECRET = randomBytes(32).toString('hex');
  }

  const isNetworkExposed = requiresAuthentication(config, accessPlan, tailscaleState, httpsListenerWillStart(config));

  if (isNetworkExposed) {
    section(4, TOTAL_SECTIONS, 'Authentication');
    warn('Your access mode exposes Nerve to the network.');
    dim('Without a password, anyone on your network can access all endpoints.');
    console.log('');

    const setPassword = await confirm({
      theme: promptTheme,
      message: 'Set a password for Nerve access? (recommended)',
      default: true,
    });

    if (setPassword) {
      const pw = await password({
        theme: promptTheme,
        message: 'Enter a password',
        validate: (val) => {
          if (!val || val.trim().length < 4) return 'Password must be at least 4 characters';
          return true;
        },
      });

      const pwConfirm = await password({
        theme: promptTheme,
        message: 'Confirm password',
        validate: (val) => {
          if (val !== pw) return 'Passwords do not match';
          return true;
        },
      });

      if (pw === pwConfirm) {
        // Hash the password using scrypt (inline to avoid importing server code)
        const { scrypt } = await import('node:crypto');
        const salt = randomBytes(32);
        const hash = await new Promise<string>((resolve, reject) => {
          scrypt(pw, salt, 64, (err, derivedKey) => {
            if (err) return reject(err);
            resolve(`${salt.toString('hex')}:${derivedKey.toString('hex')}`);
          });
        });
        config.NERVE_PASSWORD_HASH = hash;
        config.NERVE_AUTH = 'true';
        success('Password set. Authentication will be enabled.');
      }
    } else {
      // No new password set — keep existing password hash if present, or fall back to gateway token
      if (config.NERVE_PASSWORD_HASH) {
        config.NERVE_AUTH = 'true';
        success('Authentication enabled — your existing password will be kept.');
      } else if (config.GATEWAY_TOKEN) {
        config.NERVE_AUTH = 'true';
        success('Authentication enabled — your gateway token can be used as a password.');
      } else {
        warn('No password set and no gateway token. Authentication disabled.');
        dim('Run `npm run setup` again to set a password.');
      }
    }
  } else {
    // Localhost — skip auth setup, but preserve existing auth config
    if (existing.NERVE_AUTH) config.NERVE_AUTH = existing.NERVE_AUTH;
    if (existing.NERVE_PASSWORD_HASH) config.NERVE_PASSWORD_HASH = existing.NERVE_PASSWORD_HASH;
    if (existing.NERVE_SESSION_SECRET) config.NERVE_SESSION_SECRET = existing.NERVE_SESSION_SECRET;
    if (existing.NERVE_SESSION_TTL) config.NERVE_SESSION_TTL = existing.NERVE_SESSION_TTL;
  }

  // ── 5/6: TTS ─────────────────────────────────────────────────────

  section(5, TOTAL_SECTIONS, 'Text-to-Speech (optional)');
  dim('Edge TTS is always available (free, no API key needed).');
  dim('Add API keys below for higher-quality alternatives.');
  console.log('');

  const openaiKey = await password({
    theme: promptTheme,
    message: 'OpenAI API Key (press Enter to skip)',
  });

  if (openaiKey && openaiKey.trim()) {
    if (isValidOpenAIKey(openaiKey.trim())) {
      config.OPENAI_API_KEY = openaiKey.trim();
      success('OpenAI API key accepted (enables TTS + Whisper transcription)');
    } else {
      warn('Key doesn\'t look like a standard OpenAI key (expected sk-...)');
      const useAnyway = await confirm({
    theme: promptTheme,
        message: 'Use this key anyway?',
        default: true,
      });
      if (useAnyway) {
        config.OPENAI_API_KEY = openaiKey.trim();
      }
    }
  }

  const replicateToken = await password({
    theme: promptTheme,
    message: 'Replicate API Token (press Enter to skip)',
  });

  if (replicateToken && replicateToken.trim()) {
    if (isValidReplicateToken(replicateToken.trim())) {
      config.REPLICATE_API_TOKEN = replicateToken.trim();
      success('Replicate token accepted (enables Qwen TTS)');
      if (!prereqs.ffmpegOk) {
        warn('ffmpeg not found — Qwen TTS requires it for WAV→MP3 conversion');
      }
    } else {
      warn('Token seems too short');
      const useAnyway = await confirm({
    theme: promptTheme,
        message: 'Use this token anyway?',
        default: true,
      });
      if (useAnyway) {
        config.REPLICATE_API_TOKEN = replicateToken.trim();
      }
    }
  }

  // ── 6/6: Advanced Settings ────────────────────────────────────────

  section(6, TOTAL_SECTIONS, 'Advanced Settings (optional)');

  const configureAdvanced = await confirm({
    theme: promptTheme,
    message: 'Customize file paths? (most users should skip this)',
    default: false,
  });

  if (configureAdvanced) {
    const memPath = await input({
    theme: promptTheme,
      message: 'Custom memory file path (or Enter for default)',
      default: existing.MEMORY_PATH || '',
    });
    if (memPath.trim()) config.MEMORY_PATH = memPath.trim();

    const memDir = await input({
    theme: promptTheme,
      message: 'Custom memory directory path (or Enter for default)',
      default: existing.MEMORY_DIR || '',
    });
    if (memDir.trim()) config.MEMORY_DIR = memDir.trim();

    const sessDir = await input({
    theme: promptTheme,
      message: 'Custom sessions directory (or Enter for default)',
      default: existing.SESSIONS_DIR || '',
    });
    if (sessDir.trim()) config.SESSIONS_DIR = sessDir.trim();
  } else {
    // Preserve any existing advanced settings on update
    if (existing.MEMORY_PATH) config.MEMORY_PATH = existing.MEMORY_PATH;
    if (existing.MEMORY_DIR) config.MEMORY_DIR = existing.MEMORY_DIR;
    if (existing.SESSIONS_DIR) config.SESSIONS_DIR = existing.SESSIONS_DIR;
  }

  return { config, openClaw };
}

// ── Summary and next steps ───────────────────────────────────────────

function printSummary(config: EnvConfig): void {
  const gwUrl = config.GATEWAY_URL || DEFAULTS.GATEWAY_URL;
  const agentName = config.AGENT_NAME || DEFAULTS.AGENT_NAME;
  const port = config.PORT || DEFAULTS.PORT;
  const sslPort = config.SSL_PORT || DEFAULTS.SSL_PORT;
  const host = config.HOST || DEFAULTS.HOST;
  const hasCerts = Boolean(config.SSL_PORT) && hasHttpsCerts();

  let ttsProvider = 'Edge (free)';
  if (config.OPENAI_API_KEY && config.REPLICATE_API_TOKEN) {
    ttsProvider = 'OpenAI + Replicate + Edge';
  } else if (config.OPENAI_API_KEY) {
    ttsProvider = 'OpenAI + Edge (fallback)';
  } else if (config.REPLICATE_API_TOKEN) {
    ttsProvider = 'Replicate + Edge (fallback)';
  }

  const hostLabel = host === '127.0.0.1' ? '127.0.0.1 (local only)' : `${host} (network)`;
  const authLabel = config.NERVE_AUTH === 'true' ? '🔒 Enabled' : 'Disabled';

  if (process.env.NERVE_INSTALLER) {
    // Rail-style summary — stays inside the installer's visual flow
    const r = `  \x1b[2m│\x1b[0m`;
    console.log('');
    console.log(`${r}  \x1b[2mGateway${' '.repeat(4)}\x1b[0m${gwUrl}`);
    console.log(`${r}  \x1b[2mAgent${' '.repeat(6)}\x1b[0m${agentName}`);
    console.log(`${r}  \x1b[2mHTTP${' '.repeat(7)}\x1b[0m:${port}`);
    if (hasCerts) {
      console.log(`${r}  \x1b[2mHTTPS${' '.repeat(6)}\x1b[0m:${sslPort}`);
    }
    console.log(`${r}  \x1b[2mTTS${' '.repeat(8)}\x1b[0m${ttsProvider}`);
    console.log(`${r}  \x1b[2mHost${' '.repeat(7)}\x1b[0m${hostLabel}`);
    console.log(`${r}  \x1b[2mAuth${' '.repeat(7)}\x1b[0m${authLabel}`);
  } else {
    // Standalone mode — boxed summary
    console.log('');
    console.log('  \x1b[2m┌─────────────────────────────────────────┐\x1b[0m');
    console.log(`  \x1b[2m│\x1b[0m  Gateway    ${gwUrl.padEnd(28)}\x1b[2m│\x1b[0m`);
    console.log(`  \x1b[2m│\x1b[0m  Agent      ${agentName.padEnd(28)}\x1b[2m│\x1b[0m`);
    console.log(`  \x1b[2m│\x1b[0m  HTTP       :${port.padEnd(27)}\x1b[2m│\x1b[0m`);
    if (hasCerts) {
      console.log(`  \x1b[2m│\x1b[0m  HTTPS      :${sslPort.padEnd(27)}\x1b[2m│\x1b[0m`);
    }
    console.log(`  \x1b[2m│\x1b[0m  TTS        ${ttsProvider.padEnd(28)}\x1b[2m│\x1b[0m`);
    console.log(`  \x1b[2m│\x1b[0m  Host       ${hostLabel.padEnd(28)}\x1b[2m│\x1b[0m`);
    console.log(`  \x1b[2m│\x1b[0m  Auth       ${authLabel.padEnd(28)}\x1b[2m│\x1b[0m`);
    console.log('  \x1b[2m└─────────────────────────────────────────┘\x1b[0m');
  }
}

// ── --check mode ─────────────────────────────────────────────────────

async function runCheck(config: EnvConfig, prereqs: PrereqResult): Promise<void> {
  console.log('');
  console.log('  \x1b[1mValidating configuration...\x1b[0m');
  console.log('');

  let errors = 0;

  // Gateway token
  if (config.GATEWAY_TOKEN) {
    success('GATEWAY_TOKEN is set');
  } else {
    fail('GATEWAY_TOKEN is missing (required)');
    errors++;
  }

  // Gateway URL
  const gwUrl = normalizeGatewayUrl(config.GATEWAY_URL || DEFAULTS.GATEWAY_URL);
  if (isValidUrl(gwUrl)) {
    success(`GATEWAY_URL is valid: ${gwUrl}`);

    // Test connectivity and token validity
    process.stdout.write('  Testing gateway connection... ');
    const gwTest = await testGatewayConnection(gwUrl, config.GATEWAY_TOKEN);
    if (gwTest.ok) {
      console.log(`\x1b[32m✓\x1b[0m ${gwTest.message}`);
    } else {
      console.log(`\x1b[31m✗\x1b[0m ${gwTest.message}`);
      errors++;
    }
  } else {
    fail(`GATEWAY_URL is invalid: ${gwUrl}`);
    errors++;
  }

  // Port
  const rawPort = (config.PORT || DEFAULTS.PORT).trim();
  const port = Number(rawPort);
  if (rawPort && isValidPort(port)) {
    success(`PORT is valid: ${port}`);
  } else {
    fail(`PORT is invalid: ${config.PORT}`);
    errors++;
  }

  // TTS
  if (config.OPENAI_API_KEY) {
    success('OPENAI_API_KEY is set (OpenAI TTS + Whisper enabled)');
  } else {
    info('OPENAI_API_KEY not set (Edge TTS will be used as fallback)');
  }

  if (config.REPLICATE_API_TOKEN) {
    success('REPLICATE_API_TOKEN is set (Qwen TTS enabled)');
  } else {
    info('REPLICATE_API_TOKEN not set');
  }

  // Host binding
  const host = config.HOST || DEFAULTS.HOST;
  if (host === '0.0.0.0') {
    warn('HOST is 0.0.0.0 — server is accessible from the network');
  } else {
    success(`HOST: ${host}`);
  }

  // Auth
  if (config.NERVE_AUTH === 'true') {
    success('Authentication is enabled');
    if (config.NERVE_PASSWORD_HASH) {
      success('Password hash is set');
    } else if (config.GATEWAY_TOKEN) {
      info('No password hash — gateway token will be used as fallback');
    } else {
      fail('Auth is enabled but no password hash or gateway token is configured');
      errors++;
    }
    if (config.NERVE_SESSION_SECRET) {
      success('Session secret is set');
    } else {
      warn('NERVE_SESSION_SECRET not set — will be auto-generated (sessions won\'t survive restarts)');
    }
  } else if (requiresAuthentication(config, undefined, prereqs.tailscale, httpsListenerWillStart(config))) {
    warn('Authentication is DISABLED while server is network-exposed');
    dim('Run `npm run setup` to enable authentication');
  } else {
    info('Authentication disabled (localhost-only — OK)');
  }

  // HTTPS certs
  const certsPresent = hasHttpsCerts();
  // A missing SSL_PORT keeps the legacy certificate-only behavior on any bind
  // address; an empty one disables HTTPS.
  const httpsEnabled = httpsListenerWillStart(config);
  if (httpsEnabled) {
    success('HTTPS certificates found at certs/');
  } else if (certsPresent) {
    info('HTTPS certificates found, but SSL_PORT is empty (HTTPS disabled)');
  } else {
    info('No HTTPS certificates (HTTP only)');
  }

  console.log('');
  if (errors > 0) {
    fail(`${errors} issue(s) found. Run \x1b[36mnpm run setup\x1b[0m to fix.`);
    process.exit(1);
  } else {
    success('Configuration looks good!');
  }
  console.log('');
}

// ── --defaults mode ──────────────────────────────────────────────────

async function runDefaults(existing: EnvConfig, prereqs: PrereqResult): Promise<void> {
  console.log('');
  info('Non-interactive mode — using defaults where possible');
  console.log('');

  const config: EnvConfig = { ...existing };
  const followUpSteps: string[] = [];

  // Older .env files omitted the default SSL_PORT. Adopt it when certs exist
  // so the next write records HTTPS explicitly and the listener keeps
  // starting, matching what the server does for a missing SSL_PORT.
  const certsPresent = hasHttpsCerts();
  if (config.SSL_PORT === undefined && certsPresent) {
    config.SSL_PORT = DEFAULTS.SSL_PORT;
  }

  function appendFollowUp(steps: string[]): void {
    for (const step of steps) {
      if (step && !followUpSteps.includes(step)) followUpSteps.push(step);
    }
  }

  const detected = detectGatewayConfig();
  config.GATEWAY_URL = normalizeGatewayUrl(chooseSetupGatewayUrl({
    installerUrl: getInstallerGatewayUrl(),
    existingUrl: config.GATEWAY_URL,
    detectedUrl: detected.url,
  }) || DEFAULTS.GATEWAY_URL);

  // A gateway on another machine is configured there, not through this machine's ~/.openclaw
  const gatewayLocation = locateGateway(config.GATEWAY_URL, {
    machine: readLocalMachine([prereqs.tailscale.dnsName]),
    override: readGatewayLocationOverride(),
    hasLocalOpenClaw: hasLocalOpenClaw(),
  });

  // The installer's --gateway-token wins over the .env token; otherwise try to auto-detect one
  const installerToken = getInstallerGatewayToken();
  if (installerToken || !config.GATEWAY_TOKEN) {
    const envToken = getEnvGatewayToken();
    const tokenChoice = chooseSetupGatewayToken({
      installerToken,
      detectedToken: detected.token,
      envToken,
    });

    if (tokenChoice.token) {
      config.GATEWAY_TOKEN = tokenChoice.token;
      const notice = detectedTokenNotice(tokenChoice.source, gatewayLocation);
      if (notice.level === 'warn') warn(notice.message);
      else success(notice.message);
    } else {
      fail('GATEWAY_TOKEN is required but could not be auto-detected');
      if (detected.tokenIsSecretRef) {
        console.log('  gateway.auth.token is stored as a secret reference that setup could not resolve.');
      }
      console.log('  Set OPENCLAW_GATEWAY_TOKEN in your environment, or run setup interactively.');
      console.log('');
      process.exit(1);
    }
  }

  if (!config.AGENT_NAME) config.AGENT_NAME = detectAgentDisplayNameDefault(undefined, DEFAULTS.AGENT_NAME);
  if (!config.PORT) {
    config.PORT = DEFAULTS.PORT;
  } else {
    const normalizedPort = Number(config.PORT.trim());
    if (!isValidPort(normalizedPort)) {
      fail(`PORT in .env is invalid: ${config.PORT}`);
      process.exit(1);
    }
    config.PORT = String(normalizedPort);
  }
  if (!config.HOST) config.HOST = DEFAULTS.HOST;

  let accessPlan: AccessPlan | undefined;
  if (requestedAccessMode) {
    // Resolve the HTTPS port before the plan: hosted modes include the secure
    // origin in ALLOWED_ORIGINS/CSP only when sslPort is set, and Serve matching
    // needs the port to find an endpoint that proxies to the HTTPS listener.
    // An explicit empty SSL_PORT stays off; a missing one was adopted above.
    if (requestedAccessMode === 'local') {
      config.SSL_PORT = '';
    }

    const isWildcardBind = isWildcardHost(config.HOST);
    const defaultRemoteHost = !isLoopback(config.HOST || '') && !isWildcardBind
      ? config.HOST
      : detectPrimaryIpv4() || (!isWildcardBind ? config.HOST : undefined) || DEFAULTS.HOST;

    accessPlan = buildDefaultsAccessPlan({
      profile: requestedAccessMode as InstallerAccessProfile,
      port: config.PORT,
      sslPort: config.SSL_PORT,
      httpsEnabled: httpsListenerWillStart(config),
      bindHost: requestedAccessMode === 'custom' ? config.HOST : undefined,
      remoteHost: defaultRemoteHost,
      tailscale: prereqs.tailscale,
    });

    if ((requestedAccessMode === 'tailscale-ip' || requestedAccessMode === 'tailscale-serve') && accessPlan.followUpSteps.length > 0) {
      warn('Tailscale access is not ready. Nerve will stay on 127.0.0.1. Follow the steps below and run setup again.');
      appendFollowUp(accessPlan.followUpSteps);
    }

    delete config.ALLOWED_ORIGINS;
    delete config.CSP_CONNECT_EXTRA;
    // Local mode keeps Nerve's HTTPS listener off. Tailscale Serve terminates
    // TLS itself, so an endpoint that proxies to the HTTP port needs no local
    // listener; keep SSL_PORT only when the accepted endpoint proxies to it.
    // Write the empty value so the server does not reopen the listener for
    // leftover certs/.
    if (accessPlan.profile === 'local') {
      config.SSL_PORT = '';
    } else if (accessPlan.profile === 'tailscale-serve') {
      const targetPort = serveTargetPort(prereqs.tailscale, [
        config.PORT || DEFAULTS.PORT,
        config.SSL_PORT ?? '',
      ]);
      if (!config.SSL_PORT || targetPort !== config.SSL_PORT) {
        config.SSL_PORT = '';
      }
    }
    // WS_ALLOWED_HOSTS preserved across setup runs. See merge logic in
    // applyAccessPlanToConfig (plan + existing + remote-gateway host).
    Object.assign(config, applyAccessPlanToConfig(config, accessPlan));

    success(`Using access mode: ${accessPlan.profile}`);
    if (accessPlan.browserOrigins[0]) {
      dim(`Primary origin: ${accessPlan.browserOrigins[0]}`);
    }
  }

  // A running install can legitimately own the configured port during a restart.
  if (!existsSync(ENV_PATH) && !(await isPortAvailable(Number(config.PORT), config.HOST))) {
    fail(`Port ${config.PORT} is already in use or unavailable on ${config.HOST}. Free it or configure a different port.`);
    process.exit(1);
  }

  // Auth: auto-enable when network-exposed with gateway token, generate session secret
  if (!config.NERVE_SESSION_SECRET) {
    config.NERVE_SESSION_SECRET = randomBytes(32).toString('hex');
  }
  if (requiresAuthentication(config, accessPlan, prereqs.tailscale, httpsListenerWillStart(config)) && config.NERVE_AUTH !== 'true') {
    if (config.NERVE_PASSWORD_HASH) {
      config.NERVE_AUTH = 'true';
      success('Authentication auto-enabled (use the existing password)');
    } else if (config.GATEWAY_TOKEN) {
      config.NERVE_AUTH = 'true';
      success('Authentication auto-enabled (gateway token can be used as password)');
    } else {
      warn('Network-exposed without authentication — consider running interactive setup');
    }
  }

  process.stdout.write('  Testing gateway connection... ');
  const gwTest = await testGatewayConnection(config.GATEWAY_URL!, config.GATEWAY_TOKEN);
  if (gwTest.ok) {
    console.log(`\x1b[32m✓\x1b[0m ${gwTest.message}`);
  } else {
    console.log(`\x1b[31m✗\x1b[0m ${gwTest.message}`);
    fail('Refusing to write .env because gateway auth could not be verified.');
    console.log('');
    process.exit(1);
  }

  if (existsSync(ENV_PATH)) {
    const backupPath = backupExistingEnv(ENV_PATH);
    info(`Previous config backed up to ${backupPath.replace(PROJECT_ROOT + '/', '')}`);
  }
  writeEnvFile(ENV_PATH, config);

  success('Configuration written to .env');

  installSkills(gatewayLocation.locality === 'remote');

  printSummary(config);
  if (shouldPrintDeploymentGuides({ invokedFromInstaller: process.env.NERVE_INSTALLER === '1', defaultsMode: true })) {
    printDeploymentGuides();
  }

  await runGatewayConfigStep({
    location: gatewayLocation,
    allowedOrigins: config.ALLOWED_ORIGINS?.split(',').map(origin => origin.trim()).filter(Boolean),
    gatewayToken: config.GATEWAY_TOKEN,
    port: config.PORT,
  });

  if (followUpSteps.length > 0) {
    console.log('');
    warn('Additional follow-up is required:');
    for (const step of followUpSteps) {
      dim(`  • ${step}`);
    }
  }

  console.log('');
}

// ── Run ──────────────────────────────────────────────────────────────

main().catch((err) => {
  // ExitPromptError is thrown when user presses Ctrl+C during a prompt
  if (err?.name === 'ExitPromptError') {
    cleanupTmp(ENV_PATH);
    console.log('\n\n  Setup cancelled.\n');
    process.exit(130);
  }
  console.error('\n  Setup failed:', err.message || err);
  cleanupTmp(ENV_PATH);
  process.exit(1);
});
