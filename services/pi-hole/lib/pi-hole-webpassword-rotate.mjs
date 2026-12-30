/**
 * One-shot Pi-hole admin password rotation.
 *
 * Command: hdc run service pi-hole maintain -- --only webpassword [--dry-run]
 *
 * Order:
 * 1. Read-only preflight on every Pi-hole and the homepage host.
 * 2. Save the new password to <KEY>_NEXT with setSecretConfirmed.
 * 3. Set and verify each Pi-hole through the v6 API. The main vault key still holds the old password.
 * 4. Update and verify homepage, including the running container.
 * 5. Save the new password to the main key, then delete the pending key and the homepage backup.
 *
 * The pending key is written before any host change so a crash still leaves the new password
 * recoverable. The main key stays on the old value until both Pi-holes and homepage accept the
 * new password. A homepage failure can then be rerun: the widget file still holds a password
 * the vault knows, and the pending key still holds the new one.
 *
 * Pi-hole v6 password changes go through the guest API. `pihole setpassword` is not used:
 * with no argument it reads stdin, then `setFTLConfigValue` runs
 * `pihole-FTL --config webserver.api.password <password>`, which puts the password in argv.
 * Pi-hole v5 is refused because `pihole -a -p` has the same argv exposure.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { devNull } from "node:os";
import { stderr as errout } from "node:process";

import { parseIpv4FromIpConfig } from "hdc/package/lxc-network.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { join } from "node:path";

import { instanceLetterFromSystemId, normalizePiHoleConfig, resolvePiHoleDeployments } from "./deployments.mjs";
import { webPasswordVaultKey } from "./inventory.mjs";
import { readVaultSecret } from "../../../infrastructure/proxmox/lib/lxc-root-password.mjs";
import { resolvePveSshForHost } from "../../../infrastructure/proxmox/lib/proxmox-pve-ssh.mjs";
import { composeDir } from "../../homepage/lib/homepage-render.mjs";
import { resolveHomepageDeployments } from "../../homepage/lib/deployments.mjs";
import { piholeInstanceEnvSlug, piholeWidgetSettings } from "../../homepage/lib/homepage-pihole-widget.mjs";

/** Same options as `sshRemote` / `pctExec` in hdc/package/pve-pct-remote.mjs. */
export const PVE_SSH_OPTS = Object.freeze([
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  `UserKnownHostsFile=${devNull}`,
  "-o",
  "ConnectTimeout=15",
  "-o",
  "ServerAliveInterval=30",
  "-o",
  "ServerAliveCountMax=6",
]);

const SHELL_PATH_EXPORT = [
  'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"',
  // Tests set HDC_ROTATE_BIN so the real script can find a stand-in pihole, docker, or curl.
  // SSH does not forward this variable, so a live guest keeps the normal PATH.
  'if test -n "${HDC_ROTATE_BIN:-}"; then PATH="$HDC_ROTATE_BIN:$PATH"; fi',
].join("\n");

const PASSWORD_ALPHABET = [
  ..."ABCDEFGHJKLMNPQRSTUVWXYZ",
  ..."abcdefghijkmnopqrstuvwxyz",
  ..."23456789",
].join("");

/** FTL allows this many password checks in one second. The next check in that second is 429. */
export const MAX_PASSWORD_ATTEMPTS_PER_SECOND = 3;

export const PASSWORD_CONSUMERS = Object.freeze([
  {
    id: "pi-hole-runtime",
    detail:
      "Pi-hole query, group/list/client sync, deploy, and configure read HDC_PIHOLE_WEBPASSWORD (or webpassword_vault_key) at run time. They pick up the new vault value after the main key is saved.",
  },
  {
    id: "homepage-widget",
    detail:
      "Homepage Pi-hole widgets read HOMEPAGE_VAR_PIHOLE_<LETTER>_KEY from the homepage .env. That value is the admin web password injected from the vault, not a separate app password. This rotation updates only those KEY lines and recreates the homepage container so the new env_file is loaded.",
  },
  {
    id: "pi-hole-plaintext-fallback",
    detail:
      "defaults.pihole.webpassword is used only when the vault key is missing. After the vault main key holds the new password, the vault value wins. A leftover plain-text value is stale and is not rewritten by this rotation.",
  },
  {
    id: "uptime-kuma",
    detail:
      "Uptime Kuma example monitors the Pi-hole admin URL over HTTP and does not store the admin password.",
  },
  {
    id: "gatus",
    detail: "Gatus example checks Pi-hole DNS on port 53 and does not store the admin password.",
  },
  {
    id: "not-present",
    detail:
      "No nebula-sync, gravity-sync, or Pi-hole exporter package in this repo reads the admin password.",
  },
]);

/** @type {Map<string, number>} */
const lastProbeAt = new Map();

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {string} line
 */
function defaultLog(line) {
  errout.write(`[hdc] pi-hole maintain: ${line}\n`);
}

/**
 * POSIX single-quote. Safe for a remote `bash -lc` payload.
 * @param {string} value
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Strong password safe in YAML, env files, and shell. Callers must not log it.
 */
export function generatePiHoleWebPassword() {
  const bytes = randomBytes(32);
  let out = "";
  for (const byte of bytes) out += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
  return out;
}

/**
 * @param {string[]} secrets
 * @param {unknown} value
 */
export function redactText(value, secrets) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) text = text.split(secret).join("[redacted]");
  }
  return text;
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Homepage widget keys for every Pi-hole deployment. A system id that is not
 * `pi-hole-<letter>` is an error: dropping it would let homepage checks pass with nothing to check.
 * @param {{ systemId: string }[]} targets
 */
export function homepageKeyNames(targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error("no Pi-hole deployments to map onto homepage widget keys");
  }
  const keys = [];
  for (const target of targets) {
    const letter = instanceLetterFromSystemId(String(target.systemId ?? ""));
    const slug = letter ? piholeInstanceEnvSlug(letter) : "";
    if (!letter || !slug) {
      throw new Error(`${target.systemId}: system id is not pi-hole-<letter>; homepage widget key cannot be mapped`);
    }
    keys.push(`HOMEPAGE_VAR_PIHOLE_${slug}_KEY`);
  }
  return keys;
}

/**
 * Read the installed core version from `pihole -v`.
 * Core v6.4.2 prints either `Core version is v6.4.2 (Latest: v6.7)` or, when a
 * component is not on master, a `Core` line followed by `Version is v6.4.2`.
 * The Latest value, and the Web and FTL versions, are ignored. Pi-hole v5 prints
 * `Pi-hole version is v5.18.4`. `pihole -v` is not run when the versions cache is
 * missing, because version.sh then runs `pihole updatechecker` and writes that file.
 * The whole version output is read before parsing so `pipefail` cannot fail on an early exit.
 */
