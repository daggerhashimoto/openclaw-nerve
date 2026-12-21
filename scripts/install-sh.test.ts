/* @vitest-environment node */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseDotenv } from 'dotenv';
import { afterAll, describe, it } from 'vitest';

/**
 * End-to-end tests for install.sh (issue #366).
 *
 * Each test pipes the installer into bash, the way `curl ... | bash` does,
 * inside a throwaway HOME. PATH holds only stubs plus a short allowlist of real
 * shell tools, so no test touches the host's systemd, sudo, package manager,
 * git remote or network. The stubs log every call they receive to calls.log.
 *
 * The installer keeps its two systemd host paths in constants; the tests point
 * them into the throwaway directory, so the result never depends on whether the
 * host runs systemd or already has a nerve.service unit.
 */

const INSTALLER = fileURLToPath(new URL('../install.sh', import.meta.url));
const HOST_UNIT_FILE = '/etc/systemd/system/nerve.service';
const HOST_SYSTEMD_RUN_DIR = '/run/systemd/system';
const UNIT_FILE_LINE = `SYSTEMD_UNIT_FILE="${HOST_UNIT_FILE}"`;
const RUN_DIR_LINE = `SYSTEMD_RUN_DIR="${HOST_SYSTEMD_RUN_DIR}"`;
const NERVE_HEALTH_URL = 'http://127.0.0.1:3080/health';
const USERNAME = os.userInfo().username;
const UID = os.userInfo().uid;
const SUITE_STARTED_AT = Date.now();
const RUN_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = RUN_TIMEOUT_MS + 15_000;
const SUCCESS_BANNER = 'Open Nerve in your browser';
const OLD_PLIST = '<plist version="1.0"><dict><key>Label</key><string>com.nerve.server</string></dict></plist>\n';

const REAL_TOOLS = [
  'awk', 'bash', 'cat', 'chmod', 'cp', 'cut', 'dirname', 'env', 'false', 'grep', 'head',
  'hostname', 'id', 'install', 'mkdir', 'mktemp', 'mv', 'rm', 'sed', 'seq', 'sh', 'tail',
  'tr', 'true', 'tty', 'which',
];
const TOOL_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

interface Scenario {
  platform?: 'Linux' | 'Darwin';
  /** running: systemctl exists and systemd is PID 1. not-running: only the binary exists. */
  systemd?: 'running' | 'not-running' | 'absent';
  existingUnit?: boolean;
  /** A launchd agent plist from an earlier install. */
  existingPlist?: boolean;
  sudo?: 'nopasswd' | 'denied';
  /** The Linux package manager on PATH: apt-get (Debian family), or dnf or yum alone (Fedora family). */
  packageManager?: 'apt-get' | 'dnf' | 'yum';
  apt?: 'ok' | 'fail';
  ffmpeg?: boolean;
  speechModel?: 'cached' | 'download-fails';
  npmCi?: 'ok' | 'fail';
  build?: 'ok' | 'fail';
  /** `npm run skills:install`, which puts the bundled agent skills in OpenClaw's shared directory. */
  skills?: 'ok' | 'fail' | 'absent';
  serviceStart?: 'ok' | 'fail';
  launchd?: 'ok' | 'fail' | 'legacy';
  /** false: omit the openclaw stub from PATH so local OpenClaw is absent. */
  openclaw?: boolean;
  /** Pass --dir ./<basename> relative to root instead of an absolute path. */
  relativeDir?: boolean;
  /** Omit USER from the installer environment (tests set -u fallback to id -un). */
  omitUser?: boolean;
  nerveHealth?: 'up' | 'down' | 'redirect' | 'unrelated' | 'old-version' | 'old-process' | 'inactive';
  portBusy?: boolean;
  setupHost?: string;
  /** Seconds Nerve's /health takes to answer (it waits on its own gateway probe). */
  healthDelaySeconds?: number;
  /** Contents of an .env that already exists in the install directory. */
  env?: string;
  /** Installer flags added after --branch and --dir. */
  args?: string[];
  /** Put spaces in HOME, the install directory and the unit file path. */
  spacedPaths?: boolean;
  /** Characters added to the throwaway root, so HOME, the install directory and the unit file path hold them. */
  pathChars?: string;
  /** A directory under the throwaway root holding the node the installer finds first on PATH. */
  nodeDir?: string;
  /** false: OpenClaw has no gateway token, so the installer cannot write .env. */
  gatewayToken?: boolean;
  /**
   * Primary group `id -gn` reports for the user, so systemd Group= does not depend on the
   * host (on macOS it is usually `staff`). Defaults to the user name.
   */
  primaryGroup?: string;
  /**
   * Runs the interactive setup wizard, which the stub `npm run setup` ends with this exit code:
   * 0 writes an .env, 130 is Ctrl+C at a prompt, anything else is a failure with a reason on stderr.
   */
  setupExit?: number;
}

interface InstallRun {
  code: number | null;
  output: string;
  calls: string[];
  home: string;
  installDir: string;
  unitFile: string;
  installedUnit: string | null;
  /** The node the installer finds on PATH. */
  nodeBin: string;
}

const STUBS: Record<string, string> = {
  uname: 'echo "$STUB_PLATFORM"',
  openclaw: 'echo "OpenClaw 2026.6.11 (test)"',
  ss: 'if [ "$STUB_BUSY" = true ]; then echo LISTEN; fi',
  make: 'exit 0',
  'g++': 'exit 0',
  // The Command Line Tools are installed: the installer trusts make, g++ and git.
  'xcode-select': 'exit 0',
  // The installer polls once a second; real waits would only slow the suite down.
  sleep: 'exec "$STUB_REAL_SLEEP" 0.05',
  git: `echo "git $*" >> "$STUB_CALLS"
case "$1" in
  --version) echo "git version 2.43.0" ;;
  clone) for last in "$@"; do :; done; mkdir -p "$last"
    # The release's package.json: current releases have the skills:install script, older ones do not.
    if [ "$STUB_SKILLS" = absent ]; then echo '{"name":"openclaw-nerve","version":"1.7.0","scripts":{}}' > "$last/package.json"
    else echo '{"name":"openclaw-nerve","version":"1.7.0","scripts":{"skills:install":"tsx scripts/install-skills.ts"}}' > "$last/package.json"; fi ;;
esac`,
  npm: `echo "npm $*" >> "$STUB_CALLS"
# Logs every npm call that can see the installer's gateway token.
if [ -n "$NERVE_INSTALLER_GATEWAY_TOKEN" ]; then echo "token-env npm $*" >> "$STUB_CALLS"; fi
case "$1" in
  -v) echo "10.9.0" ;;
  ci) if [ "$STUB_NPM_CI" = fail ]; then echo "npm ERR! code E404"; exit 1; fi ;;
  run)
    if [ "$2" = setup ]; then echo "setup NERVE_INSTALLER_GATEWAY_URL=$NERVE_INSTALLER_GATEWAY_URL NERVE_INSTALLER_GATEWAY_TOKEN=$NERVE_INSTALLER_GATEWAY_TOKEN" >> "$STUB_CALLS"; fi
    if [ "$2" = build ] && [ "$STUB_BUILD" = fail ]; then echo "error TS2304: Cannot find name 'x'."; exit 2; fi
    if [ "$3" = skills:install ] && [ "$STUB_SKILLS" = fail ]; then echo "tsx: command not found"; exit 1; fi
    if [ "$2" = setup ] && [ -n "$STUB_SETUP_EXIT" ]; then
      case "$STUB_SETUP_EXIT" in
        0) printf 'GATEWAY_TOKEN=wizard-token\nPORT=3080\nHOST=%s\n' "$STUB_SETUP_HOST" > .env ;;
        130) echo "  Setup cancelled." ;;
        *) echo "  Setup failed: gateway token rejected" >&2 ;;
      esac
      exit "$STUB_SETUP_EXIT"
    fi ;;
esac`,
  curl: `out=""; url=""; max_time=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    --max-time) max_time="$2"; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
echo "curl $url" >> "$STUB_CALLS"
case "$url" in
  *:18789/*) exit 0 ;;
  *huggingface.co*)
    if [ "$STUB_SPEECH_MODEL" = download-fails ]; then printf partial > "$out"; exit 18; fi ;;
  */health)
    [ "$STUB_NERVE_HEALTH" != down ] || exit 7
    # A --max-time shorter than the time /health takes to answer is a curl timeout.
    if [ -n "$max_time" ] && [ "$max_time" -lt "$STUB_HEALTH_DELAY" ]; then exit 28; fi
    case "$STUB_NERVE_HEALTH" in
      redirect) printf '{"status":"ok","uptime":0}\\n302' ;;
      old-process) printf '{"status":"ok","uptime":4000}\\n200' ;;
      *) printf '{"status":"ok","uptime":0}\\n200' ;;
    esac
    exit 0 ;;
  */api/version)
    case "$STUB_NERVE_HEALTH" in
      unrelated) printf '{"name":"other","version":"1.7.0"}\\n200' ;;
      old-version) printf '{"name":"openclaw-nerve","version":"1.6.0"}\\n200' ;;
      *) printf '{"name":"openclaw-nerve","version":"1.7.0"}\\n200' ;;
    esac
    exit 0 ;;
esac
exit 7`,
  sudo: `echo "sudo $*" >> "$STUB_CALLS"
if [ "$STUB_SUDO" != nopasswd ]; then echo "sudo: a password is required" >&2; exit 1; fi
while [ $# -gt 0 ]; do
  case "$1" in
    -v) exit 0 ;;
    -n) shift ;;
    *) break ;;
  esac
done
exec env "$@"`,
  systemctl: `echo "systemctl $*" >> "$STUB_CALLS"
if [ "$1" = is-active ] && [ "$STUB_NERVE_HEALTH" = inactive ]; then exit 3; fi
if [ "$1" = restart ] && [ "$STUB_SERVICE_START" = fail ]; then echo "Job for nerve.service failed." >&2; exit 1; fi`,
  launchctl: `echo "launchctl $*" >> "$STUB_CALLS"
case "$1" in
  print) if [ "$STUB_LAUNCHD" = legacy ] || [ -f "$STUB_CALLS.booted-out" ]; then exit 113; fi; echo "state = running" ;;
  list) if [ "$STUB_LAUNCHD" = legacy ]; then printf '{\\n\\t"PID" = 4242;\\n}\\n'; else exit 1; fi ;;
  bootout) : > "$STUB_CALLS.booted-out" ;;
  bootstrap) rm -f "$STUB_CALLS.booted-out"; if [ "$STUB_LAUNCHD" = fail ] || [ "$STUB_LAUNCHD" = legacy ]; then echo "Load failed: 5: Input/output error" >&2; exit 5; fi ;;
  load) rm -f "$STUB_CALLS.booted-out"; if [ "$STUB_LAUNCHD" = fail ]; then echo "Load failed: 5: Input/output error" >&2; exit 5; fi ;;
esac`,
  'apt-get': `echo "apt-get $*" >> "$STUB_CALLS"
if [ "$STUB_APT" = fail ]; then echo "E: Unable to locate package" >&2; exit 100; fi`,
  dnf: 'echo "dnf $*" >> "$STUB_CALLS"',
  yum: 'echo "yum $*" >> "$STUB_CALLS"',
  ffmpeg: 'exit 0',
  // The primary group comes from the scenario; every other id call reaches the real tool.
  id: `if [ "$1" = -gn ] && [ -n "$STUB_PRIMARY_GROUP" ]; then printf '%s\\n' "$STUB_PRIMARY_GROUP"; exit 0; fi
exec "$STUB_REAL_ID" "$@"`,
};

