/**
 * One-shot Pi-hole admin password rotation.
 *
 * Command: hdc run service pi-hole maintain -- --only webpassword [--dry-run]
 *
 * Order (pending key first, main key last):
 * 1. Read-only preflight on every Pi-hole and the homepage host.
 * 2. Save the new password to <KEY>_NEXT with setSecretConfirmed.
 * 3. Set and verify each Pi-hole. The main vault key still holds the old password.
 * 4. Save the new password to the main key, update homepage, verify, then delete the pending key.
 *
 * The pending key is written before any host changes so a crash still leaves the
 * new password recoverable. The main key stays on the old value until both
 * Pi-holes accept the new password, so a partial failure does not point every
 * consumer at a password one host still rejects.
 *
 * Password set route: Pi-hole v6 `pihole setpassword` and v5 `pihole -a -p`
 * both read the password from the terminal when called with no argument
 * (`read -s`). The password is sent twice on SSH stdin. It is never placed in
 * argv. `pihole setpassword <password>` would put it on the process list.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { devNull } from "node:os";
import { stderr as errout } from "node:process";

import { parseIpv4FromIpConfig } from "hdc/package/lxc-network.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { join } from "node:path";

import { normalizePiHoleConfig, resolvePiHoleDeployments } from "./deployments.mjs";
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
  // Tests set HDC_ROTATE_BIN so the real script can find a stand-in pihole or docker.
  // SSH does not forward this variable, so a live guest keeps the normal PATH.
  'if test -n "${HDC_ROTATE_BIN:-}"; then PATH="$HDC_ROTATE_BIN:$PATH"; fi',
].join("\n");

const PASSWORD_ALPHABET = [
  ..."ABCDEFGHJKLMNPQRSTUVWXYZ",
  ..."abcdefghijkmnopqrstuvwxyz",
  ..."23456789",
].join("");

export const PASSWORD_CONSUMERS = Object.freeze([
  {
    id: "pi-hole-runtime",
    detail:
      "Pi-hole query, group/list/client sync, deploy, and configure read HDC_PIHOLE_WEBPASSWORD (or webpassword_vault_key) at run time. They pick up the new vault value after the main key is saved.",
  },
  {
    id: "homepage-widget",
    detail:
      "Homepage Pi-hole widgets read HOMEPAGE_VAR_PIHOLE_<LETTER>_KEY from the homepage .env. That value is the admin web password injected from the vault, not a separate app password. This rotation updates only those KEY lines and restarts the homepage container.",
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
 * Guest script that sets the admin password. The password is read from stdin
 * by `pihole setpassword` (v6) or `pihole -a -p` (v5). Neither invocation
 * receives the password as an argument.
 */
export function piHoleSetPasswordScript() {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    "command -v pihole >/dev/null",
    'core="$(pihole -v 2>/dev/null | awk \'/Pi-hole version/ { print $NF; exit }\')"',
    'case "$core" in',
    "  v6*) pihole setpassword ;;",
    "  v5*) pihole -a -p ;;",
    '  *) echo "unsupported Pi-hole core ${core:-unknown}" >&2; exit 2 ;;',
    "esac",
  ].join("\n");
}

/**
 * Read-only guest check: Pi-hole is installed and the password command exists.
 */
export function piHolePreflightScript() {
  return [
    "set -euo pipefail",
    SHELL_PATH_EXPORT,
    "command -v pihole >/dev/null",
    'core="$(pihole -v 2>/dev/null | awk \'/Pi-hole version/ { print $NF; exit }\')"',
    'case "$core" in',
    "  v6*) command -v pihole >/dev/null; grep -q SetWebPassword \"$(command -v pihole)\" ;;",
    "  v5*) command -v pihole >/dev/null ;;",
    '  *) echo "unsupported Pi-hole core ${core:-unknown}" >&2; exit 2 ;;',
    "esac",
    'printf "core=%s\\n" "$core"',
  ].join("\n");
}

/**
 * Homepage .env update. Password arrives on stdin. Only KEY lines change.
 * Owner and mode are preserved. Backup path is unique to this run.
 * @param {string} composePath
 * @param {string} backupName
 * @param {string[]} keyNames
 */