const PIHOLE_CORE_VERSION_CHECK = [
  'versions_file="/etc/pihole/versions"',
  // Tests point this at a fixture. SSH does not forward the variable.
  'if test -n "${HDC_PIHOLE_VERSIONS:-}"; then versions_file="$HDC_PIHOLE_VERSIONS"; fi',
  'if ! test -f "$versions_file"; then',
  '  echo "Pi-hole versions file is missing" >&2',
  "  exit 2",
  "fi",
  'version_text="$(pihole -v 2>/dev/null || true)"',
  "core=\"$(printf '%s\\n' \"$version_text\" | awk '",
  "  function installed(line, prefix,    value, n, parts) {",
  "    value = line",
  "    sub(\"^[[:space:]]*\" prefix, \"\", value)",
  "    sub(/ \\(Latest:.*$/, \"\", value)",
  "    n = split(value, parts, /[[:space:]]+/)",
  "    return parts[n]",
  "  }",
  "  /^[[:space:]]*Core version is / { core = installed($0, \"Core version is \"); next }",
  "  /^[[:space:]]*Pi-hole version is / { core = installed($0, \"Pi-hole version is \"); next }",
  "  $0 == \"Core\" { in_core = 1; next }",
  "  in_core && /^[[:space:]]*Version is / { core = installed($0, \"Version is \"); in_core = 0; next }",
  "  $0 == \"Web\" || $0 == \"FTL\" { in_core = 0 }",
  "  END { print core }",
  "')\"",
  'case "$core" in',
  "  v6*) ;;",
  '  v5*) echo "Pi-hole v5 cannot set the admin password without putting it in the process list" >&2; exit 2 ;;',
  '  *) echo "unsupported Pi-hole core ${core:-unknown}" >&2; exit 2 ;;',
  "esac",
].join("\n");

const GUEST_API_HELPERS = [
  "json_escape() {",
  "  local LC_ALL=C s c out i code",
  "  s=$(cat)",
  "  out='\"'",
  "  for ((i = 0; i < ${#s}; i++)); do",
  "    c=${s:i:1}",
  '    case "$c" in',
  `      '"') out+='\\"' ;;`,
  `      '\\') out+="\\\\\\\\" ;;`,
  `      $'\\n') out+='\\n' ;;`,
  `      $'\\r') out+='\\r' ;;`,
  `      $'\\t') out+='\\t' ;;`,
  "      *)",
  `        printf -v code '%d' "'$c"`,
  '        if test "$code" -lt 32; then',
  `          printf -v c '\\\\u%04x' "$code"`,
  "        fi",
  '        out+="$c"',
  "        ;;",
  "    esac",
  "  done",
  "  out+='\"'",
  `  printf '%s' "$out"`,
  "}",
  "",
  "api_base() {",
  "  # Live guests use the local Pi-hole API. Tests set HDC_ROTATE_API; SSH does not forward it.",
  `  printf '%s' "\${HDC_ROTATE_API:-http://127.0.0.1}"`,
  "}",
  "",
  "# curl config is stdin, so the session id and the request body path stay off argv.",
  "curl_api() {",
  '  local method="$1" path="$2" body="$3" sid="$4" out="$5"',
  "  {",
  `    printf 'silent\\n'`,
  `    printf 'show-error\\n'`,
  `    printf 'url = "%s%s"\\n' "$(api_base)" "$path"`,
  `    printf 'request = "%s"\\n' "$method"`,
  `    printf 'header = "Accept: application/json"\\n'`,
  `    printf 'header = "Content-Type: application/json"\\n'`,
  '    if test -n "$sid"; then',
  `      printf 'header = "X-FTL-SID: %s"\\n' "$sid"`,
  "    fi",
  '    if test -n "$body"; then',
  `      printf 'data-binary = "@%s"\\n' "$body"`,
  "    fi",
  `    printf 'output = "%s"\\n' "$out"`,
  `    printf 'write-out = "%%{http_code}"\\n'`,
  "  } | curl -K -",
  "}",
  "",
  "json_sid() {",
  `  sed -n 's/.*"sid"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$1" | head -n 1`,
  "}",
  "",
  "json_true() {",
  `  grep -Eq "\\"$2\\"[[:space:]]*:[[:space:]]*true" "$1"`,
  "}",
].join("\n");

/**
 * Read-only guest check: Pi-hole v6 and curl. v5 is refused because its password
 * command puts the password in argv.
 */
export function piHolePreflightScript() {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    'if ! command -v curl >/dev/null; then echo "curl is not installed" >&2; exit 2; fi',
    "command -v pihole >/dev/null",
    PIHOLE_CORE_VERSION_CHECK,
    'printf "core=%s\\n" "$core"',
  ].join("\n");
}

/**
 * Set the v6 admin password through the local API.
 * Stdin is the password that currently logs in, then the new password.
 * Neither password nor the session id is passed as an argument.
 */
export function piHoleSetPasswordScript() {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    'if ! command -v curl >/dev/null; then echo "curl is not installed" >&2; exit 2; fi',
    "command -v pihole >/dev/null",
    PIHOLE_CORE_VERSION_CHECK,
    "IFS= read -r LOGIN_PW",
    "IFS= read -r NEW_PW",
    'test -n "$LOGIN_PW"',
    'test -n "$NEW_PW"',
    "umask 077",
    'TMP="$(mktemp -d)"',
    "trap 'rm -rf \"$TMP\"' EXIT",
    GUEST_API_HELPERS,
    'printf \'{"password":%s}\' "$(printf \'%s\' "$LOGIN_PW" | json_escape)" > "$TMP/login.json"',
    "attempt=0",
    "code=000",
    'while test "$attempt" -lt 6; do',
    "  attempt=$((attempt + 1))",
    '  code="$(curl_api POST /api/auth "$TMP/login.json" "" "$TMP/login.out" || true)"',
    '  if test "$code" != 429; then break; fi',
    "  sleep 1",
    "done",
    'if test "$code" != 200 || ! json_true "$TMP/login.out" valid; then',
    '  echo "API login failed" >&2',
    "  exit 3",
    "fi",
    'if grep -q "app-password correct" "$TMP/login.out"; then',
    '  echo "login used an app password session" >&2',
    "  exit 3",
    "fi",
    'SID="$(json_sid "$TMP/login.out")"',
    'test -n "$SID"',
    'printf \'{"config":{"webserver":{"api":{"password":%s}}}}\' "$(printf \'%s\' "$NEW_PW" | json_escape)" > "$TMP/patch.json"',
    "attempt=0",
    "code=000",
    'while test "$attempt" -lt 6; do',
    "  attempt=$((attempt + 1))",
    '  code="$(curl_api PATCH /api/config "$TMP/patch.json" "$SID" "$TMP/patch.out" || true)"',
    '  if test "$code" != 429; then break; fi',
    "  sleep 1",
    "done",
    'if test "$code" != 200; then',
    '  if grep -q "environment variables" "$TMP/patch.out"; then',
    '    echo "password is set by an environment variable and cannot be changed through the API" >&2',
    '  elif grep -q "read-only mode" "$TMP/patch.out"; then',
    '    echo "Pi-hole config is read-only" >&2',
    '  elif grep -q "app session" "$TMP/patch.out"; then',
    '    echo "app password session cannot change the web password" >&2',
    "  else",
    '    echo "API password change failed" >&2',
    "  fi",
    "  curl_api DELETE /api/auth \"\" \"$SID\" \"$TMP/logout.out\" >/dev/null || true",
    "  exit 4",
    "fi",
    // FTL ends sessions when the password changes, so a failed logout after success is fine.
    'curl_api DELETE /api/auth "" "$SID" "$TMP/logout.out" >/dev/null || true',
    'printf "password=set\\n"',
  ].join("\n");
}

