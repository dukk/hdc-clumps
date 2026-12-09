/**
 * Restrict local-lvm-data to the nodes listed in config via `pvesm set --nodes`.
 * Never removes the storage, never removes volumes, never shrinks anything.
 */
import { createDryRunExecGuard, assertNoStorageDestruction } from "./proxmox-maintain-exec.mjs";

export const LOCAL_LVM_DATA_STORAGE_ID = "local-lvm-data";
export const STORAGE_CFG_READ_CMD = "cat -- /etc/pve/storage.cfg";

const NODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * @param {unknown} value
 * @returns {string[]}
 */
export function nodeListFromValue(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(/[,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * @param {unknown} cfg
 * @returns {{ storageId: string, nodes: string[], source: string } | null}
 */
export function localLvmDataNodesFromConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return null;
  const root = /** @type {Record<string, any>} */ (cfg);
  const storage = root.provision?.storage;

  const targets = Array.isArray(storage?.targets) ? storage.targets : [];
  for (const t of targets) {
    if (!t || typeof t !== "object") continue;
    const id = typeof t.storage === "string" ? t.storage.trim() : "";
    if (id !== LOCAL_LVM_DATA_STORAGE_ID) continue;
    const nodes = nodeListFromValue(t.nodes);
    if (nodes.length) {
      return { storageId: id, nodes, source: "provision.storage.targets" };
    }
  }

  const dedicated = storage?.local_lvm_data;
  if (dedicated && typeof dedicated === "object") {
    const nodes = nodeListFromValue(dedicated.nodes);
    const id =
      typeof dedicated.storage_id === "string" && dedicated.storage_id.trim()
        ? dedicated.storage_id.trim()
        : LOCAL_LVM_DATA_STORAGE_ID;
    if (nodes.length && id === LOCAL_LVM_DATA_STORAGE_ID) {
      return { storageId: id, nodes, source: "provision.storage.local_lvm_data" };
    }
  }

  /** @type {string[]} */
  const fromHosts = [];
  const clusters = Array.isArray(root.clusters) ? root.clusters : [];
  for (const cl of clusters) {
    const hosts = Array.isArray(cl?.hosts) ? cl.hosts : [];
    for (const h of hosts) {
      if (!h || typeof h !== "object") continue;
      if (h.down === true || h.down === 1) continue;
      const pools = h.local_lvm?.pools;
      if (!Array.isArray(pools)) continue;
      const has = pools.some((p) => p && p.storage_id === LOCAL_LVM_DATA_STORAGE_ID);
      if (!has) continue;
      const node =
        (typeof h.pve_node === "string" && h.pve_node.trim()) ||
        (typeof h.id === "string" && h.id.trim()) ||
        "";
      if (node) fromHosts.push(node);
    }
  }
  if (fromHosts.length) {
    return { storageId: LOCAL_LVM_DATA_STORAGE_ID, nodes: fromHosts, source: "host local_lvm.pools" };
  }
  return null;
}

/**
 * Map host ids in the nodes list to pve_node names. Unknown tokens pass through.
 * @param {string[]} nodes
 * @param {unknown} cfg
 * @returns {string[]}
 */
export function resolveStorageNodeNames(nodes, cfg) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const clusters = Array.isArray(/** @type {any} */ (cfg)?.clusters) ? /** @type {any} */ (cfg).clusters : [];
  for (const cl of clusters) {
    const hosts = Array.isArray(cl?.hosts) ? cl.hosts : [];
    for (const h of hosts) {
      if (!h || typeof h.id !== "string" || !h.id.trim()) continue;
      const pve = typeof h.pve_node === "string" && h.pve_node.trim() ? h.pve_node.trim() : h.id.trim();
      map.set(h.id.trim(), pve);
      map.set(pve, pve);
    }
  }
  return nodes.map((n) => map.get(n) ?? n);
}

/**
 * Keep an explicit nodes list. Otherwise use the cluster member list (NAS shared storage).
 * @param {Record<string, unknown>} spec
 * @param {string[]} clusterNodes
 * @returns {string}
 */
export function nodesFieldForSpec(spec, clusterNodes) {
  const explicit = nodeListFromValue(spec?.nodes);
  if (explicit.length) return explicit.join(",");
  if (clusterNodes.length) return clusterNodes.join(",");
  return "";
}

/**
 * @param {string} text storage.cfg
 * @param {string} storageId
 * @returns {{ found: boolean, nodes: string[] }}
 */
export function storageCfgNodes(text, storageId) {
  const lines = String(text ?? "").split(/\n/);
  let inSection = false;
  let found = false;
  /** @type {string[]} */
  let nodes = [];
  for (const line of lines) {
    const header = /^(\S+):\s+(\S+)\s*$/.exec(line);
    if (header) {
      if (inSection) break;
      inSection = header[2] === storageId;
      if (inSection) {
        found = true;
        nodes = [];
      }
      continue;
    }
    if (!inSection) continue;
    const m = /^\s+nodes\s+(\S+)/.exec(line);
    if (m) {
      nodes = m[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return { found, nodes };
}

/**
 * @param {string[]} a
 * @param {string[]} b
 */
export function sameNodeSet(a, b) {
  const norm = (xs) =>
    [...xs]
      .map((s) => s.trim())
      .filter(Boolean)
      .sort()
      .join(",");
  return norm(a) === norm(b);
}

/**
 * @param {string} storageId
 * @param {string[]} nodes
 */
export function pvesmSetNodesCommand(storageId, nodes) {
  if (!NODE_TOKEN.test(storageId)) {
    throw new Error(`refusing unsafe storage id ${JSON.stringify(storageId)}`);
  }
  if (!nodes.length) throw new Error("refusing pvesm set with an empty nodes list");
  for (const n of nodes) {
    if (!NODE_TOKEN.test(n)) throw new Error(`refusing unsafe node name ${JSON.stringify(n)}`);
  }
  const cmd = `pvesm set ${storageId} --nodes ${nodes.join(",")}`;
  assertNoStorageDestruction(cmd);
  return cmd;
}

/**
 * @param {string[]} desired
 * @param {string[] | undefined} sshNodes
 */
function pickSshNode(desired, sshNodes) {
  if (Array.isArray(sshNodes) && sshNodes.length) {
    const set = new Set(sshNodes);
    const hit = desired.find((n) => set.has(n));
    if (hit) return hit;
    return sshNodes[0];
  }
  return desired[0];
}

/**
 * @param {object} opts
 * @param {unknown} [opts.cfg]
 * @param {{ run: (node: string, cmd: string) => { status: number, stdout: string, stderr: string } | Promise<{ status: number, stdout: string, stderr: string }> } | null} [opts.exec]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} [opts.warn]
 * @param {string[]} [opts.sshNodes]
 */
export async function runLocalLvmDataNodesMaintain(opts) {
  const { cfg, exec = null, dryRun = false, log, warn = log, sshNodes } = opts;
  if (!cfg) {
    log("storage nodes: missing config — skip.");
    return { ok: true, skipped: true, results: [] };
  }
  const spec = localLvmDataNodesFromConfig(cfg);
  if (!spec) {
    log("storage nodes: no local-lvm-data nodes list in config — skip (will not change storage.cfg).");
    return { ok: true, skipped: true, results: [] };
  }
  const nodes = resolveStorageNodeNames(spec.nodes, cfg);
  if (!nodes.length) {
    log("storage nodes: empty nodes list — skip.");
    return { ok: true, skipped: true, results: [] };
  }
  if (!exec) {
    warn("storage nodes: no SSH exec — skip local-lvm-data nodes restriction.");
    return { ok: true, skipped: true, results: [] };
  }

  const used = dryRun ? createDryRunExecGuard(exec) : exec;
  const sshNode = pickSshNode(nodes, sshNodes);
  log(
    `storage nodes: ${spec.storageId} from ${spec.source} → ${nodes.join(",")} on ${sshNode}${dryRun ? " [dry-run]" : ""}.`,
  );

  const read = await Promise.resolve(used.run(sshNode, STORAGE_CFG_READ_CMD));
  if (!read || read.status !== 0) {
    const msg = `storage nodes: failed to read storage.cfg on ${sshNode}: ${read?.stderr || read?.status}`;
    warn(msg);
    return { ok: false, skipped: false, results: [{ action: "error", ok: false, error: msg }] };
  }

  const parsed = storageCfgNodes(read.stdout, spec.storageId);
  if (!parsed.found) {
    log(`storage nodes: ${spec.storageId} is not in storage.cfg — skip (will not create or remove storage).`);
    return {
      ok: true,
      skipped: true,
      results: [{ action: "skipped", reason: "storage missing", storage: spec.storageId }],
    };
  }

  if (sameNodeSet(parsed.nodes, nodes)) {
    log(`storage nodes: ${spec.storageId} unchanged (${nodes.join(",")}).`);
    return {
      ok: true,
      skipped: false,
      results: [{ action: "unchanged", ok: true, storage: spec.storageId, nodes }],
    };
  }

  const command = pvesmSetNodesCommand(spec.storageId, nodes);
  log(
    `storage nodes: ${spec.storageId} nodes ${parsed.nodes.join(",") || "(none)"} → ${nodes.join(",")} — ${command}${dryRun ? " [dry-run]" : ""}.`,
  );
  if (dryRun) {
    return {
      ok: true,
      skipped: false,
      results: [{ action: "changed", dryRun: true, ok: true, command, storage: spec.storageId, node: sshNode }],
    };
  }

  const wr = await Promise.resolve(used.run(sshNode, command));
  if (!wr || wr.status !== 0) {
    const err = wr?.stderr || `exit ${wr?.status}`;
    warn(`storage nodes: ${command} failed: ${err}`);
    return {
      ok: false,
      skipped: false,
      results: [{ action: "changed", ok: false, command, error: String(err) }],
    };
  }
  log(`storage nodes: ${spec.storageId} updated.`);
  return {
    ok: true,
    skipped: false,
    results: [{ action: "changed", ok: true, command, storage: spec.storageId, node: sshNode }],
  };
}