/** Stubs a scenario can leave off PATH; each lives in its own directory. */
const OPTIONAL_STUBS = ['systemctl', 'launchctl', 'apt-get', 'dnf', 'yum', 'ffmpeg', 'openclaw'] as const;
type OptionalStub = (typeof OPTIONAL_STUBS)[number];

interface Toolbox {
  common: string;
  optional: Record<OptionalStub, string>;
  sysbin: string;
}

const tempRoots: string[] = [];
let sharedToolbox: Toolbox | undefined;

/**
 * Stub and tool directories shared by every test. The stubs take their
 * behaviour from STUB_* variables, so one copy serves all scenarios. Writing
 * them once also matters on macOS, which checks every new executable on its
 * first run and would otherwise add seconds to each test.
 */
function toolbox(): Toolbox {
  if (sharedToolbox) return sharedToolbox;
  const root = mkdtempSync(path.join(os.tmpdir(), 'nerve-install-sh-tools-'));
  tempRoots.push(root);
  const common = path.join(root, 'common');
  const sysbin = path.join(root, 'sysbin');
  const optional = Object.fromEntries(
    OPTIONAL_STUBS.map((name) => [name, path.join(root, `only-${name}`)]),
  ) as Record<OptionalStub, string>;
  for (const dir of [common, sysbin, ...Object.values(optional)]) mkdirSync(dir);

  for (const [name, body] of Object.entries(STUBS)) {
    const dir = (OPTIONAL_STUBS as readonly string[]).includes(name) ? optional[name as OptionalStub] : common;
    writeStub(dir, name, body);
  }
  symlinkSync(process.execPath, path.join(common, 'node'));
  for (const tool of REAL_TOOLS) symlinkSync(findTool(tool), path.join(sysbin, tool));

  sharedToolbox = { common, optional, sysbin };
  return sharedToolbox;
}

