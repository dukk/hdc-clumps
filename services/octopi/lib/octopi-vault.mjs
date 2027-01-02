/**
 * Read an existing vault secret. Never creates a missing key.
 * hdc getSecret prompts and can persist a new value unless optional is true.
 *
 * @param {{ getSecret: (key: string, opts?: { optional?: boolean }) => Promise<string> }} vault
 * @param {string} key
 * @param {string} purpose
 */
export async function readExistingSecret(vault, key, purpose) {
  const name = String(key || "").trim();
  if (!name) throw new Error(`${purpose}: vault key name is empty`);
  const value = await vault.getSecret(name, { optional: true });
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `${purpose}: vault key ${name} is missing or empty. This clump does not create it. If the key was recently added, run \`bw sync\`.`,
    );
  }
  return value;
}

/**
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 * @param {{ getSecret: (key: string, opts?: { optional?: boolean }) => Promise<string> }} vault
 */
export async function resolveWifiSecrets(deployment, vault) {
  if (!deployment.wifi) {
    return { ssid: "", psk: "" };
  }
  let ssid = deployment.wifi.ssid;
  if (deployment.wifi.ssidVaultKey) {
    ssid = await readExistingSecret(vault, deployment.wifi.ssidVaultKey, "Wi-Fi SSID");
  }
  const psk = await readExistingSecret(vault, deployment.wifi.pskVaultKey, "Wi-Fi passphrase");
  if (!ssid) throw new Error("Wi-Fi SSID resolved empty");
  return { ssid, psk };
}

/**
 * Reuse an existing vault secret, or create it with setSecretConfirmed before first use.
 * Dry-run reports a missing key and does not write.
 *
 * @param {{ getSecret: Function, setSecretConfirmed?: Function }} vault
 * @param {string} key
 * @param {string} purpose
 * @param {{ dryRun?: boolean, generate?: () => string, log?: (line: string) => void }} [opts]
 */
export async function reuseOrCreateSecret(vault, key, purpose, opts = {}) {
  const name = String(key || "").trim();
  if (!name) throw new Error(`${purpose}: vault key name is empty`);
  const existing = await vault.getSecret(name, { optional: true });
  if (typeof existing === "string" && existing.length > 0) {
    opts.log?.(`reusing vault key ${name}`);
    return { value: existing, created: false, wouldCreate: false };
  }
  if (opts.dryRun) {
    opts.log?.(`dry-run: would create vault key ${name}`);
    return { value: "", created: false, wouldCreate: true };
  }
  if (typeof opts.generate !== "function") {
    throw new Error(`${purpose}: vault key ${name} is missing. If the key was recently added, run \`bw sync\`.`);
  }
  if (typeof vault.setSecretConfirmed !== "function") {
    throw new Error(`hdc needs updating: storing ${name} requires setSecretConfirmed`);
  }
  const value = opts.generate();
  if (!value) throw new Error(`${purpose}: generated value for ${name} was empty`);
  await vault.setSecretConfirmed(name, value);
  opts.log?.(`stored ${purpose} in vault as ${name}`);
  return { value, created: true, wouldCreate: false };
}
