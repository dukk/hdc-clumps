/**
 * First-boot files consumed by the pinned OctoPi 1.1.0 image.
 *
 * firstboot reads /boot/firmware/custom.toml (config_version 1) and applies
 * hostname, user, SSH keys, WLAN country, and timezone.
 * userconfig.service reads userconf.txt as user:sha512-hash and then deletes it.
 * copy-network-manager-config copies wifi.nmconnection into NetworkManager on each boot.
 * octopi-wpa-supplicant.txt and octopi-network.txt are not used by this image.
 */

const STOCK_WIFI = `# Uncomment everything below this line and set your ssid and password
# [connection]
# id=wifi
# uuid=593819b8-135a-4a3e-9611-c36cdeadbeef
# type=wifi
# interface-name=wlan0

# [wifi]
# mode=infrastructure
# ssid=set your wifi ssid here

# [wifi-security]
# auth-alg=open
# key-mgmt=wpa-psk
# psk=set your password here

# [ipv4]
# method=auto

# [ipv6]
# addr-gen-mode=default
# method=auto

# [proxy]
`;

/** @param {string} value */
export function tomlString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** @param {string} value */
function nmValue(value) {
  return String(value).replace(/\n/g, "");
}

/**
 * @param {object} input
 * @param {string} input.hostname
 * @param {string} input.user
 * @param {string} input.passwordHash sha512-crypt hash, including the $6$ prefix
 * @param {string} input.sshPublicKey
 * @param {string} input.timezone
 * @param {"wifi"|"ethernet"} input.network
 * @param {string} [input.ssid]
 * @param {string} [input.psk]
 * @param {string} [input.country]
 */
export function renderFirstBoot(input) {
  if (!input.passwordHash.startsWith("$6$")) {
    throw new Error("user password hash must be a sha512-crypt hash");
  }
  const key = String(input.sshPublicKey || "").trim();
  if (!key.startsWith("ssh-")) throw new Error("SSH public key is missing or not an OpenSSH public key");

  const lines = [
    "config_version = 1",
    "",
    "[system]",
    `hostname = ${tomlString(input.hostname)}`,
    "",
    "[user]",
    `name = ${tomlString(input.user)}`,
    `password = ${tomlString(input.passwordHash)}`,
    "password_encrypted = true",
    "",
    "[ssh]",
    "enabled = true",
    "password_authentication = false",
    `authorized_keys = [${tomlString(key)}]`,
    "",
    "[locale]",
    `timezone = ${tomlString(input.timezone)}`,
    "keymap = \"us\"",
  ];

  if (input.network === "wifi") {
    if (!input.ssid || !input.psk) throw new Error("Wi-Fi first boot needs an SSID and passphrase");
    lines.push(
      "",
      "[wlan]",
      `ssid = ${tomlString(input.ssid)}`,
      `password = ${tomlString(input.psk)}`,
      "password_encrypted = false",
      `country = ${tomlString(input.country || "US")}`,
      "hidden = false",
    );
  }

  const customToml = `${lines.join("\n")}\n`;
  const userconf = `${input.user}:${input.passwordHash}\n`;
  const wifi = input.network === "wifi" ? renderWifiNmconnection(input.ssid, input.psk) : STOCK_WIFI;
  return {
    "custom.toml": customToml,
    "userconf.txt": userconf,
    "wifi.nmconnection": wifi,
    ssh: "",
  };
}

/**
 * @param {string} ssid
 * @param {string} psk
 */
export function renderWifiNmconnection(ssid, psk) {
  return `[connection]
id=wifi
uuid=593819b8-135a-4a3e-9611-c36cdeadbeef
type=wifi
interface-name=wlan0

[wifi]
mode=infrastructure
ssid=${nmValue(ssid)}

[wifi-security]
auth-alg=open
key-mgmt=wpa-psk
psk=${nmValue(psk)}

[ipv4]
method=auto

[ipv6]
addr-gen-mode=default
method=auto

[proxy]
`;
}

/**
 * Redact secrets before printing a first-boot plan.
 * @param {Record<string, string>} files
 * @param {string[]} secrets
 */
export function redactFirstBoot(files, secrets) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, body] of Object.entries(files)) {
    let text = body;
    for (const secret of secrets) {
      if (secret) text = text.split(secret).join("[redacted]");
    }
    text = text.replace(/\$6\$[^\s"]+/g, "[redacted-hash]");
    out[name] = text;
  }
  return out;
}
