import { MAX_FLASH_BYTES } from "./octopi-image.mjs";

/** @param {unknown} v */
function text(v) {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}

/** @param {unknown} v */
function flag(v) {
  return v === true || v === "True" || v === "true" || v === 1 || v === "1";
}

/**
 * PowerShell 5.1 ConvertTo-Json turns a one-item array into a single object.
 * @param {unknown} value
 */
function asArray(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "object") return [value];
  return [];
}

/**
 * Normalize a Get-Disk / Get-Partition / Get-Volume snapshot.
 * @param {Record<string, unknown>} raw
 */
export function normalizeDisk(raw) {
  const volumes = asArray(raw.volumes);
  return {
    number: Number(raw.number ?? raw.Number),
    serial: text(raw.serial ?? raw.SerialNumber),
    size: Number(raw.size ?? raw.Size),
    busType: text(raw.busType ?? raw.BusType),
    friendlyName: text(raw.friendlyName ?? raw.FriendlyName),
    model: text(raw.model ?? raw.Model),
    isBoot: flag(raw.isBoot ?? raw.IsBoot),
    isSystem: flag(raw.isSystem ?? raw.IsSystem),
    isRemovable: flag(raw.isRemovable ?? raw.IsRemovable),
    mediaType: text(raw.mediaType ?? raw.MediaType),
    volumes: volumes.map((vol) => {
      const row = vol && typeof vol === "object" ? /** @type {Record<string, unknown>} */ (vol) : {};
      const access = asArray(row.accessPaths ?? row.AccessPaths);
      return {
        driveLetter: text(row.driveLetter ?? row.DriveLetter).replace(":", "").toUpperCase(),
        label: text(row.label ?? row.FileSystemLabel),
        path: text(row.path ?? row.Path),
        accessPaths: access.map((item) => text(item)).filter(Boolean),
        isSystem: flag(row.isSystem ?? row.IsSystem),
        isBoot: flag(row.isBoot ?? row.IsBoot),
      };
    }),
  };
}

/**
 * @param {ReturnType<typeof normalizeDisk>} disk
 * @param {{ expectedSerial?: string, expectedModel?: string, expectedSizeBytes?: number | null, sizeToleranceBytes?: number }} expected
 * @param {{ systemDrive?: string, oneDriveLetter?: string }} env
 */