/**
 * @param {string} composePath
 */
function composePresentCheck(composePath) {
  return [
    `COMPOSE=${shellQuote(composePath)}`,
    'if ! test -f "$COMPOSE/compose.yaml" && ! test -f "$COMPOSE/docker-compose.yml" && ! test -f "$COMPOSE/compose.yml"; then',
    '  echo "homepage compose file is missing" >&2',
    "  exit 6",
    "fi",
  ];
}

/**
 * Read-only homepage preflight. Stdin is the current password, then the pending password.
 * Each widget key must exist exactly once and match one of those passwords.
 * @param {string} composePath
 * @param {string[]} keyNames
 */
export function homepagePreflightScript(composePath, keyNames) {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    ...composePresentCheck(composePath),
    'ENV="$COMPOSE/.env"',
    'test -d "$COMPOSE"',
    'test -f "$ENV"',
    "command -v docker >/dev/null",
    "IFS= read -r PW",
    "IFS= read -r PENDING || true",
    `KEYS=${shellQuote(keyNames.join(" "))}`,
    'test -n "$KEYS"',
    "for key in $KEYS; do",
    '  count="$(grep -c "^${key}=" "$ENV" || true)"',
    '  if test "$count" != 1; then',
    '    echo "homepage key $key must exist exactly once" >&2',
    "    exit 4",
    "  fi",
    '  line="$(grep "^${key}=" "$ENV")"',
    '  value="${line#*=}"',
    '  if test "$value" != "$PW" && { test -z "$PENDING" || test "$value" != "$PENDING"; }; then',
    '    echo "homepage widget key is not the current web password" >&2',
    "    exit 5",
    "  fi",
    "done",
    'printf "homepage=ready\\n"',
  ].join("\n");
}

/**
 * Write the new homepage widget keys. Password arrives on stdin.
 * Backup mode is 600, or the original mode when that mode is stricter.
 * Does not recreate the container.
 * @param {string} composePath
 * @param {string} backupName
 * @param {string[]} keyNames
 */
export function homepageWriteScript(composePath, backupName, keyNames) {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    ...composePresentCheck(composePath),
    'ENV="$COMPOSE/.env"',
    'test -f "$ENV"',
    `BACKUP="$COMPOSE/${backupName}"`,
    "IFS= read -r PW",
    'test -n "$PW"',
    'OWNER="$(stat -c "%u:%g" "$ENV")"',
    'MODE="$(stat -c "%a" "$ENV")"',
    'if test ! -e "$BACKUP"; then',
    '  cp -p "$ENV" "$BACKUP"',
    '  BACKUP_MODE=600',
    '  if test "$MODE" -lt 600 && test $((8#$MODE & ~8#600)) -eq 0; then BACKUP_MODE="$MODE"; fi',
    '  chmod "$BACKUP_MODE" "$BACKUP"',
    "fi",
    'TMP="$(mktemp "$COMPOSE/.env.hdc-rotate.XXXXXX")"',
    'trap \'rm -f "$TMP"\' EXIT',
    `KEYS=${shellQuote(keyNames.join(" "))}`,
    'while IFS= read -r line || test -n "$line"; do',
    '  name="${line%%=*}"',
    "  matched=0",
    "  for key in $KEYS; do",
    '    if test "$name" = "$key"; then matched=1; break; fi',
    "  done",
    '  if test "$matched" = 1; then',
    '    printf "%s=%s\\n" "$name" "$PW"',
    "  else",
    '    printf "%s\\n" "$line"',
    "  fi",
    'done < "$ENV" > "$TMP"',
    "for key in $KEYS; do",
    '  count="$(grep -c "^${key}=" "$TMP" || true)"',
    '  test "$count" = 1',
    "done",
    'chown "$OWNER" "$TMP" || true',
    'chmod "$MODE" "$TMP"',
    'mv "$TMP" "$ENV"',
    "trap - EXIT",
    'chmod "$MODE" "$ENV"',
    'printf "homepage=written\\n"',
  ].join("\n");
}

/**
 * Recreate the homepage container so env_file is loaded again. No build and no pull.
 * @param {string} composePath
 */
export function homepageRecreateScript(composePath) {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    ...composePresentCheck(composePath),
    'cd "$COMPOSE"',
    "docker compose up -d --no-deps --force-recreate homepage",
    'printf "homepage=recreated\\n"',
  ].join("\n");
}

/**
 * Wait until homepage is running and healthy or answering, then compare the .env
 * keys and the container environment with the password on stdin. Prints only match or mismatch.
 * @param {string} composePath
 * @param {string[]} keyNames
 */
