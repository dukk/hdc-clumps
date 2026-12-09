/**
 * Install the pvestatd restart drop-in on each selected node.
 * daemon-reload only when the file changes. systemctl start only when inactive or failed.
 * Never restarts a healthy pvestatd.
 */
import { loadProxmoxHostsByCluster } from "./proxmox-config.mjs";
import { createDryRunExecGuard } from "./proxmox-maintain-exec.mjs";

export const PVESTATD_DROPIN_PATH = "/etc/systemd/system/pvestatd.service.d/restart.conf";
export const PVESTATD_DROPIN_REL = "clumps/infrastructure/proxmox/files/pvestatd.service.d/restart.conf";
export const PVESTATD_STATE_CMD = "systemctl is-active pvestatd || true";
export const PVESTATD_READ_CMD = `cat -- ${PVESTATD_DROPIN_PATH} 2>/dev/null || true`;
export const PVESTATD_RELOAD_CMD = "systemctl daemon-reload";
export const PVESTATD_START_CMD = "systemctl start pvestatd";

/**
 * Hypervisors maintain will touch: configured hosts that are not marked down.
 * @param {unknown} cfg
 * @returns {string[]}
 */
export function selectedPveNodes(cfg) {
  const byCluster = loadProxmoxHostsByCluster(cfg, {
    configPath: "",
    configRel: "",
    onSkip: () => {},
  });
  /** @type {string[]} */
  const nodes = [];
  for (const members of byCluster.values()) {
    for (const m of members) {
      if (m.pveNode) nodes.push(m.pveNode);
    }
  }
  return nodes;
}

/**
 * `provision.pvestatd` is the preferred block. `provision.storage.pvestatd` is also read so a
 * schema that still rejects a new provision key can carry the same fields.
 * @param {unknown} cfg
 */
export function pvestatdBlockFromConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return null;
  const provision = /** @type {any} */ (cfg).provision;
  if (provision?.pvestatd && typeof provision.pvestatd === "object") return provision.pvestatd;
  if (provision?.storage?.pvestatd && typeof provision.storage.pvestatd === "object") {
    return provision.storage.pvestatd;
  }
  return null;
}

/**
 * @param {unknown} cfg
 */
export function pvestatdEnabledFromConfig(cfg) {
  const block = pvestatdBlockFromConfig(cfg);
  if (!block) return true;
  return block.enabled !== false && block.enabled !== 0;
}

/**
 * @param {unknown} cfg
 * @returns {string}
 */
export function pvestatdDropInRelFromConfig(cfg) {
  const custom = pvestatdBlockFromConfig(cfg)?.drop_in;
  if (typeof custom === "string" && custom.trim()) {
    const rel = custom.trim().replace(/^\/+/, "");
    if (rel.includes("..") || rel.includes("\\")) {
      throw new Error("provision.pvestatd.drop_in must be a relative path without ..");
    }
    if (rel.startsWith("files/")) return `clumps/infrastructure/proxmox/${rel}`;
    return rel;
  }
  return PVESTATD_DROPIN_REL;
}

/**
 * @param {string} text
 */
export function normalizeUnitText(text) {
  const body = String(text ?? "").replace(/\r\n/g, "\n").replace(/\s+$/, "");
  return body ? `${body}\n` : "";
}

/**
 * @param {string} state stdout of `systemctl is-active`
 */
