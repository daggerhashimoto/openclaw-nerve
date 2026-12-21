#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────
# Nerve Installer — one-command setup for the Nerve web interface
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh | bash
#
# Or with options:
#   curl -fsSL ... | bash -s -- --dir ~/nerve --version v1.4.4
#   curl -fsSL ... | bash -s -- --dir ~/nerve --branch main
#   curl -fsSL ... | bash -s -- --gateway-url https://gw.example.com --gateway-token <token> --skip-setup
#   curl -fsSL ... | bash -s -- --non-interactive --access-mode local   # agents and scripts
# ──────────────────────────────────────────────────────────────────────
set -euo pipefail

# ── Cleanup trap ──────────────────────────────────────────────────────
TEMP_FILES=()
RWD_PIDS=()

cleanup() {
  # The ${arr[@]+...} form keeps bash 3.2 (macOS /bin/bash) from failing on an
  # empty array under set -u, which would turn exit 0 into exit 1 here.
  # Kill any lingering run_with_dots background processes
  for pid in ${RWD_PIDS[@]+"${RWD_PIDS[@]}"}; do
    kill -0 "$pid" 2>/dev/null && kill "$pid" 2>/dev/null || true
  done
  # Remove temp files and directories (stderr captures, build backups)
  for f in ${TEMP_FILES[@]+"${TEMP_FILES[@]}"}; do
    rm -rf "$f" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ── Defaults ──────────────────────────────────────────────────────────
INSTALL_DIR="${NERVE_INSTALL_DIR:-${HOME}/nerve}"
BRANCH="master"
BRANCH_EXPLICIT=false
VERSION=""
REPO="https://github.com/daggerhashimoto/openclaw-nerve.git"
NODE_MIN=22
SKIP_SETUP=false
DRY_RUN=false
GATEWAY_TOKEN=""
GATEWAY_URL_OVERRIDE=""
ACCESS_MODE=""
NON_INTERACTIVE=false
ENV_MISSING=false
ENV_UNVERIFIED=false
SYSTEMD_UNIT_FILE="/etc/systemd/system/nerve.service"
SYSTEMD_RUN_DIR="/run/systemd/system"
SERVICE_STARTED=false
NERVE_RUNNING=false
SERVICE_INCOMPLETE=false
LAUNCHD_LEGACY=false
START_STEPS=()
LOGS_HINT=""
RESTART_CMD=""
NOT_RUNNING_HEADLINE="Nerve is installed but not running yet."
ROOT_PREFIX="sudo "
if [[ $EUID -eq 0 ]]; then ROOT_PREFIX=""; fi

# ── Colors ────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
ORANGE='\033[38;5;208m'
BOLD='\033[1m'
DIM='\033[2m'
NC='\033[0m'

RAIL="${DIM}│${NC}"

ok()   { echo -e "  ${RAIL}  ${GREEN}✓${NC} $*"; }
warn() { echo -e "  ${RAIL}  ${YELLOW}⚠${NC} $*"; }
fail() { echo -e "  ${RAIL}  ${RED}✗${NC} $*"; }
info() { echo -e "  ${RAIL}  ${CYAN}→${NC} $*"; }
dry()  { echo -e "  ${RAIL}  ${YELLOW}⊘${NC} ${DIM}[dry-run]${NC} $*"; }

# ── Helpers ────────────────────────────────────────────────────────────
# Detect OS family once
IS_MAC=false; IS_DEBIAN=false; IS_FEDORA=false
if [[ "$(uname -s)" == "Darwin" ]]; then IS_MAC=true;
elif command -v apt-get &>/dev/null; then IS_DEBIAN=true;
elif command -v dnf &>/dev/null || command -v yum &>/dev/null; then IS_FEDORA=true; fi

# Display a copy-pasteable command hint
hint() { echo -e "  ${RAIL}"; echo -e "  ${RAIL}  ${BOLD}$1${NC}"; echo -e "  ${RAIL}"; }
cmd()  { echo -e "  ${RAIL}    ${CYAN}\$ $1${NC}"; }

print_deployment_guides() {
  local guides_file="${INSTALL_DIR}/scripts/lib/deployment-guides.json"
  local rendered_guides

  [[ -r "$guides_file" ]] || return 1

  rendered_guides="$(node - "$guides_file" <<'EOF'
const fs = require('node:fs');

const guidesPath = process.argv[2];

try {
  const guides = JSON.parse(fs.readFileSync(guidesPath, 'utf8'));
  if (!Array.isArray(guides)) process.exit(0);

  const rendered = [];
  for (const guide of guides) {
    if (guide && typeof guide.title === 'string' && typeof guide.url === 'string') {
      rendered.push(`     ${guide.title}: ${guide.url}`);
    }
  }

  process.stdout.write(rendered.join('\n'));
} catch {
  process.exit(0);
}
EOF
)" || return 1

  [[ -n "$rendered_guides" ]] || return 1

  echo "     Deployment guides:"
  printf '%s\n' "$rendered_guides"
}

# Check if a port is already in use. Returns 0 if port is free, 1 if occupied.
check_port() {
  local port="$1"
  local host="${2:-}"
  if command -v ss &>/dev/null; then
    # A loopback install can share the port with an unrelated address.
    ss -tlnH "sport = :${port}" 2>/dev/null | awk -v host="$host" '
      !host || NF < 4 || $4 ~ /^(0\.0\.0\.0|\*|\[::\]):/ || index($4, host ":") == 1 {busy=1}
      END {exit !busy}' && return 1
  elif command -v lsof &>/dev/null; then
    lsof -iTCP:"${port}" -sTCP:LISTEN -P -n -Fn 2>/dev/null | awk -v host="$host" '
      /^n/ && (!host || /^n(0\.0\.0\.0|\*|\[::\]):/ || index($0, "n" host ":") == 1) {busy=1}
      END {exit !busy}' && return 1
  elif command -v netstat &>/dev/null; then
    netstat -an 2>/dev/null | awk -v host="$host" -v port="$port" '
      /LISTEN/ && $4 ~ ("[:.]" port "$") && (!host || $4 ~ /^(0\.0\.0\.0|\*|::)[:.]/ || $4 == host ":" port || $4 == host "." port) {busy=1}
      END {exit !busy}' && return 1
  fi
  return 0
}

repo_has_local_changes() {
  local repo_dir="$1" changes
  changes=$(git -C "$repo_dir" status --porcelain --untracked-files=normal 2>/dev/null) || return 1
  # An install from before .gitignore listed start.sh (the macOS launchd wrapper) still has
  # it untracked, and this check runs before the checkout that brings the rule. Edits to a
  # tracked start.sh and any other untracked file still count.
  grep -qv -e '^?? start\.sh$' -e '^$' <<< "$changes"
}

# Run a command as root: directly when the installer is root, otherwise through
# sudo -n. Call can_run_as_root first so sudo never waits on a hidden prompt.
as_root() {
  if [[ $EUID -eq 0 ]]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

# Succeeds when as_root can work. Interactive installs may be asked for the sudo
# password once; non-interactive installs only use passwordless sudo.
can_run_as_root() {
  local reason="${1:-Installing the service}"
  [[ $EUID -eq 0 ]] && return 0
  command -v sudo &>/dev/null || return 1
  sudo -n true &>/dev/null && return 0
  [[ "$INTERACTIVE" == "true" ]] || return 1
  info "${reason} needs sudo, so you may be asked for your password"
  sudo -v < /dev/tty
}

run_as_root_quiet() {
  as_root "$@" >/dev/null 2>&1
}

# Succeeds when systemd is the running init system (the same check as sd_booted).
# A systemctl binary alone is not enough: containers and WSL can ship one without
# systemd running, and every systemctl call then fails.
systemd_running() {
  command -v systemctl &>/dev/null && [[ -d "$SYSTEMD_RUN_DIR" ]]
}

# Value of KEY in Nerve's .env, read the way the server reads it: the server and
# the updater load .env with dotenv, and the script below is dotenv 17's parse()
# (export prefix, spaces around =, inline comments, quotes, CRLF, last one wins).
# Prints nothing when the file or the key is missing.
env_file_value() {
  [[ -f "${INSTALL_DIR}/.env" ]] || return 0
  node - "${INSTALL_DIR}/.env" "$1" <<'EOF' || true
const fs = require('node:fs');
const [file, key] = process.argv.slice(2);
const LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;
const lines = fs.readFileSync(file, 'utf8').replace(/\r\n?/mg, '\n');
let value;
let match;
while ((match = LINE.exec(lines)) !== null) {
  if (match[1] !== key) continue;
  value = (match[2] || '').trim();
  const quote = value[0];
  value = value.replace(/^(['"`])([\s\S]*)\1$/mg, '$2');
  if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
}
if (value !== undefined) process.stdout.write(value);
EOF
}

# Nerve's port, converted the way server/lib/config.ts does it:
# Number(PORT || 3080), so "+4123", "4123.0" and "0x1F90" all count. Prints
# nothing when the server could not be reached on that value: listen() rejects
# anything but an integer up to 65535, and 0 means a random port.
nerve_port() {
  local raw
  raw=$(env_file_value PORT)
  node -e 'const port = Number(process.argv[1] || 3080); if (Number.isInteger(port) && port >= 1 && port <= 65535) process.stdout.write(String(port));' -- "$raw" || true
}

# URL of Nerve's /health endpoint. Mirrors the updater's health check: wildcard
# bind addresses are probed on loopback. Unlike the updater it ignores PORT and
# HOST in its own environment, which the service never sees.
nerve_health_url() {
  local port host
  port=$(nerve_port)
  [[ -n "$port" ]] || return 0
  host=$(env_file_value HOST)
  host="${host#"${host%%[![:space:]]*}"}"
  host="${host%"${host##*[![:space:]]}"}"
  case "$host" in
    ""|0.0.0.0) host="127.0.0.1" ;;
    ::|"[::]") host="[::1]" ;;
    \[*) ;;
    *:*) host="[${host}]" ;;
  esac
  echo "http://${host}:${port}/health"
}

# Quote a path for a command the user is meant to copy and paste.
shell_quote() {
  printf '%q' "$1"
}

# ── Escaping for the service files ───────────────────────────────────
# Paths reach the systemd unit and the launchd plist through these helpers.
# They loop over the characters rather than use ${var//x/y}: bash 5.2 reads &
# in that replacement as the matched text, and quotes and backslashes in it
# behave differently in bash 3.2 (macOS /bin/bash).

# Double every %. systemd reads % as a specifier in User=, Group=,
# WorkingDirectory=, Environment= and ExecStart=, and %% as a literal %
# (systemd.unit(5), "Specifiers").
systemd_escape_specifiers() {
  local s="$1" out="" c i
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    if [[ "$c" == "%" ]]; then out+="%%"; else out+="$c"; fi
  done
  printf '%s' "$out"
}

# One item of a setting that systemd unquotes, such as Environment= or
# ExecStart= (systemd.syntax(7), "Quoting"). An item made only of letters,
# digits and _./:@+,=- stays as it is; anything else is double-quoted, with
# backslashes and double quotes escaped. Control characters are refused before
# this is called (systemd_unit_problem).
systemd_quote() {
  local s="$1" out="" c i
  case "$s" in
    *[![:alnum:]_./:@+,=-]* | '') ;;
    *) printf '%s' "$s"; return 0 ;;
  esac
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    case "$c" in
      '\' | '"') out+="\\${c}" ;;
      *) out+="$c" ;;
    esac
  done
  printf '"%s"' "$out"
}

