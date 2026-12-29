import { stderr as errout } from "node:process";

import { extractPveUpid } from "./proxmox-qemu-post-clone.mjs";
import { getLxcRuntimeStatus, startLxc } from "./proxmox-lxc-start.mjs";
import { pveData, pveFormBody, pveJsonRequest, waitForPveTask } from "./pve-http.mjs";
import { flagGet } from "hdc/package/parse-argv-flags.mjs";
import { guestBootOptsFromBlock } from "./proxmox-guest-startup.mjs";

const QEMU_CPU_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/**
 * @typedef {object} GuestResourceSizing
 * @property {number} memoryMb
 * @property {number} cores
 */

/**
 * @typedef {import("./proxmox-guest-startup.mjs").GuestBootOpts} GuestBootOpts
 */

/**
 * @typedef {object} GuestResourceOpts
 * @property {number} memoryMb
 * @property {number} cores
 * @property {string} [cpu] QEMU CPU type (e.g. host). Applied on clone/maintain when set.
 * @property {boolean} [reboot]
 * @property {boolean} [rebootOnChange]
 * @property {GuestBootOpts} [boot]
 */

/**
 * @param {unknown} v
 * @returns {number | undefined}
 */
function asPositiveInt(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

/**
 * @param {unknown} source config block with memory_mb / cores
 * @returns {GuestResourceSizing | null}
 */
export function parseGuestResourceSizing(source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const o = /** @type {Record<string, unknown>} */ (source);
  const memoryMb = asPositiveInt(o.memory_mb);
  const cores = asPositiveInt(o.cores);
  if (memoryMb === undefined || cores === undefined) return null;
  return { memoryMb, cores };
}

/**
 * Optional QEMU CPU type from a proxmox.qemu block (`host`, `kvm64`, `x86-64-v2`, …).
 * @param {unknown} source
 * @returns {string | undefined}
 */
export function parseGuestCpuType(source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const raw = /** @type {Record<string, unknown>} */ (source).cpu;
  if (typeof raw !== "string") return undefined;
  const cpu = raw.trim();
  if (!cpu || !QEMU_CPU_RE.test(cpu)) return undefined;
  return cpu;
}

/**
 * @param {unknown} raw live Proxmox `cpu` field
 * @returns {string}
 */
export function normalizeQemuCpuType(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!s || s === "kvm64") return "kvm64";
  return s;
}

/**
 * @param {Record<string, string>} [flags]
 * @returns {boolean}
 */
export function rebootRequestedFromFlags(flags) {
  return flags !== undefined && flagGet(flags, "reboot") !== undefined;
}

/**
 * @param {Record<string, string>} [flags]
 * @returns {boolean}
 */
export function noRebootFromFlags(flags) {
  return flags !== undefined && flagGet(flags, "no-reboot", "no_reboot") !== undefined;
}

/**
 * @param {Record<string, string>} [flags]
 * @param {boolean} [rebootOnChange]
 */
export function resolveRebootAfterResourceApply(flags, rebootOnChange = false) {
  if (noRebootFromFlags(flags)) return false;
  if (rebootRequestedFromFlags(flags)) return true;
  return rebootOnChange;
}

/**
 * @param {unknown} block proxmox.qemu or proxmox.lxc
 * @param {Record<string, string>} [flags]
 * @param {unknown} [proxmoxCfg]
 * @param {string} [clumpId]
 * @returns {GuestResourceOpts | undefined}
 */
export function guestResourceOptsFromBlock(block, flags, proxmoxCfg, clumpId) {
  const sizing = parseGuestResourceSizing(block);
  if (!sizing) return undefined;
  const boot = guestBootOptsFromBlock(block, proxmoxCfg, clumpId);
  const cpu = parseGuestCpuType(block);
  return {
    memoryMb: sizing.memoryMb,
    cores: sizing.cores,
    reboot: rebootRequestedFromFlags(flags),
    ...(boot?.startup ? { boot } : {}),
    ...(cpu ? { cpu } : {}),
  };
}

/**
 * @param {Record<string, unknown>} cfg
 */
function readConfigMemoryCores(cfg) {
  const memory = asPositiveInt(cfg.memory);
  const cores = asPositiveInt(cfg.cores);
  return { memory, cores };
}

/**
 * @param {object} opts
 */
