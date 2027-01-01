import { flagGet } from "hdc/package/parse-argv-flags.mjs";

import { normalizeNfsMounts } from "./nfs-client-mount.mjs";

const ARM_QEMU_SYSTEM_ID = /^vm-arm-[a-z]+$/;

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} source
 */
function deepMerge(target, source) {
  for (const [key, val] of Object.entries(source)) {
    if (isObject(val) && isObject(target[key])) {
      deepMerge(/** @type {Record<string, unknown>} */ (target[key]), val);
    } else {
      target[key] = val;
    }
  }
  return target;
}

/**
 * @param {Record<string, unknown>} defaults
 * @param {Record<string, unknown>} entry
 */
function mergeDeploymentEntry(defaults, entry) {
  const base = structuredClone(defaults);
  deepMerge(base, entry);
  const systemId =
    typeof entry.system_id === "string" && entry.system_id.trim()
      ? entry.system_id.trim()
      : typeof base.system_id === "string"
        ? base.system_id.trim()
        : "";
  if (systemId) base.system_id = systemId;
  return base;
}

/**
 * @param {Record<string, unknown>} cfg
 */
export function normalizeArmConfig(cfg) {
  if (!isObject(cfg)) throw new Error("arm config must be a JSON object");
  if (!Array.isArray(cfg.deployments) || cfg.deployments.length === 0) {
    throw new Error("arm config needs deployments[]");
  }
  const defaults = isObject(cfg.defaults) ? structuredClone(cfg.defaults) : {};
  const deployments = cfg.deployments.filter(isObject).map((entry) => mergeDeploymentEntry(defaults, entry));
  if (!deployments.length) throw new Error("deployments[] is empty");
  const ids = new Set();
  for (const d of deployments) {
    const sid = typeof d.system_id === "string" ? d.system_id.trim() : "";
    if (!ARM_QEMU_SYSTEM_ID.test(sid)) {
      throw new Error(`system_id ${JSON.stringify(sid)} must match vm-arm-<letter>`);
    }
    if (ids.has(sid)) throw new Error(`duplicate system_id ${JSON.stringify(sid)}`);
    ids.add(sid);
    const mode = typeof d.mode === "string" && d.mode.trim() ? d.mode.trim() : "proxmox-qemu";
    if (mode !== "proxmox-qemu" && mode !== "configure-only") {
      throw new Error(`${sid}: unsupported mode ${JSON.stringify(mode)}`);
    }
    const configure = isObject(d.configure) ? d.configure : {};
    const ssh = isObject(configure.ssh) ? configure.ssh : {};
    if (typeof ssh.host !== "string" || !ssh.host.trim()) {
      throw new Error(`${sid}: configure.ssh.host required`);
    }
    if (mode === "proxmox-qemu") {
      const px = isObject(d.proxmox) ? d.proxmox : {};
      if (typeof px.host_id !== "string" || !px.host_id.trim()) {
        throw new Error(`${sid}: proxmox.host_id required`);
      }
      const q = isObject(px.qemu) ? px.qemu : {};
      const vmid = typeof q.vmid === "number" ? q.vmid : Number(q.vmid);
      const template = typeof q.template_vmid === "number" ? q.template_vmid : Number(q.template_vmid);
      if (!Number.isFinite(vmid) || vmid <= 0) throw new Error(`${sid}: proxmox.qemu.vmid must be positive`);
      if (!Number.isFinite(template) || template <= 0) {
        throw new Error(`${sid}: proxmox.qemu.template_vmid must be positive`);
      }
      if (typeof q.ip !== "string" || !q.ip.trim()) throw new Error(`${sid}: proxmox.qemu.ip required`);
    }
    normalizeNfsMounts(d.nfs_mounts);
    const arm = isObject(d.arm) ? d.arm : {};
    const tag = typeof arm.image_tag === "string" ? arm.image_tag.trim() : "";
    if (!tag || tag === "latest") throw new Error(`${sid}: arm.image_tag must be pinned`);
  }
  return { deployments };
}

/**
 * @param {Record<string, unknown>} d
 */
function finalizeDeployment(d) {
  return {
    systemId: String(d.system_id),
    mode: typeof d.mode === "string" && d.mode.trim() ? d.mode.trim() : "proxmox-qemu",
    hostname: typeof d.hostname === "string" ? d.hostname.trim() : "",
    proxmox: isObject(d.proxmox) ? d.proxmox : null,
    configure: isObject(d.configure) ? d.configure : null,
    arm: isObject(d.arm) ? d.arm : {},
    install: isObject(d.install) ? d.install : { enabled: true },
    nfsMounts: normalizeNfsMounts(d.nfs_mounts),
    optical: isObject(d.optical) ? d.optical : {},
  };
}

/**
 * @param {Record<string, unknown>} cfg
 * @param {Record<string, string>} flags
 */
export function resolveArmDeployments(cfg, flags) {
  const { deployments } = normalizeArmConfig(cfg);
  let selected = flagGet(flags, "system-id", "system_id");
  const instance = flagGet(flags, "instance");
  if (!selected && instance) {
    const t = instance.trim();
    selected = ARM_QEMU_SYSTEM_ID.test(t) ? t : `vm-arm-${t}`;
  }
  if (!selected) return deployments.map(finalizeDeployment);
  const found = deployments.find((d) => d.system_id === selected);
  if (!found) throw new Error(`unknown system_id ${JSON.stringify(selected)}`);
  return [finalizeDeployment(found)];
}

/**
 * @param {Record<string, unknown>} cfg
 */
export function listArmDeploymentSummaries(cfg) {
  return normalizeArmConfig(cfg).deployments.map((d) => {
    const fin = finalizeDeployment(d);
    const px = isObject(fin.proxmox) ? fin.proxmox : {};
    const q = isObject(px.qemu) ? px.qemu : {};
    const ssh = isObject(fin.configure) && isObject(fin.configure.ssh) ? fin.configure.ssh : {};
    return {
      system_id: fin.systemId,
      mode: fin.mode,
      host_id: typeof px.host_id === "string" ? px.host_id : null,
      vmid: Number(q.vmid) || null,
      ssh_host: typeof ssh.host === "string" ? ssh.host : null,
      image_tag: typeof fin.arm.image_tag === "string" ? fin.arm.image_tag : null,
      nfs_mounts: fin.nfsMounts.map((m) => m.mountpoint),
    };
  });
}
