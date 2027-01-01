import { OCTOPI_IMAGE, DEFAULT_SIZE_TOLERANCE_BYTES } from "./octopi-image.mjs";

/** @param {unknown} v */
export function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** @param {unknown} v */
function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * @param {unknown} config
 * @param {string | undefined} systemId
 */
export function selectDeployment(config, systemId) {
  if (!isObject(config) || !Array.isArray(config.deployments) || config.deployments.length === 0) {
    throw new Error("config.deployments must be a non-empty array");
  }
  const rows = config.deployments.filter(isObject);
  if (systemId) {
    const found = rows.find((row) => str(row.system_id) === systemId);
    if (!found) throw new Error(`no deployment with system_id ${systemId}`);
    return normalizeDeployment(found);
  }
  if (rows.length !== 1) {
    throw new Error("pass --system-id when config.deployments has more than one entry");
  }
  return normalizeDeployment(rows[0]);
}

/**
 * @param {Record<string, unknown>} row
 */
export function normalizeDeployment(row) {
  const systemId = str(row.system_id);
  const hostname = str(row.hostname);
  const host = str(row.host);
  if (!systemId) throw new Error("deployment.system_id is required");
  if (!hostname) throw new Error("deployment.hostname is required");
  if (!host) throw new Error("deployment.host is required");
  if (row.ip !== undefined) {
    throw new Error("deployment.host is the SSH and API target; do not set ip");
  }
  const dnsName = str(row.dns_name);
  if (row.dns_name !== undefined && row.dns_name !== null && row.dns_name !== "") {
    if (!dnsName || !/^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))+$/.test(dnsName)) {
      throw new Error("deployment.dns_name must be an FQDN");
    }
  }
  if (row.network !== undefined || row.wifi !== undefined) {
    throw new Error("deployment.interfaces replaces network and wifi");
  }

  const ssh = isObject(row.ssh) ? row.ssh : {};
  const user = str(ssh.user);
  const keyPath = str(ssh.key_path) || "%USERPROFILE%\\.ssh\\id_ed25519.pub";
  if (!user) throw new Error("deployment.ssh.user is required");
  if (!/^[a-z][a-z0-9-]*$/.test(user) || user === "root" || user.length > 32) {
    throw new Error("deployment.ssh.user must be a Raspberry Pi OS username: lowercase, start with a letter");
  }
  if (!keyPath.toLowerCase().endsWith(".pub")) {
    throw new Error("deployment.ssh.key_path must end in .pub");
  }

  const interfaces = normalizeInterfaces(row.interfaces);
  const wifiInterface = interfaces.find((iface) => iface.type === "wifi") ?? null;

  const flashIn = isObject(row.flash) ? row.flash : {};
  const imageIn = isObject(row.image) ? row.image : {};
  const octo = isObject(row.octoprint) ? row.octoprint : {};
  const profile = isObject(octo.printer_profile) ? octo.printer_profile : {};
  const volume = isObject(profile.volume) ? profile.volume : {};
  const extruder = isObject(profile.extruder) ? profile.extruder : {};
  const serial = isObject(octo.serial) ? octo.serial : {};

  const adminUser = str(octo.admin_user);
  const adminPasswordKey = str(octo.admin_password_vault_key);
  const apiKeyEnv = str(octo.api_key_env_name);
  if (!adminUser) throw new Error("octoprint.admin_user is required");
  if (!adminPasswordKey) throw new Error("octoprint.admin_password_vault_key is required");
  if (!apiKeyEnv) throw new Error("octoprint.api_key_env_name is required");

  return {
    systemId,
    hostname,
    host,
    dnsName,
    ssh: { user, keyPath },
    interfaces,
    wifi: wifiInterface ? wifiInterface.wifi : null,
    timezone: str(row.timezone) || "America/New_York",
    image: {
      url: str(imageIn.url) || OCTOPI_IMAGE.url,
      sha256: (str(imageIn.sha256) || OCTOPI_IMAGE.sha256).toLowerCase(),
      imgSha256: (str(imageIn.img_sha256) || OCTOPI_IMAGE.imgSha256).toLowerCase(),
      zipName: OCTOPI_IMAGE.zipName,
      imgName: OCTOPI_IMAGE.imgName,
    },
    flash: {
      expectedSerial: str(flashIn.expected_serial),
      expectedModel: str(flashIn.expected_model),
      expectedSizeBytes: numberOrNull(flashIn.expected_size_bytes),
      sizeToleranceBytes: numberOrNull(flashIn.size_tolerance_bytes) ?? DEFAULT_SIZE_TOLERANCE_BYTES,
      piPasswordKey: str(flashIn.pi_password_vault_key) || "HDC_OCTOPI_MK3_PI_PASSWORD",
    },
    octoprint: {
      adminUser,
      adminPasswordKey,
      apiKeyEnv,
      webcam: octo.webcam === true,
      tracking: octo.tracking === true,
      onlineCheck: octo.online_check !== false,
      serial: {
        port: str(serial.port) || "AUTO",
        baudrate: numberOrNull(serial.baudrate) ?? 115200,
        autoconnect: serial.autoconnect === true,
      },
      printerProfile: {
        id: str(profile.id) || "prusa_mk3",
        name: str(profile.name) || "Prusa MK3",
        model: str(profile.model) || "Prusa MK3",
        volume: {
          formFactor: str(volume.formFactor) || "rectangular",
          origin: str(volume.origin) || "lowerleft",
          width: numberOrNull(volume.width) ?? 250,
          depth: numberOrNull(volume.depth) ?? 210,
          height: numberOrNull(volume.height) ?? 210,
        },
        heatedBed: profile.heatedBed !== false,
        extruder: {
          count: numberOrNull(extruder.count) ?? 1,
          nozzleDiameter: numberOrNull(extruder.nozzleDiameter) ?? 0.4,
        },
      },
    },
  };
}

