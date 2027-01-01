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
  const ip = str(row.ip);
  if (!systemId) throw new Error("deployment.system_id is required");
  if (!hostname) throw new Error("deployment.hostname is required");
  if (!ip) throw new Error("deployment.ip is required");

  const ssh = isObject(row.ssh) ? row.ssh : {};
  const user = str(ssh.user);
  const keyPath = str(ssh.key_path) || "%USERPROFILE%\\.ssh\\id_ed25519.pub";
  if (!user) throw new Error("deployment.ssh.user is required");
  if (!/^[a-z][a-z0-9-]*$/.test(user) || user === "root" || user.length > 32) {
    throw new Error("deployment.ssh.user must be a Raspberry Pi OS username: lowercase, start with a letter");
  }

  const network = str(row.network) || "wifi";
  if (network !== "wifi" && network !== "ethernet") {
    throw new Error("deployment.network must be wifi or ethernet");
  }

  const wifiIn = isObject(row.wifi) ? row.wifi : {};
  const ssid = str(wifiIn.ssid);
  const ssidVaultKey = str(wifiIn.ssid_vault_key);
  const pskVaultKey = str(wifiIn.psk_vault_key);
  const country = str(wifiIn.country) || "US";
  if (network === "wifi") {
    if (!ssid && !ssidVaultKey) {
      throw new Error("wifi requires ssid or ssid_vault_key");
    }
    if (ssid && ssidVaultKey) {
      throw new Error("wifi accepts ssid or ssid_vault_key, not both");
    }
    if (!pskVaultKey) throw new Error("wifi.psk_vault_key is required and must name an existing vault key");
    if (country !== "US") throw new Error("wifi.country must be US");
  }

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
    ip,
    dnsName: str(row.dns_name),
    ssh: { user, keyPath },
    network,
    wifi: {
      ssid,
      ssidVaultKey,
      pskVaultKey,
      country,
    },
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