# An Environment= assignment (systemd.exec(5)): quoted as a whole, with
# specifiers escaped. $ needs nothing, since Environment= does not expand it.
systemd_env() {
  systemd_quote "$1=$(systemd_escape_specifiers "$2")"
}

# Why the systemd unit cannot hold these paths, or nothing when it can. The
# helpers above escape every other character.
#   ExecStart= executable: control characters, quotes and backslashes, which
#     systemd refuses even when escaped (systemd.service(5), "Command lines";
#     string_is_safe() in config_parse_exec()), and *, ? and [ since systemd 262.
#     Also $: systemd runs the path unexpanded but expands $ in argv[0], which
#     is the same path.
#   WorkingDirectory=: line breaks, trailing whitespace and a trailing
#     backslash. The value is used as written, so a line break ends it, the
#     parser strips the whitespace and the backslash joins the next line.
#   Environment=: control characters (systemd.exec(5): "non-printable
#     characters are currently rejected").
systemd_unit_problem() {
  local node_bin="$1" working_dir="$2" home="$3"
  case "$node_bin" in
    *[[:cntrl:]]* | *\"* | *\'* | *\\* | *\** | *\?* | *\[* | *'$'*)
      echo "the Node.js path ${node_bin} contains a control character, a quote, a backslash, *, ?, [ or \$, which systemd cannot run as written"
      return 0 ;;
  esac
  case "$working_dir" in
    *$'\n'* | *$'\r'* | *' ' | *$'\t' | *\\)
      echo "the install directory ${working_dir} contains a line break or ends with whitespace or a backslash, which WorkingDirectory= cannot hold"
      return 0 ;;
  esac
  case "$home" in
    *[[:cntrl:]]*)
      echo "the home directory ${home} contains a control character, which Environment= does not accept"
      return 0 ;;
  esac
}

# Text for a <string> element of the launchd plist: the characters XML gives a
# meaning to are escaped (XML 1.0, section 2.4), and line breaks become
# character references, since a parser turns a literal CR into LF (section
# 2.11). Fails on the control characters XML 1.0 cannot hold at all, which is
# every one but tab, LF, CR and DEL (section 2.2).
xml_escape() {
  local s="$1" out="" c i
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    case "$c" in
      '&') out+='&amp;' ;;
      '<') out+='&lt;' ;;
      '>') out+='&gt;' ;;
      '"') out+='&quot;' ;;
      "'") out+='&apos;' ;;
      $'\n') out+='&#10;' ;;
      $'\r') out+='&#13;' ;;
      $'\t' | $'\177') out+="$c" ;;
      [[:cntrl:]]) return 1 ;;
      *) out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}