export function homepageUpdateScript(composePath, backupName, keyNames) {
  return [
    "set -euo pipefail",
    `COMPOSE=${shellQuote(composePath)}`,
    'ENV="$COMPOSE/.env"',
    'test -f "$ENV"',
    `BACKUP="$COMPOSE/${backupName}"`,
    'test ! -e "$BACKUP"',
    'cp -p "$ENV" "$BACKUP"',
    'OWNER="$(stat -c "%u:%g" "$ENV")"',
    'MODE="$(stat -c "%a" "$ENV")"',
    "IFS= read -r PW",
    'test -n "$PW"',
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
    'for key in $KEYS; do',
    '  grep -q "^${key}=" "$TMP"',
    "done",
    'chown "$OWNER" "$TMP"',
    'chmod "$MODE" "$TMP"',
    'mv "$TMP" "$ENV"',
    "trap - EXIT",
    'chown "$OWNER" "$ENV"',
    'chmod "$MODE" "$ENV"',
    'if test -f "$COMPOSE/compose.yaml" || test -f "$COMPOSE/docker-compose.yml" || test -f "$COMPOSE/compose.yml"; then',
    '  (cd "$COMPOSE" && docker compose restart homepage)',
    "else",
    "  docker restart homepage",
    "fi",
    'printf "homepage=updated\\n"',
  ].join("\n");
}

/**
 * Confirm homepage KEY lines equal the password on stdin. Prints only match or mismatch.
 * @param {string} composePath
 * @param {string[]} keyNames
 */
export function homepageVerifyScript(composePath, keyNames) {
  return [
    "set -euo pipefail",
    `ENV=${shellQuote(`${composePath}/.env`)}`,
    'test -f "$ENV"',
    "IFS= read -r PW",
    `KEYS=${shellQuote(keyNames.join(" "))}`,
    "for key in $KEYS; do",
    '  line="$(grep "^${key}=" "$ENV" | tail -n 1 || true)"',
    '  test -n "$line"',
    '  value="${line#*=}"',
    '  if test "$value" != "$PW"; then',
    '    echo "homepage key mismatch" >&2',
    "    exit 3",
    "  fi",
    "done",
    'printf "homepage=verified\\n"',
  ].join("\n");
}

/**
 * Read-only homepage preflight. Stdin is the current password, then the pending
 * password (empty if none). The widget key must match one of those. A different
 * value means the widget is not using the web password.
 * @param {string} composePath
 * @param {string[]} keyNames
 */
export function homepagePreflightScript(composePath, keyNames) {
  return [
    "set -euo pipefail",
    `COMPOSE=${shellQuote(composePath)}`,
    'ENV="$COMPOSE/.env"',
    'test -d "$COMPOSE"',
    'test -f "$ENV"',
    'if ! test -f "$COMPOSE/compose.yaml" && ! test -f "$COMPOSE/docker-compose.yml" && ! test -f "$COMPOSE/compose.yml"; then',
    '  docker inspect homepage >/dev/null',
    "fi",
    "IFS= read -r PW",
    "IFS= read -r PENDING || true",
    `KEYS=${shellQuote(keyNames.join(" "))}`,
    "for key in $KEYS; do",
    '  line="$(grep "^${key}=" "$ENV" | tail -n 1 || true)"',
    '  if test -z "$line"; then',
    '    echo "missing homepage key $key" >&2',
    "    exit 4",
    "  fi",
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
    child.stdin?.end(stdinText ?? "");
  });
}

/**
 * @param {number} vmid
 * @param {string} script
 */
export function pctBashLc(vmid, script) {
  return `pct exec ${Number(vmid)} -- bash -lc ${shellQuote(script)}`;
}

/**
 * @param {string} baseUrl
 * @param {string} password
 * @param {typeof fetch} fetchImpl
 * @param {AbortSignal} [signal]
 * @returns {Promise<"works" | "refused" | "unknown">}
 */
