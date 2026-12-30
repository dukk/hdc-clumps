/**
 * Scoped guest power for `proxmox maintain --only power`.
 * Shutdown is graceful. A hard stop happens only with --force-stop.
 */
import { createDryRunExecGuard } from "./proxmox-maintain-exec.mjs";

export const POWER_CLUSTER_RESOURCES_CMD = "pvesh get /cluster/resources --output-format json";
export const POWER_DEFAULT_TIMEOUT_SEC = 120;

/**
 * @param {string} raw
 * @returns {{ ok: true, vmids: number[] } | { ok: false, error: string }}
 */
export function parseVmidList(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, error: "--vmid list is empty" };
  const parts = text.split(",").map((part) => part.trim());
  if (parts.some((part) => !part)) return { ok: false, error: "--vmid list is empty" };
  /** @type {number[]} */
  const vmids = [];
  for (const part of parts) {
    if (!/^[1-9][0-9]*$/.test(part)) return { ok: false, error: `--vmid ${JSON.stringify(part)} is not a positive integer` };
    const id = Number(part);
    if (!vmids.includes(id)) vmids.push(id);
  }
  if (!vmids.length) return { ok: false, error: "--vmid list is empty" };
  return { ok: true, vmids };
}

/**
 * @param {"qemu" | "lxc"} type
 * @param {number} vmid
 * @param {"shutdown" | "start"} action
 * @param {number} timeoutSec
 * @param {boolean} forceStop
 */
export function buildPowerCommand(type, vmid, action, timeoutSec, forceStop) {
  const tool = type === "lxc" ? "pct" : "qm";
  if (action === "start") return `${tool} start ${vmid}`;
  let cmd = `${tool} shutdown ${vmid} --timeout ${timeoutSec}`;
  if (forceStop) cmd += " --forceStop 1";
  return cmd;
}

/**
 * @param {unknown} parsed
 * @param {string} label
 */
function parseJsonArray(parsed, label) {
  const value = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
  if (!Array.isArray(value)) throw new Error(`${label} did not return a JSON array`);
  return value;
}

/**
 * @param {object} opts
 * @param {{ run: Function }} opts.exec
 * @param {string} opts.node
 * @param {number[]} opts.vmids
 * @param {"shutdown" | "start"} opts.action
 * @param {number} [opts.timeoutSec]
 * @param {boolean} [opts.forceStop]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} [opts.warn]
 */
export async function runGuestPower(opts) {
  const {
    exec,
    node,
    vmids,
    action,
    timeoutSec = POWER_DEFAULT_TIMEOUT_SEC,
    forceStop = false,
    dryRun = false,
    log,
    warn = log,
  } = opts;
  if (action !== "shutdown" && action !== "start") {
    warn(`power: --power must be shutdown or start`);
    return { ok: false, results: [] };
  }
  if (!vmids.length) {
    warn("power: --vmid list is empty");
    return { ok: false, results: [] };
  }

  const reader = dryRun ? createDryRunExecGuard(exec) : exec;
  let resources;
  try {
    const listed = await Promise.resolve(reader.run(node, POWER_CLUSTER_RESOURCES_CMD));
    if (!listed || listed.status !== 0) {
      throw new Error(listed?.stderr || listed?.stdout || `exit ${listed?.status}`);
    }
    resources = parseJsonArray(String(listed.stdout ?? ""), "cluster resources");
  } catch (e) {
    warn(`power: cluster resources failed: ${/** @type {Error} */ (e).message || e}`);
    return { ok: false, results: [] };
  }

  /** @type {object[]} */
  const results = [];
  const want = action === "start" ? "running" : "stopped";

  for (const vmid of vmids) {
    const guest = resources.find((row) => Number(row.vmid) === vmid && (row.type === "qemu" || row.type === "lxc"));
    if (!guest) {
      warn(`power: vmid ${vmid} not found`);
      results.push({ vmid, ok: false, action: "missing" });
      return { ok: false, results };
    }
    if (guest.hastate != null && String(guest.hastate).trim() !== "") {
      warn(`power: vmid ${vmid} is HA-managed; use ha-manager instead`);
      results.push({ vmid, ok: false, action: "ha" });
      return { ok: false, results };
    }
    const type = guest.type === "lxc" ? "lxc" : "qemu";
    const sourceNode = String(guest.node ?? node);
    const status = String(guest.status ?? "");
    if (status === want) {
      log(`power: vmid ${vmid} already ${want} — unchanged.`);
      results.push({ vmid, ok: true, action: "unchanged", status });
      continue;
    }
    const cmd = buildPowerCommand(type, vmid, action, timeoutSec, forceStop && action === "shutdown");
    log(`power: ${dryRun ? "dry-run " : ""}${cmd}`);
    if (dryRun) {
      results.push({ vmid, ok: true, action: "dry-run", command: cmd });
      continue;
    }
    const timeoutMs = Math.max(180_000, (Number(timeoutSec) + 60) * 1000);
    const wrote = await Promise.resolve(exec.run(sourceNode, cmd, timeoutMs));
    if (!wrote || wrote.status !== 0) {
      const detail = wrote?.stderr || wrote?.stdout || `exit ${wrote?.status}`;
      warn(`power: vmid ${vmid} ${action} failed: ${String(detail).trim()}`);
      results.push({ vmid, ok: false, action, command: cmd });
      return { ok: false, results };
    }
    let afterStatus = "";
    try {
      const listed = await Promise.resolve(exec.run(sourceNode, POWER_CLUSTER_RESOURCES_CMD));
      if (!listed || listed.status !== 0) throw new Error(listed?.stderr || `exit ${listed?.status}`);
      const after = parseJsonArray(String(listed.stdout ?? ""), "cluster resources");
      const row = after.find((item) => Number(item.vmid) === vmid);
      afterStatus = row && typeof row.status === "string" ? row.status : "";
    } catch (e) {
      warn(`power: vmid ${vmid} verify failed: ${/** @type {Error} */ (e).message || e}`);
      results.push({ vmid, ok: false, action, command: cmd });
      return { ok: false, results };
    }
    if (afterStatus !== want) {
      warn(`power: vmid ${vmid} is ${afterStatus || "unknown"} after ${action}, expected ${want}`);
      results.push({ vmid, ok: false, action, command: cmd, status: afterStatus });
      return { ok: false, results };
    }
    log(`power: vmid ${vmid} ${action} ok (${afterStatus}).`);
    results.push({ vmid, ok: true, action, command: cmd, status: afterStatus });
  }

  return { ok: true, results };
}