export function pvestatdNeedsStart(state) {
  const s = String(state ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .pop();
  return s === "inactive" || s === "failed";
}

/**
 * @param {string} text
 */
export function pvestatdInstallCmd(text) {
  const b64 = Buffer.from(normalizeUnitText(text), "utf8").toString("base64");
  return `mkdir -p /etc/systemd/system/pvestatd.service.d && echo '${b64}' | base64 -d > ${PVESTATD_DROPIN_PATH}`;
}

/**
 * @param {{ remoteText: string, activeState: string, desiredText: string }} input
 */
export function planPvestatdActions(input) {
  const fileChanged = normalizeUnitText(input.remoteText) !== normalizeUnitText(input.desiredText);
  const needsStart = pvestatdNeedsStart(input.activeState);
  /** @type {{ kind: string, cmd: string }[]} */
  const commands = [];
  if (fileChanged) {
    commands.push({ kind: "install-drop-in", cmd: pvestatdInstallCmd(input.desiredText) });
    commands.push({ kind: "daemon-reload", cmd: PVESTATD_RELOAD_CMD });
  }
  if (needsStart) {
    commands.push({ kind: "start", cmd: PVESTATD_START_CMD });
  }
  return {
    action: commands.length ? "changed" : "unchanged",
    commands,
    fileChanged,
    needsStart,
  };
}

/**
 * @param {object} opts
 * @param {unknown} [opts.cfg]
 * @param {string[] } opts.nodes pve node names
 * @param {string | null} opts.dropInText
 * @param {string} [opts.dropInSource]
 * @param {{ run: Function } | null} [opts.exec]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} [opts.warn]
 */
export async function runProxmoxPvestatdMaintain(opts) {
  const { cfg, nodes, dropInText, dropInSource = "config", exec = null, dryRun = false, log, warn = log } = opts;
  if (!cfg) {
    log("pvestatd: missing config — skip.");
    return { ok: true, skipped: true, results: [] };
  }
  if (!pvestatdEnabledFromConfig(cfg)) {
    log("pvestatd: disabled in provision.pvestatd.enabled — skip.");
    return { ok: true, skipped: true, results: [] };
  }
  if (typeof dropInText !== "string" || !dropInText.trim()) {
    log("pvestatd: drop-in file missing — skip (will not write a unit).");
    return { ok: true, skipped: true, results: [] };
  }
  const selected = [...new Set((nodes ?? []).map((n) => String(n).trim()).filter(Boolean))];
  if (!selected.length) {
    log("pvestatd: no selected nodes — skip.");
    return { ok: true, skipped: true, results: [] };
  }
  if (!exec) {
    warn("pvestatd: no SSH exec — skip.");
    return { ok: true, skipped: true, results: [] };
  }

  log(
    `pvestatd: drop-in from ${dropInSource} on ${selected.length} node(s)${dryRun ? " [dry-run]" : ""}.`,
  );
  const used = dryRun ? createDryRunExecGuard(exec) : exec;
  /** @type {Record<string, unknown>[]} */
  const results = [];
  let ok = true;

  for (const node of selected) {
    /** @type {Record<string, unknown>} */
    const row = { node, kind: "pvestatd" };
    let stateText = "";
    let remoteText = "";
    try {
      const stateRes = await Promise.resolve(used.run(node, PVESTATD_STATE_CMD));
      const fileRes = await Promise.resolve(used.run(node, PVESTATD_READ_CMD));
      if (!stateRes || stateRes.status !== 0 || !fileRes || fileRes.status !== 0) {
        const err = stateRes?.stderr || fileRes?.stderr || "read failed";
        warn(`pvestatd ${node}: read failed: ${err}`);
        row.ok = false;
        row.action = "error";
        row.error = String(err);
        ok = false;
        results.push(row);
        continue;
      }
      stateText = String(stateRes.stdout ?? "");
      remoteText = String(fileRes.stdout ?? "");
    } catch (e) {
      const err = /** @type {Error} */ (e).message || String(e);
      warn(`pvestatd ${node}: ${err}`);
      row.ok = false;
      row.action = "error";
      row.error = err;
      ok = false;
      results.push(row);
      continue;
    }

    const plan = planPvestatdActions({
      remoteText,
      activeState: stateText,
      desiredText: dropInText,
    });
    row.action = plan.action;
    row.state = stateText.trim();
    row.planned = plan.commands.map((c) => c.kind);
    if (plan.commands.some((c) => /systemctl\s+restart\b/.test(c.cmd))) {
      throw new Error("pvestatd maintain refused to restart a running daemon");
    }

    if (plan.action === "unchanged") {
      log(`pvestatd ${node}: unchanged (${stateText.trim() || "unknown"}).`);
      row.ok = true;
      results.push(row);
      continue;
    }

    const kinds = plan.commands.map((c) => c.kind).join(", ");
    log(`pvestatd ${node}: ${plan.action} (${kinds})${dryRun ? " [dry-run]" : ""}.`);
    if (dryRun) {
      row.ok = true;
      row.dryRun = true;
      results.push(row);
      continue;
    }

    let nodeOk = true;
    for (const step of plan.commands) {
      const wr = await Promise.resolve(used.run(node, step.cmd));
      if (!wr || wr.status !== 0) {
        nodeOk = false;
        ok = false;
        const err = wr?.stderr || `exit ${wr?.status}`;
        warn(`pvestatd ${node}: ${step.kind} failed: ${err}`);
        row.error = String(err);
        break;
      }
    }
    row.ok = nodeOk;
    results.push(row);
  }

  return { ok, skipped: false, results };
}
