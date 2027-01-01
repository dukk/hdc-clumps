/**
 * Guest migration for `proxmox maintain --migrate`.
 * Preflight reads live cluster state before any write, in both dry-run and live runs.
 * QEMU uses `qm migrate`. LXC uses `pct migrate`, with `--restart` when the container is running.
 */
import { createDryRunExecGuard } from "./proxmox-maintain-exec.mjs";

export const MIGRATE_CLUSTER_RESOURCES_CMD = "pvesh get /cluster/resources --output-format json";
export const MIGRATE_DEFAULT_TIMEOUT_SEC = 180;
const SIZE_UNITS = Object.freeze({ K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 });
const QEMU_DISK_RE = /^(?:ide|sata|scsi|virtio)\d+$|^(?:efidisk|tpmstate)\d+$|^unused\d+$/;
const LXC_VOLUME_RE = /^rootfs$|^mp\d+$|^unused\d+$/;

/**
 * @param {string} node
 * @param {"qemu" | "lxc"} type
 * @param {number} vmid
 */
export function guestConfigCommand(node, type, vmid) {
  return `pvesh get /nodes/${node}/${type}/${vmid}/config --output-format json`;
}

/**
 * @param {string} node
 * @param {string} storage
 */
export function storageStatusCommand(node, storage) {
  return `pvesh get /nodes/${node}/storage/${storage}/status --output-format json`;
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseDiskSizeBytes(raw) {
  const text = String(raw ?? "").trim();
  const match = text.match(/^(\d+(?:\.\d+)?)([KMGT])?$/i);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n < 0) return null;
  const unit = (match[2] || "G").toUpperCase();
  return Math.round(n * SIZE_UNITS[unit]);
}

/**
 * @param {string} value
 */
function volumeId(value) {
  return String(value ?? "").split(",")[0].trim();
}

/**
 * @param {string} vol
 */
function storageOfVolume(vol) {
  const idx = vol.indexOf(":");
  if (idx < 1) return null;
  if (vol.startsWith("/")) return null;
  return vol.slice(0, idx);
}

/**
 * @param {string} key
 * @param {string} value
 * @param {"qemu" | "lxc"} type
 */
function isDiskEntry(key, value, type) {
  const vol = volumeId(value);
  if (!vol || vol === "none" || vol === "cdrom") return false;
  if (/(?:^|,)media=cdrom(?:,|$)/.test(value)) return false;
  if (/\.iso(?:$|,)/i.test(vol)) return false;
  if (type === "qemu") return QEMU_DISK_RE.test(key);
  return LXC_VOLUME_RE.test(key);
}

/**
 * @param {Record<string, unknown>} config
 * @param {"qemu" | "lxc"} type
 * @returns {{ key: string, storage: string, bytes: number | null, localHint: boolean }[]}
 */
export function guestDisksFromConfig(config, type) {
  /** @type {{ key: string, storage: string, bytes: number | null, localHint: boolean }[]} */
  const disks = [];
  for (const [key, raw] of Object.entries(config ?? {})) {
    if (typeof raw !== "string") continue;
    if (!isDiskEntry(key, raw, type)) continue;
    const vol = volumeId(raw);
    if (vol.startsWith("/")) continue;
    const storage = storageOfVolume(vol);
    if (!storage) continue;
    const sizeMatch = raw.match(/(?:^|,)size=([^,]+)/);
    disks.push({
      key,
      storage,
      bytes: sizeMatch ? parseDiskSizeBytes(sizeMatch[1]) : null,
      localHint: true,
    });
  }
  return disks;
}

/**
 * @param {Record<string, unknown>} config
 * @returns {string[]}
 */
export function lxcBindMounts(config) {
  /** @type {string[]} */
  const hits = [];
  for (const [key, raw] of Object.entries(config ?? {})) {
    if (!/^mp\d+$/.test(key) || typeof raw !== "string") continue;
    const vol = volumeId(raw);
    if (vol.startsWith("/")) hits.push(key);
  }
  return hits;
}

/**
 * @param {Record<string, unknown>} config
 * @returns {string[]}
 */
export function lxcDevPassthrough(config) {
  return Object.keys(config ?? {}).filter((key) => /^dev\d+$/.test(key));
}

/**
 * @param {Record<string, unknown>} config
 * @returns {string[]}
 */
