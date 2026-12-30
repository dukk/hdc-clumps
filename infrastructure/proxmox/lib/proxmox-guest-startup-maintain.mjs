import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { servicesPackagesDir } from "hdc/package/clumps-root.mjs";

import { tryLoadClumpConfigOrExample } from "hdc/cli/lib/clump-config.mjs";
import { repoRoot as defaultRepoRoot } from "hdc/cli/paths.mjs";
import {
  clusterConfigByKey,
  isProxmoxConfigObject,
  loadProxmoxHostsByCluster,
} from "./proxmox-config.mjs";
import {
  authorizeProxmoxForClusterMembers,
  proxmoxMaintainVerifyPaths,
} from "./proxmox-deploy-auth.mjs";
import {
  fetchClusterVmResources,
  locateVmidInCluster,
} from "./proxmox-host-provisioner.mjs";
import { locateGuestByNameInCluster } from "./proxmox-backup-maintain.mjs";
import { loadProxmoxMaintainConfig } from "./proxmox-package-config.mjs";
import { lxcTemplateStorageFromConfig } from "./proxmox-provision-config.mjs";
import {
  applyGuestBootOptions,
  formatProxmoxStartupString,
  parseGuestBootOptions,
} from "./proxmox-guest-startup.mjs";
import { proxmoxGuestTypeFromMode } from "./proxmox-guest-tags.mjs";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {unknown} cfg
 */
export function startupMaintainEnabledFromConfig(cfg) {
  if (!isProxmoxConfigObject(cfg)) return true;
  const provision = cfg.provision;
  if (!isObject(provision)) return true;
  const startup = provision.startup;
  if (!isObject(startup)) return true;
  return startup.enabled !== false && startup.enabled !== 0;
}

/**
 * @param {unknown} cfg
 */