export async function probePiHolePassword(baseUrl, password, fetchImpl, signal) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  let sid = "";
  try {
    const res = await fetchImpl(`${base}/api/auth`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
      signal: signal ?? AbortSignal.timeout(15000),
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
    if (session && typeof session.sid === "string") sid = session.sid;
    if (res.ok && session && session.valid === true) return "works";
    if (res.status === 401 || res.status === 400 || (session && session.valid === false)) return "refused";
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
        // Session close failure is reported by the caller via a later probe if needed.
      }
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
 * @param {object} opts
 * @param {boolean} [opts.dryRun]
 * @param {Record<string, string>} [opts.flags]
 * @param {Record<string, unknown>} opts.piholeCfg
 * @param {Record<string, unknown>} opts.homepageCfg
 * @param {string} [opts.proxmoxRoot]
 * @param {Record<string, unknown>} opts.vault
 * @param {(line: string) => void} [opts.log]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {typeof sshWithStdin} [opts.sshImpl]
 * @param {() => string} [opts.generatePassword]
 * @param {(hostId: string) => { user: string, host: string }} [opts.resolveSsh]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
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
  const secrets = [];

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

  const letters = targets.map((t) => {
    const m = /^pi-hole-([a-z]+)$/.exec(t.systemId);
    return m ? m[1] : "";
  });
  const keyNames = letters.filter(Boolean).map((letter) => `HOMEPAGE_VAR_PIHOLE_${piholeInstanceEnvSlug(letter)}_KEY`);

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

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const remote = pctBashLc(target.vmid, piHolePreflightScript());
    const result = await sshImpl(sshByTarget[i], remote, "", { timeoutMs });
    if (result.timedOut || result.status !== 0) {
      return fail(`${target.systemId}: preflight failed; no password was changed`);
    }
    const reachable = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, opts.signal);
    const pendingOk = pendingPassword
      ? await probePiHolePassword(apiBaseFor(target), pendingPassword, fetchImpl, opts.signal)
      : "refused";
    if (reachable !== "works" && pendingOk !== "works") {
      return fail(`${target.systemId}: API login with the current password failed; no password was changed`);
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

  /** @type {{ system_id: string, new_password: string, old_password: string }[]} */
  const hostStates = [];
  for (const target of targets) {
    const oldState = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, opts.signal);
    const newState = pendingPassword
      ? await probePiHolePassword(apiBaseFor(target), pendingPassword, fetchImpl, opts.signal)
      : "refused";
    hostStates.push({
      system_id: target.systemId,
      new_password: pendingPassword ? newState : "refused",
      old_password: oldState,
    });
  }

  const planned = [
    pendingPassword
      ? `reuse pending vault key ${pendingKey}`
      : `generate a new password and save it to ${pendingKey} with setSecretConfirmed`,
    ...targets.map((t) => `set and verify the admin password on ${t.systemId}`),
    `save the new password to ${vaultKey} with setSecretConfirmed`,
    `update ${keyNames.join(", ")} in ${homepageCompose}/.env, keep owner and mode, restart the homepage container`,
    `delete pending vault key ${pendingKey}`,
  ];

  if (dryRun) {
    log("dry-run: no host, vault, or homepage write");
    for (const line of planned) log(`would: ${line}`);
    for (const consumer of PASSWORD_CONSUMERS) log(`consumer ${consumer.id}: ${consumer.detail}`);
    return {
      ok: true,
      dry_run: true,
      vault_key: vaultKey,
      pending_key: pendingKey,
      would_change: planned,
      consumers: PASSWORD_CONSUMERS,
      hosts: hostStates,
      homepage: { system_id: homepage.systemId, compose_dir: homepageCompose, keys: keyNames },
    };
  }

  let interrupted = false;
  let setSent = false;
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
    }

    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      if (interrupted) {
        hostStates[i] = {
          system_id: target.systemId,
          new_password: setSent ? "unknown" : hostStates[i].new_password,
          old_password: setSent ? "unknown" : hostStates[i].old_password,
        };
        return fail(`${target.systemId}: interrupted before the password set was confirmed`, {
          hosts: hostStates,
          rerun_safe: true,
          pending_saved: true,
        });
      }

      const alreadyNew = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl, opts.signal);
      if (alreadyNew === "works") {
        const oldNow = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, opts.signal);
        hostStates[i] = {
          system_id: target.systemId,
          new_password: "works",
          old_password: oldNow,
        };
        if (oldNow === "works" && currentPassword !== nextPassword) {
          return fail(`${target.systemId}: old password is still accepted after the new password worked`, {
            hosts: hostStates,
            rerun_safe: true,
          });
        }
        log(`${target.systemId}: new password already works`);
        continue;
      }

      const oldBefore = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, opts.signal);
      if (oldBefore !== "works") {
        hostStates[i] = { system_id: target.systemId, new_password: alreadyNew, old_password: oldBefore };
        return fail(`${target.systemId}: neither the pending nor the current password could be confirmed`, {
          hosts: hostStates,
          rerun_safe: true,
        });
      }

      log(`${target.systemId}: setting admin password`);
      setSent = true;
      const setResult = await sshImpl(
        sshByTarget[i],
        pctBashLc(target.vmid, piHoleSetPasswordScript()),
        `${nextPassword}\n${nextPassword}\n`,
        {
          timeoutMs,
          onChild: (child) => {
            activeChild = child;
          },
        },
      );
      activeChild = null;

      if (interrupted || setResult.timedOut || setResult.status !== 0) {
        const newAfter = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl);
        const oldAfter = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl);
        const confirmed = newAfter === "works" || oldAfter === "works";
        hostStates[i] = {
          system_id: target.systemId,
          new_password: confirmed ? newAfter : "unknown",
          old_password: confirmed ? oldAfter : "unknown",
        };
        for (let j = i + 1; j < targets.length; j += 1) {
          hostStates[j] = {
            system_id: targets[j].systemId,
            new_password: await probePiHolePassword(apiBaseFor(targets[j]), nextPassword, fetchImpl),
            old_password: await probePiHolePassword(apiBaseFor(targets[j]), currentPassword, fetchImpl),
          };
        }
        const why = interrupted
          ? "interrupted after the set command was sent"
          : setResult.timedOut
            ? "set command timed out"
            : "set command failed";
        return fail(`${target.systemId}: ${why}; password state is reported per host`, {
          hosts: hostStates,
          rerun_safe: true,
          pending_saved: true,
        });
      }

      const newAfter = await probePiHolePassword(apiBaseFor(target), nextPassword, fetchImpl, opts.signal);
      const oldAfter = await probePiHolePassword(apiBaseFor(target), currentPassword, fetchImpl, opts.signal);
      hostStates[i] = { system_id: target.systemId, new_password: newAfter, old_password: oldAfter };
      if (newAfter !== "works" || oldAfter !== "refused") {
        for (let j = i + 1; j < targets.length; j += 1) {
          hostStates[j] = {
            system_id: targets[j].systemId,
            new_password: await probePiHolePassword(apiBaseFor(targets[j]), nextPassword, fetchImpl),
            old_password: await probePiHolePassword(apiBaseFor(targets[j]), currentPassword, fetchImpl),
          };
        }
        return fail(`${target.systemId}: password verify failed`, {
          hosts: hostStates,
          rerun_safe: true,
          pending_saved: true,
        });
      }
      setSent = false;
      log(`${target.systemId}: new password works and the old password is refused`);
    }

    if (interrupted) {
      return fail("interrupted after Pi-hole updates; vault main key was not changed", {
        hosts: hostStates,
        rerun_safe: true,
        pending_saved: true,
      });
    }

    try {
      await vault.setSecretConfirmed(vaultKey, nextPassword);
    } catch (err) {
      return fail(
        `vault save failed for ${vaultKey} after the Pi-holes changed: ${redactText(err instanceof Error ? err.message : err, secrets)}`,
        { hosts: hostStates, rerun_safe: true, pending_saved: true, main_key_updated: false },
      );
    }
    log(`saved vault key ${vaultKey}`);

    const backupName = `.env.hdc-pihole-webpassword-${Date.now()}`;
    const update = await sshImpl(
      homepageSsh,
      pctBashLc(homepageVmid, homepageUpdateScript(homepageCompose, backupName, keyNames)),
      `${nextPassword}\n`,
      {
        timeoutMs,
        onChild: (child) => {
          activeChild = child;
        },
      },
    );
    activeChild = null;
    if (interrupted || update.timedOut || update.status !== 0) {
      return fail(
        `homepage update failed: ${redactText(update.stderr || "homepage update did not finish", secrets)}`,
        {
          hosts: hostStates,
          rerun_safe: true,
          pending_saved: true,
          main_key_updated: true,
          homepage_updated: interrupted || update.timedOut ? "unknown" : false,
        },
      );
    }

    const verifyHome = await sshImpl(
      homepageSsh,
      pctBashLc(homepageVmid, homepageVerifyScript(homepageCompose, keyNames)),
      `${nextPassword}\n`,
      { timeoutMs },
    );
    if (verifyHome.timedOut || verifyHome.status !== 0) {
      return fail("homepage verify failed; pending vault key was kept", {
        hosts: hostStates,
        rerun_safe: true,
        pending_saved: true,
        main_key_updated: true,
        homepage_updated: "unknown",
      });
    }

    const removed = await vault.deleteSecret(pendingKey, { includeLocal: true });
    if (!removed || removed.vaultwarden !== true && removed.local !== true) {
      // Local-only vaults report vaultwarden false and local true. Either store removing it is enough
      // when the other store did not hold the key. A total miss is a failure.
      const gone = await readVaultSecret(vault, pendingKey);
      if (gone.status === "found") {
        return fail(`pending vault key ${pendingKey} was not deleted`, {
          hosts: hostStates,
          rerun_safe: true,
          main_key_updated: true,
          homepage_updated: true,
        });
      }
    }
    log(`deleted pending vault key ${pendingKey}`);
    log("web password rotation finished");
    return {
      ok: true,
      dry_run: false,
      vault_key: vaultKey,
      pending_key_deleted: true,
      hosts: hostStates,
      homepage: { system_id: homepage.systemId, updated: true, backup: backupName },
      consumers: PASSWORD_CONSUMERS,
      rerun_safe: true,
    };
  } finally {
    cleanupSignals();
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