export function qemuHostPassthrough(config) {
  /** @type {string[]} */
  const hits = [];
  for (const [key, raw] of Object.entries(config ?? {})) {
    if (/^hostpci\d+$/.test(key)) hits.push(key);
    if (/^usb\d+$/.test(key) && typeof raw === "string" && /(?:^|,)host=/.test(raw)) hits.push(key);
  }
  const args = typeof config?.args === "string" ? config.args : "";
  if (/scsi-generic/.test(args) || /host_device/.test(args) || /\/dev\/hdc-optical-/.test(args)) {
    hits.push("args scsi-generic");
  }
  return hits;
}

/**
 * QEMU CD-ROM entries whose volume is a storage-backed ISO.
 * Cloud-init drives and `none,media=cdrom` are omitted.
 * @param {Record<string, unknown>} config
 * @returns {{ key: string, storage: string, vol: string }[]}
 */
export function qemuCdromIsos(config) {
  /** @type {{ key: string, storage: string, vol: string }[]} */
  const hits = [];
  for (const [key, raw] of Object.entries(config ?? {})) {
    if (!QEMU_DISK_RE.test(key) || typeof raw !== "string") continue;
    const vol = volumeId(raw);
    if (!vol || vol === "none" || vol === "cdrom") continue;
    const cdrom = /(?:^|,)media=cdrom(?:,|$)/.test(raw) || /\.iso(?:$|,)/i.test(vol);
    if (!cdrom) continue;
    if (/vm-\d+-cloudinit/i.test(vol)) continue;
    if (!/\.iso$/i.test(vol.split(":")[1] ?? "")) continue;
    const storage = storageOfVolume(vol);
    if (!storage) continue;
    hits.push({ key, storage, vol });
  }
  return hits;
}

/**
 * @param {object} opts
 * @param {"qemu" | "lxc"} opts.type
 * @param {number} opts.vmid
 * @param {string} opts.targetNode
 * @param {boolean} opts.running
 * @param {boolean} opts.online
 * @param {boolean} opts.hasLocalDisks
 * @param {string | null} opts.targetStorage
 * @param {number} opts.timeoutSec
 */
export function buildMigrateCommand(opts) {
  const { type, vmid, targetNode, running, online, hasLocalDisks, targetStorage, timeoutSec } = opts;
  if (type === "lxc") {
    let cmd = `pct migrate ${vmid} ${targetNode}`;
    if (running) cmd += ` --restart --timeout ${timeoutSec}`;
    if (targetStorage) cmd += ` --target-storage ${targetStorage}`;
    return cmd;
  }
  let cmd = `qm migrate ${vmid} ${targetNode}`;
  if (running && online) {
    cmd += " --online";
    if (hasLocalDisks) cmd += " --with-local-disks";
  }
  if (targetStorage) cmd += ` --targetstorage ${targetStorage}`;
  return cmd;
}

/**
 * @param {unknown} parsed
 * @param {string} label
 */
function parseJson(parsed, label) {
  const value = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
  if (value == null) throw new Error(`${label} returned empty JSON`);
  return value;
}

/**
 * @param {{ status: number, stdout: string, stderr: string }} result
 * @param {string} label
 */
function readResult(result, label) {
  if (!result || result.status !== 0) {
    const detail = result?.stderr || result?.stdout || `exit ${result?.status}`;
    throw new Error(`${label} failed: ${String(detail).trim()}`);
  }
  return parseJson(String(result.stdout ?? ""), label);
}

/**
 * @param {unknown} status
 */
function storageIsShared(status) {
  if (!status || typeof status !== "object") return false;
  const row = /** @type {Record<string, unknown>} */ (status);
  return row.shared === 1 || row.shared === true || row.shared === "1";
}

/**
 * @param {unknown} status
 */
function storageIsActive(status) {
  if (!status || typeof status !== "object") return false;
  const row = /** @type {Record<string, unknown>} */ (status);
  const active = row.active === 1 || row.active === true || row.active === "1";
  const enabled = row.enabled === undefined || row.enabled === 1 || row.enabled === true || row.enabled === "1";
  return active && enabled;
}

/**
 * @param {unknown} status
 */