export function homepageVerifyScript(composePath, keyNames) {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    ...composePresentCheck(composePath),
    'ENV="$COMPOSE/.env"',
    'test -f "$ENV"',
    "IFS= read -r PW",
    'test -n "$PW"',
    "umask 077",
    'TMP="$(mktemp -d)"',
    "trap 'rm -rf \"$TMP\"' EXIT",
    "ready=0",
    // Bound the wait by elapsed time so the script finishes inside the SSH timeout.
    // Each round can spend 2s in curl plus 1s of sleep.
    "deadline=$((SECONDS + 45))",
    'while test "$SECONDS" -lt "$deadline"; do',
    '  running="$(docker inspect -f "{{.State.Running}}" homepage 2>/dev/null || true)"',
    '  health="$(docker inspect -f "{{if .State.Health}}{{.State.Health.Status}}{{end}}" homepage 2>/dev/null || true)"',
    '  if test "$running" = true && { test -z "$health" || test "$health" = healthy; }; then ready=1; break; fi',
    '  if test "$running" = true && docker inspect -f "{{range .NetworkSettings.Ports}}{{.}}{{end}}" homepage >/dev/null 2>&1; then',
    '    if curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:3000/; then ready=1; break; fi',
    "  fi",
    "  sleep 1",
    "done",
    'if test "$ready" != 1; then',
    '  echo "homepage container is not running" >&2',
    "  exit 7",
    "fi",
    'docker inspect -f "{{range .Config.Env}}{{println .}}{{end}}" homepage > "$TMP/container.env"',
    `KEYS=${shellQuote(keyNames.join(" "))}`,
    "for key in $KEYS; do",
    '  count="$(grep -c "^${key}=" "$ENV" || true)"',
    '  if test "$count" != 1; then echo "mismatch" ; exit 3; fi',
    '  line="$(grep "^${key}=" "$ENV")"',
    '  value="${line#*=}"',
    '  if test "$value" != "$PW"; then echo "mismatch"; exit 3; fi',
    '  ccount="$(grep -c "^${key}=" "$TMP/container.env" || true)"',
    '  if test "$ccount" != 1; then echo "mismatch"; exit 3; fi',
    '  cline="$(grep "^${key}=" "$TMP/container.env")"',
    '  cvalue="${cline#*=}"',
    '  if test "$cvalue" != "$PW"; then echo "mismatch"; exit 3; fi',
    "done",
    'printf "match\\n"',
  ].join("\n");
}

/**
 * List leftover homepage password backups. Prints file names only.
 * @param {string} composePath
 */
export function homepageListBackupsScript(composePath) {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    `COMPOSE=${shellQuote(composePath)}`,
    'test -d "$COMPOSE"',
    "shopt -s nullglob",
    'for backup in "$COMPOSE"/.env.hdc-pihole-webpassword-*; do',
    '  printf "%s\\n" "${backup##*/}"',
    "done",
  ].join("\n");
}

/**
 * Delete every homepage password backup in the compose directory.
 * @param {string} composePath
 */
export function homepageDeleteBackupsScript(composePath) {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    `COMPOSE=${shellQuote(composePath)}`,
    'test -d "$COMPOSE"',
    "shopt -s nullglob",
    "count=0",
    'for backup in "$COMPOSE"/.env.hdc-pihole-webpassword-*; do',
    '  rm -f -- "$backup"',
    "  count=$((count + 1))",
    "done",
    "left=0",
    'for backup in "$COMPOSE"/.env.hdc-pihole-webpassword-*; do',
    "  left=$((left + 1))",
    '  printf "%s\\n" "${backup##*/}" >&2',
    "done",
    'if test "$left" != 0; then',
    '  echo "homepage password backups remain" >&2',
    "  exit 8",
    "fi",
    'printf "backups_removed=%s\\n" "$count"',
  ].join("\n");
}

/**
 * @param {string} user
 * @param {string} host
 * @param {string} remoteCommand
 */
export function pveSshArgv(user, host, remoteCommand) {
  return ["ssh", ...PVE_SSH_OPTS, `${user}@${host}`, remoteCommand];
}

/**
 * Run a remote command with optional stdin. Password material belongs only in stdinText.
 * @param {{ user: string, host: string }} ssh
 * @param {string} remoteCommand
 * @param {string} stdinText
 * @param {{ timeoutMs?: number, spawnImpl?: typeof spawn, onChild?: (child: import("node:child_process").ChildProcess) => void }} [opts]
 */
export function sshWithStdin(ssh, remoteCommand, stdinText, opts = {}) {
  const argv = pveSshArgv(ssh.user, ssh.host, remoteCommand);
  const spawnImpl = opts.spawnImpl ?? spawn;
  return new Promise((resolve) => {
    const child = spawnImpl(argv[0], argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    if (typeof opts.onChild === "function") opts.onChild(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, opts.timeoutMs ?? 60_000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr, argv, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: typeof code === "number" ? code : 1,
        stdout,
        stderr,
        argv,
        timedOut,
      });
    });
    // SSH can exit before it reads stdin. An unhandled EPIPE would kill the process
    // before the close code can be reported.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdinText ?? "");
  });
}

/** Recreate can take longer than the default SSH timeout. */
export const HOMEPAGE_RECREATE_TIMEOUT_MS = 180_000;
/** Verify waits up to 45s, plus inspect and compare. Kept above that worst case. */
export const HOMEPAGE_VERIFY_TIMEOUT_MS = 90_000;

/**
 * @param {number} vmid
 * @param {string} script
 */
export function pctBashLc(vmid, script) {
  return `pct exec ${Number(vmid)} -- bash -lc ${shellQuote(script)}`;
}

/**
 * Classify one Pi-hole login response.
 * Only HTTP 401 with session.valid false is a wrong password. HTTP 400 is unknown:
 * FTL uses 400 when two-factor login is on and the code is missing.
 * @param {number} status
 * @param {any} data
 * @returns {"works" | "refused" | "unknown" | "rate_limited" | "no_password"}
 */
export function classifyPiHoleLogin(status, data) {
  if (status === 429) return "rate_limited";
  const session = data && typeof data === "object" ? data.session : null;
  if (status === 200 && session && session.valid === true && (session.sid === null || session.sid === undefined) && session.message !== "password correct" && session.message !== "app-password correct") {
    return "no_password";
  }
  if (status === 200 && session && session.valid === true && typeof session.sid === "string" && session.sid) return "works";
  if (status === 401 && session && session.valid === false) return "refused";
  return "unknown";
}

/**
 * @param {string} baseUrl
 * @param {number} gapMs
 */
async function spaceProbe(baseUrl, gapMs) {
  const key = String(baseUrl || "");
  const last = lastProbeAt.get(key) ?? 0;
  const wait = gapMs - (Date.now() - last);
  if (wait > 0) await sleep(wait);
  lastProbeAt.set(key, Date.now());
}

/**
 * @param {string} baseUrl
 * @param {string} password
 * @param {typeof fetch} fetchImpl
 * @param {{ signal?: AbortSignal, gapMs?: number, retries?: number }} [opts]
 * @returns {Promise<"works" | "refused" | "unknown" | "no_password">}
 */
