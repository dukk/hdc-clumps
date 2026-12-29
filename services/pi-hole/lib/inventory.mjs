import { flagGet } from "hdc/package/parse-argv-flags.mjs";
import { readVaultSecret, warnPlaintextSecret } from "../../../infrastructure/proxmox/lib/lxc-root-password.mjs";

export {
  loadManualSystemSidecar,
  primaryIpFromSystem,
} from "hdc/package/inventory-sidecar.mjs";

/**
 * @param {Record<string, unknown>} pihole
 * @param {string} instanceLetter
 */
export function apiTokenVaultKey(pihole, instanceLetter) {
  const perInstance =
    typeof pihole.api_token_vault_key === "string" && pihole.api_token_vault_key.trim()
      ? pihole.api_token_vault_key.trim()
      : "HDC_PIHOLE_API_TOKEN";
  if (!instanceLetter) return perInstance;
  const suffix = instanceLetter.toUpperCase().replace(/[^A-Z]/g, "");
  return `${perInstance}_${suffix}`;
}

/**
 * @param {Record<string, unknown>} pihole
 */
export function webPasswordVaultKey(pihole) {
  return typeof pihole.webpassword_vault_key === "string" && pihole.webpassword_vault_key.trim()
    ? pihole.webpassword_vault_key.trim()
    : "HDC_PIHOLE_WEBPASSWORD";
}

/**
 * Admin web password from config or CLI.
 * Kept synchronous for callers that have not moved to the vault lookup.
 * Production paths use {@link resolvePiHoleWebPasswordFromVault}.
 * @param {Record<string, unknown>} pihole
 * @param {Record<string, string>} flags
 */
export function resolvePiHoleWebPassword(pihole, flags) {
  const fromFlag = flagGet(flags, "webpassword");
  if (fromFlag) return fromFlag.trim();
  const fromCfg = typeof pihole.webpassword === "string" ? pihole.webpassword.trim() : "";
  if (!fromCfg) {
    throw new Error(
      "pihole.webpassword required in config (set defaults.pihole.webpassword, vault key HDC_PIHOLE_WEBPASSWORD, or pass --webpassword after --)",
    );
  }
  return fromCfg;
}

/**
 * Vault wins over plain-text `pihole.webpassword`. `--webpassword` still overrides for one run.
 * A locked vault or failed read is not treated as missing.
 *
 * @param {Record<string, unknown>} pihole
 * @param {Record<string, string>} flags
 * @param {{ getSecret: (key: string, opts?: { optional?: boolean }) => Promise<string> }} vault
 * @param {(line: string) => void} [log]
 */
export async function resolvePiHoleWebPasswordFromVault(pihole, flags, vault, log) {
  const fromFlag = flagGet(flags, "webpassword");
  if (fromFlag) return fromFlag.trim();
  const key = webPasswordVaultKey(pihole);
  const read = await readVaultSecret(vault, key);
  if (read.status === "locked") {
    throw new Error(`vault is locked while reading ${key}; not treating this as a missing secret`);
  }
  if (read.status === "failed") {
    throw new Error(`vault read failed for ${key}; not treating this as a missing secret`);
  }
  if (read.status === "found") return read.value;
  const fromCfg = typeof pihole.webpassword === "string" ? pihole.webpassword.trim() : "";
  if (!fromCfg) {
    throw new Error(
      `pihole web password missing: set vault key ${key} or defaults.pihole.webpassword`,
    );
  }
  warnPlaintextSecret("pihole.webpassword", log);
  return fromCfg;
}