async function getGuestConfig(opts, guestType) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const path = `/nodes/${encodeURIComponent(node)}/${guestType}/${encodeURIComponent(String(vmid))}/config`;
  const body = await pveJsonRequest(
    "GET",
    apiBase,
    path,
    authorization,
    rejectUnauthorized,
    undefined,
  );
  const data = pveData(body);
  return data && typeof data === "object" && !Array.isArray(data)
    ? /** @type {Record<string, unknown>} */ (data)
    : {};
}

/**
 * @param {object} opts
 */
export async function getQemuConfig(opts) {
  return getGuestConfig(opts, "qemu");
}

/**
 * @param {object} opts
 */
export async function getLxcConfig(opts) {
  return getGuestConfig(opts, "lxc");
}

/**
 * @param {object} opts
 */
async function getQemuRuntimeStatus(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const path = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(vmid))}/status/current`;
  const body = await pveJsonRequest(
    "GET",
    apiBase,
    path,
    authorization,
    rejectUnauthorized,
    undefined,
  );
  const data = pveData(body);
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const status = /** @type {Record<string, unknown>} */ (data).status;
    if (typeof status === "string") return status.trim();
  }
  return "";
}

/** Seconds passed to LXC `/status/shutdown` (`timeout`). */
export const LXC_SHUTDOWN_TIMEOUT_SEC = 120;

const LXC_READBACK_ATTEMPTS = 8;
const LXC_READBACK_DELAY_MS = 250;
const MIB_BYTES = 1024 * 1024;

/**
 * @param {number} ms
 */
function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * @param {number} memoryMb
 */
function memoryMbToBytes(memoryMb) {
  return memoryMb * MIB_BYTES;
}

/**
 * @param {unknown} v
 * @returns {number | undefined}
 */
function asNonNegativeInt(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}

/**
 * Full LXC `/status/current` payload (status, mem, maxmem, …).
 * @param {object} opts
 * @returns {Promise<Record<string, unknown>>}
 */
async function getLxcStatusCurrent(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const path = `/nodes/${encodeURIComponent(node)}/lxc/${encodeURIComponent(String(vmid))}/status/current`;
  const body = await pveJsonRequest(
    "GET",
    apiBase,
    path,
    authorization,
    rejectUnauthorized,
    undefined,
  );
  const data = pveData(body);
  return data && typeof data === "object" && !Array.isArray(data)
    ? /** @type {Record<string, unknown>} */ (data)
    : {};
}

/**
 * LXC pending config rows, or null when the endpoint is absent.
 * @param {object} opts
 * @returns {Promise<Record<string, unknown>[] | null>}
 */
async function getLxcPendingConfig(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const path = `/nodes/${encodeURIComponent(node)}/lxc/${encodeURIComponent(String(vmid))}/pending`;
  try {
    const body = await pveJsonRequest(
      "GET",
      apiBase,
      path,
      authorization,
      rejectUnauthorized,
      undefined,
    );
    const data = pveData(body);
    return Array.isArray(data)
      ? data.filter((row) => row && typeof row === "object" && !Array.isArray(row))
      : [];
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, unknown>[] | null} rows
 * @param {string} key
 * @returns {unknown}
 */
function pendingField(rows, key) {
  if (!rows) return undefined;
  const row = rows.find((r) => r.key === key);
  if (!row) return undefined;
  if (row.pending !== undefined && row.pending !== null && row.pending !== "") return row.pending;
  return row.value;
}

/**
 * POST .../status/shutdown with forceStop=0 and wait for the task.
 * Never falls back to `/status/stop`.
 * @param {object} opts
 */
async function shutdownLxcGracefully(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const timeoutSec =
    typeof opts.shutdownTimeoutSec === "number" && opts.shutdownTimeoutSec > 0
      ? Math.floor(opts.shutdownTimeoutSec)
      : LXC_SHUTDOWN_TIMEOUT_SEC;
  const path = `/nodes/${encodeURIComponent(node)}/lxc/${encodeURIComponent(String(vmid))}/status/shutdown`;
  log(`Shutting down LXC ${vmid} on ${node} (timeout=${timeoutSec}s, forceStop=0) …`);
  let body;
  try {
    body = await pveJsonRequest(
      "POST",
      apiBase,
      path,
      authorization,
      rejectUnauthorized,
      pveFormBody({ timeout: timeoutSec, forceStop: 0 }),
    );
  } catch (e) {
    const status = await getLxcRuntimeStatus(opts);
    throw new Error(
      `LXC ${vmid} shutdown request failed: ${/** @type {Error} */ (e).message}. Container status: ${status || "unknown"}${status === "running" ? " (still running)" : ""}. Config was not changed.`,
    );
  }
  const upid = extractPveUpid(pveData(body));
  if (upid) {
    try {
      await waitForPveTask({
        apiBase,
        node,
        upid,
        authorization,
        rejectUnauthorized,
        timeoutMs: (timeoutSec + 30) * 1000,
        log,
      });
    } catch (e) {
      const status = await getLxcRuntimeStatus(opts);
      throw new Error(
        `LXC ${vmid} shutdown did not finish cleanly: ${/** @type {Error} */ (e).message}. Container status: ${status || "unknown"}${status === "running" ? " (still running)" : ""}. Config was not changed.`,
      );
    }
  }
  const after = await getLxcRuntimeStatus(opts);
  if (after === "running") {
    throw new Error(
      `LXC ${vmid} shutdown finished but the container is still running. Config was not changed.`,
    );
  }
  if (after && after !== "stopped") {
    throw new Error(
      `LXC ${vmid} shutdown finished but status is ${JSON.stringify(after)}, not stopped. Config was not changed.`,
    );
  }
  log(`LXC ${vmid} shutdown finished on ${node} (status: ${after || "stopped"}).`);
}

/**
 * Decide whether a running LXC can take the pending resource change live.
 * Memory, swap, and cores are applied by Proxmox cgroup updates. A memory
 * decrease is live only when current usage is at or below the new limit.
 *
 * @param {object} args
 * @param {boolean} args.running
 * @param {number | undefined} args.previousMemory
 * @param {number} args.memoryMb
 * @param {number | undefined} args.currentMemBytes
 */
export function lxcResourceChangeNeedsRestart(args) {
  if (!args.running) return false;
  const decreasing =
    args.previousMemory !== undefined && args.memoryMb < args.previousMemory;
  if (!decreasing) return false;
  if (args.currentMemBytes === undefined) return true;
  return args.currentMemBytes > memoryMbToBytes(args.memoryMb);
}

/**
 * @param {object} opts
 * @param {"qemu"|"lxc"} guestType
 */
async function rebootGuest(opts, guestType) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const path = `/nodes/${encodeURIComponent(node)}/${guestType}/${encodeURIComponent(String(vmid))}/status/reboot`;
  log(`Rebooting ${guestType.toUpperCase()} ${vmid} on ${node} …`);
  const body = await pveJsonRequest(
    "POST",
    apiBase,
    path,
    authorization,
    rejectUnauthorized,
    pveFormBody({}),
  );
  const upid = extractPveUpid(pveData(body));
  if (upid) {
    await waitForPveTask({
      apiBase,
      node,
      upid,
      authorization,
      rejectUnauthorized,
      timeoutMs: 300_000,
      log,
    });
  }
  log(`${guestType.toUpperCase()} ${vmid} reboot task finished on ${node}.`);
}

/**
 * @param {object} opts
 */
export async function rebootQemuGuest(opts) {
  return rebootGuest(opts, "qemu");
}

/**
 * @param {object} opts
 */
export async function rebootLxcGuest(opts) {
  return rebootGuest(opts, "lxc");
}

/**
 * POST .../status/stop and wait for task (QEMU). CPU type changes need a QEMU
 * process restart; ACPI reboot is not enough.
 * @param {object} opts
 */
async function stopQemuGuest(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const path = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(vmid))}/status/stop`;
  log(`Stopping QEMU ${vmid} on ${node} …`);
  const body = await pveJsonRequest(
    "POST",
    apiBase,
    path,
    authorization,
    rejectUnauthorized,
    pveFormBody({}),
  );
  const upid = extractPveUpid(pveData(body));
  if (upid) {
    await waitForPveTask({
      apiBase,
      node,
      upid,
      authorization,
      rejectUnauthorized,
      timeoutMs: 300_000,
      log,
    });
  }
  log(`QEMU ${vmid} stop finished on ${node}.`);
}