export async function probePiHolePassword(baseUrl, password, fetchImpl, opts = {}) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const gapMs = opts.gapMs ?? 400;
  const retries = opts.retries ?? 5;
  let sid = "";
  let outcome = "unknown";
  try {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      await spaceProbe(base, gapMs);
      const res = await fetchImpl(`${base}/api/auth`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
        signal: opts.signal ?? AbortSignal.timeout(15000),
      });
      const text = await res.text();
      /** @type {any} */
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      const classified = classifyPiHoleLogin(res.status, data);
      if (classified === "rate_limited") {
        if (attempt === retries) return "unknown";
        await sleep(1100);
        continue;
      }
      const session = data && typeof data === "object" ? data.session : null;
      if (session && typeof session.sid === "string") sid = session.sid;
      outcome = classified === "no_password" ? "no_password" : classified;
      return outcome;
    }
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    if (sid) {
      try {
        await fetchImpl(`${base}/api/auth`, {
          method: "DELETE",
          headers: { Accept: "application/json", "X-FTL-SID": sid },
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        // A session close failure does not change the login result.
      }
    }
  }
}

/**
 * Unauthenticated GET /api/auth. Used to detect two-factor login and an unset password.
 * @param {string} baseUrl
 * @param {typeof fetch} fetchImpl
 */
export async function readPiHoleAuthState(baseUrl, fetchImpl) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/api/auth`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  /** @type {any} */
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const session = data && typeof data === "object" ? data.session : null;
  return {
    status: res.status,
    totp: Boolean(session && session.totp === true),
    noPassword: Boolean(session && session.valid === true && (session.sid === null || session.sid === undefined)),
  };
}

/**
 * Log in and read whether the web password is env-locked or the config is read-only.
 * @param {string} baseUrl
 * @param {string} password
 * @param {typeof fetch} fetchImpl
 * @param {{ gapMs?: number }} [opts]
 */
export async function readPiHolePasswordLock(baseUrl, password, fetchImpl, opts = {}) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  await spaceProbe(base, opts.gapMs ?? 400);
  const login = await fetchImpl(`${base}/api/auth`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(15000),
  });
  const loginText = await login.text();
  /** @type {any} */
  let loginData = null;
  try {
    loginData = loginText ? JSON.parse(loginText) : null;
  } catch {
    loginData = null;
  }
  const session = loginData && typeof loginData === "object" ? loginData.session : null;
  const sid = session && typeof session.sid === "string" ? session.sid : "";
  const app = Boolean(session && (session.message === "app-password correct" || session.app === true));
  if (!sid) return { ok: false, app, envVar: false, readOnly: false, totp: Boolean(session && session.totp) };
  try {
    const headers = { Accept: "application/json", "X-FTL-SID": sid };
    const pwRes = await fetchImpl(`${base}/api/config/webserver/api/password?detailed=true`, { headers, signal: AbortSignal.timeout(15000) });
    const roRes = await fetchImpl(`${base}/api/config/misc/readOnly?detailed=true`, { headers, signal: AbortSignal.timeout(15000) });
    const pwData = JSON.parse(await pwRes.text());
    const roData = JSON.parse(await roRes.text());
    const pwNode = pwData?.config?.webserver?.api?.password;
    const roNode = roData?.config?.misc?.readOnly;
    return {
      ok: pwRes.ok && roRes.ok,
      app,
      envVar: Boolean(pwNode && pwNode.flags && pwNode.flags.env_var === true),
      readOnly: Boolean(roNode && roNode.value === true),
      totp: Boolean(session.totp === true),
    };
  } finally {
    try {
      await fetchImpl(`${base}/api/auth`, {
        method: "DELETE",
        headers: { Accept: "application/json", "X-FTL-SID": sid },
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // Preflight continues to report the lock state it already read.
    }
  }
}

/**
 * @param {Record<string, unknown>} pihole
 */
function vaultKeyFor(pihole) {
  return webPasswordVaultKey(isObject(pihole) ? pihole : {});
}

/**
 * @param {Record<string, unknown>} deployment
 */
function deploymentTarget(deployment) {
  const px = isObject(deployment.proxmox) ? deployment.proxmox : {};
  const lxc = isObject(px.lxc) ? px.lxc : {};
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const vmid = typeof lxc.vmid === "number" ? lxc.vmid : Number(lxc.vmid);
  const ip = parseIpv4FromIpConfig(typeof lxc.ip_config === "string" ? lxc.ip_config : "");
  if (!hostId || !Number.isFinite(vmid) || vmid <= 0 || !ip) {
    throw new Error(`${deployment.systemId}: host_id, vmid, and static ip_config are required`);
  }
  return {
    systemId: String(deployment.systemId),
    hostId,
    vmid,
    baseUrl: `http://${ip}`,
    pihole: isObject(deployment.pihole) ? deployment.pihole : {},
  };
}

/**
 * Delete the pending key only when Vaultwarden confirms the delete, or a fresh read is exactly missing.
 * A failed read is not treated as gone. A local-only delete is not enough while Vaultwarden still fails.
 * @param {Record<string, any>} vault
 * @param {string} pendingKey
 */
export async function deletePendingSecret(vault, pendingKey) {
  let removed = null;
  try {
    removed = await vault.deleteSecret(pendingKey, { includeLocal: true });
  } catch {
    removed = null;
  }
  const left = await readVaultSecret(vault, pendingKey);
  if (left.status === "found") {
    throw new Error(`pending vault key ${pendingKey} was still readable after delete`);
  }
  if (removed && typeof removed === "object" && removed.vaultwarden === true) return;
  if (left.status === "missing") return;
  throw new Error(`pending vault key ${pendingKey} delete was not confirmed`);
}

/**
 * @param {object} opts
 */
