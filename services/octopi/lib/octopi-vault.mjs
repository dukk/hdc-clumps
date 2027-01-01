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
    throw new Error(`${purpose}: vault key ${name} is missing or empty. This clump does not create it.`);
  }
  return value;
}

/**
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 * @param {{ getSecret: (key: string, opts?: { optional?: boolean }) => Promise<string> }} vault
 */
export async function resolveWifiSecrets(deployment, vault) {
  if (deployment.network !== "wifi") {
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