/**
 * POST .../status/start and wait for task (QEMU).
 * @param {object} opts
 */
async function startQemuGuest(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid } = opts;
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const path = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(vmid))}/status/start`;
  log(`Starting QEMU ${vmid} on ${node} …`);
  const body = await pveJsonRequest(
    "POST",
    apiBase,
    path,
    authorization,
    rejectUnauthorized,
    pveFormBody({}),
  );
  const upid = extractPveUpid(pveData(body));
  if (upid) {
    await waitForPveTask({
      apiBase,
      node,
      upid,
      authorization,
      rejectUnauthorized,
      timeoutMs: 300_000,
      log,
    });
  }
  log(`QEMU ${vmid} start finished on ${node}.`);
}

/**
 * @param {object} opts
 * @param {string} opts.apiBase
 * @param {string} opts.authorization
 * @param {boolean} opts.rejectUnauthorized
 * @param {string} opts.node
 * @param {number} opts.vmid
 * @param {number} opts.memoryMb
 * @param {number} opts.cores
 * @param {string} [opts.cpu]
 * @param {boolean} [opts.reboot]
 * @param {boolean} [opts.rebootOnChange]
 * @param {(line: string) => void} [opts.log]
 */
export async function applyQemuGuestResources(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid, memoryMb, cores } = opts;
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const statusOpts = { apiBase, authorization, rejectUnauthorized, node, vmid };
  const desiredCpu = typeof opts.cpu === "string" && opts.cpu.trim() ? opts.cpu.trim() : undefined;

  const beforeCfg = await getQemuConfig(statusOpts);
  const previous = readConfigMemoryCores(beforeCfg);
  const previousCpu = normalizeQemuCpuType(beforeCfg.cpu);
  const cpuChanged = Boolean(desiredCpu) && previousCpu !== normalizeQemuCpuType(desiredCpu);
  const needsChange = previous.memory !== memoryMb || previous.cores !== cores || cpuChanged;

  const applied = {
    memory: memoryMb,
    cores,
    ...(desiredCpu ? { cpu: desiredCpu } : {}),
  };
  const previousOut = {
    memory: previous.memory,
    cores: previous.cores,
    cpu: previousCpu,
  };

  if (!needsChange) {
    log(
      `QEMU ${vmid}: memory=${memoryMb} cores=${cores}${desiredCpu ? ` cpu=${desiredCpu}` : ""} already match config — skipping.`,
    );
    return {
      ok: true,
      changed: false,
      previous: previousOut,
      applied,
    };
  }

  const configPath = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(vmid))}/config`;
  const putBody = { memory: memoryMb, cores, ...(desiredCpu ? { cpu: desiredCpu } : {}) };
  log(
    `QEMU ${vmid}: setting memory=${memoryMb} cores=${cores}${desiredCpu ? ` cpu=${desiredCpu}` : ""} (was memory=${previous.memory ?? "?"} cores=${previous.cores ?? "?"}${desiredCpu ? ` cpu=${previousCpu}` : ""}) …`,
  );
  await pveJsonRequest(
    "PUT",
    apiBase,
    configPath,
    authorization,
    rejectUnauthorized,
    pveFormBody(putBody),
  );

  const status = await getQemuRuntimeStatus(statusOpts);
  const shouldRestart = Boolean(opts.reboot || opts.rebootOnChange);
  if (cpuChanged && status === "running") {
    if (shouldRestart) {
      log(`QEMU ${vmid}: CPU type changed — stop/start required (ACPI reboot keeps kvm64).`);
      await stopQemuGuest({ ...statusOpts, log });
      await startQemuGuest({ ...statusOpts, log });
    } else {
      log(`QEMU ${vmid}: CPU type written; QEMU restart skipped (--no-reboot). New CPU applies on next start.`);
    }
  } else if (shouldRestart && status === "running") {
    await rebootQemuGuest({ ...statusOpts, log });
  } else if (shouldRestart && status !== "running") {
    log(`QEMU ${vmid}: reboot skipped (guest status: ${status || "stopped"}).`);
  } else if (status === "running") {
    log(`QEMU ${vmid}: running — guest OS may need a reboot for RAM changes to take effect.`);
  }

  return {
    ok: true,
    changed: true,
    previous: previousOut,
    applied,
  };
}