export async function rotatePiHoleWebPassword(opts) {
  const log = typeof opts.log === "function" ? opts.log : defaultLog;
  const dryRun = Boolean(opts.dryRun);
  const flags = opts.flags ?? {};
  const vault = opts.vault;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const apiBaseFor = typeof opts.apiBaseFor === "function" ? opts.apiBaseFor : (target) => target.baseUrl;
  const sshImpl = opts.sshImpl ?? sshWithStdin;
  const generatePassword = opts.generatePassword ?? generatePiHoleWebPassword;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const gapMs = opts.probeGapMs ?? 400;
  const pollMs = opts.uncertainPollMs ?? 6000;
  const secrets = [];
  const probeOpts = { signal: opts.signal, gapMs };

  const fail = (message, extra = {}) => {
    const safe = redactText(message, secrets);
    log(safe);
    return { ok: false, message: safe, dry_run: dryRun, ...extra };
  };

  if (flags.instance || flags["system-id"] || flags.system_id) {
    return fail("webpassword rotation always targets every configured Pi-hole; omit --instance and --system-id");
  }
  if (flags.webpassword) {
    return fail("webpassword rotation does not accept --webpassword; the new password is generated");
  }

  let deployments;
  try {
    deployments = resolvePiHoleDeployments(opts.piholeCfg, {}, { skipInstall: true });
  } catch (err) {
    return fail(`pi-hole config failed to load: ${err instanceof Error ? err.message : err}`);
  }
  if (deployments.length < 1) return fail("pi-hole config has no deployments");

  const keys = new Set(deployments.map((d) => vaultKeyFor(d.pihole)));
  if (keys.size !== 1) {
    return fail("Pi-hole instances resolve to different webpassword vault keys; refusing");
  }
  const vaultKey = [...keys][0];
  const pendingKey = `${vaultKey}_NEXT`;

  const liveVault =
    typeof vault.setSecretConfirmed === "function" && typeof vault.deleteSecret === "function";
  if (!dryRun && !liveVault) {
    return fail("hdc needs updating: this rotate requires setSecretConfirmed and deleteSecret");
  }
  if (dryRun && !liveVault) {
    log("hdc needs updating: a live rotate requires setSecretConfirmed and deleteSecret");
  }

  let homepageDeployments;
  try {
    homepageDeployments = resolveHomepageDeployments(opts.homepageCfg, {}, { skipInstall: true });
  } catch (err) {
    return fail(`homepage config failed to load: ${err instanceof Error ? err.message : err}`);
  }
  if (homepageDeployments.length !== 1) {
    return fail("homepage config must declare exactly one deployment for this rotation");
  }
  const homepage = homepageDeployments[0];
  const widget = piholeWidgetSettings(homepage.homepage);
  if (!widget) return fail("homepage pihole_widget is not enabled");
  const homepagePx = isObject(homepage.proxmox) ? homepage.proxmox : {};
  const homepageLxc = isObject(homepagePx.lxc) ? homepagePx.lxc : {};
  const homepageHostId = typeof homepagePx.host_id === "string" ? homepagePx.host_id.trim() : "";
  const homepageVmid = typeof homepageLxc.vmid === "number" ? homepageLxc.vmid : Number(homepageLxc.vmid);
  if (!homepageHostId || !Number.isFinite(homepageVmid) || homepageVmid <= 0) {
    return fail("homepage deployment is missing host_id or vmid");
  }
  const homepageCompose = composeDir(isObject(homepage.install) ? homepage.install : {});

  const { defaults } = normalizePiHoleConfig(opts.piholeCfg);
  const defaultPihole = isObject(defaults.pihole) ? defaults.pihole : {};
  const targets = [];
  try {
    for (const deployment of deployments) {
      const target = deploymentTarget(deployment);
      const merged = { ...defaultPihole, ...target.pihole };
      if (!merged.webpassword_vault_key) merged.webpassword_vault_key = vaultKeyFor(defaultPihole);
      targets.push({ ...target, pihole: merged });
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  let keyNames;
  try {
    keyNames = homepageKeyNames(targets);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const resolveSsh =
    opts.resolveSsh ??
    ((hostId) => resolvePveSshForHost(opts.proxmoxRoot ?? join(repoRoot(), "clumps", "infrastructure", "proxmox"), hostId));

  /** @type {{ user: string, host: string }[]} */
  const sshByTarget = [];
  let homepageSsh;
  try {
    for (const target of targets) sshByTarget.push(resolveSsh(target.hostId));
    homepageSsh = resolveSsh(homepageHostId);
  } catch (err) {
    return fail(`SSH target failed to resolve: ${err instanceof Error ? err.message : err}`);
  }

  const currentRead = await readVaultSecret(vault, vaultKey);
  if (currentRead.status === "locked") return fail(`vault is locked while reading ${vaultKey}`);
  if (currentRead.status === "failed") return fail(`vault read failed for ${vaultKey}`);
  if (currentRead.status !== "found") return fail(`vault key ${vaultKey} is missing`);
  const currentPassword = currentRead.value;
  secrets.push(currentPassword);

  const pendingRead = await readVaultSecret(vault, pendingKey);
  if (pendingRead.status === "locked") return fail(`vault is locked while reading ${pendingKey}`);
  if (pendingRead.status === "failed") return fail(`vault read failed for ${pendingKey}`);
  const pendingPassword = pendingRead.status === "found" ? pendingRead.value : "";
  if (pendingPassword) secrets.push(pendingPassword);

  log(`preflight: ${targets.map((t) => t.systemId).join(", ")} and ${homepage.systemId}`);

  /** @type {{ system_id: string, new_password: string, old_password: string }[]} */
  const hostStates = [];

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const remote = pctBashLc(target.vmid, piHolePreflightScript());
    const result = await sshImpl(sshByTarget[i], remote, "", { timeoutMs });
    if (result.timedOut || result.status !== 0) {
      const detail = redactText(result.stderr || "preflight failed", secrets);
      return fail(`${target.systemId}: ${detail || "preflight failed"}; no password was changed`);
    }
    let authState;
    try {
      authState = await readPiHoleAuthState(apiBaseFor(target), fetchImpl);
    } catch {
      return fail(`${target.systemId}: API auth state could not be read; no password was changed`);
    }
    if (authState.totp) {
      return fail(`${target.systemId}: two-factor login is on; password rotation stops before any change`);
    }
    if (authState.noPassword) {
      return fail(`${target.systemId}: no admin password is set; any login looks valid`);
    }
    const currentState = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, probeOpts);
    const pendingState = pendingPassword
      ? await probePiHolePassword(apiBaseFor(target), pendingPassword, fetchImpl, probeOpts)
      : "refused";
    hostStates.push({
      system_id: target.systemId,
      new_password: pendingPassword ? pendingState : "refused",
      old_password: currentState,
    });
    if (currentState !== "works" && pendingState !== "works") {
      return fail(`${target.systemId}: API login with the current password failed; no password was changed`, {
        hosts: hostStates,
      });
    }
    const loginPassword = currentState === "works" ? currentPassword : pendingPassword;
    let lock;
    try {
      lock = await readPiHolePasswordLock(apiBaseFor(target), loginPassword, fetchImpl, { gapMs });
    } catch {
      return fail(`${target.systemId}: password config could not be read; no password was changed`);
    }
    if (lock.totp) {
      return fail(`${target.systemId}: two-factor login is on; password rotation stops before any change`);
    }
    if (lock.app) {
      return fail(`${target.systemId}: the vault password logs in as an app password; an app session cannot change the web password`);
    }
    if (!lock.ok) {
      return fail(`${target.systemId}: password config could not be read; no password was changed`);
    }
    if (lock.envVar) {
      return fail(`${target.systemId}: webserver.api.password is set by an environment variable and cannot be changed through the API`);
    }
    if (lock.readOnly) {
      return fail(`${target.systemId}: Pi-hole config is read-only`);
    }
  }

  const homepagePreflight = await sshImpl(
    homepageSsh,
    pctBashLc(homepageVmid, homepagePreflightScript(homepageCompose, keyNames)),
    `${currentPassword}\n${pendingPassword}\n`,
    { timeoutMs },
  );
  if (homepagePreflight.timedOut || homepagePreflight.status !== 0) {
    const detail = redactText(homepagePreflight.stderr || "homepage preflight failed", secrets);
    if (/not the current web password/.test(detail)) {
      return fail(
        "homepage Pi-hole widget key is not the current web password; it may be an app password. Stopping before any change.",
      );
    }
    return fail(`homepage preflight failed: ${detail || "config not found"}; no password was changed`);
  }

  const planned = [
    pendingPassword
      ? `reuse pending vault key ${pendingKey}`
      : `generate a new password and save it to ${pendingKey} with setSecretConfirmed`,
    ...targets.map((t) => `set and verify the admin password on ${t.systemId} through the v6 API`),
    `write ${keyNames.join(", ")} in ${homepageCompose}/.env, keep owner and mode, recreate the homepage container, and verify the container environment`,
    `save the new password to ${vaultKey} with setSecretConfirmed`,
    `delete pending vault key ${pendingKey} and the homepage .env backup`,
  ];

  if (dryRun) {
    const listed = await sshImpl(
      homepageSsh,
      pctBashLc(homepageVmid, homepageListBackupsScript(homepageCompose)),
      "",
      { timeoutMs },
    );
    if (listed.timedOut || listed.status !== 0) {
      return fail(`homepage backup list failed: ${redactText(listed.stderr || "backup list did not finish", secrets)}`);
    }
    const existingBackups = String(listed.stdout || "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(".env.hdc-pihole-webpassword-"));
    log("dry-run: no host, vault, or homepage write");
    for (const line of planned) log(`would: ${line}`);
    if (existingBackups.length) {
      log(`existing homepage backups: ${existingBackups.join(", ")}`);
    } else {
      log("existing homepage backups: none");
    }
    for (const consumer of PASSWORD_CONSUMERS) log(`consumer ${consumer.id}: ${consumer.detail}`);
    return {
      ok: true,
      dry_run: true,
      vault_key: vaultKey,
      pending_key: pendingKey,
      would_change: planned,
      consumers: PASSWORD_CONSUMERS,
      hosts: hostStates,
      homepage: {
        system_id: homepage.systemId,
        compose_dir: homepageCompose,
        keys: keyNames,
        backups: existingBackups,
      },
    };
  }

  let interrupted = false;
  let setSent = false;
  let mainKeyUpdated = currentPassword === pendingPassword && Boolean(pendingPassword);
  let homepageUpdated = false;
  let backupPath = "";
  /** @type {import("node:child_process").ChildProcess | null} */
  let activeChild = null;
  const onStop = () => {
    interrupted = true;
    if (activeChild) activeChild.kill("SIGTERM");
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  if (opts.signal) {
    if (opts.signal.aborted) interrupted = true;
    else opts.signal.addEventListener("abort", onStop, { once: true });
  }

  const cleanupSignals = () => {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  };

  const stateReport = () => ({
    hosts: hostStates,
    rerun_safe: true,
    pending_saved: true,
    main_key_updated: mainKeyUpdated,
    homepage_updated: homepageUpdated,
    homepage_backup: backupPath || undefined,
  });

  const crash = (point) => {
    if (opts.crashAfter === point) {
      const err = new Error(`crash after ${point}`);
      err.crash = true;
      throw err;
    }
  };

  /**
   * After a timeout or SSH exit 255 the guest command may still finish.
   * Poll before deciding. If the new password still does not work, the state stays unknown.
   */
  async function pollUncertain(target, nextPassword) {
    const deadline = Date.now() + pollMs;
    let newState = "unknown";
    let oldState = "unknown";
    while (Date.now() <= deadline) {
      newState = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl, { gapMs });
      oldState = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, { gapMs });
      if (newState === "works" && oldState === "refused") return { newState, oldState, settled: true };
      if (Date.now() + 1000 > deadline) break;
      await sleep(1000);
    }
    return { newState: "unknown", oldState: "unknown", settled: false };
  }

  try {
    let nextPassword = pendingPassword;
    if (!nextPassword) {
      nextPassword = generatePassword();
      if (!nextPassword || nextPassword === currentPassword) {
        return fail("generated password was empty or unchanged");
      }
      secrets.push(nextPassword);
      try {
        await vault.setSecretConfirmed(pendingKey, nextPassword);
      } catch (err) {
        return fail(
          `vault save failed for ${pendingKey} before any Pi-hole change: ${redactText(err instanceof Error ? err.message : err, secrets)}`,
          { hosts: hostStates, rerun_safe: true, pending_saved: false },
        );
      }
      log(`saved pending vault key ${pendingKey}`);
    } else {
      log(`reusing pending vault key ${pendingKey}`);
      if (pendingPassword === currentPassword) mainKeyUpdated = true;
    }
    crash("pending");

    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      if (interrupted) {
        return fail(`${target.systemId}: interrupted; password state is reported per host`, stateReport());
      }

      const alreadyNew = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl, probeOpts);
      if (alreadyNew === "works") {
        const oldNow = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, probeOpts);
        hostStates[i] = { system_id: target.systemId, new_password: "works", old_password: oldNow };
        if (oldNow === "works" && currentPassword !== nextPassword) {
          return fail(`${target.systemId}: old password is still accepted after the new password worked`, stateReport());
        }
        log(`${target.systemId}: new password already works`);
        crash(i === 0 ? "pihole-a" : "pihole-b");
        continue;
      }

      const oldBefore = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, probeOpts);
      if (oldBefore !== "works") {
        hostStates[i] = { system_id: target.systemId, new_password: alreadyNew, old_password: oldBefore };
        return fail(`${target.systemId}: neither the pending nor the current password could be confirmed`, stateReport());
      }

      log(`${target.systemId}: setting admin password`);
      setSent = true;
      const setResult = await sshImpl(
        sshByTarget[i],
        pctBashLc(target.vmid, piHoleSetPasswordScript()),
        `${currentPassword}\n${nextPassword}\n`,
        {
          timeoutMs,
          onChild: (child) => {
            activeChild = child;
          },
        },
      );
      activeChild = null;

      const uncertain = interrupted || setResult.timedOut || setResult.status === 255;
      if (uncertain || setResult.status !== 0) {
        let newAfter;
        let oldAfter;
        if (uncertain) {
          const polled = await pollUncertain(target, nextPassword);
          newAfter = polled.newState;
          oldAfter = polled.oldState;
          if (!polled.settled) {
            hostStates[i] = { system_id: target.systemId, new_password: "unknown", old_password: "unknown" };
            return fail(`${target.systemId}: unknown, may still change; rerun`, stateReport());
          }
        } else {
          newAfter = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl, probeOpts);
          oldAfter = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, probeOpts);
        }
        hostStates[i] = { system_id: target.systemId, new_password: newAfter, old_password: oldAfter };
        if (!(newAfter === "works" && oldAfter === "refused")) {
          const why = interrupted
            ? "interrupted after the set command was sent"
            : setResult.timedOut
              ? "set command timed out"
              : setResult.status === 255
                ? "SSH connection dropped"
                : "set command failed";
          return fail(`${target.systemId}: ${why}; password state is reported per host`, stateReport());
        }
      }

      const newAfter = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl, probeOpts);
      const oldAfter = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, probeOpts);
      hostStates[i] = { system_id: target.systemId, new_password: newAfter, old_password: oldAfter };
      if (newAfter !== "works" || oldAfter !== "refused") {
        return fail(`${target.systemId}: password verify failed`, stateReport());
      }
      setSent = false;
      log(`${target.systemId}: new password works and the old password is refused`);
      crash(i === 0 ? "pihole-a" : "pihole-b");
    }

    if (interrupted) {
      return fail("interrupted after Pi-hole updates; vault main key was not changed", stateReport());
    }

    const backupName = `.env.hdc-pihole-webpassword-${Date.now()}`;
    backupPath = `${homepageCompose}/${backupName}`;
    const written = await sshImpl(
      homepageSsh,
      pctBashLc(homepageVmid, homepageWriteScript(homepageCompose, backupName, keyNames)),
      `${nextPassword}\n`,
      {
        timeoutMs,
        onChild: (child) => {
          activeChild = child;
        },
      },
    );
    activeChild = null;
    if (interrupted || written.timedOut || written.status !== 0) {
      // Pi-holes already have the new password. Restoring the homepage file to the old
      // password would point the widget at a password the Pi-holes reject.
      return fail(
        `homepage .env write failed: ${redactText(written.stderr || "homepage write did not finish", secrets)}; backup ${backupPath}. Homepage was left as written because the Pi-holes already have the new password.`,
        { ...stateReport(), homepage_updated: false },
      );
    }
    crash("homepage-env");

    const recreated = await sshImpl(
      homepageSsh,
      pctBashLc(homepageVmid, homepageRecreateScript(homepageCompose)),
      "",
      {
        timeoutMs: Math.max(timeoutMs, HOMEPAGE_RECREATE_TIMEOUT_MS),
        onChild: (child) => {
          activeChild = child;
        },
      },
    );
    activeChild = null;
    const verified = recreated.timedOut || recreated.status !== 0
      ? recreated
      : await sshImpl(
          homepageSsh,
          pctBashLc(homepageVmid, homepageVerifyScript(homepageCompose, keyNames)),
          `${nextPassword}\n`,
          { timeoutMs: Math.max(timeoutMs, HOMEPAGE_VERIFY_TIMEOUT_MS) },
        );
    if (interrupted || recreated.timedOut || recreated.status !== 0 || verified.timedOut || verified.status !== 0 || !/^match$/m.test(verified.stdout || "")) {
      return fail(
        `homepage recreate or verify failed; backup ${backupPath}. Homepage was not restored to the old password because the Pi-holes already have the new password.`,
        { ...stateReport(), homepage_updated: "unknown" },
      );
    }
    homepageUpdated = true;
    log("homepage container recreated and the new widget password matched");
    crash("homepage");

    if (interrupted) {
      return fail("interrupted after homepage update; vault main key was not changed", stateReport());
    }

    try {
      await vault.setSecretConfirmed(vaultKey, nextPassword);
    } catch (err) {
      return fail(
        `vault save failed for ${vaultKey} after the Pi-holes and homepage changed: ${redactText(err instanceof Error ? err.message : err, secrets)}; backup ${backupPath}`,
        { ...stateReport(), main_key_updated: false },
      );
    }
    mainKeyUpdated = true;
    log(`saved vault key ${vaultKey}`);
    crash("main");

    if (interrupted) {
      return fail("interrupted after the main vault key was saved", stateReport());
    }

    try {
      await deletePendingSecret(vault, pendingKey);
    } catch (err) {
      return fail(`${err instanceof Error ? err.message : err}; backup ${backupPath}`, stateReport());
    }
    log(`deleted pending vault key ${pendingKey}`);
    crash("pending-delete");

    const backupGone = await sshImpl(
      homepageSsh,
      pctBashLc(homepageVmid, homepageDeleteBackupsScript(homepageCompose)),
      "",
      { timeoutMs },
    );
    const removedMatch = /backups_removed=(\d+)/.exec(backupGone.stdout || "");
    if (backupGone.timedOut || backupGone.status !== 0 || !removedMatch) {
      const left = await sshImpl(
        homepageSsh,
        pctBashLc(homepageVmid, homepageListBackupsScript(homepageCompose)),
        "",
        { timeoutMs },
      );
      const remaining = String(left.stdout || "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith(".env.hdc-pihole-webpassword-"))
        .map((name) => `${homepageCompose}/${name}`);
      const files = remaining.length ? remaining.join(", ") : backupPath;
      return fail(
        `rotation itself is finished, but homepage backup delete failed. Delete ${files}. A rerun would start a new rotation.`,
        {
          ...stateReport(),
          rerun_safe: false,
          pending_key_deleted: true,
          rotation_finished: true,
          homepage_backup: files,
        },
      );
    }
    const removedCount = Number(removedMatch[1]);
    backupPath = "";
    log(`removed ${removedCount} homepage password backup${removedCount === 1 ? "" : "s"}`);
    log("web password rotation finished");
    return {
      ok: true,
      dry_run: false,
      vault_key: vaultKey,
      pending_key_deleted: true,
      hosts: hostStates,
      homepage: { system_id: homepage.systemId, updated: true },
      consumers: PASSWORD_CONSUMERS,
      rerun_safe: true,
      main_key_updated: true,
    };
  } catch (err) {
    if (err && err.crash) {
      return fail(err.message, stateReport());
    }
    throw err;
  } finally {
    cleanupSignals();
    void setSent;
  }
}

/**
 * Load clump configs without falling back to an example when the real file fails.
 * @param {string} piholeRoot
 * @param {string} homepageRoot
 */
export function loadRotateConfigs(piholeRoot, homepageRoot) {
  const pihole = loadClumpConfigFromClumpRoot(piholeRoot, {
    exampleRel: "clumps/services/pi-hole/config.example.json",
  });
  const homepage = loadClumpConfigFromClumpRoot(homepageRoot, {
    exampleRel: "clumps/services/homepage/config.example.json",
  });
  return { pihole, homepage };
}
