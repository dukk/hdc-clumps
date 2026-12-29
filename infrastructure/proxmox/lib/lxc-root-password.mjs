import { existsSync } from "node:fs";
import { stdin, stderr, env } from "node:process";

import { flagGet } from "hdc/package/parse-argv-flags.mjs";
import { readLineMasked } from "hdc/cli/lib/readline-masked.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { defaultVaultPath } from "hdc/cli/vault.mjs";

/**
 * Plain-text config secrets still work, but this is the single place that warns.
 * Flip `PLAINTEXT_SECRET_IS_ERROR` to refuse them later.
 */
export const PLAINTEXT_SECRET_IS_ERROR = false;

/**
 * @param {string} field Config field name. Never pass the secret value.
 * @param {(line: string) => void} [log]
 */
export function warnPlaintextSecret(field, log = (line) => stderr.write(`${line}\n`)) {
  const message = `plain-text ${field} is in use; store the secret in the vault and remove the config value. The value is not shown.`;
  if (PLAINTEXT_SECRET_IS_ERROR) {
    throw new Error(message);
  }
  log(`[hdc] warning: ${message}`);
}

/**
 * @param {unknown} err
 * @returns {"locked" | "failed"}
 */
export function classifyVaultReadError(err) {
  const msg = String(/** @type {Error} */ (err)?.message || err).toLowerCase();
  if (
    msg.includes("lock") ||
    msg.includes("unlock") ||
    msg.includes("master password") ||
    msg.includes("not logged in") ||
    msg.includes("vault is locked")
  ) {
    return "locked";
  }
  return "failed";
}

/**
 * Read one vault key. Missing, locked, and failed reads stay distinct.
 * A locked vault or a failed read is never reported as missing.
 *
 * @param {{ getSecret: (key: string, opts?: { optional?: boolean }) => Promise<string> }} vault
 * @param {string} key
 * @returns {Promise<{ status: "found"; value: string } | { status: "missing" } | { status: "locked"; message: string } | { status: "failed"; message: string }>}
 */
export async function readVaultSecret(vault, key) {
  try {
    const value = String(await vault.getSecret(key, { optional: true }) ?? "").trim();
    if (value) return { status: "found", value };
    return { status: "missing" };
  } catch (err) {
    const message = String(/** @type {Error} */ (err)?.message || err);
    return { status: classifyVaultReadError(err), message };
  }
}

/**
 * Default vault key for one guest. The instance letter stays part of the system id:
 * `pi-hole-a` → `HDC_LXC_ROOT_PASSWORD_PI_HOLE_A`,
 * `uptime-kuma-ext-a` → `HDC_LXC_ROOT_PASSWORD_UPTIME_KUMA_EXT_A`.
 * Hyphens and other non-alphanumerics become underscores.
 *
 * @param {string} systemId
 */
export function defaultLxcRootPasswordVaultKey(systemId) {
  const norm = String(systemId ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!norm) {
    throw new Error("LXC root password vault key needs a system id or an explicit proxmox.lxc.password_vault_key");
  }
  return `HDC_LXC_ROOT_PASSWORD_${norm}`;
}

/**
 * @param {Record<string, unknown>} lxc
 * @param {string} systemId
 * @param {{ requireExplicitVaultKey?: boolean }} [opts]
 */
export function lxcRootPasswordVaultKey(lxc, systemId, opts = {}) {
  const explicit =
    typeof lxc?.password_vault_key === "string" && lxc.password_vault_key.trim()
      ? lxc.password_vault_key.trim()
      : "";
  if (explicit) return explicit;
  if (opts.requireExplicitVaultKey) {
    throw new Error(
      "postfix-relay: proxmox.lxc.password_vault_key is required; this package does not derive a vault key from system id",
    );
  }
  return defaultLxcRootPasswordVaultKey(systemId);
}

/**
 * @param {unknown} lxc
 */
function passwordFromLxcConfig(lxc) {
  if (!lxc || typeof lxc !== "object" || Array.isArray(lxc)) return null;
  const p = /** @type {Record<string, unknown>} */ (lxc).password;
  return typeof p === "string" && p.length > 0 ? p : null;
}

/**
 * @param {{ getSecret: Function; unlock?: Function } | null | undefined} vault
 */
async function vaultForLookup(vault) {
  if (vault && typeof vault.getSecret === "function") return vault;
  const vaultwarden = String(env.HDC_VAULTWARDEN_URL ?? "").trim();
  if (!vaultwarden && !existsSync(defaultVaultPath())) return null;
  const created = createPackageVaultAccess();
  return created;
}

/**
 * Root password for a new LXC.
 * Order: `--password`, vault (`proxmox.lxc.password_vault_key` or the per-guest default),
 * plain-text `proxmox.lxc.password` with a warning, shared env fallback, cache, prompt.
 * Vault wins over plain-text config. A locked vault or failed read stops the lookup.
 *
 * @param {string} systemId
 * @param {number} vmid
 * @param {Record<string, unknown>} lxc
 * @param {Record<string, string>} flags
 * @param {{ cached?: string | null; setCached?: (v: string) => void; vault?: { getSecret: Function; unlock?: Function }; requireExplicitVaultKey?: boolean; log?: (line: string) => void }} [opts]
 */
export async function resolveLxcRootPassword(systemId, vmid, lxc, flags, opts = {}) {
  const log = opts.log ?? ((line) => stderr.write(`${line}\n`));
  const fromFlag = flagGet(flags, "password");
  if (fromFlag) return fromFlag;

  const key = lxcRootPasswordVaultKey(lxc ?? {}, systemId, {
    requireExplicitVaultKey: opts.requireExplicitVaultKey === true,
  });
  const vault = await vaultForLookup(opts.vault);
  const read = vault ? await readVaultSecret(vault, key) : { status: "missing" };
  if (read.status === "locked") {
    throw new Error(`${systemId}: vault is locked while reading ${key}; not treating this as a missing secret`);
  }
  if (read.status === "failed") {
    throw new Error(`${systemId}: vault read failed for ${key}; not treating this as a missing secret`);
  }
  if (read.status === "found") {
    log(`[hdc] ${systemId}: LXC root password from vault key ${key}`);
    return read.value;
  }

  const fromCfg = passwordFromLxcConfig(lxc);
  if (fromCfg) {
    warnPlaintextSecret("proxmox.lxc.password", log);
    return fromCfg;
  }

  const fromEnv = String(env.HDC_PROXMOX_LXC_ROOT_PASSWORD ?? "").trim();
  if (fromEnv) {
    warnPlaintextSecret("HDC_PROXMOX_LXC_ROOT_PASSWORD", log);
    return fromEnv;
  }

  if (opts.cached) return opts.cached;

  if (!stdin.isTTY) {
    throw new Error(
      `${systemId}: cannot prompt for LXC root password (not a TTY). Set vault key ${key}, proxmox.lxc.password in config, HDC_PROXMOX_LXC_ROOT_PASSWORD in .env, or pass --password after --`,
    );
  }

  const line = await readLineMasked(
    `Root password for ${systemId} (vmid ${vmid}, Proxmox LXC root): `,
    stderr,
    stdin,
  );
  const password = line.trim();
  if (!password) {
    throw new Error(`${systemId}: LXC root password is required to create the container`);
  }
  opts.setCached?.(password);
  return password;
}
