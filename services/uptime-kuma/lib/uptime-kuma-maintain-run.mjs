import { guestBaselineResultFields } from "hdc/package/guest-baseline-report.mjs";
import { ensureGuestLinuxBaseline } from "hdc/package/guest-linux-baseline.mjs";
import { provisionLogFromConsole } from "hdc/package/host-provisioner.mjs";
import { parseUptimeKumaMaintainArgv } from "./uptime-kuma-maintain-argv.mjs";
import { runNamedMonitorPrune } from "./uptime-kuma-named-prune.mjs";
import { runMonitorAction } from "./uptime-kuma-monitor-action.mjs";
import { createConfigureExec } from "../../postfix-relay/lib/postfix-relay-configure.mjs";
import { resolveUptimeKumaDeployments } from "./deployments.mjs";
import { maintainUptimeKumaInCt, maintainUptimeKumaOverSsh } from "./uptime-kuma-maintain.mjs";
import {
  maintainCaddyForOciVm,
  resolveOciAdminIngress,
  resolvePveSshForHost,
  resolvePublicUrlHostname,
  resolveSshTargetFromConfigure,
} from "./uptime-kuma-install.mjs";
import { runUptimeKumaSync } from "./uptime-kuma-monitor-sync-runner.mjs";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {Record<string, string>} flags
 */
export function uptimeKumaDryRunRequested(flags) {
  return flags["dry-run"] === "1" || flags.dry_run === "1";
}

/**
 * hdc `ensureGuestLinuxBaseline` honours `--dry-run` only for Proxmox resource,
 * startup, and tag sync. ClamAV, unattended-upgrades, CrowdSec, Wazuh, users,
 * mail relay, and root SSH still mutate the guest. Do not call it on dry-run.
 */
export const GUEST_BASELINE_DRY_RUN_SKIP =
  "dry-run: skipped guest baseline (ensureGuestLinuxBaseline does not honour --dry-run for ClamAV, unattended-upgrades, CrowdSec, Wazuh, users, mail relay, or root SSH)";

/**
 * @param {object} opts
 * @param {ReturnType<typeof resolveUptimeKumaDeployments>[number]} opts.deployment
 * @param {Record<string, string>} opts.flags
 * @param {unknown} opts.vaultAccess
 * @param {string} opts.proxmoxRoot
 * @param {(line: string) => void} opts.log
 * @param {Record<string, unknown>} [opts.deps]
 */
