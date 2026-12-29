/**
 * Redact UniFi Wi-Fi secrets from logs, diffs, errors, reports, and query output.
 * Passphrases, lengths, and hashes must never appear in operator-visible text.
 */

export const SECRET_KEY_RE =
  /^(passphrase|x_passphrase|password|wpa_psk|psk|sae_password|private_psk)$/i;

export const REDACTED = "[redacted]";

/**
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (!value || typeof value !== "object") return value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    out[key] = redactSecrets(child);
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function redactSecretsJson(value) {
  try {
    return JSON.stringify(redactSecrets(value));
  } catch {
    return REDACTED;
  }
}

/**
 * Strip a known secret substring from text without revealing length.
 * @param {string} text
 * @param {Iterable<string>} secrets
 */
export function redactSecretValues(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    const s = String(secret ?? "");
    if (!s) continue;
    out = out.split(s).join(REDACTED);
  }
  return out;
}

/**
 * @param {unknown} err
 * @param {Iterable<string>} [secrets]
 */
export function safeErrorMessage(err, secrets = []) {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecretValues(raw, secrets);
}

/**
 * True when a live security object has a passphrase present (value is never returned).
 * @param {unknown} security
 */
export function passphraseIsSet(security) {
  if (!security || typeof security !== "object" || Array.isArray(security)) return false;
  const o = /** @type {Record<string, unknown>} */ (security);
  if (typeof o.passphrase === "string" && o.passphrase.length > 0 && o.passphrase !== REDACTED) {
    return true;
  }
  if (Array.isArray(o.presharedKeys) && o.presharedKeys.length > 0) return true;
  return false;
}