function storageContent(status) {
  if (!status || typeof status !== "object") return [];
  const raw = /** @type {Record<string, unknown>} */ (status).content;
  if (Array.isArray(raw)) return raw.map((item) => String(item));
  return String(raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * @param {unknown} status
 */
function storageAvailBytes(status) {
  if (!status || typeof status !== "object") return null;
  const row = /** @type {Record<string, unknown>} */ (status);
  const raw = row.avail ?? row.free;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Plan a migration from already-read live state. Does not issue commands.
 * @param {object} input
 * @param {number} input.vmid
 * @param {string} input.targetNode
 * @param {string | null} [input.targetStorage]
 * @param {boolean} [input.online]
 * @param {number} [input.timeoutSec]
 * @param {Record<string, unknown>[]} input.resources
 * @param {Record<string, unknown>} input.config
 * @param {Record<string, unknown>} [input.storageStatus] keyed by storage id; values are status objects or null when missing
 */
export function planGuestMigrate(input) {
  const vmid = Number(input.vmid);
  const targetNode = String(input.targetNode ?? "").trim();
  const targetStorage = input.targetStorage ? String(input.targetStorage).trim() : null;
  const online = Boolean(input.online);
  const timeoutSec = Number.isFinite(input.timeoutSec) ? Number(input.timeoutSec) : MIGRATE_DEFAULT_TIMEOUT_SEC;
  /** @type {string[]} */
  const errors = [];

  const resources = Array.isArray(input.resources) ? input.resources : [];
  const guest = resources.find((row) => Number(row.vmid) === vmid && (row.type === "qemu" || row.type === "lxc"));
  if (!guest) {
    return { ok: false, errors: [`vmid ${vmid} not found in cluster`], command: null };
  }
  const type = guest.type === "lxc" ? "lxc" : "qemu";
  const sourceNode = typeof guest.node === "string" ? guest.node.trim() : "";
  const status = typeof guest.status === "string" ? guest.status : "";
  const running = status === "running";

  const target = resources.find((row) => row.type === "node" && String(row.node ?? "") === targetNode);
  if (!targetNode || !target) {
    errors.push(`target node ${JSON.stringify(targetNode)} is unknown`);
  } else if (String(target.status ?? "") !== "online") {
    errors.push(`target node ${JSON.stringify(targetNode)} is offline`);
  }
  if (sourceNode && targetNode && sourceNode === targetNode) {
    errors.push(`target node ${JSON.stringify(targetNode)} is the same as the source`);
  }
  if (guest.hastate != null && String(guest.hastate).trim() !== "") {
    errors.push(`vmid ${vmid} is HA-managed; use ha-manager instead of --migrate`);
  }
  const lock = input.config && typeof input.config.lock === "string" ? input.config.lock.trim() : "";
  if (lock) errors.push(`vmid ${vmid} is locked (${lock})`);

  if (type === "lxc") {
    const binds = lxcBindMounts(input.config ?? {});
    if (binds.length) errors.push(`CT ${vmid} has bind mounts (${binds.join(", ")})`);
    const devs = lxcDevPassthrough(input.config ?? {});
    if (devs.length) errors.push(`CT ${vmid} has device passthrough (${devs.join(", ")})`);
  } else {
    const pass = qemuHostPassthrough(input.config ?? {});
    if (pass.length) errors.push(`VM ${vmid} has host passthrough (${pass.join(", ")})`);
    if (running && !online) {
      errors.push(`VM ${vmid} is running; pass --online for a live migration, or stop it for an offline migration`);
    }
    const isoStatus = input.storageStatus && typeof input.storageStatus === "object" ? input.storageStatus : {};
    for (const iso of qemuCdromIsos(input.config ?? {})) {
      const row = isoStatus[iso.storage];
      if (!row || !storageIsShared(row)) {
        errors.push(
          `VM ${vmid} has local CD-ROM media on ${iso.key} (${iso.vol}); eject it with qm set ${vmid} --${iso.key} none,media=cdrom`,
        );
      }
    }
  }

  const disks = guestDisksFromConfig(input.config ?? {}, type);
  const storageStatus = input.storageStatus && typeof input.storageStatus === "object" ? input.storageStatus : {};
  /** @type {{ key: string, storage: string, bytes: number | null }[]} */
  const localDisks = [];
  for (const disk of disks) {
    const statusRow = storageStatus[disk.storage];
    const shared = statusRow ? storageIsShared(statusRow) : false;
    if (!shared) localDisks.push(disk);
  }

  const neededContent = type === "lxc" ? "rootdir" : "images";
  /** @type {Map<string, number>} */
  const bytesByStorage = new Map();
  for (const disk of localDisks) {
    if (disk.bytes == null) {
      errors.push(`vmid ${vmid} disk ${disk.key} has no size`);
      continue;
    }
    const dest = targetStorage || disk.storage;
    bytesByStorage.set(dest, (bytesByStorage.get(dest) ?? 0) + disk.bytes);
    if (!targetStorage) {
      const onTarget = storageStatus[disk.storage];
      if (!onTarget) {
        errors.push(
          `vmid ${vmid} has local disks on storage ${JSON.stringify(disk.storage)}, which does not exist on ${targetNode}, and no --target-storage was given`,
        );
      }
    }
  }

  const storagesToCheck = new Set(bytesByStorage.keys());
  if (targetStorage) storagesToCheck.add(targetStorage);
  for (const storage of storagesToCheck) {
    const row = storageStatus[storage];
    if (!row) {
      errors.push(`target storage ${JSON.stringify(storage)} is missing on ${targetNode}`);
      continue;
    }
    if (!storageIsActive(row)) {
      errors.push(`target storage ${JSON.stringify(storage)} is inactive on ${targetNode}`);
    }
    if (!storageContent(row).includes(neededContent)) {
      errors.push(`target storage ${JSON.stringify(storage)} lacks content type ${neededContent}`);
    }
    const need = Math.ceil((bytesByStorage.get(storage) ?? 0) * 1.1);
    if (need > 0) {
      const avail = storageAvailBytes(row);
      if (avail == null) {
        errors.push(`target storage ${JSON.stringify(storage)} did not report free space`);
      } else if (avail < need) {
        errors.push(
          `target storage ${JSON.stringify(storage)} has ${avail} bytes free, need ${need} (local disks plus 10%)`,
        );
      }
    }
  }

  if (errors.length) return { ok: false, errors, command: null, type, sourceNode, status, running };

  const command = buildMigrateCommand({
    type,
    vmid,
    targetNode,
    running,
    online,
    hasLocalDisks: localDisks.length > 0,
    targetStorage,
    timeoutSec,
  });
  return {
    ok: true,
    errors: [],
    command,
    type,
    sourceNode,
    status,
    running,
    localDisks: localDisks.length,
  };
}

/**
 * @param {object} opts
 * @param {{ run: Function }} opts.exec
 * @param {number} opts.vmid
 * @param {string} opts.targetNode
 * @param {string} [opts.readNode] node used for the cluster-wide resource read
 * @param {string | null} [opts.targetStorage]
 * @param {boolean} [opts.online]
 * @param {number} [opts.timeoutSec]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} [opts.warn]
 */
export async function runGuestMigrate(opts) {
  const {
    exec,
    vmid,
    targetNode,
    readNode = targetNode,
    targetStorage = null,
    online = false,
    timeoutSec = MIGRATE_DEFAULT_TIMEOUT_SEC,
    dryRun = false,
    log,
    warn = log,
  } = opts;
  const reader = dryRun ? createDryRunExecGuard(exec) : exec;

  /**
   * @param {string} node
   * @param {string} cmd
   * @param {number} [timeoutMs]
   */
  async function run(node, cmd, timeoutMs) {
    return Promise.resolve(reader.run(node, cmd, timeoutMs));
  }

  let resources;
  try {
    const listed = readResult(await run(readNode, MIGRATE_CLUSTER_RESOURCES_CMD), "cluster resources");
    if (!Array.isArray(listed)) throw new Error("cluster resources did not return a JSON array");
    resources = listed;
  } catch (e) {
    warn(`migrate: ${/** @type {Error} */ (e).message || e}`);
    return { ok: false, errors: [String(/** @type {Error} */ (e).message || e)], command: null };
  }

  const guest = resources.find((row) => Number(row.vmid) === vmid && (row.type === "qemu" || row.type === "lxc"));
  if (!guest) {
    const message = `vmid ${vmid} not found in cluster`;
    warn(`migrate: ${message}`);
    return { ok: false, errors: [message], command: null };
  }
  const type = guest.type === "lxc" ? "lxc" : "qemu";
  const sourceNode = String(guest.node ?? "");
  const beforeStatus = String(guest.status ?? "");
  const target = resources.find((row) => row.type === "node" && String(row.node ?? "") === targetNode);
  if (!target) {
    const message = `target node ${JSON.stringify(targetNode)} is unknown`;
    warn(`migrate: ${message}`);
    log("migrate: stopped before any write.");
    return { ok: false, errors: [message], command: null };
  }
  if (String(target.status ?? "") !== "online") {
    const message = `target node ${JSON.stringify(targetNode)} is offline`;
    warn(`migrate: ${message}`);
    log("migrate: stopped before any write.");
    return { ok: false, errors: [message], command: null };
  }

  let config;
  try {
    const cfg = readResult(await run(sourceNode, guestConfigCommand(sourceNode, type, vmid)), "guest config");
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("guest config did not return a JSON object");
    config = cfg;
  } catch (e) {
    warn(`migrate: ${/** @type {Error} */ (e).message || e}`);
    return { ok: false, errors: [String(/** @type {Error} */ (e).message || e)], command: null };
  }

  const disks = guestDisksFromConfig(config, type);
  const storageIds = new Set(disks.map((disk) => disk.storage));
  if (type === "qemu") {
    for (const iso of qemuCdromIsos(config)) storageIds.add(iso.storage);
  }
  if (targetStorage) storageIds.add(targetStorage);
  /** @type {Record<string, unknown>} */
  const storageStatus = {};
  for (const storage of storageIds) {
    try {
      const row = readResult(
        await run(targetNode, storageStatusCommand(targetNode, storage)),
        `storage status ${storage}`,
      );
      storageStatus[storage] = row && typeof row === "object" ? row : null;
    } catch {
      storageStatus[storage] = null;
    }
  }

  const plan = planGuestMigrate({
    vmid,
    targetNode,
    targetStorage,
    online,
    timeoutSec,
    resources,
    config,
    storageStatus,
  });
  if (!plan.ok) {
    for (const err of plan.errors) warn(`migrate: ${err}`);
    log("migrate: stopped before any write.");
    return { ok: false, errors: plan.errors, command: null, dryRun };
  }

  log(`migrate: ${dryRun ? "dry-run " : ""}${plan.command}`);
  if (dryRun) {
    return { ok: true, errors: [], command: plan.command, dryRun: true, type, sourceNode, targetNode };
  }

  const sshTimeoutMs = Math.max(600_000, (Number(timeoutSec) + 120) * 1000);
  const wrote = await Promise.resolve(exec.run(sourceNode, plan.command, sshTimeoutMs));
  if (!wrote || wrote.status !== 0) {
    const detail = wrote?.stderr || wrote?.stdout || `exit ${wrote?.status}`;
    warn(`migrate: command failed: ${plan.command}: ${String(detail).trim()}`);
    return { ok: false, errors: [`migrate command failed`], command: plan.command };
  }

  let after;
  try {
    const listed = readResult(await Promise.resolve(exec.run(targetNode, MIGRATE_CLUSTER_RESOURCES_CMD)), "cluster resources");
    if (!Array.isArray(listed)) throw new Error("cluster resources did not return a JSON array");
    after = listed.find((row) => Number(row.vmid) === vmid);
  } catch (e) {
    warn(`migrate: verify failed: ${/** @type {Error} */ (e).message || e}`);
    return { ok: false, errors: ["migrate verify failed"], command: plan.command };
  }
  const afterNode = after && typeof after.node === "string" ? after.node : "";
  const afterStatus = after && typeof after.status === "string" ? after.status : "";
  if (afterNode !== targetNode || afterStatus !== beforeStatus) {
    warn(
      `migrate: verify failed: vmid ${vmid} is on ${afterNode || "unknown"} status ${afterStatus || "unknown"}, expected ${targetNode} ${beforeStatus}`,
    );
    return { ok: false, errors: ["migrate verify failed"], command: plan.command };
  }
  log(`migrate: vmid ${vmid} is on ${targetNode} (${afterStatus}).`);
  return { ok: true, errors: [], command: plan.command, type, sourceNode, targetNode, status: afterStatus };
}