export async function maintainOneUptimeKuma(opts) {
  const deps = opts.deps ?? {};
  const { systemId, mode, proxmox: px, uptimeKuma, configure, oci } = opts.deployment;
  const skipUpgrade = opts.flags["skip-upgrade"] !== undefined;
  const dryRun = uptimeKumaDryRunRequested(opts.flags);
  const ukCfg = isObject(uptimeKuma) ? uptimeKuma : {};
  const maintainInCt =
    typeof deps.maintainUptimeKumaInCt === "function"
      ? deps.maintainUptimeKumaInCt
      : maintainUptimeKumaInCt;
  const maintainOverSsh =
    typeof deps.maintainUptimeKumaOverSsh === "function"
      ? deps.maintainUptimeKumaOverSsh
      : maintainUptimeKumaOverSsh;
  const maintainCaddy =
    typeof deps.maintainCaddyForOciVm === "function"
      ? deps.maintainCaddyForOciVm
      : maintainCaddyForOciVm;
  const resolveSsh =
    typeof deps.resolveSshTargetFromConfigure === "function"
      ? deps.resolveSshTargetFromConfigure
      : resolveSshTargetFromConfigure;
  const resolvePve =
    typeof deps.resolvePveSshForHost === "function"
      ? deps.resolvePveSshForHost
      : resolvePveSshForHost;
  const baselineFn =
    typeof deps.ensureGuestLinuxBaseline === "function"
      ? deps.ensureGuestLinuxBaseline
      : ensureGuestLinuxBaseline;
  const createExec =
    typeof deps.createConfigureExec === "function" ? deps.createConfigureExec : createConfigureExec;

  if (mode === "oci-vm") {
    const ssh = resolveSsh(configure);
    if (!ssh) {
      return { ok: false, system_id: systemId, message: "configure.ssh.host required for oci-vm maintain" };
    }
    opts.log(`${systemId} on ${ssh.user}@${ssh.host} (oci-vm) …`);
    const result = await maintainOverSsh(ssh.host, ssh.user, ukCfg, {
      skipUpgrade,
      dryRun,
      io: deps.io,
    });
    const publicHostname = resolvePublicUrlHostname(ukCfg);
    /** @type {Record<string, unknown> | null} */
    let caddyResult = null;
    if (publicHostname) {
      if (dryRun) {
        const message = `dry-run: skipped Caddy maintain for ${publicHostname} (install/reload cannot be previewed)`;
        opts.log(message);
        caddyResult = { ok: true, skipped: true, dry_run: true, message, hostname: publicHostname };
      } else {
        const adminIngress = resolveOciAdminIngress(oci);
        caddyResult = await maintainCaddy(ssh.host, ssh.user, publicHostname, adminIngress);
      }
    }
    const ok = result.ok && (!caddyResult || caddyResult.ok);
    return {
      system_id: systemId,
      mode,
      host: ssh.host,
      ...result,
      caddy: caddyResult,
      ok,
    };
  }

  if (!isObject(px)) {
    return { ok: false, system_id: systemId, message: "bad proxmox config" };
  }
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const lxc = isObject(px.lxc) ? px.lxc : {};
  const vmid = typeof lxc.vmid === "number" ? lxc.vmid : Number(lxc.vmid);
  if (!hostId || !Number.isFinite(vmid) || vmid <= 0) {
    return { ok: false, system_id: systemId, message: "missing host_id or vmid" };
  }

  opts.log(`${systemId} on ${hostId} vmid ${vmid} …`);
  const pveSsh = resolvePve(opts.proxmoxRoot, hostId);
  const result = await maintainInCt(pveSsh.user, pveSsh.host, vmid, ukCfg, {
    skipUpgrade,
    dryRun,
    io: deps.io,
  });

  /** @type {Record<string, unknown>} */
  let baselineFields = {};
  let baselineOk = true;
  if (dryRun) {
    opts.log(GUEST_BASELINE_DRY_RUN_SKIP);
    baselineFields = {
      guest_baseline: { ok: true, skipped: true, dry_run: true, message: GUEST_BASELINE_DRY_RUN_SKIP },
    };
  } else {
    const log = provisionLogFromConsole(console);
    const exec = createExec("pct", {
      user: pveSsh.user,
      host: pveSsh.host,
      vmid,
      pveHost: pveSsh.host,
    });
    const baseline = await baselineFn({
      exec,
      log,
      flags: opts.flags,
      vaultAccess: opts.vaultAccess,
      deployment: opts.deployment,
      proxmoxPackageRoot: opts.proxmoxRoot,
    });
    baselineOk = baseline.ok !== false;
    baselineFields = guestBaselineResultFields(baseline);
  }

  return {
    system_id: systemId,
    host_id: hostId,
    vmid,
    ...result,
    ok: result.ok && baselineOk,
    ...baselineFields,
  };
}

/**
 * @param {object} opts
 * @param {string} opts.clumpRoot
 * @param {string} opts.repoRoot
 * @param {string} opts.proxmoxRoot
 * @param {Record<string, unknown>} opts.cfg
 * @param {string[]} opts.argv
 * @param {unknown} opts.vaultAccess
 * @param {(line: string) => void} opts.log
 * @param {Record<string, unknown>} [opts.deps]
 */