/**
 * @param {object} opts
 * @param {number} opts.memoryMb
 * @param {number} opts.cores
 * @param {boolean} opts.expectRunning
 */
async function readBackLxcResources(opts) {
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const attempts =
    typeof opts.readbackAttempts === "number" && opts.readbackAttempts > 0
      ? Math.floor(opts.readbackAttempts)
      : LXC_READBACK_ATTEMPTS;
  const delayMs =
    typeof opts.readbackDelayMs === "number" && opts.readbackDelayMs >= 0
      ? opts.readbackDelayMs
      : LXC_READBACK_DELAY_MS;
  const wantBytes = memoryMbToBytes(opts.memoryMb);
  /** @type {string[]} */
  let problems = [];

  for (let i = 1; i <= attempts; i++) {
    problems = [];
    const cfg = await getLxcConfig(opts);
    const storedMemory = asPositiveInt(cfg.memory);
    const storedCores = asPositiveInt(cfg.cores);
    if (storedMemory !== opts.memoryMb) {
      problems.push(`config memory=${storedMemory ?? "?"} MiB (want ${opts.memoryMb})`);
    }
    if (storedCores !== opts.cores) {
      problems.push(`config cores=${storedCores ?? "?"} (want ${opts.cores})`);
    }

    const pending = await getLxcPendingConfig(opts);
    if (pending) {
      const pendingMemory = asPositiveInt(pendingField(pending, "memory"));
      const pendingCores = asPositiveInt(pendingField(pending, "cores"));
      if (pendingMemory !== undefined && pendingMemory !== opts.memoryMb) {
        problems.push(`pending memory=${pendingMemory} MiB (want ${opts.memoryMb})`);
      }
      if (pendingCores !== undefined && pendingCores !== opts.cores) {
        problems.push(`pending cores=${pendingCores} (want ${opts.cores})`);
      }
    }

    if (opts.expectRunning) {
      const current = await getLxcStatusCurrent(opts);
      const status = typeof current.status === "string" ? current.status.trim() : "";
      const maxmem = asNonNegativeInt(current.maxmem);
      if (status !== "running") {
        problems.push(`runtime status=${status || "unknown"} (want running)`);
      }
      if (maxmem !== wantBytes) {
        problems.push(
          `running maxmem=${maxmem ?? "?"} bytes (want ${wantBytes} bytes = ${opts.memoryMb} MiB)`,
        );
      }
    }

    if (problems.length === 0) {
      log(
        `LXC ${opts.vmid}: readback ok — config memory=${opts.memoryMb} MiB cores=${opts.cores}${opts.expectRunning ? `, maxmem=${wantBytes} bytes` : ""}.`,
      );
      return;
    }
    if (i < attempts && delayMs > 0) await sleepMs(delayMs);
  }

  throw new Error(
    `LXC ${opts.vmid}: resource readback mismatch after ${attempts} attempt(s): ${problems.join("; ")}`,
  );
}