export function startupManageFromDeployments(cfg) {
  if (!isProxmoxConfigObject(cfg)) return true;
  const provision = cfg.provision;
  if (!isObject(provision)) return true;
  const startup = provision.startup;
  if (!isObject(startup)) return true;
  return startup.manage_from_deployments !== false && startup.manage_from_deployments !== 0;
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function shallowMergeObjects(a, b) {
  const left = isObject(a) ? { ...a } : {};
  const right = isObject(b) ? { ...b } : {};
  return { ...left, ...right };
}

/**
 * @param {unknown} deployment
 * @param {unknown} defaults
 * @param {string} clumpId
 * @param {unknown} proxmoxCfg
 * @returns {{
 *   systemId: string;
 *   hostId: string;
 *   guestType: "lxc"|"qemu";
 *   vmid: number | null;
 *   lookupName: string;
 *   boot: NonNullable<ReturnType<typeof parseGuestBootOptions>>;
 * } | null}
 */
export function deploymentStartupRow(deployment, defaults, clumpId, proxmoxCfg) {
  if (!isObject(deployment)) return null;

  const systemId = typeof deployment.system_id === "string" ? deployment.system_id.trim() : "";
  const mode =
    (typeof deployment.mode === "string" && deployment.mode.trim()) ||
    (isObject(defaults) && typeof defaults.mode === "string" ? defaults.mode.trim() : "");
  const guestType = proxmoxGuestTypeFromMode(mode);
  if (!guestType) return null;

  const defPx = isObject(defaults) && isObject(defaults.proxmox) ? defaults.proxmox : null;
  const depPx = isObject(deployment.proxmox) ? deployment.proxmox : null;
  if (!depPx && !defPx) return null;

  const mergedPx = shallowMergeObjects(defPx, depPx);
  const hostId = typeof mergedPx.host_id === "string" ? mergedPx.host_id.trim() : "";
  if (!hostId) return null;

  const block =
    guestType === "lxc" && isObject(mergedPx.lxc)
      ? shallowMergeObjects(isObject(defPx?.lxc) ? defPx.lxc : null, mergedPx.lxc)
      : isObject(mergedPx.qemu)
        ? shallowMergeObjects(isObject(defPx?.qemu) ? defPx.qemu : null, mergedPx.qemu)
        : null;
  if (!isObject(block)) return null;

  const boot = parseGuestBootOptions(block, proxmoxCfg, clumpId);
  // parseGuestBootOptions returns null when the block sets neither onboot nor startup.
  // An explicit onboot with no startup order is a target: reconcile onboot only.
  if (!boot) return null;

  /** @type {number | null} */
  let vmid = null;
  if (typeof block.vmid === "number" && block.vmid > 0) vmid = block.vmid;

  const lookupName =
    (typeof deployment.hostname === "string" && deployment.hostname.trim()) ||
    (typeof block.hostname === "string" && block.hostname.trim()) ||
    systemId;

  return {
    systemId: systemId || lookupName,
    hostId,
    guestType,
    vmid,
    lookupName,
    boot,
  };
}

/**
 * @param {string} root
 * @param {unknown} proxmoxCfg
 */
export function collectStartupTargetsFromPackages(root, proxmoxCfg) {
  /** @type {Map<string, ReturnType<typeof deploymentStartupRow> & { clumpId: string }>} */
  const bySystem = new Map();
  const servicesDir = servicesPackagesDir();
  let entries = [];
  try {
    entries = readdirSync(servicesDir);
  } catch {
    return [];
  }

  for (const pkgId of entries) {
    const pkgRoot = join(servicesDir, pkgId);
    try {
      if (!statSync(pkgRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    const exampleRel = `clumps/services/${pkgId}/config.example.json`;
    const loaded = tryLoadClumpConfigOrExample(pkgRoot, { exampleRel });
    if (!loaded || !isObject(loaded.data)) continue;

    const defaults = loaded.data.defaults ?? null;
    const deployments = loaded.data.deployments;
    /** @type {Record<string, unknown>[]} */
    const rows = [];
    if (Array.isArray(deployments)) {
      for (const d of deployments) {
        if (isObject(d)) rows.push(d);
      }
    } else if (isObject(loaded.data.deploy) && isObject(loaded.data.proxmox)) {
      rows.push({
        system_id: loaded.data.deploy.system_id,
        mode: loaded.data.deploy.mode,
        proxmox: loaded.data.proxmox,
      });
    }

    for (const d of rows) {
      const row = deploymentStartupRow(d, defaults, pkgId, proxmoxCfg);
      if (!row) continue;
      bySystem.set(row.systemId, { ...row, clumpId: pkgId });
    }
  }

  return [...bySystem.values()];
}

/**
 * @param {unknown} cfg
 */
function hostIdToClusterKeyFromConfig(cfg) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!isProxmoxConfigObject(cfg)) return map;
  for (const cluster of cfg.clusters) {
    if (!isObject(cluster)) continue;
    const clusterKey = typeof cluster.id === "string" ? cluster.id.trim() : "";
    if (!clusterKey) continue;
    const hosts = cluster.hosts;
    if (!Array.isArray(hosts)) continue;
    for (const h of hosts) {
      if (!isObject(h)) continue;
      const id = typeof h.id === "string" ? h.id.trim() : "";
      if (id) map.set(id, clusterKey);
    }
  }
  return map;
}

/**
 * @param {object} opts
 * @param {string} opts.clumpRoot
 * @param {string} [opts.repoRoot]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} opts.warn
 * @param {boolean} opts.dryRun
 * @param {import("hdc/cli/lib/vault-access.mjs").ReturnType<import("hdc/cli/lib/vault-access.mjs").createVaultAccess>} [opts.vault]
 * @param {Set<number> | null} [opts.vmids] when set, only these VMIDs are reconciled
 * @param {ReturnType<typeof deploymentStartupRow>[]} [opts.targets] test override for collected targets
 */
export async function runProxmoxGuestStartupMaintain(opts) {
  const { clumpRoot, log, warn, dryRun, vault } = opts;
  const vmidFilter = opts.vmids instanceof Set ? opts.vmids : null;
  const matched = new Set();
  const root = opts.repoRoot || defaultRepoRoot();
  const loaded = loadProxmoxMaintainConfig(clumpRoot, warn, "Guest startup maintain");
  if (!loaded) {
    return { ok: true, skipped: false, results: [] };
  }
  const cfg = loaded.data;

  if (!startupMaintainEnabledFromConfig(cfg)) {
    log("guest startup maintain: disabled in provision.startup.enabled — skip.");
    return { ok: true, skipped: false, results: [] };
  }

  if (!startupManageFromDeployments(cfg)) {
    log("guest startup maintain: manage_from_deployments false — skip.");
    return { ok: true, skipped: false, results: [] };
  }

  const targets = Array.isArray(opts.targets) ? opts.targets : collectStartupTargetsFromPackages(root, cfg);
  if (!targets.length) {
    warn("guest startup maintain: no startup targets found in service clump configs — skip.");
    return { ok: true, skipped: false, results: [] };
  }

  log(`guest startup maintain: ${targets.length} target(s)${dryRun ? " [dry-run]" : ""}.`);

  const configPath = join(clumpRoot, "config.json");
  const configRel = "clumps/infrastructure/proxmox/config.json";
  const byCluster = loadProxmoxHostsByCluster(cfg, {
    configPath,
    configRel,
    onSkip: (id, reason) => warn(`skip host ${JSON.stringify(id)} (${reason})`),
  });
  const hostCluster = hostIdToClusterKeyFromConfig(cfg);
  const clusterKeys = [...byCluster.keys()].sort();
  if (!clusterKeys.length) {
    warn(`guest startup maintain: no hypervisors in ${configRel}.`);
    return { ok: false, skipped: false, results: [] };
  }

  const lxcStorage = lxcTemplateStorageFromConfig(cfg);
  /** @type {Record<string, unknown>[]} */
  const results = [];
  let ok = true;

  for (const clusterKey of clusterKeys) {
    const members = byCluster.get(clusterKey);
    if (!members?.length) continue;

    const clusterTargets = targets.filter((t) => hostCluster.get(t.hostId) === clusterKey);
    if (!clusterTargets.length) continue;

    const lead = members[0];
    log(`Cluster ${JSON.stringify(clusterKey)}: reconcile ${clusterTargets.length} guest startup order(s) …`);

    const configCluster = clusterConfigByKey(cfg, clusterKey);
    const auth = await authorizeProxmoxForClusterMembers({
      clumpRoot,
      members,
      vault,
      warn,
      log,
      configCluster,
      verifyPaths: proxmoxMaintainVerifyPaths(lead.pveNode, lxcStorage),
    });
    if (!auth) {
      ok = false;
      warn(`Skipping cluster ${JSON.stringify(clusterKey)} — no API token.`);
      continue;
    }

    /** @type {Record<string, unknown>[]} */
    let resources = [];
    try {
      resources = await fetchClusterVmResources(
        auth.host.apiBase,
        auth.authorization,
        auth.rejectUnauthorized,
      );
    } catch (e) {
      ok = false;
      warn(`Cluster ${JSON.stringify(clusterKey)} API read failed: ${/** @type {Error} */ (e).message || e}`);
      continue;
    }

    for (const target of clusterTargets) {
      /** @type {Record<string, unknown>} */
      const row = {
        systemId: target.systemId,
        clumpId: target.clumpId,
        hostId: target.hostId,
        guestType: target.guestType,
        clusterKey,
      };

      let vmid = target.vmid;
      let node = "";
      if (vmidFilter && vmid !== null && !vmidFilter.has(vmid)) continue;
      if (vmid === null) {
        const located = locateGuestByNameInCluster(resources, target.lookupName);
        if (!located) {
          if (vmidFilter) continue;
          warn(`[${target.systemId}] guest ${JSON.stringify(target.lookupName)} not found — skip.`);
          row.ok = false;
          row.action = "skipped";
          results.push(row);
          continue;
        }
        if (located.template) {
          if (vmidFilter && !vmidFilter.has(located.vmid)) continue;
          warn(`[${target.systemId}] ${JSON.stringify(target.lookupName)} is a template — skip.`);
          row.ok = false;
          row.action = "skipped";
          results.push(row);
          continue;
        }
        vmid = located.vmid;
        node = located.node;
      } else {
        const located = locateVmidInCluster(resources, vmid);
        if (!located) {
          warn(`[${target.systemId}] vmid ${vmid} not found — skip.`);
          row.ok = false;
          row.action = "skipped";
          results.push(row);
          continue;
        }
        if (located.template) {
          warn(`[${target.systemId}] vmid ${vmid} is a template — skip.`);
          row.ok = false;
          row.action = "skipped";
          results.push(row);
          continue;
        }
        node = located.node;
      }

      row.vmid = vmid;
      if (vmidFilter && !vmidFilter.has(vmid)) continue;
      if (vmidFilter) matched.add(vmid);
      const startupStr = target.boot.startup ? formatProxmoxStartupString(target.boot.startup) : null;
      row.desired = { onboot: target.boot.onboot ?? 1, startup: startupStr };

      if (dryRun) {
        log(
          startupStr
            ? `[${target.systemId}] [dry-run] would set ${target.guestType} ${vmid}: onboot=${row.desired.onboot} startup=${startupStr}`
            : `[${target.systemId}] [dry-run] would set ${target.guestType} ${vmid}: onboot=${row.desired.onboot} (startup order unchanged)`,
        );
        row.ok = true;
        row.action = "dry-run";
        results.push(row);
        continue;
      }

      try {
        const applied = await applyGuestBootOptions({
          guestType: target.guestType,
          apiBase: auth.host.apiBase,
          authorization: auth.authorization,
          rejectUnauthorized: auth.rejectUnauthorized,
          node,
          vmid,
          boot: target.boot,
          log: (line) => log(`[${target.systemId}] ${line}`),
        });
        row.ok = applied.ok;
        row.action = applied.changed ? "updated" : "unchanged";
        row.changed = applied.changed;
        results.push(row);
      } catch (e) {
        ok = false;
        row.ok = false;
        row.action = "error";
        row.error = String(/** @type {Error} */ (e).message || e);
        warn(`[${target.systemId}] startup apply failed: ${row.error}`);
        results.push(row);
      }
    }
  }

  if (vmidFilter) {
    for (const id of vmidFilter) {
      if (!matched.has(id)) {
        ok = false;
        warn(`guest startup maintain: vmid ${id} was not reconciled`);
      }
    }
  }

  return { ok, skipped: false, results };
}