export function evaluateDisk(disk, expected, env = {}) {
  const reasons = [];
  if (!Number.isInteger(disk.number) || disk.number < 0) reasons.push("disk number is missing");
  if (!Number.isFinite(disk.size) || disk.size <= 0) reasons.push("disk size is missing");

  const bus = disk.busType.toUpperCase();
  if (bus !== "USB" && bus !== "SD") {
    reasons.push(`BusType ${disk.busType || "(empty)"} is not USB or SD`);
  }
  if (bus !== "USB" && !disk.isRemovable) {
    reasons.push("disk is not removable");
  }
  if (disk.isBoot) reasons.push("disk is the boot disk");
  if (disk.isSystem) reasons.push("disk is the system disk");
  if (disk.size > MAX_FLASH_BYTES) reasons.push("disk is larger than 256 GB");

  const systemDrive = text(env.systemDrive).replace(":", "").toUpperCase() || "C";
  const oneDriveLetter = text(env.oneDriveLetter).replace(":", "").toUpperCase();
  const oneDrivePath = text(env.oneDrivePath);
  for (const vol of disk.volumes) {
    const paths = [vol.path, ...(vol.accessPaths || [])].filter(Boolean);
    if (vol.isSystem) reasons.push("disk holds a system volume");
    if (vol.driveLetter && vol.driveLetter === systemDrive) {
      reasons.push(`disk holds the Windows volume ${vol.driveLetter}:`);
    }
    if (oneDriveLetter && vol.driveLetter === oneDriveLetter) {
      reasons.push(`disk holds the OneDrive volume ${vol.driveLetter}:`);
    }
    if (/onedrive/i.test(vol.label) || paths.some((path) => /onedrive/i.test(path))) {
      reasons.push("disk holds a OneDrive volume");
    }
    if (oneDrivePath && paths.some((path) => path.toLowerCase().startsWith(oneDrivePath.toLowerCase()))) {
      reasons.push("disk holds a OneDrive volume");
    }
    if (paths.some((path) => path.replace(/\\+$/, "").toUpperCase() === `${systemDrive}:`)) {
      reasons.push(`disk holds the Windows volume ${systemDrive}:`);
    }
  }

  const expectedSerial = text(expected.expectedSerial);
  const expectedModel = text(expected.expectedModel);
  const expectedSize = expected.expectedSizeBytes;
  const tolerance = expected.sizeToleranceBytes ?? 0;
  const model = disk.model || disk.friendlyName;
  const modelMatch =
    Boolean(expectedModel) &&
    (disk.model.toLowerCase() === expectedModel.toLowerCase() ||
      disk.friendlyName.toLowerCase() === expectedModel.toLowerCase());
  const sizeMatch =
    typeof expectedSize === "number" &&
    Number.isFinite(expectedSize) &&
    Math.abs(disk.size - expectedSize) <= tolerance;

  const serialMatch =
    Boolean(expectedSerial) && Boolean(disk.serial) && disk.serial.toLowerCase() === expectedSerial.toLowerCase();

  if (expectedSerial && disk.serial && !serialMatch) {
    reasons.push("disk serial does not match the expected serial");
  }

  const identityOk = serialMatch || (modelMatch && sizeMatch);
  if (!identityOk) {
    if (!disk.serial) {
      reasons.push(
        `disk serial is empty, so model and size must match (model ${model || "(empty)"}, size ${disk.size})`,
      );
    } else if (!expectedSerial && !(modelMatch && sizeMatch)) {
      reasons.push("disk identity matches neither the expected serial nor the expected model and size");
    } else if (!serialMatch && !(modelMatch && sizeMatch)) {
      reasons.push("disk identity matches neither the expected serial nor the expected model and size");
    }
  }

  if (typeof expectedSize === "number" && !sizeMatch) {
    reasons.push(`disk size ${disk.size} is outside ${expectedSize} ± ${tolerance} bytes`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    identity: serialMatch ? "serial" : modelMatch && sizeMatch ? "model-size" : "none",
    disk,
  };
}

/**
 * Public disk identity for logs. No secrets.
 * @param {ReturnType<typeof normalizeDisk>} disk
 */
export function diskSummary(disk) {
  return {
    number: disk.number,
    serial: disk.serial || "",
    size: disk.size,
    busType: disk.busType,
    friendlyName: disk.friendlyName,
    model: disk.model,
    isBoot: disk.isBoot,
    isSystem: disk.isSystem,
    isRemovable: disk.isRemovable,
    mediaType: disk.mediaType,
    volumes: disk.volumes.map((vol) => ({
      driveLetter: vol.driveLetter,
      label: vol.label,
      path: vol.path,
      accessPaths: vol.accessPaths,
    })),
  };
}

/**
 * Access paths that flash may remove before Clear-Disk.
 * Volume GUID paths (`\\?\Volume{...}\`) cannot be removed and are skipped.
 * Drive-letter and mount-folder paths stay, and a failure to remove one aborts.
 * @param {string[]} paths
 */
export function accessPathsToRemove(paths) {
  return (Array.isArray(paths) ? paths : []).filter((path) => {
    const text = String(path || "");
    if (!text) return false;
    return !text.toLowerCase().startsWith("\\\\?\\volume");
  });
}

/**
 * Identity fields that must stay the same between the first check and the write.
 * @param {ReturnType<typeof normalizeDisk>} disk
 */
export function diskIdentityKey(disk) {
  return JSON.stringify({
    number: disk.number,
    serial: disk.serial,
    size: disk.size,
    busType: disk.busType,
    friendlyName: disk.friendlyName,
    model: disk.model,
    isBoot: disk.isBoot,
    isSystem: disk.isSystem,
    isRemovable: disk.isRemovable,
    volumes: disk.volumes,
  });
}
