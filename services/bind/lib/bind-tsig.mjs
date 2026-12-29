import { randomBytes } from "node:crypto";

import { TSIG_KEY_NAME } from "./bind-render.mjs";

/** HMAC-SHA256 TSIG secret length (matches `dnssec-keygen -b 256`). */
const TSIG_SECRET_BYTES = 32;

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * New BIND TSIG secret (base64, suitable for `renderTsigKey`).
 * @returns {string}
 */
export function generateBindTsigSecret() {
  return randomBytes(TSIG_SECRET_BYTES).toString("base64");
}

/**
 * @param {Record<string, unknown>} cfg
 */
export function configHasPlainTsigSecret(cfg) {
  const bind = isObject(cfg.bind) ? cfg.bind : {};
  return typeof bind.tsig_secret === "string" && bind.tsig_secret.trim() !== "";
}

/**
 * Warn that a leftover plain-text secret is present. Never prints the value.
 * @param {Record<string, unknown>} cfg
 * @param {(line: string) => void} log
 */
export function warnPlainTsigSecret(cfg, log) {
  if (!configHasPlainTsigSecret(cfg)) return;
  log(
    "warning: bind.tsig_secret is still set in config.json; the vault is the source of truth and this field is ignored when the vault has a value. Remove bind.tsig_secret from config. The value is not printed.",
  );
}

/**
 * Refuses to write a TSIG secret into config.json.
 * @param {string} _cfgPath
 * @param {string} _secret
 */
export function writeBindTsigSecretToConfig(_cfgPath, _secret) {
  throw new Error(
    "refusing to write the TSIG secret to config.json; store it in the vault only",
  );
}

/**
 * Resolve TSIG for deploy. The vault value wins. Nothing writes the secret to config.json.
 * A leftover bind.tsig_secret is used only when the vault has no value, and only with a warning.
 * When the vault is empty and config has a value, that value is copied into the empty vault
 * so later rotations have a vault source. A present vault value is never replaced from config.
 *
 * @param {object} opts
 * @param {string} [opts.cfgPath]
 * @param {Record<string, unknown>} opts.cfg
 * @param {ReturnType<import("./deployments.mjs").bindGlobalSettings>} opts.global
 * @param {ReturnType<import("./vault-deps.mjs").createBindVaultAccess>} opts.vault
 * @param {boolean} [opts.regenerate] Rejected. Server rotation is `--only tsig`.
 * @param {(line: string) => void} opts.log
 * @returns {Promise<string>}
 */
export async function resolveBindTsigSecret(opts) {
  const { cfg, global, vault, regenerate = false, log } = opts;
  const vaultKey = global.tsigVaultKey;
  const bind = isObject(cfg.bind) ? cfg.bind : {};
  const fromConfig = typeof bind.tsig_secret === "string" ? bind.tsig_secret.trim() : "";

  if (regenerate) {
    throw new Error(
      "--regenerate-tsig is refused because it would replace the live key in one step and write the secret to config. Use hdc run service bind maintain -- --only tsig",
    );
  }

  await vault.unlock({});
  warnPlainTsigSecret(cfg, log);

  if (typeof vault.getSecret !== "function") {
    throw new Error("TSIG resolution requires vault.getSecret so the vault value is read instead of a local copy");
  }
  const fromVault = String((await vault.getSecret(vaultKey, { optional: true })) || "").trim();
  if (fromVault) {
    log(`TSIG secret loaded from vault ${vaultKey}`);
    return fromVault;
  }

  if (fromConfig) {
    if (typeof vault.setSecretConfirmed === "function") await vault.setSecretConfirmed(vaultKey, fromConfig);
    else await vault.setSecret(vaultKey, fromConfig);
    log(
      `TSIG secret loaded from config.json field bind.tsig_secret because vault ${vaultKey} is empty; copied into the vault only, not written back to config`,
    );
    return fromConfig;
  }

  const secret = generateBindTsigSecret();
  if (typeof vault.setSecretConfirmed === "function") await vault.setSecretConfirmed(vaultKey, secret);
  else await vault.setSecret(vaultKey, secret);
  log(`generated new TSIG secret for key "${TSIG_KEY_NAME}"; saved to vault ${vaultKey} only`);
  return secret;
}