/**
 * @param {unknown} value
 */
function normalizeInterfaces(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("deployment.interfaces must be a non-empty array");
  }
  const seen = new Set();
  return value.map((entry, index) => {
    if (!isObject(entry)) throw new Error(`interfaces[${index}] must be an object`);
    const name = str(entry.name);
    const type = str(entry.type);
    if (!name) throw new Error(`interfaces[${index}].name is required`);
    if (seen.has(name)) throw new Error(`duplicate interface ${name}`);
    seen.add(name);
    if (type !== "wifi" && type !== "ethernet") {
      throw new Error(`interfaces[${index}].type must be wifi or ethernet`);
    }
    if (entry.address !== undefined || entry.ip !== undefined) {
      throw new Error(`interface ${name} uses DHCP; do not set a static address`);
    }
    if (type === "ethernet") {
      if (entry.wifi !== undefined) throw new Error(`ethernet interface ${name} must not include wifi`);
      return { name, type, dhcp: true };
    }
    if (name !== "wlan0") {
      throw new Error("the OctoPi image copies Wi-Fi from wlan0; name the wifi interface wlan0");
    }
    const wifiIn = isObject(entry.wifi) ? entry.wifi : {};
    const ssid = str(wifiIn.ssid);
    const ssidVaultKey = str(wifiIn.ssid_vault_key);
    const pskVaultKey = str(wifiIn.psk_vault_key);
    const country = str(wifiIn.country) || "US";
    if (!ssid && !ssidVaultKey) throw new Error("wifi requires ssid or ssid_vault_key");
    if (ssid && ssidVaultKey) throw new Error("wifi accepts ssid or ssid_vault_key, not both");
    if (!pskVaultKey) throw new Error("wifi.psk_vault_key is required and must name an existing vault key");
    if (!/^[A-Z]{2}$/.test(country)) throw new Error("wifi.country must be a two-letter uppercase country code");
    return {
      name,
      type,
      dhcp: true,
      wifi: { ssid, ssidVaultKey, pskVaultKey, country },
    };
  });
}

/** @param {unknown} v */
function numberOrNull(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/**
 * Apply flash identity overrides from flags.
 * @param {ReturnType<typeof normalizeDeployment>} deployment
 * @param {Record<string, string>} flags
 */
export function applyFlashOverrides(deployment, flags) {
  const next = structuredClone(deployment);
  if (flags["expected-serial"]) next.flash.expectedSerial = flags["expected-serial"].trim();
  if (flags["expected-model"]) next.flash.expectedModel = flags["expected-model"].trim();
  if (flags["expected-size"]) {
    const size = Number(flags["expected-size"]);
    if (!Number.isFinite(size) || size <= 0) throw new Error("--expected-size must be a positive byte count");
    next.flash.expectedSizeBytes = size;
  }
  return next;
}