function findTool(name: string): string {
  for (const dir of TOOL_DIRS) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Required tool not found on this machine: ${name}`);
}

function writeStub(dir: string, name: string, body: string): void {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * install.sh with its systemd host paths pointed into the test's own directory.
 * With `interactive`, it also takes the interactive branch of the setup stage:
 * the test session has no terminal, so the wizard (a stub) reads /dev/null.
 */
function installerScript(unitFile: string, systemdRunDir: string, interactive = false): string {
  const source = readFileSync(INSTALLER, 'utf8');
  for (const line of [UNIT_FILE_LINE, RUN_DIR_LINE]) {
    if (source.split(line).length !== 2) {
      throw new Error(`install.sh must define exactly one line: ${line}`);
    }
  }
  // Single quotes keep bash from expanding a $ in the test's own paths.
  const shellWord = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const script = source
    .replace(UNIT_FILE_LINE, () => `SYSTEMD_UNIT_FILE=${shellWord(unitFile)}`)
    .replace(RUN_DIR_LINE, () => `SYSTEMD_RUN_DIR=${shellWord(systemdRunDir)}`);
  // Any other literal use of these paths would reach the real host.
  for (const hostPath of [HOST_UNIT_FILE, HOST_SYSTEMD_RUN_DIR]) {
    if (script.includes(hostPath)) {
      throw new Error(`install.sh uses ${hostPath} outside its constant`);
    }
  }
  if (!interactive) return script;
  const wizardOnTty = 'NERVE_INSTALLER=1 NERVE_INSTALLER_GATEWAY_TOKEN="$GATEWAY_TOKEN" npm run setup < /dev/tty';
  if (source.split('\nINTERACTIVE=false\n').length !== 2 || !script.includes(wizardOnTty)) {
    throw new Error('install.sh no longer sets INTERACTIVE=false or runs the wizard on /dev/tty');
  }
  return script
    .replace('\nINTERACTIVE=false\n', '\nINTERACTIVE=true\n')
    .replaceAll(wizardOnTty, 'NERVE_INSTALLER=1 NERVE_INSTALLER_GATEWAY_TOKEN="$GATEWAY_TOKEN" npm run setup < /dev/null');
}

async function install(scenario: Scenario = {}): Promise<InstallRun> {
  const s = {
    platform: 'Linux',
    systemd: 'running',
    existingUnit: false,
    existingPlist: false,
    sudo: 'nopasswd',
    packageManager: 'apt-get',
    apt: 'ok',
    ffmpeg: true,
    speechModel: 'cached',
    npmCi: 'ok',
    build: 'ok',
    skills: 'ok',
    serviceStart: 'ok',
    launchd: 'ok',
    openclaw: true,
    relativeDir: false,
    omitUser: false,
    nerveHealth: 'up',
    portBusy: false,
    setupHost: '',
    healthDelaySeconds: 0,
    env: undefined,
    args: [],
    spacedPaths: false,
    pathChars: '',
    nodeDir: undefined,
    gatewayToken: true,
    primaryGroup: USERNAME,
    setupExit: undefined,
    ...scenario,
  } satisfies Scenario;

  const tools = toolbox();
  const prefix = (s.spacedPaths ? 'nerve install sh ' : 'nerve-install-sh-') + (s.pathChars ? `${s.pathChars}-` : '');
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  const home = path.join(root, 'home');
  const installDir = path.join(root, s.spacedPaths ? 'My Nerve' : 'nerve');
  const callsFile = path.join(root, 'calls.log');
  const unitFile = path.join(root, 'etc-systemd-system', 'nerve.service');
  const systemdRunDir = path.join(root, 'run-systemd-system');

  mkdirSync(path.join(home, '.openclaw'), { recursive: true });
  mkdirSync(path.join(home, '.nerve', 'models'), { recursive: true });
  mkdirSync(path.dirname(unitFile));
  writeFileSync(callsFile, '');
  writeFileSync(
    path.join(home, '.openclaw', 'openclaw.json'),
    JSON.stringify({ gateway: { port: 18789, auth: s.gatewayToken ? { token: 'test-token' } : {} } }),
  );
  if (s.speechModel === 'cached') {
    writeFileSync(path.join(home, '.nerve', 'models', 'ggml-base.bin'), 'model');
  }
  if (s.systemd === 'running') mkdirSync(systemdRunDir);
  if (s.existingUnit) writeFileSync(unitFile, '[Service]\nExecStart=/old/node\n');
  if (s.existingPlist) {
    mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(path.join(home, 'Library', 'LaunchAgents', 'com.nerve.server.plist'), OLD_PLIST);
  }
  if (s.env !== undefined) {
    mkdirSync(installDir);
    writeFileSync(path.join(installDir, '.env'), s.env);
  }

  const present = new Set<OptionalStub>();
  if (s.platform === 'Darwin') {
    present.add('launchctl');
  } else {
    present.add(s.packageManager);
    if (s.systemd !== 'absent') present.add('systemctl');
  }
  if (s.ffmpeg) present.add('ffmpeg');
  if (s.openclaw) present.add('openclaw');
  const pathDirs = [tools.common, ...OPTIONAL_STUBS.filter((name) => present.has(name)).map((name) => tools.optional[name]), tools.sysbin];
  let nodeBin = path.join(tools.common, 'node');
  if (s.nodeDir !== undefined) {
    const nodeDir = path.join(root, s.nodeDir);
    mkdirSync(nodeDir);
    nodeBin = path.join(nodeDir, 'node');
    symlinkSync(process.execPath, nodeBin);
    pathDirs.unshift(nodeDir);
  }

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    ...(s.omitUser ? {} : { USER: USERNAME, LOGNAME: USERNAME }),
    PATH: pathDirs.join(':'),
    STUB_CALLS: callsFile,
    STUB_REAL_SLEEP: findTool('sleep'),
    STUB_REAL_ID: findTool('id'),
    STUB_PLATFORM: s.platform,
    STUB_SUDO: s.sudo,
    STUB_APT: s.apt,
    STUB_SPEECH_MODEL: s.speechModel,
    STUB_NPM_CI: s.npmCi,
    STUB_BUILD: s.build,
    STUB_SKILLS: s.skills,
    STUB_SERVICE_START: s.serviceStart,
    STUB_LAUNCHD: s.launchd,
    STUB_NERVE_HEALTH: s.nerveHealth,
    STUB_BUSY: String(s.portBusy),
    STUB_SETUP_HOST: s.setupHost,
    STUB_HEALTH_DELAY: String(s.healthDelaySeconds),
    STUB_PRIMARY_GROUP: s.primaryGroup,
    STUB_SETUP_EXIT: s.setupExit === undefined ? '' : String(s.setupExit),
  };

  const dirArg = s.relativeDir ? `./${path.basename(installDir)}` : installDir;
  const script = installerScript(unitFile, systemdRunDir, s.setupExit !== undefined);
  const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    // detached: true starts a new session, so the installer has no controlling
    // terminal and runs non-interactively even when the tests run in one. It
    // also makes the installer a process group leader, so a timeout can stop
    // its background jobs too.
    const child = spawn(
      path.join(tools.sysbin, 'bash'),
      ['-c', 'exec bash -s -- "$@" 2>&1', 'install.sh', '--branch', 'master', '--dir', dirArg, ...s.args],
      { cwd: root, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }, RUN_TIMEOUT_MS);
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      text += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ code: exitCode, output: stripAnsi(text) });
    });
    child.stdin.end(script);
  });

  return {
    code,
    output,
    calls: readFileSync(callsFile, 'utf8').split('\n').filter(Boolean),
    home,
    installDir,
    unitFile,
    installedUnit: existsSync(unitFile) ? readFileSync(unitFile, 'utf8') : null,
    nodeBin,
  };
}

const systemctlCalls = (run: InstallRun) => run.calls.filter((call) => call.startsWith('systemctl '));
const healthChecks = (run: InstallRun, url = NERVE_HEALTH_URL) => run.calls.filter((call) => call === `curl ${url}`);

/** The commands printed under "Start it with:". */
function printedSteps(run: InstallRun): string[] {
  const lines = run.output.split('\n');
  const start = lines.findIndex((line) => line.trim() === 'Start it with:');
  if (start === -1) throw new Error('No "Start it with:" section in the installer output');
  const steps: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) break;
    steps.push(line.trim());
  }
  return steps;
}

/** The single printed line that starts with `prefix`, without the rail and surrounding space. */
function printedLine(run: InstallRun, prefix: string): string {
  const matches = run.output
    .split('\n')
    .map((line) => line.trim().replace(/^│\s+/, ''))
    .filter((line) => line.startsWith(prefix));
  if (matches.length !== 1) throw new Error(`Expected one printed line starting with ${prefix}, found ${matches.length}`);
  return matches[0];
}

/**
 * Runs a command the installer printed for the user to copy, as bash would
 * after a paste. `prelude` defines shell functions that stand in for commands
 * such as sudo or npm. Throws when bash rejects or fails the command.
 */
function runPrinted(command: string, prelude: string): string {
  const result = spawnSync(path.join(toolbox().sysbin, 'bash'), ['-c', `${prelude}\n${command}`], {
    encoding: 'utf8',
    env: { PATH: toolbox().sysbin },
  });
  if (result.status !== 0) {
    throw new Error(`Printed command failed (${result.status}): ${command}\n${result.stderr}`);
  }
  return result.stdout;
}

/**
 * Runs one of install.sh's .env helpers (env_file_value KEY, or nerve_port)
 * against an .env with `content`, using the helper definitions from the script.
 */
function runInstallerHelper(content: string | null, ...command: string[]): string {
  const source = readFileSync(INSTALLER, 'utf8');
  // env_file_value ends with its node heredoc, so its closing brace follows EOF.
  const envFileValue = /^env_file_value\(\) \{\n[\s\S]*?\nEOF\n\}\n/m.exec(source)?.[0];
  const nervePort = /^nerve_port\(\) \{\n[\s\S]*?\n\}\n/m.exec(source)?.[0];
  if (!envFileValue || !nervePort) throw new Error('install.sh lacks env_file_value() or nerve_port()');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nerve-install-sh-env-'));
  tempRoots.push(dir);
  if (content !== null) writeFileSync(path.join(dir, '.env'), content);
  const tools = toolbox();
  const result = spawnSync(
    path.join(tools.sysbin, 'bash'),
    ['-c', `set -euo pipefail\n${envFileValue}\n${nervePort}\n"$@"`, 'install-helpers', ...command],
    { encoding: 'utf8', env: { PATH: `${tools.common}:${tools.sysbin}`, INSTALL_DIR: dir } },
  );
  if (result.status !== 0) throw new Error(`${command.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

const installerEnvValue = (content: string | null, key: string) => runInstallerHelper(content, 'env_file_value', key);

/**
 * Runs `command`, a call to one of install.sh's escaping helpers that reads
 * "$value", once per value under `locale`, with the helper definitions from the
 * script. Returns what each call printed, or null where the helper failed.
 */
function runEscaper(command: string, values: string[], locale = 'C'): Array<string | null> {
  const source = readFileSync(INSTALLER, 'utf8');
  const names = [
    'systemd_escape_specifiers', 'systemd_quote', 'systemd_env', 'systemd_unit_problem', 'xml_escape',
  ];
  const definitions = names.map((name) => {
    const definition = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(source)?.[0];
    if (!definition) throw new Error(`install.sh lacks ${name}()`);
    return definition;
  });
  // Each result ends in NUL, which no bash string can hold: + and the output, or ! for a refusal.
  const loop = `for value in "$@"; do if out=$(${command}); then printf '+%s\\0' "$out"; else printf '!\\0'; fi; done`;
  const result = spawnSync(
    path.join(toolbox().sysbin, 'bash'),
    ['-c', `set -euo pipefail\n${definitions.join('\n')}\n${loop}`, 'install-escapers', ...values],
    { encoding: 'utf8', env: { PATH: toolbox().sysbin, LC_ALL: locale } },
  );
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
  const outputs = result.stdout.split('\0').slice(0, -1);
  if (outputs.length !== values.length) throw new Error(`${command} printed ${outputs.length} results for ${values.length} values`);
  return outputs.map((out) => (out.startsWith('+') ? out.slice(1) : null));
}

/** systemd's WHITESPACE (src/fundamental/string-util.h). */
const SYSTEMD_WHITESPACE = ' \t\n\r';
const isSystemdSpace = (char: string | undefined) => char !== undefined && SYSTEMD_WHITESPACE.includes(char);

function systemdStrip(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSystemdSpace(text[start])) start++;
  while (end > start && isSystemdSpace(text[end - 1])) end--;
  return text.slice(start, end);
}

/**
 * The assignments in a unit file, read the way config_parse() reads them
 * (src/shared/conf-parser.c): a line ends at LF or CR, a line whose first
 * non-blank character is # or ; is a comment, and keys and values are
 * stripped. A line ending in an unescaped backslash would be joined with the
 * next one, which the installer never means, so it fails here.
 */
function unitAssignments(unit: string): Array<{ key: string; value: string }> {
  const assignments: Array<{ key: string; value: string }> = [];
  for (const line of unit.split(/\r\n|\r|\n/)) {
    if (/^[ \t]*[#;]/.test(line)) continue;
    let escaped = false;
    for (const char of line) escaped = !escaped && char === '\\';
    if (escaped) throw new Error(`systemd would join this unit line with the next: ${line}`);
    const stripped = systemdStrip(line);
    if (!stripped || stripped.startsWith('[')) continue;
    const equals = stripped.indexOf('=');
    if (equals <= 0) throw new Error(`systemd cannot read this unit line: ${stripped}`);
    assignments.push({ key: systemdStrip(stripped.slice(0, equals)), value: systemdStrip(stripped.slice(equals + 1)) });
  }
  return assignments;
}

/** The C escapes of systemd.syntax(7), "Quoting", without the numeric ones, which the installer never writes. */
const SYSTEMD_ESCAPES = new Map(Object.entries({
  a: '\u0007', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"', "'": "'", s: ' ',
}));

/**
 * Splits a value into items as systemd.syntax(7), "Quoting", describes it
 * (extract_first_word() with EXTRACT_UNQUOTE and EXTRACT_CUNESCAPE). Follows
 * the man page where it is stricter than the code: a quote may only open an
 * item, and a closing quote must end it.
 */
function systemdItems(value: string): string[] {
  const items: string[] = [];
  let i = 0;
  for (;;) {
    while (isSystemdSpace(value[i])) i++;
    if (i >= value.length) return items;
    const start = i;
    let item = '';
    let quote = '';
    for (; i < value.length && (quote || !isSystemdSpace(value[i])); i++) {
      const char = value[i];
      if (char === '\\') {
        const unescaped = SYSTEMD_ESCAPES.get(value[i + 1] ?? '');
        if (unescaped === undefined) throw new Error(`systemd rejects the escape \\${value[i + 1] ?? ''} in: ${value}`);
        item += unescaped;
        i++;
      } else if (quote) {
        if (char !== quote) {
          item += char;
          continue;
        }
        quote = '';
        if (i + 1 < value.length && !isSystemdSpace(value[i + 1])) throw new Error(`A closing quote must end the item in: ${value}`);
      } else if (char === '"' || char === "'") {
        if (i !== start) throw new Error(`A quote may only open an item in: ${value}`);
        quote = char;
      } else {
        item += char;
      }
    }
    if (quote) throw new Error(`Unterminated quote in: ${value}`);
    items.push(item);
  }
}

/** Resolves specifiers (systemd.unit(5), "Specifiers"): %% is a literal %, and any other % would be replaced. */
function resolveSpecifiers(text: string): string {
  return text.replace(/%([\s\S]?)/g, (match, next: string) => {
    if (next === '%') return '%';
    throw new Error(`systemd would resolve ${match} as a specifier in: ${text}`);
  });
}

interface SystemdService {
  user: string;
  group: string;
  workingDirectory: string;
  environment: Record<string, string>;
  /** The file systemd executes, which is also argv[0]. */
  executable: string;
  argv: string[];
}

/**
 * What systemd would run for the unit, decoded per directive the way
 * src/core/load-fragment.c does it: User= and Group= (config_parse_user_group_compat)
 * and WorkingDirectory= resolve specifiers in the value as written; Environment=
 * (config_parse_environ) unquotes, then resolves specifiers in each item;
 * ExecStart= (config_parse_exec) unquotes, resolves specifiers in each item and
 * checks the executable with string_is_safe(). Throws where systemd would
 * reject the unit or change a value, including any $ in argv, which
 * replace_env_argv() expands before the exec.
 */
function parseSystemdService(unit: string): SystemdService {
  const settings = new Map<string, string[]>();
  for (const { key, value } of unitAssignments(unit)) settings.set(key, [...(settings.get(key) ?? []), value]);
  const only = (key: string): string => {
    const values = settings.get(key) ?? [];
    if (values.length !== 1) throw new Error(`Expected one ${key}= line, found ${values.length}`);
    return values[0];
  };

  const environment: Record<string, string> = {};
  for (const value of settings.get('Environment') ?? []) {
    for (const item of systemdItems(value)) {
      const assignment = resolveSpecifiers(item);
      const equals = assignment.indexOf('=');
      if (equals <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(assignment.slice(0, equals))) {
        throw new Error(`systemd ignores the assignment ${assignment}`);
      }
      environment[assignment.slice(0, equals)] = assignment.slice(equals + 1);
    }
  }

  const [executable, ...args] = systemdItems(only('ExecStart')).map(resolveSpecifiers);
  // string_is_safe() without flags: no control characters, quotes or backslashes, and since systemd 262 no globs.
  // An absolute path also rules out the executable prefixes such as - and @.
  // eslint-disable-next-line no-control-regex
  if (!executable?.startsWith('/') || /[\u0000-\u001f\u007f"'\\*?[]/.test(executable)) {
    throw new Error(`systemd refuses the executable path ${executable}`);
  }
  const argv = [executable, ...args];
  if (argv.some((word) => word.includes('$'))) throw new Error(`systemd would expand $ in ExecStart= ${argv.join(' ')}`);

  const workingDirectory = resolveSpecifiers(only('WorkingDirectory'));
  if (!workingDirectory.startsWith('/')) throw new Error(`WorkingDirectory= is not absolute: ${workingDirectory}`);
  return {
    user: resolveSpecifiers(only('User')),
    group: resolveSpecifiers(only('Group')),
    workingDirectory,
    environment,
    executable,
    argv,
  };
}

/** The few DOM members the plist reader uses; jsdom is loaded at runtime because it ships no types. */
interface XmlElement {
  tagName: string;
  textContent: string | null;
  children: ArrayLike<XmlElement>;
}
interface XmlDocument {
  documentElement: XmlElement;
  getElementsByTagName(name: string): ArrayLike<XmlElement>;
}
type DomParser = new () => { parseFromString(text: string, type: string): XmlDocument };
const loadCommonJs = createRequire(import.meta.url);
const { JSDOM } = loadCommonJs('jsdom') as { JSDOM: new () => { window: { DOMParser: DomParser } } };

/** Parses XML with jsdom's conforming parser, and throws where it reports an error. */
function parseXml(xml: string): XmlDocument {
  const doc = new (new JSDOM().window.DOMParser)().parseFromString(xml, 'application/xml');
  const error = doc.getElementsByTagName('parsererror')[0];
  if (error) throw new Error(`Not well-formed XML: ${error.textContent}`);
  return doc;
}

type PlistValue = string | boolean | PlistValue[] | { [key: string]: PlistValue };

/** The value of a launchd property list, for the element types the installer writes. */
function plistValue(element: XmlElement): PlistValue {
  const children = Array.from(element.children);
  switch (element.tagName) {
    case 'string': return element.textContent ?? '';
    case 'true': return true;
    case 'false': return false;
    case 'array': return children.map(plistValue);
    case 'dict': {
      const dict: { [key: string]: PlistValue } = {};
      for (let i = 0; i < children.length; i += 2) {
        if (children[i].tagName !== 'key' || !children[i + 1]) throw new Error('A plist dict must alternate keys and values');
        dict[children[i].textContent ?? ''] = plistValue(children[i + 1]);
      }
      return dict;
    }
    default: throw new Error(`Unexpected plist element <${element.tagName}>`);
  }
}

function parsePlist(xml: string): PlistValue {
  const plist = parseXml(xml).documentElement;
  if (plist.tagName !== 'plist' || plist.children.length !== 1) throw new Error('Expected one value inside <plist>');
  return plistValue(plist.children[0]);
}

afterAll(() => {
  if (process.env.KEEP_ROOTS) { console.log("ROOTS", tempRoots.join(" ")); return; }
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  // Failed npm/build steps intentionally leave their logs in /tmp for the user.
  for (const name of readdirSync('/tmp')) {
    if (!/^nerve-(npm-install|build)-|^nerve\.service\./.test(name)) continue;
    const file = path.join('/tmp', name);
    try {
      if (statSync(file).mtimeMs >= SUITE_STARTED_AT) rmSync(file, { force: true });
    } catch {
      // already gone
    }
  }
});

const isRoot = process.getuid?.() === 0;

describe.skipIf(isRoot).concurrent('install.sh', () => {
  describe('systemd service on Linux as a non-root user', () => {
    it('installs, enables and starts nerve.service through sudo, and says it uses sudo', async ({ expect }) => {
      const run = await install();

      expect(run.code).toBe(0);
      expect(run.calls).toContainEqual(
        expect.stringMatching(new RegExp(`^sudo -n install -m 0644 \\S+ ${escapeRegExp(run.unitFile)}$`)),
      );
      expect(systemctlCalls(run)).toEqual([
        'systemctl daemon-reload',
        'systemctl enable nerve.service',
        'systemctl restart nerve.service',
        'systemctl is-active --quiet nerve.service',
      ]);
      expect(run.installedUnit).toContain(`User=${USERNAME}`);
      expect(run.installedUnit).toContain(`WorkingDirectory=${run.installDir}`);
      // .env is left to the server's dotenv; systemd parses EnvironmentFile= differently.
      expect(run.installedUnit).not.toContain('EnvironmentFile=');
      expect(run.output).toContain(`Using sudo to install ${run.unitFile}`);
      expect(healthChecks(run)).toHaveLength(1);
      expect(run.output).toContain(SUCCESS_BANNER);
      expect(run.output).toContain('http://localhost:3080');
    }, TEST_TIMEOUT_MS);

    it('gives /health long enough to answer while Nerve waits on a slow gateway probe', async ({ expect }) => {
      const run = await install({ healthDelaySeconds: 3 });

      expect(run.code).toBe(0);
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('reports Nerve as not responding and exits 2 when /health never answers', async ({ expect }) => {
      const run = await install({ nerveHealth: 'down' });

      expect(run.code).toBe(2);
      expect(healthChecks(run).length).toBeGreaterThan(1);
      expect(run.output).toContain(`Could not confirm this version of Nerve at ${NERVE_HEALTH_URL}`);
      expect(run.output).toContain('sudo journalctl -u nerve.service -n 50 --no-pager');
      expect(run.output).toContain('sudo systemctl restart nerve.service');
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    for (const nerveHealth of ['redirect', 'unrelated', 'old-version', 'old-process', 'inactive'] as const) {
      it(`withholds the success message when the service check finds ${nerveHealth}`, async ({ expect }) => {
        const run = await install({ nerveHealth });
        expect(run.code).toBe(2);
        expect(run.output).not.toContain(SUCCESS_BANNER);
        expect(run.output).toContain('Could not confirm this version');
      }, TEST_TIMEOUT_MS);
    }

    it('stops on a busy port before configuring a new unattended installation', async ({ expect }) => {
      const run = await install({ portBusy: true, args: ['--non-interactive', '--access-mode', 'local'] });
      expect(run.code).toBe(1);
      expect(run.output).toContain('Port 3080 is already in use');
      expect(run.calls.some(call => call.startsWith('npm run setup'))).toBe(false);
      expect(systemctlCalls(run)).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('allows an existing installation to restart on its own port', async ({ expect }) => {
      const run = await install({ existingUnit: true, portBusy: true, env: 'PORT=3080\n', args: ['--non-interactive', '--access-mode', 'local'] });
      expect(run.code).toBe(0);
      expect(systemctlCalls(run)).toContain('systemctl restart nerve.service');
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('refuses to start an older Serve setup that bound to every interface', async ({ expect }) => {
      const run = await install({ setupExit: 0, setupHost: '0.0.0.0', args: ['--non-interactive', '--access-mode', 'tailscale-serve'] });
      expect(run.code).toBe(1);
      expect(run.output).toContain('Tailscale Serve needs HOST=127.0.0.1');
      expect(systemctlCalls(run)).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('checks the retained HOST as well on a repeated Serve request', async ({ expect }) => {
      const run = await install({ env: 'HOST=0.0.0.0\n', args: ['--non-interactive', '--access-mode', 'tailscale-serve'] });
      expect(run.code).toBe(1);
      expect(run.output).toContain('Tailscale Serve needs HOST=127.0.0.1');
      expect(systemctlCalls(run)).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('reports a service that fails to start and exits 2 instead of claiming success', async ({ expect }) => {
      const run = await install({ serviceStart: 'fail' });

      expect(run.code).toBe(2);
      expect(systemctlCalls(run)).toContain('systemctl restart nerve.service');
      expect(healthChecks(run)).toEqual([]);
      expect(run.output).toContain('Job for nerve.service failed.');
      expect(run.output).toContain('The Nerve service failed to start.');
      expect(run.output).toContain('sudo journalctl -u nerve.service -n 50 --no-pager');
      // The retry reloads first: the unit on disk may be newer than the one systemd has loaded
      expect(printedSteps(run)).toEqual(['sudo systemctl daemon-reload', 'sudo systemctl restart nerve.service']);
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('keeps the unit, prints the exact commands and exits 2 when root access is unavailable', async ({ expect }) => {
      const run = await install({ sudo: 'denied' });
      const savedUnit = path.join(run.home, '.nerve', 'nerve.service');

      expect(run.code).toBe(2);
      expect(systemctlCalls(run)).toEqual([]);
      expect(run.installedUnit).toBeNull();
      expect(readFileSync(savedUnit, 'utf8')).toContain(`User=${USERNAME}`);
      expect(run.output).toContain(`sudo install -m 0644 ${savedUnit} ${run.unitFile}`);
      expect(run.output).toContain('sudo systemctl daemon-reload');
      expect(run.output).toContain('sudo systemctl enable nerve.service');
      expect(run.output).toContain('sudo systemctl restart nerve.service');
      expect(run.output).toContain('Nerve is installed but not running yet.');
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('restarts an existing unit in place instead of stopping it first', async ({ expect }) => {
      const run = await install({ existingUnit: true });

      expect(run.code).toBe(0);
      expect(run.output).toContain('Updating existing systemd service');
      expect(systemctlCalls(run)).toEqual([
        'systemctl daemon-reload',
        'systemctl enable nerve.service',
        'systemctl restart nerve.service',
        'systemctl is-active --quiet nerve.service',
      ]);
      expect(run.installedUnit).toContain(`WorkingDirectory=${run.installDir}`);
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('leaves a running service alone and says it was not restarted when an update lacks root', async ({ expect }) => {
      const run = await install({ existingUnit: true, sudo: 'denied' });

      expect(run.code).toBe(2);
      expect(systemctlCalls(run)).toEqual([]);
      expect(run.installedUnit).toBe('[Service]\nExecStart=/old/node\n');
      expect(run.output).toContain('Nerve was updated, but nerve.service was not restarted.');
      expect(run.output).toContain('sudo systemctl restart nerve.service');
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('probes the PORT and HOST of an existing .env the way the server reads them', async ({ expect }) => {
      const run = await install({
        env: [
          'GATEWAY_URL=http://127.0.0.1:18789',
          'GATEWAY_TOKEN=test-token',
          'PORT=1111',
          'export PORT = 4123 # local port',
          'HOST = "::"   # every interface',
          '',
        ].join('\r\n'),
      });

      expect(run.code).toBe(0);
      expect(healthChecks(run, 'http://[::1]:4123/health')).toHaveLength(1);
      expect(run.output).toContain('http://localhost:4123');
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('prints the first ALLOWED_ORIGINS entry as the URL to open, since /ws accepts no other origin', async ({ expect }) => {
      const gateway = ['GATEWAY_URL=http://127.0.0.1:18789', 'GATEWAY_TOKEN=test-token'];
      const urlOf = async (lines: string[]) => {
        const run = await install({ env: [...gateway, ...lines, ''].join('\n') });
        expect(run.code).toBe(0);
        return printedLine(run, '→ http').replace(/\s*│$/, '');
      };

      // Tailscale tailnet IP: binds every interface, but only the tailnet origin is allowed.
      expect(await urlOf(['HOST=0.0.0.0', 'PORT=3080', 'ALLOWED_ORIGINS=http://100.101.102.103:3080,https://100.101.102.103:3443'])).toBe(
        '→ http://100.101.102.103:3080',
      );
      // Tailscale Serve: loopback bind, the browser uses the *.ts.net origin.
      expect(await urlOf(['HOST=127.0.0.1', 'ALLOWED_ORIGINS=https://box.tail1234.ts.net'])).toBe('→ https://box.tail1234.ts.net');
      // A hand-edited list may have spaces after the commas.
      expect(await urlOf(['HOST=0.0.0.0', 'ALLOWED_ORIGINS= http://100.101.102.103:3080 , https://example.com'])).toBe(
        '→ http://100.101.102.103:3080',
      );
      // Without ALLOWED_ORIGINS the bind address decides, as before.
      expect(await urlOf(['HOST=127.0.0.1', 'PORT=4123'])).toBe('→ http://localhost:4123');
    }, TEST_TIMEOUT_MS);

    it('prints the first ALLOWED_ORIGINS entry in the not-running message too', async ({ expect }) => {
      const run = await install({
        nerveHealth: 'down',
        env: 'GATEWAY_URL=http://127.0.0.1:18789\nGATEWAY_TOKEN=test-token\nHOST=0.0.0.0\nALLOWED_ORIGINS=http://100.101.102.103:3080\n',
      });

      expect(run.code).toBe(2);
      expect(printedLine(run, 'Once it is running, open ')).toBe('Once it is running, open http://100.101.102.103:3080');
    }, TEST_TIMEOUT_MS);

    it('reads .env values exactly like dotenv, which the server and updater use', ({ expect }) => {
      const cases: Array<{ name: string; content: string | null; key: string }> = [
        { name: 'plain value', content: 'PORT=4123\n', key: 'PORT' },
        { name: 'inline comment after an unquoted value', content: 'PORT=4123 # local port\n', key: 'PORT' },
        { name: 'spaces around =', content: 'PORT = 4123\n', key: 'PORT' },
        { name: 'tabs and trailing spaces', content: 'PORT=\t4123  \n', key: 'PORT' },
        { name: 'export prefix', content: 'export PORT=4123\n', key: 'PORT' },
        { name: 'double quotes keep a #', content: 'HOST="a#b" # comment\n', key: 'HOST' },
        { name: 'single quotes keep a # and spaces', content: "HOST='a # b'\n", key: 'HOST' },
        { name: 'backticks', content: 'HOST=`::`\n', key: 'HOST' },
        { name: 'CRLF line endings', content: 'PORT=4123\r\nHOST=::\r\n', key: 'PORT' },
        { name: 'CRLF on the last line', content: 'PORT=4123\r\nHOST=::\r\n', key: 'HOST' },
        { name: 'last assignment wins', content: 'PORT=1111\nPORT=4123\n', key: 'PORT' },
        { name: 'commented-out assignment', content: '# PORT=1111\nPORT=4123\n', key: 'PORT' },
        { name: 'similar key names', content: 'PORTS=1\nMY_PORT=2\nPORT=4123\nPORT_X=3\n', key: 'PORT' },
        { name: 'empty value', content: 'PORT=\n', key: 'PORT' },
        { name: 'missing key', content: 'HOST=::\n', key: 'PORT' },
        { name: 'no .env file', content: null, key: 'PORT' },
      ];

      const actual = cases.map(({ name, content, key }) => ({ name, value: installerEnvValue(content, key) }));
      const expected = cases.map(({ name, content, key }) => ({
        name,
        value: content === null ? '' : (parseDotenv(content)[key] ?? ''),
      }));
      expect(actual).toEqual(expected);
    }, TEST_TIMEOUT_MS);

    it('leaves .env to the server, so the service and the probe agree on the port', async ({ expect }) => {
      // systemd's EnvironmentFile= would reject `export PORT=4123` and keep PORT=1111,
      // and dotenv never overrides a variable systemd already set.
      const run = await install({
        env: 'GATEWAY_URL=http://127.0.0.1:18789\nGATEWAY_TOKEN=test-token\nPORT=1111\nexport PORT=4123\n',
      });

      expect(run.code).toBe(0);
      expect(run.installedUnit).not.toContain('EnvironmentFile=');
      // dotenv resolves .env from the working directory.
      expect(run.installedUnit).toContain(`WorkingDirectory=${run.installDir}\n`);
      expect(healthChecks(run, 'http://127.0.0.1:4123/health')).toHaveLength(1);
      expect(healthChecks(run, 'http://127.0.0.1:1111/health')).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('converts PORT to a number the way the server does', ({ expect }) => {
      // server/lib/config.ts: Number(process.env.PORT || DEFAULT_PORT), then listen().
      // '' means the server could not be reached: listen() rejects the value, or 0
      // picks a random port.
      const cases: Array<{ content: string | null; port: string }> = [
        { content: 'PORT=4123\n', port: '4123' },
        { content: 'PORT=+4123\n', port: '4123' },
        { content: 'PORT=" 4123 "\n', port: '4123' },
        { content: 'PORT=4123.0\n', port: '4123' },
        { content: 'PORT=0x1F90\n', port: '8080' },
        { content: 'PORT=1e3\n', port: '1000' },
        { content: 'PORT=\n', port: '3080' },
        { content: 'HOST=::\n', port: '3080' },
        { content: null, port: '3080' },
        { content: 'PORT=0\n', port: '' },
        { content: 'PORT=abc\n', port: '' },
        { content: 'PORT=4123abc\n', port: '' },
        { content: 'PORT=4123.5\n', port: '' },
        { content: 'PORT=-1\n', port: '' },
        { content: 'PORT=70000\n', port: '' },
      ];

      const actual = cases.map(({ content }) => ({ content, port: runInstallerHelper(content, 'nerve_port') }));
      expect(actual).toEqual(cases);
    }, TEST_TIMEOUT_MS);

    it('says PORT is unusable instead of probing a port the server cannot be on', async ({ expect }) => {
      const run = await install({
        env: 'GATEWAY_URL=http://127.0.0.1:18789\nGATEWAY_TOKEN=test-token\nPORT=abc\n',
      });

      expect(run.code).toBe(2);
      expect(run.calls.filter((call) => /\/health$/.test(call) && !call.includes(':18789/'))).toEqual([]);
      expect(run.output).toContain('PORT in .env (abc) is not a usable port (use 1 to 65535).');
      expect(printedSteps(run)).toEqual([`cd ${run.installDir} && npm run setup`, 'sudo systemctl restart nerve.service']);
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);
  });

  describe('Linux without a running systemd', () => {
    it('tells the user how to start Nerve when systemctl is missing', async ({ expect }) => {
      const run = await install({ systemd: 'absent' });

      expect(run.code).toBe(0);
      expect(run.output).toContain('Nerve is installed but not running yet.');
      expect(run.output).toContain(`cd ${run.installDir} && npm start`);
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('does not try to install a unit when systemctl exists but systemd is not running', async ({ expect }) => {
      const run = await install({ systemd: 'not-running' });

      expect(run.code).toBe(0);
      expect(systemctlCalls(run)).toEqual([]);
      expect(run.calls.filter((call) => call.startsWith('sudo '))).toEqual([]);
      expect(run.installedUnit).toBeNull();
      expect(run.output).toMatch(/systemd is not running/);
      expect(run.output).toContain(`cd ${run.installDir} && npm start`);
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('describes the manual start in a dry run without changing anything', async ({ expect }) => {
      const run = await install({ systemd: 'not-running', args: ['--dry-run'] });

      expect(run.code).toBe(0);
      expect(run.output).toContain('systemd is not running: would print how to start Nerve manually');
      expect(run.calls.filter((call) => /^(git clone|npm ci|sudo|systemctl) /.test(call))).toEqual([]);
      expect(existsSync(run.installDir)).toBe(false);
    }, TEST_TIMEOUT_MS);
  });

  describe('launchd agent on macOS', () => {
    it('reports Nerve running once the launchd agent answers /health', async ({ expect }) => {
      const run = await install({ platform: 'Darwin' });

      expect(run.code).toBe(0);
      expect(run.calls).toContainEqual(expect.stringMatching(/^launchctl bootstrap gui\/\d+ \S+com\.nerve\.server\.plist$/));
      expect(healthChecks(run)).toHaveLength(1);
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('points at the log and a restart command when the agent never answers', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', nerveHealth: 'down' });

      expect(run.code).toBe(2);
      expect(run.output).toContain(`tail -n 50 ${run.installDir}/nerve.log`);
      expect(run.output).toContain(`launchctl kickstart -k gui/${UID}/com.nerve.server`);
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('prints the load command and exits 2 when the agent cannot be loaded', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', launchd: 'fail' });
      const plist = path.join(run.home, 'Library', 'LaunchAgents', 'com.nerve.server.plist');

      expect(run.code).toBe(2);
      expect(healthChecks(run)).toEqual([]);
      expect(run.output).toContain(`launchctl load ${plist}`);
      expect(run.output).toContain('Nerve is installed but not running yet.');
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('creates the plist without starting launchd when .env is missing', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', gatewayToken: false });
      const plist = path.join(run.home, 'Library', 'LaunchAgents', 'com.nerve.server.plist');

      expect(run.code).toBe(2);
      expect(existsSync(plist)).toBe(true);
      expect(run.calls.some((call) => call.startsWith('launchctl bootstrap') || call.startsWith('launchctl load'))).toBe(false);
      expect(healthChecks(run)).toEqual([]);
      expect(run.output).toContain('launchd service installed (not started yet: .env is missing)');
      expect(printedSteps(run)).toEqual([
        `cd ${run.installDir} && npm run setup`,
        `launchctl bootstrap gui/${UID} ${plist}`,
      ]);
      expect(run.output).not.toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('safely quotes node_dir with special characters in start.sh', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', nodeDir: 'node "$HOME" dir' });
      const startScript = path.join(run.installDir, 'start.sh');

      expect(run.code).toBe(0);
      expect(existsSync(startScript)).toBe(true);
      const syntaxCheck = spawnSync('bash', ['-n', startScript], { encoding: 'utf8' });
      expect(syntaxCheck.status).toBe(0);
      // eval, not source <(...): macOS /bin/bash 3.2 silently assigns nothing from a process substitution.
      const printed = spawnSync('bash', ['-c', `eval "$(sed '$d' "$1")"; printf '%s' "$NODE_DIR"`, '_', startScript], {
        encoding: 'utf8',
      });
      expect(printed.status).toBe(0);
      expect(printed.stdout).toBe(path.dirname(run.nodeBin));
    }, TEST_TIMEOUT_MS);
  });

  describe('printed commands still work when paths contain spaces', () => {
    it('quotes the install directory in the manual start and directory commands', async ({ expect }) => {
      const run = await install({ systemd: 'absent', spacedPaths: true });

      expect(run.code).toBe(0);
      expect(run.installDir).toContain(' ');
      const [start] = printedSteps(run);
      expect(start).toMatch(/&& npm start$/);
      expect(runPrinted(start, 'npm() { pwd; echo "npm $*"; }')).toBe(`${run.installDir}\nnpm start\n`);
      const directory = printedLine(run, 'Directory:').replace(/^Directory:\s+/, '');
      expect(runPrinted(`${directory} && pwd`, '')).toBe(`${run.installDir}\n`);
    }, TEST_TIMEOUT_MS);

    it('quotes the saved unit and unit paths in the commands printed without root access', async ({ expect }) => {
      const run = await install({ sudo: 'denied', spacedPaths: true });
      const savedUnit = path.join(run.home, '.nerve', 'nerve.service');

      expect(run.code).toBe(2);
      expect(run.unitFile).toContain(' ');
      const steps = printedSteps(run);
      expect(steps).toHaveLength(4);
      // Run each step with a sudo that executes its arguments and a systemctl that records them.
      const calls = steps.map((step) => runPrinted(step, 'systemctl() { echo "systemctl $*"; }\nsudo() { "$@"; }'));
      expect(calls.slice(1)).toEqual([
        'systemctl daemon-reload\n',
        'systemctl enable nerve.service\n',
        'systemctl restart nerve.service\n',
      ]);
      expect(readFileSync(run.unitFile, 'utf8')).toBe(readFileSync(savedUnit, 'utf8'));
    }, TEST_TIMEOUT_MS);

    it('quotes the setup command when .env still has to be created', async ({ expect }) => {
      const run = await install({ gatewayToken: false, spacedPaths: true });

      expect(run.code).toBe(2);
      expect(existsSync(path.join(run.installDir, '.env'))).toBe(false);
      const [setup, restart] = printedSteps(run);
      const npmPrelude = 'npm() { pwd; echo "npm $*"; }';
      expect(runPrinted(setup, npmPrelude)).toBe(`${run.installDir}\nnpm run setup\n`);
      expect(runPrinted(restart, 'sudo() { echo "$*"; }')).toBe('systemctl restart nerve.service\n');
      const finalHint = printedLine(run, '→ Run: cd ').replace(/^→ Run:\s+/, '');
      expect(runPrinted(finalHint, npmPrelude)).toBe(`${run.installDir}\nnpm run setup\n`);
    }, TEST_TIMEOUT_MS);

    it('quotes the launchd log and load commands', async ({ expect }) => {
      const notAnswering = await install({ platform: 'Darwin', nerveHealth: 'down', spacedPaths: true });
      const logs = printedLine(notAnswering, 'tail -n 50 ');
      expect(runPrinted(logs, 'tail() { printf "%s\\n" "$@"; }')).toBe(`-n\n50\n${notAnswering.installDir}/nerve.log\n`);

      const notLoaded = await install({ platform: 'Darwin', launchd: 'fail', spacedPaths: true });
      const plist = path.join(notLoaded.home, 'Library', 'LaunchAgents', 'com.nerve.server.plist');
      const [load] = printedSteps(notLoaded);
      expect(runPrinted(load, 'launchctl() { printf "%s\\n" "$@"; }')).toBe(`load\n${plist}\n`);
      expect(existsSync(plist)).toBe(true);
    }, TEST_TIMEOUT_MS);
  });

  describe('the systemd unit and launchd plist keep paths exactly as they are', () => {
    const servicePath = (run: InstallRun) => `${path.dirname(run.nodeBin)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
    /** What systemd should run: every path exactly as it is on disk. */
    const expectedService = (run: InstallRun): SystemdService => ({
      user: USERNAME,
      group: USERNAME,
      workingDirectory: run.installDir,
      environment: { NODE_ENV: 'production', HOME: run.home, PATH: servicePath(run) },
      executable: run.nodeBin,
      argv: [run.nodeBin, 'server-dist/index.js'],
    });

    it('writes the same unit as before for ordinary paths', async ({ expect }) => {
      const run = await install();

      expect(run.code).toBe(0);
      expect(run.installedUnit).toBe([
        '[Unit]',
        'Description=Nerve - OpenClaw Web UI',
        'After=network.target',
        '',
        '[Service]',
        'Type=simple',
        `User=${USERNAME}`,
        `Group=${USERNAME}`,
        `WorkingDirectory=${run.installDir}`,
        `ExecStart=${run.nodeBin} server-dist/index.js`,
        '# .env is deliberately not loaded by systemd: the server loads it from',
        '# WorkingDirectory with dotenv, as it does under launchd. systemd parses .env',
        '# differently, and its values would win because dotenv never overrides them.',
        'Environment=NODE_ENV=production',
        `Environment=HOME=${run.home}`,
        `Environment=PATH=${servicePath(run)}`,
        'Restart=on-failure',
        'RestartSec=5',
        '',
        '[Install]',
        'WantedBy=multi-user.target',
        '',
      ].join('\n'));
      expect(parseSystemdService(run.installedUnit ?? '')).toEqual(expectedService(run));
    }, TEST_TIMEOUT_MS);

    it('keeps spaces and % in every path, so systemd neither splits them nor resolves specifiers', async ({ expect }) => {
      const run = await install({ spacedPaths: true, pathChars: '%h', nodeDir: 'node %n' });

      expect(run.code).toBe(0);
      expect(run.home).toMatch(/ .*%h/);
      expect(run.nodeBin).toMatch(/ .*%h.*%n/);
      expect(parseSystemdService(run.installedUnit ?? '')).toEqual(expectedService(run));
    }, TEST_TIMEOUT_MS);

    it('uses the resolved primary group from id -gn instead of assuming Group equals User', async ({ expect }) => {
      const run = await install({ primaryGroup: 'staff-team' });

      expect(run.code).toBe(0);
      expect(run.installedUnit).toContain(`User=${USERNAME}\nGroup=staff-team\n`);
      expect(parseSystemdService(run.installedUnit ?? '').group).toBe('staff-team');
    }, TEST_TIMEOUT_MS);

    it('handles single quotes in HOME and install paths safely across node and bash helpers', async ({ expect }) => {
      const run = await install({ pathChars: "o'clock" });

      expect(run.code).toBe(0);
      expect(run.home).toContain("o'clock");
      expect(existsSync(path.join(run.installDir, '.env'))).toBe(true);
      expect(readFileSync(path.join(run.installDir, '.env'), 'utf8')).toContain('GATEWAY_TOKEN=test-token');
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('refuses a Node.js path with $, and leaves the existing unit alone', async ({ expect }) => {
      // systemd would run the path as written but expand the $ in argv[0].
      const run = await install({ nodeDir: 'node${HOME}bin', existingUnit: true });

      expect(run.code).toBe(2);
      expect(systemctlCalls(run)).toEqual([]);
      expect(run.installedUnit).toBe('[Service]\nExecStart=/old/node\n');
      expect(run.output).toContain(`Not installing the systemd service: the Node.js path ${run.nodeBin} contains`);
      expect(run.output).toContain('Nerve was updated, but nerve.service was not restarted.');
      expect(printedSteps(run)).toEqual([`cd ${run.installDir} && npm start`]);
    }, TEST_TIMEOUT_MS);

    it('escapes & and < in the launchd plist, and replaces the old agent', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', existingPlist: true, pathChars: '&<>', nodeDir: 'node&<bin' });
      const plist = path.join(run.home, 'Library', 'LaunchAgents', 'com.nerve.server.plist');

      expect(run.code).toBe(0);
      expect(run.installDir).toContain('&<>');
      expect(run.calls.filter((call) => call.startsWith('launchctl ')).map((call) => call.split(' ')[1]))
        .toEqual(['bootout', 'print', 'bootstrap', 'print']);
      expect(parsePlist(readFileSync(plist, 'utf8'))).toEqual({
        Label: 'com.nerve.server',
        ProgramArguments: [path.join(run.installDir, 'start.sh')],
        WorkingDirectory: run.installDir,
        EnvironmentVariables: { PATH: `${path.dirname(run.nodeBin)}:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin` },
        RunAtLoad: true,
        KeepAlive: true,
        StandardOutPath: path.join(run.installDir, 'nerve.log'),
        StandardErrorPath: path.join(run.installDir, 'nerve.log'),
      });
    }, TEST_TIMEOUT_MS);

    it('refuses a path the plist cannot hold, and leaves a running agent and its files alone', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', existingPlist: true, nodeDir: 'node\u0001bin' });

      expect(run.code).toBe(2);
      expect(run.calls.filter((call) => call.startsWith('launchctl '))).toEqual([]);
      expect(readFileSync(path.join(run.home, 'Library', 'LaunchAgents', 'com.nerve.server.plist'), 'utf8')).toBe(OLD_PLIST);
      expect(existsSync(path.join(run.installDir, 'start.sh'))).toBe(false);
      expect(run.output).toContain(`Not installing the launchd service: ${run.installDir} or ${run.nodeBin} contains a control character`);
      expect(run.output).toContain('Nerve was updated, but the launchd service was not restarted.');
      expect(printedSteps(run)).toEqual([`cd ${run.installDir} && npm start`]);
    }, TEST_TIMEOUT_MS);

    it('escapes values so systemd and XML parsers read them back unchanged', ({ expect }) => {
      const values = [
        '', 'plain/path', 'two words', 'tab\there', 'a"b', "a'b", 'back\\slash', 'ends in \\', '\\"', '\\n',
        '100%', '%h%%', '$HOME', '${HOME}', '$$', 'a$', '&amp;', 'a&b<c>d', ']]>', '#;=', '@-:+!|', 'é ü 中',
      ];
      for (const locale of ['C', 'en_US.UTF-8']) {
        const decode = (command: string, read: (out: string) => unknown) =>
          runEscaper(command, values, locale).map((out) => (out === null ? null : read(out)));
        expect(decode('systemd_quote "$value"', systemdItems)).toEqual(values.map((value) => [value]));
        expect(decode('systemd_env KEY "$value"', (out) => systemdItems(out).map(resolveSpecifiers)))
          .toEqual(values.map((value) => [`KEY=${value}`]));
        expect(decode('systemd_escape_specifiers "$value"', resolveSpecifiers)).toEqual(values);
        expect(decode('xml_escape "$value"', (out) => parseXml(`<string>${out}</string>`).documentElement.textContent))
          .toEqual(values);
      }
    }, TEST_TIMEOUT_MS);

    it('writes line breaks into the plist and refuses control characters XML cannot hold', ({ expect }) => {
      const values = ['line\nbreak\n', 'carriage\rreturn', 'tab\t', 'delete\u007f', 'bell\u0007', 'escape\u001b'];
      const read = runEscaper('xml_escape "$value"', values)
        .map((out) => (out === null ? null : parseXml(`<string>${out}</string>`).documentElement.textContent));

      expect(read).toEqual([...values.slice(0, 4), null, null]);
    }, TEST_TIMEOUT_MS);

    it('refuses only the paths a systemd unit cannot hold', ({ expect }) => {
      // systemd_unit_problem prints a reason for a refused path and nothing otherwise.
      const refused = (command: string, cases: Record<string, boolean>) => {
        const values = Object.keys(cases);
        const reasons = runEscaper(command, values);
        return { actual: Object.fromEntries(values.map((value, i) => [value, reasons[i] !== ''])), expected: cases };
      };
      const node = refused('systemd_unit_problem "$value" /srv/nerve /home/u', {
        '/opt/node/bin/node': false,
        '/opt/my node/100%/a&b]/node': false,
        '/opt/"q"/node': true,
        "/opt/it's/node": true,
        '/opt/back\\slash/node': true,
        '/opt/*/node': true,
        '/opt/?/node': true,
        '/opt/[x/node': true,
        '/opt/pay$roll/node': true,
        '/opt/tab\t/node': true,
      });
      const dir = refused('systemd_unit_problem /usr/bin/node "$value" /home/u', {
        '/srv/my nerve': false,
        '/srv/tab\tinside': false,
        '/srv/back\\slash/x': false,
        '/srv/"q" & \'q\'': false,
        '/srv/nerve ': true,
        '/srv/nerve\t': true,
        '/srv/nerve\\': true,
        '/srv/line\nbreak': true,
        '/srv/carriage\rreturn': true,
      });
      const home = refused('systemd_unit_problem /usr/bin/node /srv/nerve "$value"', {
        '/home/my user': false,
        '/home/"q"\\ ': false,
        '/home/tab\there': true,
        '/home/line\nbreak': true,
      });

      for (const { actual, expected } of [node, dir, home]) expect(actual).toEqual(expected);
    }, TEST_TIMEOUT_MS);
  });

  describe('the interactive setup wizard', () => {
    it('stops the install when the user cancels it with Ctrl+C', async ({ expect }) => {
      const run = await install({ setupExit: 130 });

      expect(run.code).toBe(130);
      expect(run.output).toContain('Setup cancelled');
      expect(run.output).not.toContain('Nerve installed!');
      expect(existsSync(path.join(run.installDir, '.env'))).toBe(false);
      expect(systemctlCalls(run)).toEqual([]);
      expect(healthChecks(run)).toHaveLength(0);
      const finalHint = printedLine(run, '→ Run: cd ').replace(/^→ Run:\s+/, '');
      expect(runPrinted(finalHint, 'npm() { pwd; echo "npm $*"; }')).toBe(`${run.installDir}\nnpm run setup\n`);
    }, TEST_TIMEOUT_MS);

    it('shows why the wizard failed, falls back to the gateway token and does not call it a clean install', async ({ expect }) => {
      const run = await install({ setupExit: 1 });

      expect(run.code).toBe(2);
      expect(run.output).toContain('Setup failed: gateway token rejected');
      expect(readFileSync(path.join(run.installDir, '.env'), 'utf8')).toContain('GATEWAY_TOKEN=test-token');
      expect(systemctlCalls(run)).toContain('systemctl restart nerve.service');
      expect(run.output).toContain(SUCCESS_BANNER);
      expect(run.output).not.toContain('Nerve installed!');
      expect(run.output).toContain('configured with a gateway token that was never verified');
      expect(printedLine(run, 'Run cd ')).toMatch(/&& npm run setup to check it\.$/);
    }, TEST_TIMEOUT_MS);

    it('says so, and exits 2, also when no service was set up', async ({ expect }) => {
      const run = await install({ setupExit: 1, systemd: 'absent' });

      expect(run.code).toBe(2);
      expect(run.output).toContain('configured with a gateway token that was never verified');
      expect(run.output).not.toContain('Nerve installed!');
    }, TEST_TIMEOUT_MS);

    it('leaves the missing-token result alone when the fallback finds no token either', async ({ expect }) => {
      const run = await install({ setupExit: 1, gatewayToken: false });

      expect(run.code).toBe(2);
      expect(existsSync(path.join(run.installDir, '.env'))).toBe(false);
      expect(run.output).not.toContain('never verified');
    }, TEST_TIMEOUT_MS);

    it('reports a clean install when the wizard succeeds', async ({ expect }) => {
      const run = await install({ setupExit: 0 });

      expect(run.code).toBe(0);
      expect(readFileSync(path.join(run.installDir, '.env'), 'utf8')).toContain('GATEWAY_TOKEN=wizard-token');
      expect(run.output).toContain('Nerve installed!');
      expect(run.output).not.toContain('never verified');
    }, TEST_TIMEOUT_MS);

    it('never starts the wizard with --non-interactive, even with a terminal attached', async ({ expect }) => {
      const run = await install({ setupExit: 0, args: ['--non-interactive'] });

      expect(run.code).toBe(0);
      expect(run.calls.filter((call) => call.startsWith('npm run setup'))).toEqual([]);
      expect(readFileSync(path.join(run.installDir, '.env'), 'utf8')).toContain('GATEWAY_TOKEN=test-token');
      expect(run.output).toContain('Non-interactive mode');
      expect(run.output).not.toContain('Install as a systemd service?');
    }, TEST_TIMEOUT_MS);

    it('runs setup in defaults mode for --non-interactive --access-mode, with a terminal attached', async ({ expect }) => {
      const run = await install({ setupExit: 0, args: ['--non-interactive', '--access-mode', 'local'] });

      expect(run.calls).toContain('npm run setup -- --defaults --access-mode local');
      expect(run.calls.filter((call) => call === 'npm run setup')).toEqual([]);
    }, TEST_TIMEOUT_MS);
  });

  describe('--gateway-url and --gateway-token reach the setup wizard', () => {
    // Only the --access-mode run starts setup without a terminal; the two
    // interactive runs start it the same way, with the same variables.
    // The setup stub writes no .env, so the install itself ends unfinished.
    it('hands the normalized URL and the token to the setup that --access-mode starts', async ({ expect }) => {
      const run = await install({
        args: ['--gateway-url', 'https://gw.example.com/', '--gateway-token', 'tok-123', '--access-mode', 'local'],
      });

      expect(run.calls).toContain('npm run setup -- --defaults --access-mode local');
      expect(run.calls).toContain('setup NERVE_INSTALLER_GATEWAY_URL=https://gw.example.com NERVE_INSTALLER_GATEWAY_TOKEN=tok-123');
    }, TEST_TIMEOUT_MS);

    it('keeps the token out of every npm call except the setup command', async ({ expect }) => {
      const run = await install({
        args: ['--gateway-url', 'https://gw.example.com', '--gateway-token', 'tok-123', '--access-mode', 'local'],
      });

      // The install and build steps ran, and none of them saw the token.
      expect(run.calls).toContainEqual(expect.stringMatching(/^npm ci/));
      expect(run.calls).toContain('npm run build');
      expect(run.calls.filter((call) => call.startsWith('token-env '))).toEqual([
        'token-env npm run setup -- --defaults --access-mode local',
      ]);
      expect(run.output).not.toContain('tok-123');
    }, TEST_TIMEOUT_MS);

    it('hands setup no URL and no token when the flags are not given', async ({ expect }) => {
      const run = await install({ args: ['--access-mode', 'local'] });

      expect(run.calls).toContain('setup NERVE_INSTALLER_GATEWAY_URL= NERVE_INSTALLER_GATEWAY_TOKEN=');
      expect(run.calls.filter((call) => call.startsWith('token-env '))).toEqual([]);
    }, TEST_TIMEOUT_MS);
  });

  describe('the local changes check before an update', () => {
    const GIT_ENV = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };

    /** An install directory at the old state: a clean checkout whose .gitignore has no start.sh rule. */
    function oldInstall(committed: Record<string, string> = {}): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'nerve-install-sh-repo-'));
      tempRoots.push(dir);
      const files: Record<string, string> = { 'README.md': '# nerve\n', '.gitignore': 'node_modules\n*.log\n', ...committed };
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), content);
      }
      for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'old release']]) {
        const git = spawnSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
        if (git.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${git.stderr}`);
      }
      return dir;
    }

    /** What install.sh's repo_has_local_changes says about a directory, run with the real git. */
    function hasLocalChanges(dir: string): boolean {
      const fn = readFileSync(INSTALLER, 'utf8').match(/^repo_has_local_changes\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
      if (!fn) throw new Error('install.sh must define repo_has_local_changes');
      const script = `set -euo pipefail\n${fn}\nif repo_has_local_changes "$1"; then echo dirty; else echo clean; fi`;
      const run = spawnSync(findTool('bash'), ['-c', script, 'check', dir], { env: GIT_ENV, encoding: 'utf8' });
      if (run.status !== 0) throw new Error(`check failed: ${run.stderr}`);
      return run.stdout.trim() === 'dirty';
    }

    it('reports a clean checkout as unchanged', ({ expect }) => {
      expect(hasLocalChanges(oldInstall())).toBe(false);
    });

    it('does not count the untracked start.sh an older install left at the root', ({ expect }) => {
      const dir = oldInstall();
      writeFileSync(path.join(dir, 'start.sh'), '#!/bin/bash\n');
      expect(hasLocalChanges(dir)).toBe(false);
    });

    it('still counts another untracked file next to that start.sh', ({ expect }) => {
      const dir = oldInstall();
      writeFileSync(path.join(dir, 'start.sh'), '#!/bin/bash\n');
      writeFileSync(path.join(dir, 'notes.txt'), 'mine\n');
      expect(hasLocalChanges(dir)).toBe(true);
    });

    it('still counts an untracked file that is not start.sh', ({ expect }) => {
      const dir = oldInstall();
      writeFileSync(path.join(dir, 'notes.txt'), 'mine\n');
      expect(hasLocalChanges(dir)).toBe(true);
    });

    it('still counts an untracked start.sh in a subdirectory', ({ expect }) => {
      const dir = oldInstall({ 'docs/guide.md': 'guide\n' });
      writeFileSync(path.join(dir, 'docs', 'start.sh'), '#!/bin/bash\n');
      expect(hasLocalChanges(dir)).toBe(true);
    });

    it('still counts an edit to a tracked start.sh', ({ expect }) => {
      const dir = oldInstall({ 'start.sh': '#!/bin/bash\n' });
      writeFileSync(path.join(dir, 'start.sh'), '#!/bin/bash\necho edited\n');
      expect(hasLocalChanges(dir)).toBe(true);
    });
  });

  describe('failing steps are reported instead of silently ending the install', () => {
    it('treats a failed speech model download as a warning and removes the partial file', async ({ expect }) => {
      const run = await install({ speechModel: 'download-fails' });

      expect(run.code).toBe(0);
      expect(run.output).toMatch(/Speech model download failed/);
      expect(existsSync(path.join(run.home, '.nerve', 'models', 'ggml-base.bin'))).toBe(false);
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('treats a failed ffmpeg install as a warning and keeps going', async ({ expect }) => {
      const run = await install({ ffmpeg: false, apt: 'fail' });

      expect(run.code).toBe(0);
      expect(run.calls).toContain('sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg');
      expect(run.output).toMatch(/ffmpeg install failed/);
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    for (const packageManager of ['dnf', 'yum'] as const) {
      it(`installs ffmpeg with ${packageManager} on a Fedora-family host and finishes the install`, async ({ expect }) => {
        const run = await install({ packageManager, ffmpeg: false });

        expect(run.code).toBe(0);
        expect(run.output).not.toMatch(/can only be used in a function/);
        expect(run.calls).toContain(`sudo -n ${packageManager} install -y -q ffmpeg`);
        expect(run.calls).toContain(`${packageManager} install -y -q ffmpeg`);
        expect(run.output).toMatch(/ffmpeg installed/);
        expect(run.output).toContain(SUCCESS_BANNER);
      }, TEST_TIMEOUT_MS);
    }

    it('skips ffmpeg auto-install with a manual hint when sudo is unavailable', async ({ expect }) => {
      const run = await install({ ffmpeg: false, sudo: 'denied' });

      expect(run.calls.some((call) => call.startsWith('apt-get '))).toBe(false);
      expect(run.output).toMatch(/ffmpeg not found/);
      expect(run.output).toContain('apt-get install -y ffmpeg');
    }, TEST_TIMEOUT_MS);

    it('sets INT/TERM traps and guards START_STEPS for bash 3.2 set -u compatibility', ({ expect }) => {
      const source = readFileSync(INSTALLER, 'utf8');

      expect(source).toContain("trap 'exit 130' INT");
      expect(source).toContain("trap 'exit 143' TERM");
      expect(source).toContain('${START_STEPS[@]+x}');
    });

    it('shows npm ci diagnostics and exits 1 when dependencies fail to install', async ({ expect }) => {
      const run = await install({ npmCi: 'fail' });

      expect(run.code).toBe(1);
      expect(run.output).toMatch(/npm ci failed/);
      expect(run.output).toContain('npm ERR! code E404');
      expect(run.calls).not.toContain('npm run build');
    }, TEST_TIMEOUT_MS);

    it('installs the bundled agent skills after the build', async ({ expect }) => {
      const run = await install({});

      expect(run.code).toBe(0);
      const npmCalls = run.calls.filter((call) => call.startsWith('npm '));
      expect(npmCalls.indexOf('npm run --silent skills:install')).toBeGreaterThan(npmCalls.indexOf('npm run build'));
      expect(run.output).not.toMatch(/Could not install the bundled agent skills/);
    }, TEST_TIMEOUT_MS);

    it('installs them on a rerun that never reaches the setup wizard (existing .env)', async ({ expect }) => {
      const run = await install({ env: 'GATEWAY_TOKEN=abc\nPORT=3080\n' });

      expect(run.code).toBe(0);
      expect(run.calls).toContain('npm run --silent skills:install');
      expect(run.calls).not.toContain('npm run setup');
    }, TEST_TIMEOUT_MS);

    it('only warns, and finishes the install, when they cannot be installed', async ({ expect }) => {
      const run = await install({ skills: 'fail' });

      expect(run.code).toBe(0);
      expect(run.output).toMatch(/Could not install the bundled agent skills/);
      expect(run.output).toContain('npm run skills:install');
      expect(run.output).toContain(SUCCESS_BANNER);
    }, TEST_TIMEOUT_MS);

    it('leaves them to setup, without a warning, on a release that has no skills:install script', async ({ expect }) => {
      const run = await install({ skills: 'absent' });

      expect(run.code).toBe(0);
      expect(run.calls).not.toContain('npm run --silent skills:install');
      expect(run.output).toContain('This release installs the bundled agent skills during setup');
      expect(run.output).not.toMatch(/Could not install the bundled agent skills/);
    }, TEST_TIMEOUT_MS);

    it('names them in a dry run and does not run them', async ({ expect }) => {
      const run = await install({ args: ['--dry-run'] });

      expect(run.code).toBe(0);
      expect(run.output).toContain('Would run: npm run skills:install');
      expect(run.calls).not.toContain('npm run --silent skills:install');
    }, TEST_TIMEOUT_MS);

    it('shows build diagnostics and exits 1 when the build fails', async ({ expect }) => {
      const run = await install({ build: 'fail' });

      expect(run.code).toBe(1);
      expect(run.output).toMatch(/Build failed/);
      expect(run.output).toContain("error TS2304: Cannot find name 'x'.");
      expect(systemctlCalls(run)).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('passes --include=dev to npm ci so NODE_ENV=production does not drop build tools', async ({ expect }) => {
      const run = await install({});

      expect(run.code).toBe(0);
      expect(run.calls).toContainEqual(expect.stringMatching(/^npm ci --include=dev\b/));
    }, TEST_TIMEOUT_MS);

    it('rejects Node CLI flag injection in --gateway-url', async ({ expect }) => {
      for (const bad of ['-v', '--eval=console.log("http://injected.example")']) {
        const run = await install({ args: ['--gateway-url', bad, '--dry-run'] });
        expect(run.code).toBe(1);
        expect(run.output).toContain(`Invalid --gateway-url: ${bad}`);
      }
    }, TEST_TIMEOUT_MS);

    it('canonicalizes a relative --dir before cd so systemd gets an absolute WorkingDirectory', async ({ expect }) => {
      const run = await install({ relativeDir: true, args: ['--skip-setup'] });

      expect(run.code).toBe(0);
      expect(run.installedUnit).toContain(`WorkingDirectory=${realpathSync(run.installDir)}\n`);
      expect(existsSync(path.join(run.installDir, '.env'))).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('writes fallback .env with 0600 permissions and quotes tokens containing #', async ({ expect }) => {
      const run = await install({ args: ['--gateway-token', 'tok#with#hash', '--skip-setup'] });

      expect(run.code).toBe(0);
      const envPath = path.join(run.installDir, '.env');
      expect(statSync(envPath).mode & 0o777).toBe(0o600);
      const envContent = readFileSync(envPath, 'utf8');
      expect(envContent).toContain("GATEWAY_TOKEN='tok#with#hash'");
    }, TEST_TIMEOUT_MS);

    it('warns instead of failing when local openclaw is missing and --gateway-url is given', async ({ expect }) => {
      const run = await install({
        openclaw: false,
        args: ['--gateway-url', 'https://gw.example.com', '--gateway-token', 'remote-tok', '--skip-setup'],
      });

      expect(run.code).toBe(0);
      expect(run.output).toContain('OpenClaw not found on this machine; using the gateway at https://gw.example.com');
    }, TEST_TIMEOUT_MS);

    it('succeeds in systemd setup when USER is unset under set -u', async ({ expect }) => {
      const run = await install({ omitUser: true, args: ['--skip-setup'] });

      expect(run.code).toBe(0);
      expect(run.installedUnit).toContain(`User=${USERNAME}\n`);
    }, TEST_TIMEOUT_MS);

    it('accepts launchctl list match on macOS when legacy launchctl load is used', async ({ expect }) => {
      const run = await install({ platform: 'Darwin', launchd: 'legacy', args: ['--skip-setup'] });

      expect(run.code).toBe(0);
      expect(run.calls).toContainEqual(expect.stringMatching(/^launchctl load /));
      expect(run.calls).toContain('launchctl list com.nerve.server');
    }, TEST_TIMEOUT_MS);
  });
});