/**
 * @param {object} opts
 * @param {string} opts.apiBase
 * @param {string} opts.authorization
 * @param {boolean} opts.rejectUnauthorized
 * @param {string} opts.node
 * @param {number} opts.vmid
 * @param {number} opts.memoryMb
 * @param {number} opts.cores
 * @param {boolean} [opts.reboot]
 * @param {boolean} [opts.rebootOnChange]
 * @param {boolean} [opts.dryRun]
 * @param {number} [opts.shutdownTimeoutSec]
 * @param {number} [opts.readbackAttempts]
 * @param {number} [opts.readbackDelayMs]
 * @param {(line: string) => void} [opts.log]
 */
export async function applyLxcGuestResources(opts) {
  const { apiBase, authorization, rejectUnauthorized, node, vmid, memoryMb, cores } = opts;
  const log = opts.log ?? ((line) => errout.write(`${line}\n`));
  const statusOpts = {
    apiBase,
    authorization,
    rejectUnauthorized,
    node,
    vmid,
    log,
    shutdownTimeoutSec: opts.shutdownTimeoutSec,
    readbackAttempts: opts.readbackAttempts,
    readbackDelayMs: opts.readbackDelayMs,
  };

  const beforeCfg = await getLxcConfig(statusOpts);
  const previous = readConfigMemoryCores(beforeCfg);
  const needsChange = previous.memory !== memoryMb || previous.cores !== cores;
  const previousOut = { memory: previous.memory, cores: previous.cores };
  const applied = { memory: memoryMb, cores };

  if (!needsChange) {
    log(`LXC ${vmid}: memory=${memoryMb} cores=${cores} already match config — skipping.`);
    return {
      ok: true,
      changed: false,
      previous: previousOut,
      applied,
    };
  }

  const current = await getLxcStatusCurrent(statusOpts);
  const runtimeStatus = typeof current.status === "string" ? current.status.trim() : "";
  const wasRunning = runtimeStatus === "running";
  const currentMemBytes = asNonNegativeInt(current.mem);
  const needsRestart = lxcResourceChangeNeedsRestart({
    running: wasRunning,
    previousMemory: previous.memory,
    memoryMb,
    currentMemBytes,
  });
  const applyMode = !wasRunning ? "stopped" : needsRestart ? "restart" : "live";

  if (opts.dryRun) {
    const modeLabel =
      applyMode === "live"
        ? "live (no shutdown)"
        : applyMode === "restart"
          ? "restart (graceful shutdown, forceStop=0)"
          : "config write on stopped container (will not start it)";
    log(
      `[dry-run] LXC ${vmid}: would set memory=${memoryMb} cores=${cores} (was memory=${previous.memory ?? "?"} cores=${previous.cores ?? "?"}) — ${modeLabel}.`,
    );
    return {
      ok: true,
      changed: true,
      dryRun: true,
      applyMode,
      live: applyMode === "live",
      previous: previousOut,
      applied,
    };
  }

  const configPath = `/nodes/${encodeURIComponent(node)}/lxc/${encodeURIComponent(String(vmid))}/config`;
  const putConfig = async () => {
    log(
      `LXC ${vmid}: setting memory=${memoryMb} cores=${cores} (was memory=${previous.memory ?? "?"} cores=${previous.cores ?? "?"}) [${applyMode}] …`,
    );
    await pveJsonRequest(
      "PUT",
      apiBase,
      configPath,
      authorization,
      rejectUnauthorized,
      pveFormBody({ memory: memoryMb, cores }),
    );
  };

  if (applyMode === "live") {
    await putConfig();
    await readBackLxcResources({
      ...statusOpts,
      memoryMb,
      cores,
      expectRunning: true,
    });
  } else if (applyMode === "restart") {
    await shutdownLxcGracefully(statusOpts);
    try {
      await putConfig();
      await readBackLxcResources({
        ...statusOpts,
        memoryMb,
        cores,
        expectRunning: false,
      });
    } catch (e) {
      log(`LXC ${vmid}: change failed after clean shutdown — starting container again …`);
      try {
        await startLxc({ ...statusOpts, log });
        const afterStart = await getLxcRuntimeStatus(statusOpts);
        if (afterStart !== "running") {
          throw new Error(`start after failed change left status ${afterStart || "unknown"}`);
        }
      } catch (startErr) {
        throw new Error(
          `LXC ${vmid}: ${/** @type {Error} */ (e).message}; also failed to start the container again: ${/** @type {Error} */ (startErr).message}`,
        );
      }
      throw e;
    }
    try {
      await startLxc({ ...statusOpts, log });
    } catch (e) {
      const afterStart = await getLxcRuntimeStatus(statusOpts);
      if (afterStart !== "running") throw e;
      log(
        `LXC ${vmid} start after resize reported ${/** @type {Error} */ (e).message} but container is running — continuing.`,
      );
    }
    const afterStart = await getLxcRuntimeStatus(statusOpts);
    if (afterStart !== "running") {
      throw new Error(
        `LXC ${vmid}: started after resource change but status is ${afterStart || "unknown"}.`,
      );
    }
    await readBackLxcResources({
      ...statusOpts,
      memoryMb,
      cores,
      expectRunning: true,
    });
  } else {
    await putConfig();
    await readBackLxcResources({
      ...statusOpts,
      memoryMb,
      cores,
      expectRunning: false,
    });
    const status = await getLxcRuntimeStatus(statusOpts);
    const shouldReboot = Boolean(opts.reboot || opts.rebootOnChange);
    if (shouldReboot && status === "running") {
      await rebootLxcGuest({ ...statusOpts, log });
    } else if (shouldReboot) {
      log(`LXC ${vmid}: reboot skipped (container not running).`);
    } else {
      log(`LXC ${vmid}: config updated while stopped — leaving it stopped.`);
    }
  }

  return {
    ok: true,
    changed: true,
    applyMode,
    live: applyMode === "live",
    previous: previousOut,
    applied,
  };
}