# A value for .env that dotenv reads back unchanged: as it is when it holds no
# space, #, quote or backslash, else in the first quote kind it does not hold.
# dotenv expands \n only inside double quotes, so those are used last and only
# without a backslash. Fails on a line break, which would start a new key.
dotenv_quote() {
  local v="$1"
  case "$v" in
    *$'\n'* | *$'\r'*) return 1 ;;
  esac
  if [[ ! "$v" =~ [[:space:]\#\"\'\`\\] ]]; then
    printf '%s' "$v"
  elif [[ "$v" != *"'"* ]]; then
    printf "'%s'" "$v"
  elif [[ "$v" != *'`'* ]]; then
    printf '`%s`' "$v"
  elif [[ "$v" != *'"'* && "$v" != *\\* ]]; then
    printf '"%s"' "$v"
  else
    return 1
  fi
}

# Whether `user` can enter `dir`, run `node` and read the .env in `dir`, which
# a service running as that user needs. Asked as root, so as that user.
user_can_run_from() {
  local user="$1" dir="$2" node="$3"
  local check=(test -x "$dir" -a -x "$node")
  if [[ -f "${dir}/.env" ]]; then
    check=(test -x "$dir" -a -x "$node" -a -r "${dir}/.env")
  fi
  if command -v runuser &>/dev/null; then
    runuser -u "$user" -- "${check[@]}" 2>/dev/null
  elif command -v sudo &>/dev/null; then
    sudo -n -u "$user" -- "${check[@]}" 2>/dev/null
  else
    return 1
  fi
}

# A different service can also answer /health. Check both public endpoints,
# require a fresh process, and reject redirects even when curl considers one successful.
nerve_service_ready() {
  local url="$1" health version
  health=$(curl -q -sf --max-time 5 --max-filesize 16384 -w '\n%{http_code}' "$url") || return 1
  [[ "$health" == *$'\n200' ]] || return 1
  version=$(curl -q -sf --max-time 5 --max-filesize 16384 -w '\n%{http_code}' "${url%/health}/api/version") || return 1
  [[ "$version" == *$'\n200' ]] || return 1
  printf '%s\0%s' "${health%$'\n200'}" "${version%$'\n200'}" | node -e '
    try {
      const [health, version] = require("node:fs").readFileSync(0, "utf8").split("\0").map(s => JSON.parse(s));
      const expected = require("./package.json");
      if (health.status !== "ok" || !Number.isFinite(health.uptime) || health.uptime < 0 ||
          health.uptime > Number(process.argv[1]) || !expected.name || !expected.version ||
          version.name !== expected.name || version.version !== expected.version) process.exit(1);
    } catch { process.exit(1); }
  ' -- "$((SECONDS - SERVICE_START_SECONDS + 2))" || return 1
  if $IS_MAC; then
    if launchctl print "gui/$(id -u)/com.nerve.server" 2>/dev/null | grep -E '^[[:space:]]*state = running$' >/dev/null; then
      return 0
    fi
    # The legacy loader (launchctl load) registers the agent where launchctl print may not see it.
    [[ "$LAUNCHD_LEGACY" == "true" ]] && launchctl list com.nerve.server 2>/dev/null | grep -E '"PID" = [0-9]+;' >/dev/null
  else
    systemctl is-active --quiet nerve.service
  fi
}

# Poll for up to 20 tries or 30 seconds. /health waits up to 3 seconds on the gateway.
wait_for_nerve() {
  local url="$1" deadline=$((SECONDS + 30))
  for _ in $(seq 1 20); do
    nerve_service_ready "$url" && return 0
    (( SECONDS < deadline )) || return 1
    sleep 1
  done
  return 1
}

# Animated dots while a background process runs
# Usage: run_with_dots "message" command arg1 arg2 ...
# Sets RWD_EXIT to the command's exit code after completion.
run_with_dots() {
  local msg="$1"; shift
  local stderr_file
  stderr_file=$(mktemp /tmp/nerve-rwd-XXXXXX)
  TEMP_FILES+=("$stderr_file")
  printf "  ${RAIL}  ${CYAN}→${NC} %s " "$msg"
  "$@" </dev/null 2>"$stderr_file" &
  local pid=$!
  RWD_PIDS+=("$pid")
  while kill -0 "$pid" 2>/dev/null; do
    printf "."
    sleep 1
  done
  if wait "$pid"; then
    RWD_EXIT=0
  else
    RWD_EXIT=$?
  fi
  echo ""
  if [[ $RWD_EXIT -ne 0 && -s "$stderr_file" ]]; then
    echo -e "  ${RAIL}  ${RED}stderr:${NC}"
    while IFS= read -r line; do
      echo -e "  ${RAIL}    ${DIM}${line}${NC}"
    done < "$stderr_file"
  fi
  return $RWD_EXIT
}

# Read the real gateway token. Systemd service file takes priority because
# the gateway process uses its env var over openclaw.json (known 2026.2.19 bug).
detect_gateway_token() {
  local token=""
  # 1. Check systemd service file (source of truth when present)
  local svc_files=(
    "${HOME}/.config/systemd/user/openclaw-gateway.service"
    "/etc/systemd/system/openclaw-gateway.service"
  )
  for svc in "${svc_files[@]}"; do
    if [[ -f "$svc" ]]; then
      token=$(grep -oP 'OPENCLAW_GATEWAY_TOKEN=\K\S+' "$svc" 2>/dev/null || true)
      if [[ -n "$token" ]]; then
        echo "$token"
        return 0
      fi
    fi
  done
  # 2. Fall back to openclaw.json
  local config_file="${HOME}/.openclaw/openclaw.json"
  if [[ -f "$config_file" ]]; then
    token=$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(c.gateway?.auth?.token??"")}catch{}' -- "$config_file" 2>/dev/null || echo "")
    if [[ -n "$token" ]]; then
      echo "$token"
      return 0
    fi
  fi
  echo ""
}

normalize_version_tag() {
  local raw="$1"
  local normalized="${raw#v}"
  if [[ "$normalized" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "v${normalized}"
    return 0
  fi
  return 1
}

github_repo_path_from_url() {
  local url="$1"
  local path=""

  if [[ "$url" =~ ^https://github.com/([^/]+)/([^/]+)(\.git)?/?$ ]]; then
    path="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
  elif [[ "$url" =~ ^git@github.com:([^/]+)/([^/]+)(\.git)?/?$ ]]; then
    path="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
  elif [[ "$url" =~ ^ssh://git@github.com/([^/]+)/([^/]+)(\.git)?/?$ ]]; then
    path="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
  else
    return 1
  fi

  path="${path%.git}"
  echo "$path"
}

fetch_latest_release_tag() {
  local repo_path
  repo_path=$(github_repo_path_from_url "$REPO") || return 1

  local api_url="https://api.github.com/repos/${repo_path}/releases/latest"
  local response
  local token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"

  if [[ -n "$token" ]]; then
    response=$(curl -fsSL \
      -H "Accept: application/vnd.github+json" \
      -H "User-Agent: nerve-installer" \
      -H "Authorization: Bearer ${token}" \
      "$api_url" 2>/dev/null) || return 1
  else
    response=$(curl -fsSL \
      -H "Accept: application/vnd.github+json" \
      -H "User-Agent: nerve-installer" \
      "$api_url" 2>/dev/null) || return 1
  fi

  local tag
  tag=$(printf '%s' "$response" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const j=JSON.parse(d);if(typeof j.tag_name==="string")process.stdout.write(j.tag_name);}catch{}});') || return 1

  normalize_version_tag "$tag" || return 1
}

STAGE_CURRENT=0
STAGE_TOTAL=5
stage() {
  STAGE_CURRENT=$((STAGE_CURRENT + 1))
  if [[ $STAGE_CURRENT -gt 1 ]]; then
    echo -e "  ${RAIL}"
  fi
  echo -e "  ${ORANGE}●${NC} ${ORANGE}${BOLD}${1}${NC}  ${DIM}[${STAGE_CURRENT}/${STAGE_TOTAL}]${NC}"
  echo -e "  ${RAIL}"
}

stage_done() {
  echo -e "  ${RAIL}"
}

# ── Parse args ────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)       [[ $# -ge 2 ]] || { echo "Missing value for --dir"; exit 1; }; INSTALL_DIR="$2"; shift 2 ;;
    --branch)    [[ $# -ge 2 ]] || { echo "Missing value for --branch"; exit 1; }; BRANCH="$2"; BRANCH_EXPLICIT=true; shift 2 ;;
    --version)   [[ $# -ge 2 ]] || { echo "Missing value for --version"; exit 1; }; VERSION="$2"; shift 2 ;;
    --repo)      [[ $# -ge 2 ]] || { echo "Missing value for --repo"; exit 1; }; REPO="$2"; shift 2 ;;
    --skip-setup) SKIP_SETUP=true; shift ;;
    --dry-run)    DRY_RUN=true; shift ;;
    --gateway-token) [[ $# -ge 2 ]] || { echo "Missing value for --gateway-token"; exit 1; }; GATEWAY_TOKEN="$2"; shift 2 ;;
    --gateway-url) [[ $# -ge 2 ]] || { echo "Missing value for --gateway-url"; exit 1; }; GATEWAY_URL_OVERRIDE="$2"; shift 2 ;;
    --access-mode) [[ $# -ge 2 ]] || { echo "Missing value for --access-mode"; exit 1; }; ACCESS_MODE="$2"; shift 2 ;;
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    --help|-h)
      echo "Nerve Installer"
      echo ""
      echo "Options:"
      echo "  --dir <path>         Install directory (default: ~/nerve)"
      echo "  --version <vX.Y.Z>   Install a specific release version"
      echo "  --branch <name>      Install from a branch (dev override; bypasses release mode)"
      echo "  --repo <url>         Git repo URL"
      echo "  --skip-setup         Skip the interactive setup wizard"
      echo "  --gateway-token <t>  Gateway token (for non-interactive installs)"
      echo "  --gateway-url <url>  Gateway URL (for remote/non-interactive installs)"
      echo "  --access-mode <m>    Setup access mode: local|network|custom|tailscale-ip|tailscale-serve"
      echo "  --non-interactive    Never prompt, even in a terminal (for agents and scripts)"
      echo "  --dry-run            Simulate the install without changing anything"
      echo "  --help               Show this help"
      exit 0
      ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

if [[ -n "$VERSION" && "$BRANCH_EXPLICIT" == "true" ]]; then
  fail "Use either --version or --branch, not both"
  exit 1
fi

# A relative --dir or NERVE_INSTALL_DIR would be read again from inside the
# install directory after the cd below, so make it absolute now.
if [[ -z "$INSTALL_DIR" ]]; then
  echo "The install directory cannot be empty"
  exit 1
fi
case "$INSTALL_DIR" in
  /*) ;;
  *) INSTALL_DIR="$(pwd)/${INSTALL_DIR#./}" ;;
esac
INSTALL_DIR="${INSTALL_DIR%/}"
INSTALL_DIR="${INSTALL_DIR:-/}"

normalize_access_mode() {
  case "$1" in
    "") echo "" ;;
    tailscale) echo "tailscale-ip" ;;
    local|network|custom|tailscale-ip|tailscale-serve) echo "$1" ;;
    *)
      fail "Invalid --access-mode: $1"
      echo "  Supported values: local, network, custom, tailscale-ip, tailscale-serve"
      exit 1
      ;;
  esac
}

normalize_gateway_url() {
  local url="$1"

  if command -v node &>/dev/null; then
    node -e 'const input=process.argv[1];try{const u=new URL(input);if(!["http:","https:"].includes(u.protocol))throw new Error("protocol");if(u.search||u.hash)throw new Error("query-or-fragment");process.stdout.write(u.toString().replace(/\/+$/,""));}catch{process.exit(1)}' -- "$url" 2>/dev/null || return 1
  else
    [[ "$url" =~ ^https?://[^[:space:]?#]+$ ]] || return 1
    printf '%s' "${url%/}"
  fi
}

ACCESS_MODE=$(normalize_access_mode "$ACCESS_MODE")

if [[ -n "$GATEWAY_URL_OVERRIDE" ]]; then
  normalized_gateway_url=$(normalize_gateway_url "$GATEWAY_URL_OVERRIDE" || true)
  if [[ -z "$normalized_gateway_url" ]]; then
    fail "Invalid --gateway-url: $GATEWAY_URL_OVERRIDE"
    echo "  Expected an absolute http:// or https:// URL without query or fragment"
    exit 1
  fi
  GATEWAY_URL_OVERRIDE="$normalized_gateway_url"
fi
# The setup wizard started below reads --gateway-url from here. --gateway-token goes
# onto the setup commands themselves, so npm ci and the dependency installs never see it.
export NERVE_INSTALLER_GATEWAY_URL="$GATEWAY_URL_OVERRIDE"

# ── Detect interactive mode ───────────────────────────────────────────
# When piped via curl | bash, stdin is the pipe — but /dev/tty still
# provides access to the controlling terminal for interactive prompts.
# Only treat it as interactive when that controlling terminal is real.
INTERACTIVE=false
if [[ -t 0 ]]; then
  INTERACTIVE=true
elif { tty -s < /dev/tty; } 2>/dev/null; then
  INTERACTIVE=true
fi
# Agents and scripts may run in a pseudo-terminal that nobody answers.
if [[ "$NON_INTERACTIVE" == "true" ]]; then INTERACTIVE=false; fi

# ── Banner ────────────────────────────────────────────────────────────
echo ""
echo -e "  ${ORANGE}██████   █████ ██████████ ███████████   █████   █████ ██████████${NC}"
echo -e "  ${ORANGE}░░██████ ░░███ ░░███░░░░░█░░███░░░░░███ ░░███   ░░███ ░░███░░░░░█${NC}"
echo -e "  ${ORANGE} ░███░███ ░███  ░███  █ ░  ░███    ░███  ░███    ░███  ░███  █ ░${NC}"
echo -e "  ${ORANGE} ░███░░███░███  ░██████    ░██████████   ░███    ░███  ░██████${NC}"
echo -e "  ${ORANGE} ░███ ░░██████  ░███░░█    ░███░░░░░███  ░░███   ███   ░███░░█${NC}"
echo -e "  ${ORANGE} ░███  ░░█████  ░███ ░   █ ░███    ░███   ░░░█████░    ░███ ░   █${NC}"
echo -e "  ${ORANGE} █████  ░░█████ ██████████ █████   █████    ░░███      ██████████${NC}"
echo -e "  ${ORANGE}░░░░░    ░░░░░ ░░░░░░░░░░ ░░░░░   ░░░░░      ░░░      ░░░░░░░░░░${NC}"
echo ""
echo -e "  ${DIM}  Web interface for OpenClaw${NC}"
echo ""
if [[ "$DRY_RUN" == "true" ]]; then
  echo -e "  ${YELLOW}${BOLD}  ⊘  DRY RUN — nothing will be modified${NC}"
  echo ""
fi
echo -e "  ${DIM}│${NC}"

# ── Check: OpenClaw installed ─────────────────────────────────────────
check_openclaw() {
  if command -v openclaw &>/dev/null; then
    local ver
    ver=$(openclaw --version 2>/dev/null | head -1 || echo "unknown")
    ok "OpenClaw found: ${ver}"
    return 0
  fi

  # Check common paths
  local candidates=(
    "${HOME}/.nvm/versions/node/"*/bin/openclaw
    /opt/homebrew/bin/openclaw
    /usr/local/bin/openclaw
    /usr/bin/openclaw
    "${HOME}/.volta/bin/openclaw"
    "${HOME}/.fnm/aliases/default/bin/openclaw"
  )
  for c in "${candidates[@]}"; do
    if [[ -x "$c" ]]; then
      ok "OpenClaw found: ${c}"
      export PATH="$(dirname "$c"):$PATH"
      return 0
    fi
  done

  # A remote gateway (or the Hermes sidecar) needs no OpenClaw on this machine.
  if [[ -n "$GATEWAY_URL_OVERRIDE" ]]; then
    warn "OpenClaw not found on this machine; using the gateway at ${GATEWAY_URL_OVERRIDE}"
    return 0
  fi

  fail "OpenClaw not found"
  echo ""
  hint "Install OpenClaw:"
  cmd "npm install -g openclaw"
  echo ""
  echo -e "  ${RAIL}  ${DIM}Docs: https://github.com/openclaw/openclaw${NC}"
  echo ""
  exit 1
}

# ── Check: Node.js ────────────────────────────────────────────────────
check_node() {
  if ! command -v node &>/dev/null; then
    fail "Node.js not found — version ${NODE_MIN}+ is required"
    echo ""
    hint "Install Node.js via nvm (recommended):"
    cmd "curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash"
    cmd "source ~/.bashrc"
    cmd "nvm install ${NODE_MIN}"
    echo ""
    if $IS_MAC; then
      echo -e "  ${RAIL}  ${DIM}Or via Homebrew: brew install node@${NODE_MIN}${NC}"
    elif $IS_DEBIAN; then
      echo -e "  ${RAIL}  ${DIM}Or via apt: https://deb.nodesource.com${NC}"
    fi
    echo ""
    exit 1
  fi

  local node_ver
  node_ver=$(node -v | sed 's/^v//')
  local node_major
  node_major=$(echo "$node_ver" | cut -d. -f1)

  if [[ "$node_major" -ge "$NODE_MIN" ]]; then
    ok "Node.js v${node_ver} (≥${NODE_MIN} required)"
  else
    fail "Node.js v${node_ver} — version ${NODE_MIN}+ is required"
    echo ""
    # Detect how Node was installed and suggest the right upgrade
    local node_path
    node_path=$(command -v node 2>/dev/null || echo "")
    if [[ "$node_path" == *".nvm/"* ]]; then
      hint "Upgrade via nvm:"
      cmd "nvm install ${NODE_MIN}"
      cmd "nvm use ${NODE_MIN}"
    elif [[ "$node_path" == *"homebrew"* || "$node_path" == *"Cellar"* ]]; then
      hint "Upgrade via Homebrew:"
      cmd "brew install node@${NODE_MIN}"
    elif $IS_DEBIAN; then
      hint "Upgrade via nvm (recommended):"
      cmd "curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash"
      cmd "nvm install ${NODE_MIN}"
    else
      hint "Upgrade Node.js:"
      cmd "nvm install ${NODE_MIN}"
    fi
    echo ""
    exit 1
  fi
}

check_npm() {
  if command -v npm &>/dev/null; then
    ok "npm $(npm -v 2>/dev/null)"
  else
    fail "npm not found — it ships with Node.js"
    echo ""
    hint "Reinstall Node.js to get npm:"
    cmd "nvm install ${NODE_MIN}"
    echo ""
    echo -e "  ${RAIL}  ${DIM}If using a system package, npm may be separate: sudo apt install npm${NC}"
    echo ""
    exit 1
  fi
}

# On macOS, /usr/bin/make, g++ and git are xcrun stubs that exist even without
# the Xcode Command Line Tools; they only work once xcode-select -p succeeds.
mac_clt_missing_for() {
  $IS_MAC || return 1
  [[ "$1" == /usr/bin/* ]] || return 1
  ! xcode-select -p &>/dev/null
}

check_git() {
  local git_bin
  git_bin=$(command -v git 2>/dev/null || true)
  if [[ -n "$git_bin" ]] && ! mac_clt_missing_for "$git_bin"; then
    ok "git $(git --version 2>/dev/null | awk '{print $3}')"
  else
    fail "git not found — required to clone the repo"
    echo ""
    if $IS_MAC; then
      hint "Install git:"
      cmd "xcode-select --install"
      echo -e "  ${RAIL}  ${DIM}Or: brew install git${NC}"
    elif $IS_DEBIAN; then
      hint "Install git:"
      cmd "sudo apt install git"
    elif $IS_FEDORA; then
      hint "Install git:"
      cmd "sudo dnf install git"
    else
      hint "Install git:"
      cmd "sudo apt install git"
      echo -e "  ${RAIL}  ${DIM}Or use your system's package manager${NC}"
    fi
    echo ""
    exit 1
  fi
}

# ── Check: Build tools (needed for node-pty native compilation) ───────
check_build_tools() {
  local make_bin gxx_bin
  make_bin=$(command -v make 2>/dev/null || true)
  gxx_bin=$(command -v g++ 2>/dev/null || true)
  if [[ -n "$make_bin" && -n "$gxx_bin" ]] && ! mac_clt_missing_for "$make_bin" && ! mac_clt_missing_for "$gxx_bin"; then
    ok "Build tools available (make, g++)"
    return 0
  fi

  warn "Build tools (make, g++) not found — required for native modules"

  # Auto-install on Debian/Ubuntu
  if command -v apt-get &>/dev/null; then
    if [[ "$DRY_RUN" == "true" ]]; then
      if [[ $EUID -eq 0 ]]; then
        dry "Would install build-essential via apt"
      else
        dry "Would require manual install: sudo apt install build-essential"
      fi
      return 0
    fi
    if [[ $EUID -eq 0 ]]; then
      run_with_dots "Installing build tools" bash -c "DEBIAN_FRONTEND=noninteractive apt-get update -qq &>/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential &>/dev/null" || true
      if command -v make &>/dev/null && command -v g++ &>/dev/null; then
        ok "Build tools installed"
        return 0
      else
        fail "Failed to install build-essential"
      fi
    else
      warn "Build tools can be auto-installed only when running as root"
      echo ""
      hint "Install build tools:"
      cmd "sudo apt install build-essential"
      echo ""
      exit 1
    fi
  fi

  # Auto-install on macOS via Xcode Command Line Tools
  if [[ "$(uname -s)" == "Darwin" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      dry "Would install Xcode Command Line Tools"
      return 0
    fi
    info "Installing Xcode Command Line Tools (this may take a few minutes)..."
    xcode-select --install 2>/dev/null || true
    # The install is a GUI dialog on this Mac's screen. Without a terminal, nobody here can
    # confirm it, so stop instead of waiting forever.
    if [[ "$INTERACTIVE" != "true" ]]; then
      fail "Xcode Command Line Tools are missing, and their installer needs someone at this Mac"
      info "Accept the Xcode Command Line Tools dialog on this Mac's screen (or run: xcode-select --install), wait for it to finish, then rerun the installer"
      exit 1
    fi
    # Wait for the install to complete — xcode-select --install is async (opens GUI dialog)
    printf "  ${RAIL}  ${CYAN}→${NC} Waiting for Xcode CLT "
    until xcode-select -p &>/dev/null; do
      printf "."
      sleep 5
    done
    echo ""
    if command -v make &>/dev/null; then
      ok "Xcode Command Line Tools installed"
      return 0
    else
      fail "Xcode CLT install did not provide build tools"
    fi
  fi

  # Can't auto-install — tell the user
  echo ""
  echo -e "  Install build tools manually:"
  echo -e "    ${CYAN}Debian/Ubuntu:${NC}  sudo apt install build-essential"
  echo -e "    ${CYAN}Fedora/RHEL:${NC}    sudo dnf groupinstall 'Development Tools'"
  echo -e "    ${CYAN}macOS:${NC}          xcode-select --install"
  echo ""
  exit 1
}

# ── Check: Gateway reachable ──────────────────────────────────────────
check_gateway() {
  local gw_url="${GATEWAY_URL_OVERRIDE:-http://127.0.0.1:18789}"

  # Try to read from openclaw.json when no explicit gateway URL was provided
  local config_file="${HOME}/.openclaw/openclaw.json"
  if [[ -z "$GATEWAY_URL_OVERRIDE" && -f "$config_file" ]]; then
    local port
    port=$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(c.gateway?.port??18789)}catch{console.log(18789)}' -- "$config_file" 2>/dev/null || echo "18789")
    gw_url="http://127.0.0.1:${port}"
  fi

  if curl -sf "${gw_url}/health" &>/dev/null || curl -sf "${gw_url}/" &>/dev/null; then
    ok "OpenClaw gateway reachable at ${gw_url}"
  else
    warn "Gateway not reachable at ${gw_url} — start it with: openclaw gateway start"
  fi

  # Verify auth token exists (needed for .env generation and service connectivity)
  local gw_token="${GATEWAY_TOKEN:-}"
  if [[ -z "$gw_token" ]]; then
    gw_token=$(detect_gateway_token)
  fi
  if [[ -n "$gw_token" ]]; then
    ok "Gateway auth token present"
  else
    warn "No gateway auth token found — run: ${CYAN}openclaw onboard --install-daemon${NC}"
  fi
}

# ── [1/5] Prerequisites ───────────────────────────────────────────────
stage "Prerequisites"

check_node
check_npm
check_git
check_build_tools
check_openclaw
check_gateway

# ── [2/5] Clone or update ────────────────────────────────────────────
stage "Download"

TARGET_REF=""
TARGET_REF_KIND=""
if [[ -n "$VERSION" ]]; then
  if ! TARGET_REF=$(normalize_version_tag "$VERSION"); then
    fail "Invalid --version: ${VERSION} (expected vX.Y.Z)"
    exit 1
  fi
  TARGET_REF_KIND="version"
elif [[ "$BRANCH_EXPLICIT" == "true" ]]; then
  TARGET_REF="$BRANCH"
  TARGET_REF_KIND="branch"
else
  TARGET_REF=$(fetch_latest_release_tag || true)
  if [[ -n "$TARGET_REF" ]]; then
    TARGET_REF_KIND="release"
  else
    TARGET_REF="$BRANCH"
    TARGET_REF_KIND="branch-fallback"
    warn "Could not resolve latest GitHub release — falling back to branch ${BRANCH}"
  fi
fi

if [[ "$TARGET_REF_KIND" == "release" || "$TARGET_REF_KIND" == "version" ]]; then
  info "Using ref ${TARGET_REF} (${TARGET_REF_KIND})"
else
  info "Using ref ${TARGET_REF} (${TARGET_REF_KIND})"
fi

if [[ "$DRY_RUN" == "true" ]]; then
  if [[ -d "$INSTALL_DIR/.git" ]]; then
    dry "Would update existing installation in ${INSTALL_DIR}"
    dry "Would warn before overwriting local repo changes"
    dry "Would checkout ${TARGET_REF}"
  else
    dry "Would clone ${REPO}"
    dry "Would checkout ${TARGET_REF}"
    dry "Would install to ${INSTALL_DIR}"
  fi
else
  if [[ -d "$INSTALL_DIR/.git" ]]; then
    if repo_has_local_changes "$INSTALL_DIR"; then
      warn "Existing installation has local repo changes"
      info "Updating will discard tracked edits in ${INSTALL_DIR}"
      if [[ "$INTERACTIVE" == "true" ]]; then
        printf "  ${RAIL}  ${YELLOW}?${NC} Continue and overwrite local changes? (y/N) "
        if read -r answer < /dev/tty 2>/dev/null; then
          if [[ "$(echo "$answer" | tr "[:upper:]" "[:lower:]")" != "y" ]]; then
            fail "Aborted to avoid overwriting local changes"
            exit 1
          fi
        else
          fail "Cannot confirm destructive update safely"
          exit 1
        fi
      else
        fail "Refusing to overwrite a dirty install in non-interactive mode"
        info "Commit, stash, or back up ${INSTALL_DIR}, then rerun the installer"
        exit 1
      fi
    fi

    cd "$INSTALL_DIR"

    if [[ "$TARGET_REF_KIND" == "branch" || "$TARGET_REF_KIND" == "branch-fallback" ]]; then
      # An explicit refspec: a shallow clone's single-branch fetch would only fill FETCH_HEAD.
      run_with_dots "Fetching ${TARGET_REF}" git fetch origin "+refs/heads/${TARGET_REF}:refs/remotes/origin/${TARGET_REF}" -q
      run_with_dots "Checking out ${TARGET_REF}" git checkout -B "$TARGET_REF" "origin/${TARGET_REF}" --force -q
      run_with_dots "Resetting to origin/${TARGET_REF}" git reset --hard "origin/${TARGET_REF}" -q
    else
      run_with_dots "Fetching tags" git fetch --tags origin -q
      run_with_dots "Checking out ${TARGET_REF}" git checkout --force "$TARGET_REF" -q
    fi

    ok "Updated to ${TARGET_REF}"
  else
    if [[ "$TARGET_REF_KIND" == "branch" || "$TARGET_REF_KIND" == "branch-fallback" ]]; then
      run_with_dots "Cloning Nerve" git clone --branch "$TARGET_REF" --depth 1 -q "$REPO" "$INSTALL_DIR"
    else
      run_with_dots "Cloning Nerve" git clone --depth 1 -q "$REPO" "$INSTALL_DIR"
      cd "$INSTALL_DIR"
      run_with_dots "Fetching tags" git fetch --tags origin -q
      run_with_dots "Checking out ${TARGET_REF}" git checkout --force "$TARGET_REF" -q
    fi
    ok "Cloned to ${INSTALL_DIR}"
  fi

  cd "$INSTALL_DIR"
  INSTALL_DIR="$(pwd)"
fi

# ── [3/5] Install & Build ────────────────────────────────────────────
stage "Install & Build"

if [[ "$DRY_RUN" == "true" ]]; then
  dry "Would run: npm ci"
  dry "Would run: npm run build"
  dry "Would run: npm run skills:install"
else
  npm_log=$(mktemp /tmp/nerve-npm-install-XXXXXX)

  # --include=dev: a NODE_ENV=production in the caller's shell would leave out the build tools.
  if run_with_dots "Installing dependencies" bash -c 'npm ci --include=dev --loglevel=error > "$1" 2>&1' _ "$npm_log"; then
    ok "Dependencies installed"

    # Back up existing build outputs for rollback on failure
    BUILD_BACKUP=""
    if [[ -d dist || -d server-dist ]]; then
      BUILD_BACKUP=$(mktemp -d /tmp/nerve-build-backup-XXXXXX)
      TEMP_FILES+=("$BUILD_BACKUP")
      [[ -d dist ]] && cp -a dist "$BUILD_BACKUP/dist"
      [[ -d server-dist ]] && cp -a server-dist "$BUILD_BACKUP/server-dist"
    fi
  else
    fail "npm ci failed"
    echo ""
    # Show the last meaningful lines
    echo -e "  ${RAIL}  ${DIM}── Last 10 lines ──${NC}"
    tail -10 "$npm_log" | while IFS= read -r line; do
      echo -e "  ${RAIL}  ${DIM}${line}${NC}"
    done
    echo -e "  ${RAIL}  ${DIM}── Full log: ${npm_log} ──${NC}"
    echo ""
    # Detect common failure patterns and suggest fixes
    if grep -qi 'EACCES\|permission denied' "$npm_log"; then
      hint "Permissions issue — try installing Node via nvm instead of system packages:"
      cmd "curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash"
      cmd "nvm install ${NODE_MIN}"
      echo -e "  ${RAIL}  ${DIM}nvm installs to your home directory — no sudo needed${NC}"
    elif grep -qi 'node-gyp\|gyp ERR\|make.*Error\|g++.*not found\|cc.*not found' "$npm_log"; then
      hint "Native module compilation failed — install build tools:"
      if $IS_MAC; then
        cmd "xcode-select --install"
      elif $IS_DEBIAN; then
        cmd "sudo apt install build-essential"
      elif $IS_FEDORA; then
        cmd "sudo dnf groupinstall 'Development Tools'"
      else
        cmd "sudo apt install build-essential"
      fi
    elif grep -qi 'ERESOLVE\|peer dep\|could not resolve' "$npm_log"; then
      hint "Dependency conflict — try with a clean slate:"
      cmd "rm -rf node_modules package-lock.json"
      cmd "npm install"
    else
      hint "Troubleshooting:"
      echo -e "  ${RAIL}  ${DIM}1. Check the full log: cat ${npm_log}${NC}"
      echo -e "  ${RAIL}  ${DIM}2. Ensure Node ${NODE_MIN}+ and build tools are installed${NC}"
      echo -e "  ${RAIL}  ${DIM}3. Try: rm -rf node_modules && npm install${NC}"
    fi
    echo ""
    exit 1
  fi

  build_log=$(mktemp /tmp/nerve-build-XXXXXX)

  if run_with_dots "Building project" bash -c 'npm run build > "$1" 2>&1' _ "$build_log"; then
    ok "Client and server built"
  else
    fail "Build failed"
    # Rollback to previous build output if available
    if [[ -n "${BUILD_BACKUP:-}" ]]; then
      rm -rf dist server-dist 2>/dev/null
      [[ -d "$BUILD_BACKUP/dist" ]] && cp -a "$BUILD_BACKUP/dist" dist
      [[ -d "$BUILD_BACKUP/server-dist" ]] && cp -a "$BUILD_BACKUP/server-dist" server-dist
      warn "Restored previous build output"
    fi
    echo ""
    echo -e "  ${RAIL}  ${DIM}── Last 10 lines ──${NC}"
    tail -10 "$build_log" | while IFS= read -r line; do
      echo -e "  ${RAIL}  ${DIM}${line}${NC}"
    done
    echo -e "  ${RAIL}  ${DIM}── Full log: ${build_log} ──${NC}"
    echo ""
    hint "Troubleshooting:"
    echo -e "  ${RAIL}  ${DIM}1. Check the full log: cat ${build_log}${NC}"
    echo -e "  ${RAIL}  ${DIM}2. Try rebuilding: npm run build${NC}"
    echo ""
    exit 1
  fi

  # Clean up temp logs on success
  rm -f "$npm_log" "$build_log" 2>/dev/null

  # ── Download speech model (for local voice input) ──────────────────
  # Keep installer bootstrap in sync with UI/server default (multilingual base).
  WHISPER_MODEL_DIR="${HOME}/.nerve/models"
  WHISPER_MODEL_KEY="base"
  if [[ -f .env ]]; then
    EXISTING_WHISPER_MODEL=$(grep -E '^WHISPER_MODEL=' .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' || true)
    if [[ -n "$EXISTING_WHISPER_MODEL" ]]; then
      WHISPER_MODEL_KEY="$EXISTING_WHISPER_MODEL"
    fi
  fi

  # Normalize .env value: trim whitespace, strip inline comments and wrapping quotes.
  WHISPER_MODEL_KEY=$(printf '%s' "$WHISPER_MODEL_KEY" | sed -E 's/[[:space:]]+#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//')
  if [[ "$WHISPER_MODEL_KEY" =~ ^\".*\"$ || "$WHISPER_MODEL_KEY" =~ ^\'.*\'$ ]]; then
    WHISPER_MODEL_KEY="${WHISPER_MODEL_KEY:1:${#WHISPER_MODEL_KEY}-2}"
  fi
  WHISPER_MODEL_KEY=$(printf '%s' "$WHISPER_MODEL_KEY" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' | tr '[:upper:]' '[:lower:]')

  WHISPER_MODEL_SIZE="75MB"
  case "$WHISPER_MODEL_KEY" in
    tiny.en)  WHISPER_MODEL_FILE="ggml-tiny.en.bin" ; WHISPER_MODEL_SIZE="75MB" ;;
    base.en)  WHISPER_MODEL_FILE="ggml-base.en.bin" ; WHISPER_MODEL_SIZE="142MB" ;;
    small.en) WHISPER_MODEL_FILE="ggml-small.en.bin"; WHISPER_MODEL_SIZE="466MB" ;;
    tiny)     WHISPER_MODEL_FILE="ggml-tiny.bin"    ; WHISPER_MODEL_SIZE="75MB" ;;
    base)     WHISPER_MODEL_FILE="ggml-base.bin"    ; WHISPER_MODEL_SIZE="142MB" ;;
    small)    WHISPER_MODEL_FILE="ggml-small.bin"   ; WHISPER_MODEL_SIZE="466MB" ;;
    *)
      warn "Unknown WHISPER_MODEL='${WHISPER_MODEL_KEY}' in .env — defaulting to base"
      WHISPER_MODEL_KEY="base"
      WHISPER_MODEL_FILE="ggml-base.bin"
      WHISPER_MODEL_SIZE="142MB"
      ;;
  esac

  WHISPER_MODEL_PATH="${WHISPER_MODEL_DIR}/${WHISPER_MODEL_FILE}"
  WHISPER_MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL_FILE}"

  if [[ -f "$WHISPER_MODEL_PATH" ]]; then
    ok "Speech model already downloaded (${WHISPER_MODEL_KEY})"
  else
    mkdir -p "$WHISPER_MODEL_DIR"
    if run_with_dots "Downloading speech model ${WHISPER_MODEL_KEY} (${WHISPER_MODEL_SIZE})" bash -c 'curl -fsSL -o "$1" "$2" 2>/dev/null' _ "$WHISPER_MODEL_PATH" "$WHISPER_MODEL_URL"; then
      ok "Speech model ready (${WHISPER_MODEL_KEY})"
    else
      warn "Speech model download failed — local STT may fail unless STT_PROVIDER=openai with OPENAI_API_KEY"
      rm -f "$WHISPER_MODEL_PATH" 2>/dev/null
    fi
  fi

  # Check for ffmpeg (needed for voice input)
  if ! command -v ffmpeg &>/dev/null; then
    if $IS_MAC; then
      warn "ffmpeg not found (needed for voice input)"
      hint "Install with:"
      cmd "brew install ffmpeg"
    elif $IS_DEBIAN; then
      if can_run_as_root "Installing ffmpeg"; then
        if run_with_dots "Installing ffmpeg" run_as_root_quiet env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg; then
          ok "ffmpeg installed"
        else
          warn "ffmpeg install failed (voice input may not work)"
        fi
      else
        warn "ffmpeg not found (needed for voice input) and root access is unavailable"
        hint "Install with:"
        cmd "${ROOT_PREFIX}apt-get install -y ffmpeg"
      fi
    elif $IS_FEDORA; then
      # Top-level code, not a function, so a plain assignment: `local` here is a bash error.
      pkg_mgr="dnf"
      command -v dnf &>/dev/null || pkg_mgr="yum"
      if can_run_as_root "Installing ffmpeg"; then
        if run_with_dots "Installing ffmpeg" run_as_root_quiet "$pkg_mgr" install -y -q ffmpeg; then
          ok "ffmpeg installed"
        else
          warn "ffmpeg install failed (voice input may not work)"
        fi
      else
        warn "ffmpeg not found (needed for voice input) and root access is unavailable"
        hint "Install with:"
        cmd "${ROOT_PREFIX}${pkg_mgr} install -y ffmpeg"
      fi
    fi
  fi

  # ── Install the bundled agent skills ───────────────────────────────
  # Into OpenClaw's shared skills directory, so every agent has them. A step of its
  # own, because a rerun with an existing .env never reaches the setup wizard.
  # Releases before the skills:install script copy the skills in their own setup step.
  if ! node -e 'process.exit(require("./package.json").scripts?.["skills:install"] ? 0 : 1)' 2>/dev/null; then
    info "This release installs the bundled agent skills during setup"
  elif ! npm run --silent skills:install; then
    warn "Could not install the bundled agent skills. Run: npm run skills:install"
  fi
fi

# ── Auto-generate .env from OpenClaw gateway config ───────────────────
generate_env_from_gateway() {
  # Already have an .env? Don't overwrite.
  if [[ -f .env ]]; then
    ok "Existing .env found — keeping current configuration"
    return 0
  fi

  local gw_token="${GATEWAY_TOKEN:-}"
  local gw_url="${GATEWAY_URL_OVERRIDE:-}"
  local gw_port="18789"
  local config_file="${HOME}/.openclaw/openclaw.json"

  # Read token from systemd/config if no --gateway-token was passed
  if [[ -z "$gw_token" ]]; then
    gw_token=$(detect_gateway_token)
  fi
  if [[ -z "$gw_url" && -f "$config_file" ]]; then
    gw_port=$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(c.gateway?.port??18789)}catch{console.log(18789)}' -- "$config_file" 2>/dev/null || echo "18789")
    gw_url="http://127.0.0.1:${gw_port}"
  fi
  if [[ -z "$gw_url" ]]; then
    gw_url="http://127.0.0.1:${gw_port}"
  fi

  if [[ -n "$gw_token" ]]; then
    local nerve_port=3080
    if ! check_port "$nerve_port"; then
      if [[ "$INTERACTIVE" != "true" ]]; then
        fail "Port ${nerve_port} is already in use. Set a different PORT in .env or free the port."
        exit 1
      else
        warn "Port ${nerve_port} is already in use"
        while true; do
          printf "  ${RAIL}  ${CYAN}→${NC} Enter an available port: "
          if ! read -r nerve_port < /dev/tty 2>/dev/null; then
            fail "Cannot read from terminal"
            exit 1
          fi
          if [[ ! "$nerve_port" =~ ^[1-9][0-9]*$ ]] || (( 10#$nerve_port < 1 || 10#$nerve_port > 65535 )); then
            warn "Invalid port number"
            continue
          fi
          if check_port "$nerve_port"; then
            break
          fi
          warn "Port ${nerve_port} is also in use"
        done
      fi
    fi
    local env_url env_token env_tmp
    if ! env_url=$(dotenv_quote "$gw_url") || ! env_token=$(dotenv_quote "$gw_token"); then
      fail "The gateway URL or token contains a line break or every kind of quote, which .env cannot hold"
      exit 1
    fi
    # mktemp creates the file 0600, so the token is never world-readable, even briefly.
    env_tmp=$(mktemp .env.tmp.XXXXXX)
    TEMP_FILES+=("$env_tmp")
    printf 'GATEWAY_URL=%s\nGATEWAY_TOKEN=%s\nPORT=%s\n' "$env_url" "$env_token" "$nerve_port" > "$env_tmp"
    chmod 600 "$env_tmp"
    mv -f "$env_tmp" .env
    ok "Generated .env from OpenClaw gateway config"
  else
    warn "Cannot auto-generate .env — no gateway token found"
    warn "Run: ${CYAN}npm run setup${NC} to configure manually"
    ENV_MISSING=true
  fi
}

# ── [4/5] Configure ──────────────────────────────────────────────────
stage "Configure"

if [[ "$DRY_RUN" == "true" ]]; then
  if [[ "$SKIP_SETUP" == "true" ]]; then
    dry "Would skip setup wizard (--skip-setup)"
  elif [[ -n "$ACCESS_MODE" ]]; then
    dry "Would run non-interactive setup wizard (--defaults --access-mode ${ACCESS_MODE})"
  else
    dry "Would launch interactive setup wizard"
    dry "Would prompt for: gateway token, port, TTS config"
  fi
  if [[ -n "$GATEWAY_URL_OVERRIDE" ]]; then
    dry "Would write GATEWAY_URL=${GATEWAY_URL_OVERRIDE}"
  fi
else
  if [[ "$SKIP_SETUP" == "true" ]]; then
    if [[ -f .env ]]; then
      ok "Skipping setup (--skip-setup flag, .env exists)"
    else
      info "Skipping wizard — generating .env from gateway config..."
      generate_env_from_gateway
    fi
  else
    if [[ -f .env ]]; then
      if [[ "$INTERACTIVE" == "true" && -z "$ACCESS_MODE" ]]; then
        ok "Existing .env found"
        printf "  ${RAIL}  ${YELLOW}?${NC} Run setup wizard anyway? (y/N) "
        if read -r answer < /dev/tty 2>/dev/null; then
          if [[ "$(echo "$answer" | tr "[:upper:]" "[:lower:]")" == "y" ]]; then
            echo ""
            # Ctrl+C at a prompt (130) is the operator's choice, not a failure.
            setup_status=0
            NERVE_INSTALLER=1 NERVE_INSTALLER_GATEWAY_TOKEN="$GATEWAY_TOKEN" npm run setup < /dev/tty 2>/dev/null || setup_status=$?
            if [[ "$setup_status" -eq 130 ]]; then
              info "Setup cancelled. Keeping the existing configuration."
            elif [[ "$setup_status" -ne 0 ]]; then
              warn "Setup wizard failed (no TTY?) — run ${CYAN}npm run setup${NC} manually"
            fi
          else
            ok "Keeping existing configuration"
          fi
        else
          warn "Cannot read input — run ${CYAN}npm run setup${NC} manually to reconfigure"
        fi
      else
        ok "Existing .env found — keeping current configuration"
      fi
    elif [[ -n "$ACCESS_MODE" ]]; then
      # No .env yet. Older releases do not check the default port in unattended setup.
      bind_host=""
      if [[ "$ACCESS_MODE" == local || "$ACCESS_MODE" == tailscale-serve || "$ACCESS_MODE" == custom ]]; then
        bind_host="127.0.0.1"
      elif [[ "$ACCESS_MODE" == tailscale-ip ]] && ! node -e '
        try {
          const status = require("node:child_process").execFileSync("tailscale", ["status", "--json"], { timeout: 3000, stdio: "pipe" });
          const ips = JSON.parse(status).Self?.TailscaleIPs;
          process.exit(Array.isArray(ips) && ips.some(ip => typeof ip === "string" && require("node:net").isIPv4(ip.trim())) ? 0 : 1);
        } catch { process.exit(1); }
      '; then
        # Without a tailnet IPv4 address the setup wizard falls back to local.
        bind_host="127.0.0.1"
      fi
      if ! check_port 3080 "$bind_host"; then
        fail "Port 3080 is already in use. Set a different PORT in .env or free the port."
        exit 1
      fi
      info "Explicit access mode requested — running non-interactive setup wizard..."
      NERVE_INSTALLER=1 NERVE_INSTALLER_GATEWAY_TOKEN="$GATEWAY_TOKEN" npm run setup -- --defaults --access-mode "$ACCESS_MODE" || {
        fail "Setup failed for --access-mode ${ACCESS_MODE}"
        exit 1
      }
    elif [[ "$INTERACTIVE" == "true" ]]; then
      # The wizard's exit code tells Ctrl+C at a prompt (130) from a failure.
      setup_status=0
      NERVE_INSTALLER=1 NERVE_INSTALLER_GATEWAY_TOKEN="$GATEWAY_TOKEN" npm run setup < /dev/tty || setup_status=$?
      if [[ "$setup_status" -eq 130 ]]; then
        warn "Setup cancelled. Nerve is built but not configured, and was not started."
        printf '  %b  %b→%b Run: %s\n' "$RAIL" "$CYAN" "$NC" "cd $(shell_quote "$INSTALL_DIR") && npm run setup"
        exit 130
      elif [[ "$setup_status" -ne 0 ]]; then
        warn "Setup wizard failed. Writing .env from the gateway settings without checking the token..."
        generate_env_from_gateway
        if [[ "$ENV_MISSING" != "true" ]]; then
          ENV_UNVERIFIED=true
        fi
      fi
    else
      info "Non-interactive mode — generating .env from gateway config..."
      generate_env_from_gateway
    fi
  fi

  # A retained .env or an older release's wizard may still specify all interfaces.
  if [[ "$ACCESS_MODE" == "tailscale-serve" && -f .env ]]; then
    serve_host=$(env_file_value HOST)
    if [[ "${serve_host:-127.0.0.1}" != "127.0.0.1" ]]; then
      fail "Tailscale Serve needs HOST=127.0.0.1. Check Serve and the HOST setting in .env before starting Nerve."
      exit 1
    fi
  fi
fi

# ── [5/5] Systemd service ────────────────────────────────────────────
stage "Service"

setup_systemd() {
  local service_file="$SYSTEMD_UNIT_FILE"
  local node_bin
  node_bin=$(command -v node)
  local working_dir="$INSTALL_DIR"

  local node_dir
  node_dir=$(dirname "${node_bin}")

  # Run as the installing user (who has openclaw config)
  local install_user="${SUDO_USER:-${USER:-$(id -un)}}"
  local install_home="${HOME}"
  
  # If running via sudo, get the real user's home (no eval — safe from injection)
  if [[ -n "${SUDO_USER:-}" ]]; then
    if command -v getent &>/dev/null; then
      install_home=$(getent passwd "${SUDO_USER}" | cut -d: -f6)
    elif command -v dscl &>/dev/null; then
      install_home=$(dscl . -read "/Users/${SUDO_USER}" NFSHomeDirectory 2>/dev/null | awk '{print $2}')
    else
      install_home=$(awk -F: -v user="${SUDO_USER}" '$1 == user {print $6}' /etc/passwd)
    fi
    # Fallback if all lookups returned empty
    if [[ -z "$install_home" ]]; then
      install_home="/home/${SUDO_USER}"
    fi
  fi
  
  # Fallback: Detect from openclaw binary location (handles root installs where openclaw is in /home/user)
  # Note: glob may match multiple users — picks first (alphabetical)
  if [[ "${install_user}" == "root" ]]; then
    local openclaw_bin
    openclaw_bin=$(command -v openclaw 2>/dev/null || echo "")
    if [[ -z "$openclaw_bin" ]]; then
      # Check common nvm locations
      for candidate in /home/*/.nvm/versions/node/*/bin/openclaw; do
        if [[ -x "$candidate" ]]; then
          openclaw_bin="$candidate"
          break
        fi
      done
    fi
    
    if [[ -n "$openclaw_bin" ]]; then
      # Extract user from path like /home/username/.nvm/...
      if [[ "$openclaw_bin" =~ ^/home/([^/]+)/ ]]; then
        local detected_user="${BASH_REMATCH[1]}"
        # A root-owned install (/root/nerve, a 0600 .env) cannot run as another user.
        if user_can_run_from "$detected_user" "$working_dir" "$node_bin"; then
          install_user="$detected_user"
          install_home="/home/$detected_user"
          info "Detected openclaw owner: ${detected_user}"
        else
          warn "Detected openclaw owner ${detected_user} cannot read ${working_dir}; the service runs as root"
        fi
      fi
    fi
  fi

  # Refuse the few characters a unit cannot hold before anything is written, so
  # an existing unit, and the service it runs, are left as they are.
  local unit_problem
  unit_problem=$(systemd_unit_problem "$node_bin" "$working_dir" "$install_home")
  if [[ -n "$unit_problem" ]]; then
    warn "Not installing the systemd service: ${unit_problem}"
    SERVICE_INCOMPLETE=true
    if [[ -f "$service_file" ]]; then
      NOT_RUNNING_HEADLINE="Nerve was updated, but nerve.service was not restarted."
    fi
    START_STEPS=("cd $(shell_quote "$working_dir") && npm start")
    return 0
  fi

  local install_group=""
  install_group=$(id -gn "$install_user" 2>/dev/null || true)

  local tmp_service
  tmp_service=$(mktemp /tmp/nerve.service.XXXXXX)
  TEMP_FILES+=("$tmp_service")

  {
    printf '%s\n' '[Unit]'
    printf '%s\n' 'Description=Nerve - OpenClaw Web UI'
    printf '%s\n' 'After=network.target'
    printf '\n'
    printf '%s\n' '[Service]'
    printf '%s\n' 'Type=simple'
    printf 'User=%s\n' "$(systemd_escape_specifiers "$install_user")"
    if [[ -n "$install_group" ]]; then
      printf 'Group=%s\n' "$(systemd_escape_specifiers "$install_group")"
    fi
    printf 'WorkingDirectory=%s\n' "$(systemd_escape_specifiers "$working_dir")"
    printf 'ExecStart=%s server-dist/index.js\n' "$(systemd_quote "$(systemd_escape_specifiers "$node_bin")")"
    printf '%s\n' '# .env is deliberately not loaded by systemd: the server loads it from'
    printf '%s\n' '# WorkingDirectory with dotenv, as it does under launchd. systemd parses .env'
    printf '%s\n' '# differently, and its values would win because dotenv never overrides them.'
    printf '%s\n' 'Environment=NODE_ENV=production'
    printf 'Environment=%s\n' "$(systemd_env HOME "$install_home")"
    printf 'Environment=%s\n' "$(systemd_env PATH "${node_dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")"
    printf '%s\n' 'Restart=on-failure'
    printf '%s\n' 'RestartSec=5'
    printf '\n'
    printf '%s\n' '[Install]'
    printf '%s\n' 'WantedBy=multi-user.target'
  } > "$tmp_service"

  local unit_existed=false unit_installed=false
  if [[ -f "$service_file" ]]; then unit_existed=true; fi
  if can_run_as_root; then
    if [[ $EUID -ne 0 ]]; then
      info "Using sudo to install ${service_file} and (re)start nerve.service"
    fi
    if as_root install -m 0644 "$tmp_service" "$service_file"; then
      unit_installed=true
    else
      warn "Could not write ${service_file}"
    fi
  else
    warn "Could not get root access, so the systemd service was not installed"
  fi

  RESTART_CMD="${ROOT_PREFIX}systemctl restart nerve.service"
  if [[ "$unit_installed" == "true" ]]; then
    LOGS_HINT="${ROOT_PREFIX}journalctl -u nerve.service -n 50 --no-pager"
    if [[ -f "${working_dir}/.env" ]]; then
      SERVICE_START_SECONDS=$SECONDS
      if run_with_dots "Starting systemd service" as_root bash -c "systemctl daemon-reload && systemctl enable nerve.service &>/dev/null && systemctl restart nerve.service"; then
        info "Systemd accepted the start request. Checking Nerve..."
        SERVICE_STARTED=true
      else
        warn "Systemd service failed to start"
        SERVICE_INCOMPLETE=true
        NOT_RUNNING_HEADLINE="The Nerve service failed to start."
        # The unit on disk may be newer than what systemd has loaded (the combined
        # command can fail at any step), so the retry reloads before it restarts.
        START_STEPS=("${ROOT_PREFIX}systemctl daemon-reload" "$RESTART_CMD")
      fi
    else
      if as_root bash -c "systemctl daemon-reload && systemctl enable nerve.service &>/dev/null"; then
        ok "Systemd service installed (not started yet: .env is missing)"
      else
        warn "Systemd service installed but could not be enabled"
      fi
      START_STEPS=("cd $(shell_quote "$working_dir") && npm run setup" "$RESTART_CMD")
    fi
  else
    # Keep the unit somewhere that survives a reboot so the commands below stay valid.
    local saved_unit="${HOME}/.nerve/nerve.service"
    mkdir -p "$(dirname "$saved_unit")"
    cp "$tmp_service" "$saved_unit"
    info "Saved the service unit to ${saved_unit}"
    SERVICE_INCOMPLETE=true
    if [[ "$unit_existed" == "true" ]]; then
      # The old unit, and a service it may still be running, were left untouched.
      NOT_RUNNING_HEADLINE="Nerve was updated, but nerve.service was not restarted."
    fi
    START_STEPS=()
    if [[ ! -f "${working_dir}/.env" ]]; then
      START_STEPS+=("cd $(shell_quote "$working_dir") && npm run setup")
    fi
    START_STEPS+=(
      "${ROOT_PREFIX}install -m 0644 $(shell_quote "$saved_unit") $(shell_quote "$service_file")"
      "${ROOT_PREFIX}systemctl daemon-reload"
      "${ROOT_PREFIX}systemctl enable nerve.service"
      "$RESTART_CMD"
    )
  fi
  info "Service user: ${install_user}"
}

setup_launchd() {
  local node_bin
  node_bin=$(command -v node)
  local working_dir="$INSTALL_DIR"
  local plist_dir="${HOME}/Library/LaunchAgents"
  local plist_file="${plist_dir}/com.nerve.server.plist"
  local start_script="${working_dir}/start.sh"

  # Escape the plist's paths before anything is written, so a path it cannot
  # hold leaves the agent's files as they are.
  local xml_start xml_dir xml_path xml_log
  if ! xml_start=$(xml_escape "$start_script") || ! xml_dir=$(xml_escape "$working_dir") \
      || ! xml_path=$(xml_escape "$(dirname "${node_bin}"):/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin") \
      || ! xml_log=$(xml_escape "${working_dir}/nerve.log"); then
    warn "Not installing the launchd service: ${working_dir} or ${node_bin} contains a control character a property list cannot hold"
    SERVICE_INCOMPLETE=true
    if [[ -f "$plist_file" ]]; then
      NOT_RUNNING_HEADLINE="Nerve was updated, but the launchd service was not restarted."
    fi
    START_STEPS=("cd $(shell_quote "$working_dir") && npm start")
    return 0
  fi

  # Stop the agent being replaced only now, so a refused path leaves it running.
  local uid
  uid=$(id -u)
  if [[ -f "$plist_file" ]]; then
    if launchctl bootout "gui/${uid}/com.nerve.server" 2>/dev/null; then
      # bootout returns before launchd has removed the job; bootstrap fails with EIO until it has.
      local tries
      for tries in 1 2 3 4 5 6 7 8 9 10; do
        launchctl print "gui/${uid}/com.nerve.server" &>/dev/null || break
        sleep 0.5
      done
    else
      # stop alone would let KeepAlive start it again at once.
      launchctl unload "$plist_file" 2>/dev/null || launchctl stop com.nerve.server 2>/dev/null || true
    fi
  fi

  mkdir -p "$plist_dir"

  # Create a wrapper script that launches the built server from the install dir.
  # server/lib/config.ts loads .env at runtime, so the wrapper should not source it
  # directly (raw .env values are dotenv-compatible but not necessarily shell-safe).
  # The plist sets PATH in EnvironmentVariables, but the wrapper also needs
  # to find node if run manually. Bake the current node path as a fallback.
  local node_dir_quoted
  node_dir_quoted=$(shell_quote "$(dirname "${node_bin}")")
  cat > "$start_script" <<STARTEOF
#!/bin/bash
# Nerve start wrapper: .env is loaded by the Node server at runtime.
SCRIPT_DIR="\$(cd "\$(dirname "\$0")" && pwd)"
cd "\${SCRIPT_DIR}"
NODE_DIR=${node_dir_quoted}
export PATH="\${NODE_DIR}:\${PATH}"
export NODE_ENV=production
exec node "\${SCRIPT_DIR}/server-dist/index.js"
STARTEOF
  chmod +x "$start_script"

  cat > "$plist_file" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nerve.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml_start}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml_dir}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml_path}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml_log}</string>
  <key>StandardErrorPath</key>
  <string>${xml_log}</string>
</dict>
</plist>
EOF

  if [[ -f "${working_dir}/.env" ]]; then
    # launchctl bootstrap (modern) with fallback to load (legacy)
    SERVICE_START_SECONDS=$SECONDS
    if launchctl bootstrap "gui/${uid}" "$plist_file" 2>/dev/null; then
      info "launchd accepted the start request. Checking Nerve..."
      info "Nerve will start automatically on login"
      SERVICE_STARTED=true
    elif launchctl load "$plist_file" 2>/dev/null; then
      LAUNCHD_LEGACY=true
      info "launchd accepted the start request (legacy loader). Checking Nerve..."
      info "Nerve will start automatically on login"
      SERVICE_STARTED=true
    else
      warn "launchd plist created at ${plist_file}, but it could not be loaded"
      SERVICE_INCOMPLETE=true
      START_STEPS=("launchctl load $(shell_quote "$plist_file")")
    fi
  else
    ok "launchd service installed (not started yet: .env is missing)"
    START_STEPS=(
      "cd $(shell_quote "$working_dir") && npm run setup"
      "launchctl bootstrap gui/${uid} $(shell_quote "$plist_file")"
    )
  fi
  if [[ "$SERVICE_STARTED" == "true" ]]; then
    LOGS_HINT="tail -n 50 $(shell_quote "${working_dir}/nerve.log")"
    RESTART_CMD="launchctl kickstart -k gui/${uid}/com.nerve.server"
  fi
  echo ""
  info "Manage:"
  echo "    launchctl stop com.nerve.server"
  echo "    launchctl start com.nerve.server"
  echo "    launchctl unload $(shell_quote "$plist_file")"
  echo ""
}

if [[ "$(uname -s)" == "Darwin" ]]; then
  # ── macOS: launchd service ──────────────────────────────────────────
  plist_check="${HOME}/Library/LaunchAgents/com.nerve.server.plist"
  if [[ "$DRY_RUN" == "true" ]]; then
    if [[ -f "$plist_check" ]]; then
      dry "launchd service already exists — would restart it"
    else
      dry "Would create launchd service (~/Library/LaunchAgents/com.nerve.server.plist)"
    fi
  else
    echo -e "${BOLD}  Service${NC}"
    echo ""
    if [[ -f "$plist_check" ]]; then
      info "Updating existing launchd service..."
      setup_launchd
    elif [[ "$INTERACTIVE" == "true" ]]; then
      printf "  ${RAIL}  ${YELLOW}?${NC} Install as a launchd service (starts on login)? (Y/n) "
      if read -r answer < /dev/tty 2>/dev/null; then
        if [[ "$(echo "$answer" | tr "[:upper:]" "[:lower:]")" != "n" ]]; then
          setup_launchd
        else
          ok "Skipped the launchd service"
          START_STEPS=("cd $(shell_quote "$INSTALL_DIR") && npm start")
        fi
      else
        info "Cannot read input — installing launchd service by default"
        setup_launchd
      fi
    else
      info "Installing launchd service..."
      setup_launchd
    fi
    echo ""
  fi
elif systemd_running; then
  if [[ "$DRY_RUN" == "true" ]]; then
    if [[ -f "$SYSTEMD_UNIT_FILE" ]]; then
      dry "Service already exists — would restart it"
    else
      dry "Would prompt to install systemd service"
      dry "Would create ${SYSTEMD_UNIT_FILE}"
      dry "Would enable and start the service"
    fi
  else
    echo -e "${BOLD}  Systemd service${NC}"
    echo ""
    if [[ -f "$SYSTEMD_UNIT_FILE" ]]; then
      # No separate stop: setup_systemd restarts the unit in place, or leaves it
      # untouched when it lacks root, so the service is never left stopped.
      info "Updating existing systemd service..."
      setup_systemd
    elif [[ "$INTERACTIVE" == "true" ]]; then
      printf "  ${RAIL}  ${YELLOW}?${NC} Install as a systemd service? (Y/n) "
      if read -r answer < /dev/tty 2>/dev/null; then
        if [[ "$(echo "$answer" | tr "[:upper:]" "[:lower:]")" != "n" ]]; then
          setup_systemd
        else
          ok "Skipped the systemd service"
          START_STEPS=("cd $(shell_quote "$INSTALL_DIR") && npm start")
        fi
      else
        info "Cannot read input — installing systemd service by default"
        setup_systemd
      fi
    else
      info "Non-interactive mode: installing the systemd service"
      setup_systemd
    fi
    echo ""
  fi
elif [[ "$DRY_RUN" == "true" ]]; then
  dry "systemd is not running: would print how to start Nerve manually"
else
  warn "systemd is not running on this host, so Nerve was not installed as a service"
  START_STEPS=("cd $(shell_quote "$INSTALL_DIR") && npm start")
fi

if [[ "$SERVICE_STARTED" == "true" ]]; then
  health_url=$(nerve_health_url)
  if [[ -z "$health_url" ]]; then
    NOT_RUNNING_HEADLINE="PORT in .env ($(env_file_value PORT)) is not a usable port (use 1 to 65535)."
    warn "$NOT_RUNNING_HEADLINE"
    SERVICE_INCOMPLETE=true
    START_STEPS=("cd $(shell_quote "$INSTALL_DIR") && npm run setup" "$RESTART_CMD")
  elif run_with_dots "Waiting for Nerve to respond" wait_for_nerve "$health_url"; then
    ok "Nerve is responding at ${health_url}"
    NERVE_RUNNING=true
  else
    warn "Could not verify the newly installed Nerve service. Check for a port conflict and review the service logs."
    SERVICE_INCOMPLETE=true
    NOT_RUNNING_HEADLINE="Could not confirm this version of Nerve at ${health_url}."
    START_STEPS=("$RESTART_CMD")
  fi
fi

# What to say when .env holds a gateway token that the setup wizard never checked.
print_unverified_token_notice() {
  echo -e "     ${YELLOW}${BOLD}Nerve is configured with a gateway token that was never verified.${NC}"
  printf '     Run %b%s%b to check it.\n' "$CYAN" "cd $(shell_quote "$INSTALL_DIR") && npm run setup" "$NC"
}

# ── Done ──────────────────────────────────────────────────────────────
echo -e "  ${RAIL}"
echo -e "  ${GREEN}●${NC} ${GREEN}${BOLD}Done${NC}"
echo ""

# Detect port from .env
local_port=$(nerve_port)
local_port="${local_port:-3080}"

if [[ "$DRY_RUN" == "true" ]]; then
  echo -e "     ${YELLOW}${BOLD}⊘  Dry run complete — nothing was modified${NC}"
  echo ""
  echo -e "     ${DIM}Run without --dry-run to install for real.${NC}"
else
  # Setup's origin for this machine comes first: ALLOWED_ORIGINS lists the only
  # origins besides loopback that the /ws upgrade accepts, so a URL on any other
  # address loads the page but never connects.
  local_url=$(env_file_value ALLOWED_ORIGINS | cut -d, -f1 | tr -d '[:space:]')
  if [[ -z "$local_url" ]]; then
    # Otherwise use the actual IP if HOST is 0.0.0.0 (network mode)
    host_val=$(env_file_value HOST)
    if [[ "$host_val" == "0.0.0.0" ]]; then
      detected_ip=$(hostname -I 2>/dev/null | awk '{print $1}' || ipconfig getifaddr en0 2>/dev/null || echo "")
      local_url="http://${detected_ip:-localhost}:${local_port}"
    else
      local_url="http://localhost:${local_port}"
    fi
  fi

  if [[ "$NERVE_RUNNING" == "true" ]]; then
    url_len=${#local_url}
    # Box must fit both the header text and the URL, with breathing room
    header_len=29
    url_line_len=$((url_len + 4))
    if [[ $header_len -gt $url_line_len ]]; then
      box_inner=$((header_len + 4))
    else
      box_inner=$((url_line_len + 4))
    fi

    echo ""
    if [[ "$ENV_UNVERIFIED" == "true" ]]; then
      print_unverified_token_notice
    else
      echo -e "     ${GREEN}${BOLD}✅ Nerve installed!${NC}"
    fi
    echo ""
    echo -e "     ${ORANGE}╭$(printf '─%.0s' $(seq 1 $box_inner))╮${NC}"
    echo -e "     ${ORANGE}│${NC}$(printf ' %.0s' $(seq 1 $box_inner))${ORANGE}│${NC}"
    echo -e "     ${ORANGE}│${NC}  ${BOLD}Open Nerve in your browser:${NC}$(printf ' %.0s' $(seq 1 $((box_inner - 29))))${ORANGE}│${NC}"
    echo -e "     ${ORANGE}│${NC}  ${CYAN}${BOLD}→ ${local_url}${NC}$(printf ' %.0s' $(seq 1 $((box_inner - url_len - 4))))${ORANGE}│${NC}"
    echo -e "     ${ORANGE}│${NC}$(printf ' %.0s' $(seq 1 $box_inner))${ORANGE}│${NC}"
    echo -e "     ${ORANGE}╰$(printf '─%.0s' $(seq 1 $box_inner))╯${NC}"
    echo ""
    print_deployment_guides || true
    echo ""
    printf '     %bDirectory:  cd %s%b\n' "$DIM" "$(shell_quote "$INSTALL_DIR")" "$NC"
    if $IS_MAC; then
      echo -e "     ${DIM}Restart:   launchctl stop com.nerve.server && launchctl start com.nerve.server${NC}"
      printf '     %bLogs:      tail -f %s%b\n' "$DIM" "$(shell_quote "${INSTALL_DIR}/nerve.log")" "$NC"
    else
      echo -e "     ${DIM}Restart:   ${ROOT_PREFIX}systemctl restart nerve.service${NC}"
      echo -e "     ${DIM}Logs:      ${ROOT_PREFIX}journalctl -u nerve.service -f${NC}"
    fi
  else
    echo ""
    echo -e "     ${YELLOW}${BOLD}${NOT_RUNNING_HEADLINE}${NC}"
    if [[ "$ENV_UNVERIFIED" == "true" ]]; then
      print_unverified_token_notice
    fi
    if [[ -n "$LOGS_HINT" ]]; then
      echo ""
      echo "     Check the logs:"
      # printf, not echo -e: the commands may hold backslashes from shell_quote.
      printf '       %b%s%b\n' "$CYAN" "$LOGS_HINT" "$NC"
    fi
    if [[ -n "${START_STEPS[@]+x}" && ${#START_STEPS[@]} -gt 0 ]]; then
      echo ""
      echo "     Start it with:"
      for step in "${START_STEPS[@]}"; do
        printf '       %b%s%b\n' "$CYAN" "$step" "$NC"
      done
    fi
    echo ""
    echo -e "     Once it is running, open ${CYAN}${BOLD}${local_url}${NC}"
    echo ""
    print_deployment_guides || true
    echo ""
    printf '     %bDirectory:  cd %s%b\n' "$DIM" "$(shell_quote "$INSTALL_DIR")" "$NC"
  fi
fi
echo ""

# Exit code reflects actual readiness
if [[ "$DRY_RUN" == "true" ]]; then
  exit 0
fi

if [[ "$ENV_MISSING" == "true" ]] || [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  warn "Install complete but Nerve is not fully configured"
  printf '  %b  %b→%b Run: %s\n' "$RAIL" "$CYAN" "$NC" "cd $(shell_quote "$INSTALL_DIR") && npm run setup"
  exit 2
fi
if [[ "$SERVICE_INCOMPLETE" == "true" ]]; then
  exit 2
fi
if [[ "$ENV_UNVERIFIED" == "true" ]]; then
  exit 2
fi
exit 0