export async function runUptimeKumaMaintain(opts) {
  let parsed;
  try {
    parsed = parseUptimeKumaMaintainArgv(opts.argv);
  } catch (e) {
    const message = String(/** @type {Error} */ (e).message || e);
    opts.log(message);
    return {
      ok: false,
      message,
      instances: [],
      monitor_sync: null,
      status_page_sync: null,
      flags: {},
      dry_run: false,
    };
  }
  const flags = parsed.flags;
  const dryRun = uptimeKumaDryRunRequested(flags);
  const deps = opts.deps ?? {};
  const resolveDeployments =
    typeof deps.resolveUptimeKumaDeployments === "function"
      ? deps.resolveUptimeKumaDeployments
      : resolveUptimeKumaDeployments;
  const runSync = typeof deps.runUptimeKumaSync === "function" ? deps.runUptimeKumaSync : runUptimeKumaSync;
  const namedPrune =
    typeof deps.runNamedMonitorPrune === "function" ? deps.runNamedMonitorPrune : runNamedMonitorPrune;
  const monitorAction =
    typeof deps.runMonitorAction === "function" ? deps.runMonitorAction : runMonitorAction;

  if (parsed.monitorAction) {
    opts.log(
      `monitor action ${parsed.monitorAction}: ids ${parsed.actionMonitorIds.join(",")}${dryRun ? " (dry-run)" : ""}; skipping upgrade, guest baseline, notifications, tags, groups, status pages, and other monitors`,
    );
    const actionResult = await monitorAction({
      cfg: opts.cfg,
      flags,
      monitorIds: parsed.actionMonitorIds,
      action: parsed.monitorAction,
      dryRun,
      vaultAccess: opts.vaultAccess,
      log: opts.log,
      deps,
    });
    return {
      ok: actionResult.ok !== false,
      count: Array.isArray(actionResult.results) ? actionResult.results.length : 0,
      instances: [],
      monitor_action: actionResult,
      monitor_sync: null,
      status_page_sync: null,
      flags,
      dry_run: dryRun,
      message: actionResult.message,
    };
  }

  if (parsed.namedPrune) {
    opts.log(
      `named prune: delete only the listed monitors${dryRun ? " (dry-run)" : ""}; skipping upgrade, guest baseline, notifications, tags, groups, status pages, and other monitor changes`,
    );
    const pruneResult = await namedPrune({
      cfg: opts.cfg,
      flags,
      monitors: parsed.monitors,
      monitorIds: parsed.monitorIds,
      dryRun,
      vaultAccess: opts.vaultAccess,
      log: opts.log,
      deps,
    });
    return {
      ok: pruneResult.ok !== false,
      count: Array.isArray(pruneResult.results) ? pruneResult.results.length : 0,
      instances: [],
      named_prune: pruneResult,
      monitor_sync: null,
      status_page_sync: null,
      flags,
      dry_run: dryRun,
      message: pruneResult.message,
    };
  }

  if (dryRun) {
    opts.log("dry-run: no upgrade, restart, package, file, guest baseline, resource, monitor, notification, tag, group, or status page write");
  }

  let deployments;
  try {
    deployments = resolveDeployments(opts.cfg, flags, { skipInstall: true });
  } catch (e) {
    const message = String(/** @type {Error} */ (e).message || e);
    opts.log(message);
    return { ok: false, message, instances: [], monitor_sync: null, status_page_sync: null, flags, dry_run: dryRun };
  }

  /** @type {Record<string, unknown>[]} */
  const instances = [];
  for (const deployment of deployments) {
    try {
      instances.push(
        await maintainOneUptimeKuma({
          deployment,
          flags,
          vaultAccess: opts.vaultAccess,
          proxmoxRoot: opts.proxmoxRoot,
          log: opts.log,
          deps,
        }),
      );
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      opts.log(`${deployment.systemId} failed: ${msg}`);
      instances.push({ ok: false, system_id: deployment.systemId, message: msg });
    }
  }

  /** @type {Record<string, unknown> | null} */
  let syncResult = null;
  try {
    syncResult = await runSync({
      clumpRoot: opts.clumpRoot,
      cfgRaw: opts.cfg,
      flags,
      vaultAccess: opts.vaultAccess,
      log: opts.log,
      resolveCredentials: deps.resolveCredentials,
      withTunnel: deps.withTunnel,
      createClient: deps.createClient,
    });
  } catch (e) {
    const msg = String(/** @type {Error} */ (e).message || e);
    opts.log(`sync failed: ${msg}`);
    syncResult = {
      ok: false,
      error: msg,
      monitor_sync: { ok: false, error: msg, results: [] },
      status_page_sync: { ok: false, error: msg, results: [] },
    };
  }

  const guestOk = instances.every((r) => r.ok);
  const syncOk = syncResult?.ok !== false;
  return {
    ok: guestOk && syncOk,
    count: instances.length,
    instances,
    monitor_sync: syncResult?.monitor_sync ?? null,
    status_page_sync: syncResult?.status_page_sync ?? null,
    flags,
    dry_run: dryRun,
  };
}
