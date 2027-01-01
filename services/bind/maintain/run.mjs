#!/usr/bin/env node
/**
 * Re-sync BIND zone files on primary, named options on all nodes, verify SOA on secondary.
 *
 * Usage: hdc run service bind maintain -- [--skip-admin-user] [--skip-clamav] [--skip-guest-agent] [--skip-apt] [--skip-disk-resize] [--skip-log-purge]
 *        hdc run service bind maintain -- --only record --zone <zone> --name <owner> [--dry-run]
 *        hdc run service bind maintain -- --only zones [--zone <origin>]... [--dry-run]
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { repoRoot } from "hdc/cli/paths.mjs";
import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import {
  BIND_MAINTAIN_USAGE,
  parseBindMaintainArgv,
} from "hdc/package/bind-maintain-argv.mjs";
import { runBindRecordMaintain } from "hdc/package/bind-record-maintain.mjs";
import { runBindZonesMaintain } from "hdc/package/bind-zones-maintain.mjs";
import {
  preflightBindUpload,
  proveDnsUpdate,
  proveSecondaryRetransfer,
  proveSignedTransfer,
  resolveBindSshUser,
  runBindTsigRotate,
  uploadOverSshStdin,
} from "hdc/package/bind-tsig-rotate.mjs";
import {
  checkAcmeCredentialFiles,
  evaluateAcmePackageLoads,
  requireAcmeHostsForPhase,
  runBindTsigAcme,
} from "hdc/package/bind-tsig-acme.mjs";
import {
  SKIPPED_ACME_HOST_WARNING,
  assertSkippedAcmeHostsAreOff,
  matchSkipAcmeHosts,
} from "hdc/package/bind-acme-skip.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import {
  resolveNginxDeployments,
  sshTargetFromDeployment as nginxSshTarget,
} from "../../nginx/lib/deployments.mjs";
import {
  resolveNginxWafDeployments,
  sshTargetFromDeployment as nginxWafSshTarget,
} from "../../nginx-waf/lib/deployments.mjs";
import { createBindVaultAccess } from "hdc/package/vault-deps.mjs";
import {
  bindGlobalSettings,
  normalizeBindConfig,
  resolveBindDeployments,
} from "hdc/package/deployments.mjs";
import { createConfigureExec, ensureSecondaryZoneDir, syncNamedLocal, syncNamedOptions, syncPrimaryZoneFiles } from "hdc/package/bind-configure.mjs";
import { syncDnscryptProxyOdoh } from "hdc/package/bind-dnscrypt-configure.mjs";
import { provisionLogFromConsole } from "hdc/package/host-provisioner.mjs";
import { waitForSoaSerialMatch } from "hdc/package/bind-query-remote.mjs";
import { bindReportExtraSections } from "hdc/package/bind-report.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { ensureGuestLinuxBaseline } from "hdc/package/guest-linux-baseline.mjs";
import { mergeGuestBaselineIntoResult, guestBaselineUsersOk, guestBaselineResultFields } from "hdc/package/guest-baseline-report.mjs";
import { resolveGuestSshUser } from "hdc/package/guest-ssh-resolve.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { soaSerialFromTimestamp } from "hdc/package/bind-zones.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { ensureQemuGuestAgentForDeploymentMaintain } from "../../../infrastructure/proxmox/lib/proxmox-qemu-guest-agent-for-deployment.mjs";
import { syncQemuRootfsOnMaintain } from "hdc/package/qemu-rootfs-resize.mjs";
import { ensureBindLogPurgeSchedule } from "hdc/package/bind-log-purge.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");
const CLUMP_CONFIG_EXAMPLE = "clumps/services/bind/config.example.json";
/** @type {{ data: Record<string, unknown>; path: string; source: string } | null} */
let _pkgConfig = null;
function ensurePackageConfig() {
  if (!_pkgConfig) {
    _pkgConfig = loadClumpConfigFromClumpRoot(clumpRoot, { exampleRel: CLUMP_CONFIG_EXAMPLE });
  }
  return _pkgConfig;
}

const root = repoRoot();
const proxmoxRoot = join(root, "clumps", "infrastructure", "proxmox");

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {ReturnType<typeof resolveBindDeployments>[number]} deployment
 * @param {string} defaultHost
 */
function sshTarget(deployment, defaultHost) {
  const ssh = isObject(deployment.configure) && isObject(deployment.configure.ssh)
    ? deployment.configure.ssh
    : {};
  const user = resolveGuestSshUser(ssh.user);
  const host = typeof ssh.host === "string" && ssh.host.trim() ? ssh.host.trim() : defaultHost;
  return { user, host };
}

async function main() {
  const parsedArgv = parseBindMaintainArgv(process.argv.slice(2));
  if (parsedArgv.help) {
    errout.write(`${BIND_MAINTAIN_USAGE}\n`);
    process.exitCode = 0;
    return;
  }
  if (!parsedArgv.ok) {
    for (const err of parsedArgv.errors) {
      errout.write(`[hdc] ${target} ${verb}: ${err}\n`);
    }
    process.stdout.write(
      `${JSON.stringify({ ok: false, target, verb, message: parsedArgv.errors.join("; ") }, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (parsedArgv.onlyRecord) {
    await runRecordOnlyMaintain(parsedArgv);
    return;
  }

  if (parsedArgv.onlyTsig) {
    await runTsigOnlyMaintain(parsedArgv);
    return;
  }

  if (parsedArgv.onlyZones) {
    await runZonesOnlyMaintain(parsedArgv);
    return;
  }

  errout.write(`[hdc] ${target} ${verb}: BIND zone sync and SOA check (stderr log; JSON on stdout).\n`);

  const cfg = ensurePackageConfig().data;
  const flags = parseArgvFlags(process.argv.slice(2));
  const vaultAccess = createPackageVaultAccess();
  await vaultAccess.unlock({});
  const normalized = normalizeBindConfig(cfg);
  const global = bindGlobalSettings(normalized);
  const deployments = resolveBindDeployments(cfg, flags);
  const primary = deployments.find((d) => d.role === "primary");
  const secondary = deployments.find((d) => d.role === "secondary");

  const log = provisionLogFromConsole(console);
  const serial = soaSerialFromTimestamp();
  errout.write(`[hdc] ${target} ${verb}: SOA serial ${serial} (UTC timestamp)\n`);

  const skipGuestAgent = flagGet(flags, "skip-guest-agent") !== undefined;
  const skipApt = flagGet(flags, "skip-apt") !== undefined;

  /** @type {Record<string, unknown>[]} */
  const results = [];

  if (!skipGuestAgent) {
    for (const deployment of deployments) {
      if (deployment.mode !== "proxmox-qemu") continue;
      const defaultHost =
        deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
      errout.write(`[hdc] ${target} ${verb}: qemu-guest-agent on ${deployment.systemId} …\n`);
      const guestAgent = await ensureQemuGuestAgentForDeploymentMaintain({
        proxmoxPackageRoot: proxmoxRoot,
        deployment,
        defaultSshHost: defaultHost,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
      });
      const existing = results.find((r) => r.system_id === deployment.systemId);
      if (existing) {
        existing.guest_agent = guestAgent;
        if (!guestAgent.ok) existing.ok = false;
      } else {
        results.push({
          ok: guestAgent.ok !== false,
          system_id: deployment.systemId,
          role: deployment.role,
          guest_agent: guestAgent,
        });
      }
    }
  }

  for (const deployment of deployments) {
    if (deployment.mode === "proxmox-qemu") {
      errout.write(`[hdc] ${target} ${verb}: disk resize check on ${deployment.systemId} …\n`);
      try {
        const diskResize = await syncQemuRootfsOnMaintain({
          proxmoxPackageRoot: proxmoxRoot,
          deployment,
          flags,
          log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
        });
        const existing = results.find((r) => r.system_id === deployment.systemId);
        if (existing) {
          existing.disk_resize = diskResize;
          if (diskResize.ok === false) existing.ok = false;
        } else {
          results.push({
            ok: diskResize.ok !== false,
            system_id: deployment.systemId,
            role: deployment.role,
            disk_resize: diskResize,
          });
        }
      } catch (e) {
        const msg = String(/** @type {Error} */ (e).message || e);
        errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} disk resize failed: ${msg}\n`);
        results.push({
          ok: false,
          system_id: deployment.systemId,
          role: deployment.role,
          message: msg,
        });
      }
    }
  }

  for (const deployment of deployments) {
    const defaultHost = deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
    const { user, host } = sshTarget(deployment, defaultHost);
    errout.write(`[hdc] ${target} ${verb}: syncing upstream and named options on ${user}@${host} …\n`);
    try {
      const exec = createConfigureExec("ssh", { user, host });
      let dnscrypt = null;
      if (global.forwardUpstream.mode === "odoh") {
        dnscrypt = syncDnscryptProxyOdoh({
          exec,
          log,
          forwardUpstream: global.forwardUpstream,
          skipApt,
        });
      }
      const options = syncNamedOptions({
        exec,
        log,
        allowQueryCidrs: global.allowQueryCidrs,
        recursion: global.recursion,
        dnssecValidation: global.dnssecValidation,
        forwarders: global.forwarders,
      });
      results.push({
        ok: true,
        system_id: deployment.systemId,
        role: deployment.role,
        ...(dnscrypt ? { dnscrypt_proxy: dnscrypt } : {}),
        options,
      });
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} options sync failed: ${msg}\n`);
      results.push({ ok: false, system_id: deployment.systemId, role: deployment.role, message: msg });
    }
  }

  for (const deployment of deployments) {
    const defaultHost = deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
    const { user, host } = sshTarget(deployment, defaultHost);
    errout.write(`[hdc] ${target} ${verb}: syncing named.conf.local on ${deployment.systemId} (${user}@${host}) …\n`);
    try {
      const exec = createConfigureExec("ssh", { user, host });
      const localSync = syncNamedLocal({
        exec,
        log,
        role: deployment.role,
        zoneIds: global.zoneIds,
        primaryIp: global.primaryIp,
        secondaryIp: global.secondaryIp,
      });
      const row = results.find((r) => r.system_id === deployment.systemId);
      if (row) row.local_sync = localSync.details;
      else {
        results.push({
          ok: true,
          system_id: deployment.systemId,
          role: deployment.role,
          local_sync: localSync.details,
        });
      }
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} local zone sync failed: ${msg}\n`);
      results.push({ ok: false, system_id: deployment.systemId, role: deployment.role, message: msg });
    }
  }

  if (primary) {
    const { user, host } = sshTarget(primary, global.primaryIp);
    errout.write(`[hdc] ${target} ${verb}: syncing zones on primary ${user}@${host} …\n`);
    try {
      const exec = createConfigureExec("ssh", { user, host });
      const zoneSync = syncPrimaryZoneFiles({
        exec,
        log,
        zoneIds: global.zoneIds,
        zoneDefinitions: global.zoneDefinitions,
        primaryIp: global.primaryIp,
        secondaryIp: global.secondaryIp,
        hostmaster: global.hostmaster,
        serial,
        repoRoot: root,
      });
      const row = results.find((r) => r.system_id === primary.systemId);
      if (row) {
        row.zone_sync = zoneSync.details;
      } else {
        results.push({
          ok: true,
          system_id: primary.systemId,
          role: "primary",
          zone_sync: zoneSync.details,
        });
      }
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: primary zone sync failed: ${msg}\n`);
      results.push({ ok: false, system_id: primary.systemId, role: "primary", message: msg });
    }
  }

  if (secondary) {
    const { user, host } = sshTarget(secondary, global.secondaryIp);
    errout.write(`[hdc] ${target} ${verb}: ensuring secondary zone directory on ${secondary.systemId} (${user}@${host}) …\n`);
    try {
      const exec = createConfigureExec("ssh", { user, host });
      ensureSecondaryZoneDir(exec, log);
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${secondary.systemId} secondary directory fix failed: ${msg}\n`);
      results.push({ ok: false, system_id: secondary.systemId, role: "secondary", message: msg });
    }
  }

  if (primary && secondary && global.zoneIds.length) {
    const zone = global.zoneIds[0];
    const { user: pUser, host: pHost } = sshTarget(primary, global.primaryIp);
    const { user: sUser, host: sHost } = sshTarget(secondary, global.secondaryIp);
    const primaryExec = createConfigureExec("ssh", { user: pUser, host: pHost });
    const secondaryExec = createConfigureExec("ssh", { user: sUser, host: sHost });
    errout.write(`[hdc] ${target} ${verb}: verifying SOA serial for ${zone} …\n`);
    const soaCheck = await waitForSoaSerialMatch({
      zone,
      primaryExec,
      secondaryExec,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
    results.push({
      ...soaCheck,
      system_id: secondary.systemId,
      role: "secondary",
    });
  }

  for (const deployment of deployments) {
    const defaultHost = deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
    const { user, host } = sshTarget(deployment, defaultHost);
    errout.write(`[hdc] ${target} ${verb}: log purge cron on ${deployment.systemId} (${user}@${host}) …\n`);
    try {
      const exec = createConfigureExec("ssh", { user, host });
      const logPurge = ensureBindLogPurgeSchedule({
        exec,
        log,
        systemId: deployment.systemId,
        bindBlock: normalized.bind,
        flags,
      });
      const existing = results.find((r) => r.system_id === deployment.systemId);
      if (existing) {
        existing.log_purge = logPurge;
        if (logPurge.ok === false) existing.ok = false;
      } else {
        results.push({
          ok: logPurge.ok !== false,
          system_id: deployment.systemId,
          role: deployment.role,
          log_purge: logPurge,
        });
      }
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: log purge on ${deployment.systemId}: ${msg}\n`);
      const existing = results.find((r) => r.system_id === deployment.systemId);
      if (existing) {
        existing.ok = false;
        existing.log_purge = { ok: false, message: msg };
      } else {
        results.push({
          ok: false,
          system_id: deployment.systemId,
          role: deployment.role,
          log_purge: { ok: false, message: msg },
        });
      }
    }
  }

  for (const deployment of deployments) {
    const defaultHost = deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
    const { user, host } = sshTarget(deployment, defaultHost);
    errout.write(`[hdc] ${target} ${verb}: guest baseline on ${deployment.systemId} (${user}@${host}) …\n`);
    try {
      const exec = createConfigureExec("ssh", { user, host });
      const baseline = await ensureGuestLinuxBaseline({
        exec,
        log,
        flags,
        vaultAccess,
        deployment,
        proxmoxPackageRoot: proxmoxRoot,
        repoRoot: root,
      });
      const existing = results.find((r) => r.system_id === deployment.systemId);
      if (existing) {
        mergeGuestBaselineIntoResult(existing, baseline);
      } else {
        results.push({
          ok: guestBaselineUsersOk(baseline),
          system_id: deployment.systemId,
          role: deployment.role,
          ...guestBaselineResultFields(baseline),
        });
      }
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: baseline on ${deployment.systemId}: ${msg}\n`);
      const existing = results.find((r) => r.system_id === deployment.systemId);
      if (existing) {
        existing.ok = false;
        existing.baseline_error = msg;
      } else {
        results.push({
          ok: false,
          system_id: deployment.systemId,
          role: deployment.role,
          message: msg,
        });
      }
    }
  }

  const ok = results.every((r) => r.ok !== false);
  const payload = { ok, target, verb, count: results.length, results };
  runOperationReportTail({
    clumpRoot,
    repoRoot: root,
    verb,
    argv: process.argv.slice(2),
    payload,
    ok,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    extraSections: bindReportExtraSections,
  });
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = ok ? 0 : 1;
}

/**
 * @param {ReturnType<typeof parseBindMaintainArgv>} parsedArgv
 */
async function runZonesOnlyMaintain(parsedArgv) {
  errout.write(
    `[hdc] ${target} ${verb}: publish BIND zones` +
      `${parsedArgv.dryRun ? " (dry-run, no writes)" : ""} (stderr log; JSON on stdout).\n`,
  );
  const cfg = ensurePackageConfig().data;
  errout.write(`[hdc] ${target} ${verb}: config source ${ensurePackageConfig().source}\n`);
  const normalized = normalizeBindConfig(cfg);
  const global = bindGlobalSettings(normalized);
  const deployments = resolveBindDeployments(cfg, parsedArgv.flags);
  const apex =
    typeof global.hostmaster === "string" && global.hostmaster.includes(".")
      ? global.hostmaster.replace(/^[^.]+\./, "").replace(/\.$/, "")
      : "hdc.example.invalid";
  const ns = {
    primaryNs: `bind-a.${apex}.`,
    secondaryNs: `bind-b.${apex}.`,
    primaryIp: global.primaryIp,
    secondaryIp: global.secondaryIp,
    hostmaster: global.hostmaster,
  };
  const servers = deployments.map((deployment) => {
    const defaultHost = deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
    const { user, host } = sshTarget(deployment, defaultHost);
    errout.write(
      `[hdc] ${target} ${verb}: ${deployment.role} SSH ${user}@${host} (from config) for ${deployment.systemId}\n`,
    );
    return {
      systemId: deployment.systemId,
      role: deployment.role,
      exec: createConfigureExec("ssh", { user, host }),
    };
  });
  try {
    const result = await runBindZonesMaintain({
      servers,
      zoneIds: global.zoneIds,
      selectedZones: parsedArgv.zones,
      zoneDefinitions: global.zoneDefinitions,
      ns,
      repoRoot: root,
      dryRun: parsedArgv.dryRun,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
    const payload = { ok: true, target, verb, ...result };
    if (!parsedArgv.dryRun) {
      runOperationReportTail({
        clumpRoot,
        repoRoot: root,
        verb,
        argv: process.argv.slice(2),
        payload,
        ok: true,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
        extraSections: bindReportExtraSections,
      });
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = 0;
  } catch (e) {
    const msg = String(/** @type {Error} */ (e).message || e);
    errout.write(`[hdc] ${target} ${verb}: ${msg}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: msg }, null, 2)}\n`);
    process.exitCode = 1;
  }
}

/**
 * @param {ReturnType<typeof parseBindMaintainArgv>} parsedArgv
 */
async function runRecordOnlyMaintain(parsedArgv) {
  errout.write(
    `[hdc] ${target} ${verb}: update one DNS owner` +
      `${parsedArgv.dryRun ? " (dry-run, no writes)" : ""} (stderr log; JSON on stdout).\n`,
  );
  const cfg = ensurePackageConfig().data;
  errout.write(`[hdc] ${target} ${verb}: config source ${ensurePackageConfig().source}\n`);
  const normalized = normalizeBindConfig(cfg);
  const global = bindGlobalSettings(normalized);
  const deployments = resolveBindDeployments(cfg, parsedArgv.flags);
  const primary = deployments.find((d) => d.role === "primary");
  const secondary = deployments.find((d) => d.role === "secondary");
  if (!primary) throw new Error("bind config has no primary deployment");

  const apex =
    typeof global.hostmaster === "string" && global.hostmaster.includes(".")
      ? global.hostmaster.replace(/^[^.]+\./, "").replace(/\.$/, "")
      : "hdc.example.invalid";
  const ns = {
    primaryNs: `bind-a.${apex}.`,
    secondaryNs: `bind-b.${apex}.`,
    primaryIp: global.primaryIp,
    secondaryIp: global.secondaryIp,
    hostmaster: global.hostmaster,
  };

  const { user: pUser, host: pHost } = sshTarget(primary, global.primaryIp);
  errout.write(`[hdc] ${target} ${verb}: primary SSH ${pUser}@${pHost} (from config)\n`);
  const primaryExec = createConfigureExec("ssh", { user: pUser, host: pHost });
  let secondaryExec = null;
  if (secondary) {
    const { user: sUser, host: sHost } = sshTarget(secondary, global.secondaryIp);
    errout.write(`[hdc] ${target} ${verb}: secondary SSH ${sUser}@${sHost} (from config)\n`);
    secondaryExec = createConfigureExec("ssh", { user: sUser, host: sHost });
  }

  try {
    const result = await runBindRecordMaintain({
      primaryExec,
      secondaryExec: secondaryExec ?? undefined,
      zone: parsedArgv.zone,
      name: parsedArgv.name,
      zoneIds: global.zoneIds,
      zoneDefinitions: global.zoneDefinitions,
      ns,
      repoRoot: root,
      dryRun: parsedArgv.dryRun,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
    const payload = { ok: true, target, verb, ...result };
    if (!parsedArgv.dryRun) {
      runOperationReportTail({
        clumpRoot,
        repoRoot: root,
        verb,
        argv: process.argv.slice(2),
        payload,
        ok: true,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
        extraSections: bindReportExtraSections,
      });
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = 0;
  } catch (e) {
    const err = /** @type {Error & { primaryUpdated?: boolean }} */ (e);
    const msg = String(err.message || e);
    errout.write(`[hdc] ${target} ${verb}: ${msg}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, target, verb, message: msg, primary_updated: err.primaryUpdated === true }, null, 2)}\n`,
    );
    process.exitCode = 1;
  }
}

/**
 * @param {ReturnType<typeof parseBindMaintainArgv>} parsedArgv
 */
async function runTsigOnlyMaintain(parsedArgv) {
  errout.write(
    `[hdc] ${target} ${verb}: rotate BIND TSIG key phase ${parsedArgv.tsigPhase}` +
      `${parsedArgv.dryRun ? " (dry-run, no writes)" : ""} (stderr log; JSON on stdout).\n`,
  );
  const cfg = ensurePackageConfig().data;
  errout.write(`[hdc] ${target} ${verb}: config source ${ensurePackageConfig().source}\n`);
  const normalized = normalizeBindConfig(cfg);
  const global = bindGlobalSettings(normalized);
  const deployments = resolveBindDeployments(cfg, parsedArgv.flags);
  const primary = deployments.find((d) => d.role === "primary");
  const secondary = deployments.find((d) => d.role === "secondary");
  if (!primary || !secondary) throw new Error("TSIG rotation needs both a primary and a secondary deployment");
  if (!global.zoneIds.length) throw new Error("TSIG rotation needs at least one zone to prove a signed transfer");

  const skipHostIds = parsedArgv.skipAcmeHosts ?? [];
  /** @type {string[]} */
  let skippedAcmeHosts = [];
  if (skipHostIds.length) {
    const declared = listDeclaredAcmeHosts(parsedArgv.skipAcmePackages);
    const matched = matchSkipAcmeHosts(skipHostIds, declared.hosts);
    if (!matched.ok) throw new Error(matched.errors.join("; "));
    assertSkippedAcmeHostsAreOff(matched.matched);
    skippedAcmeHosts = matched.matched.map((host) => host.systemId);
    errout.write(`[hdc] ${target} ${verb}: skipped ACME host ${skippedAcmeHosts.join(", ")}\n`);
    errout.write(`[hdc] ${target} ${verb}: ${SKIPPED_ACME_HOST_WARNING}\n`);
  }

  const primaryTarget = sshTarget(primary, global.primaryIp);
  const secondaryTarget = sshTarget(secondary, global.secondaryIp);
  const primarySession = bindHostSession(primaryTarget.user, primaryTarget.host);
  const secondarySession = bindHostSession(secondaryTarget.user, secondaryTarget.host);
  errout.write(
    `[hdc] ${target} ${verb}: primary SSH ${primarySession.user}@${primarySession.host}` +
      `${primarySession.user !== primaryTarget.user ? ` (fallback from ${primaryTarget.user})` : " (from config)"}\n`,
  );
  errout.write(
    `[hdc] ${target} ${verb}: secondary SSH ${secondarySession.user}@${secondarySession.host}` +
      `${secondarySession.user !== secondaryTarget.user ? ` (fallback from ${secondaryTarget.user})` : " (from config)"}\n`,
  );

  const primaryExec = primarySession.exec;
  const secondaryExec = secondarySession.exec;
  const bind = cfg.bind && typeof cfg.bind === "object" && !Array.isArray(cfg.bind) ? cfg.bind : {};
  const configSecret = typeof bind.tsig_secret === "string" ? bind.tsig_secret : "";
  const zone = global.zoneIds[0];
  const vault = createBindVaultAccess();
  const acmeLoad = loadAcmeHosts(parsedArgv.skipAcmePackages, skippedAcmeHosts);
  const acmeHosts = acmeLoad.hosts;
  if (acmeLoad.skipped.length) {
    errout.write(`[hdc] ${target} ${verb}: skipped ACME package ${acmeLoad.skipped.join(", ")}\n`);
  }

  if (parsedArgv.tsigPhase === "acme") {
    try {
      requireAcmeHostsForPhase(acmeLoad, "acme", acmeHosts.length);
      preflightAcmeUploads(acmeHosts, parsedArgv.dryRun);
      if (!parsedArgv.dryRun && typeof vault.setSecretConfirmed !== "function") {
        throw new Error(
          "live TSIG rotation requires vault.setSecretConfirmed; update hdc to a build that confirms Vaultwarden saves",
        );
      }
      await vault.unlock({});
      const pending = typeof vault.getSecret === "function"
        ? String((await vault.getSecret(`${global.tsigVaultKey}_NEXT`, { optional: true })) || "").trim()
        : "";
      if (!pending) throw new Error(`vault ${global.tsigVaultKey}_NEXT has no pending TSIG secret`);
      const result = await runBindTsigAcme({
        hosts: acmeHosts,
        secret: pending,
        dryRun: parsedArgv.dryRun,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
      });
      const payload = {
        ok: true,
        target,
        verb,
        skipped_acme_packages: acmeLoad.skipped,
        skipped_acme_hosts: skippedAcmeHosts,
        ...result,
      };
      if (!parsedArgv.dryRun) {
        runOperationReportTail({
          clumpRoot,
          repoRoot: root,
          verb,
          argv: process.argv.slice(2),
          payload,
          ok: true,
          log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
          extraSections: bindReportExtraSections,
        });
      }
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = 0;
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${msg}\n`);
      process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: msg }, null, 2)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const servers = {
    primary: {
      label: primary.systemId,
      role: "primary",
      exec: primaryExec,
      upload: primarySession.upload,
    },
    secondary: {
      label: secondary.systemId,
      role: "secondary",
      exec: secondaryExec,
      upload: secondarySession.upload,
    },
  };

  try {
    if (parsedArgv.tsigPhase === "retire") {
      requireAcmeHostsForPhase(acmeLoad, "retire", acmeHosts.length);
    }
    preflightBindUpload({
      label: primary.systemId,
      target: { user: primarySession.user, host: primarySession.host },
      exec: primaryExec,
      upload: primarySession.upload,
      dryRun: parsedArgv.dryRun,
    });
    preflightBindUpload({
      label: secondary.systemId,
      target: { user: secondarySession.user, host: secondarySession.host },
      exec: secondaryExec,
      upload: secondarySession.upload,
      dryRun: parsedArgv.dryRun,
    });
    if (parsedArgv.tsigPhase === "retire") preflightAcmeUploads(acmeHosts, parsedArgv.dryRun);

    let acmeCanonical = false;
    if (parsedArgv.tsigPhase !== "retire") {
      if (acmeLoad.problems.length || !acmeHosts.length) {
        for (const problem of acmeLoad.problems) {
          errout.write(`[hdc] ${target} ${verb}: ${problem}; ACME files are not treated as canonical\n`);
        }
        acmeCanonical = false;
      } else {
        const canonical = checkAcmeCredentialFiles({
          hosts: acmeHosts,
          expectName: "hdc-bind-xfer",
        });
        acmeCanonical = canonical.ok;
      }
    }
    const result = await runBindTsigRotate({
      phase: parsedArgv.tsigPhase,
      acmeUpdated: parsedArgv.acmeUpdated,
      acmeCanonical,
      dryRun: parsedArgv.dryRun,
      vault,
      vaultKey: global.tsigVaultKey,
      configSecret,
      servers,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
      checkAcme: (expect) => checkAcmeCredentialFiles({ hosts: acmeHosts, ...expect }),
      transfer: (keyName, secret) =>
        proveSignedTransfer({
          exec: secondaryExec,
          upload: servers.secondary.upload,
          primaryHost: global.primaryIp,
          zone,
          keyName,
          secret,
        }),
      retransfer: () =>
        proveSecondaryRetransfer({
          primaryExec,
          secondaryExec,
          primaryHost: global.primaryIp,
          zone,
          waitMs: 15000,
          intervalMs: 500,
        }),
      proveUpdate: (keyName, secret) =>
        proveDnsUpdate({
          exec: primaryExec,
          upload: servers.primary.upload,
          server: global.primaryIp,
          zone,
          keyName,
          secret,
        }),
    });
    const payload = {
      ok: true,
      target,
      verb,
      skipped_acme_packages: acmeLoad.skipped,
      skipped_acme_hosts: skippedAcmeHosts,
      ...result,
    };
    if (!parsedArgv.dryRun) {
      runOperationReportTail({
        clumpRoot,
        repoRoot: root,
        verb,
        argv: process.argv.slice(2),
        payload,
        ok: true,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
        extraSections: bindReportExtraSections,
      });
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = 0;
  } catch (e) {
    const msg = String(/** @type {Error} */ (e).message || e);
    errout.write(`[hdc] ${target} ${verb}: ${msg}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: msg }, null, 2)}\n`);
    process.exitCode = 1;
  }
}

/**
 * Resolve the SSH user once and use it for exec and upload.
 * @param {string} user
 * @param {string} host
 */
function bindHostSession(user, host) {
  const effective = resolveBindSshUser(user, host);
  const exec = createConfigureExec("ssh", {
    user: effective,
    host,
    useGuestSshFallback: false,
  });
  return {
    user: effective,
    host,
    exec,
    upload: (remotePath, content) => uploadOverSshStdin({ user: effective, host }, remotePath, content),
  };
}

/**
 * @param {{ label: string, user: string, host: string, exec: { run: Function }, upload: (path: string, content: string) => void }[]} hosts
 * @param {boolean} dryRun
 */
function preflightAcmeUploads(hosts, dryRun) {
  for (const host of hosts) {
    try {
      preflightBindUpload({
        label: host.label,
        target: { user: host.user, host: host.host },
        exec: host.exec,
        upload: host.upload,
        dryRun,
      });
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      throw new Error(
        `${msg}; pass --skip-acme-host ${host.systemId} only if that host is switched off`,
      );
    }
  }
}

/**
 * nginx and nginx-waf system ids from config. Does not open SSH.
 * @param {string[]} skipPackages
 */
function listDeclaredAcmeHosts(skipPackages) {
  /** @type {{ systemId: string, packageId: string, user: string, host: string }[]} */
  const hosts = [];
  for (const pkg of acmePackages()) {
    if (skipPackages.includes(pkg.id)) continue;
    const loaded = tryLoadClumpConfigFromClumpRoot(pkg.root, { exampleRel: pkg.example });
    if (!loaded?.ok || !loaded.data) continue;
    let deployments = [];
    try {
      deployments = pkg.resolve(loaded.data, {});
    } catch {
      continue;
    }
    for (const deployment of deployments) {
      const configured = pkg.ssh(deployment);
      hosts.push({
        systemId: deployment.systemId,
        packageId: pkg.id,
        user: configured.user,
        host: configured.host,
      });
    }
  }
  return { hosts };
}

function acmePackages() {
  return [
    {
      id: "nginx",
      root: join(clumpRoot, "..", "nginx"),
      example: "clumps/services/nginx/config.example.json",
      resolve: resolveNginxDeployments,
      ssh: nginxSshTarget,
    },
    {
      id: "nginx-waf",
      root: join(clumpRoot, "..", "nginx-waf"),
      example: "clumps/services/nginx-waf/config.example.json",
      resolve: resolveNginxWafDeployments,
      ssh: nginxWafSshTarget,
    },
  ];
}

/**
 * nginx and nginx-waf nodes, using each package's SSH resolution.
 * @param {string[]} skipPackages
 * @param {string[]} [skipHosts]
 */
function loadAcmeHosts(skipPackages, skipHosts = []) {
  /** @type {{ label: string, systemId: string, user: string, host: string, exec: { run: Function }, upload: (path: string, content: string) => void }[]} */
  const hosts = [];
  const packages = acmePackages();
  /** @type {{ id: string, loaded: boolean, hostCount: number }[]} */
  const rows = [];
  for (const pkg of packages) {
    if (skipPackages.includes(pkg.id)) {
      rows.push({ id: pkg.id, loaded: false, hostCount: 0 });
      continue;
    }
    const loaded = tryLoadClumpConfigFromClumpRoot(pkg.root, { exampleRel: pkg.example });
    if (!loaded?.ok || !loaded.data) {
      rows.push({ id: pkg.id, loaded: false, hostCount: 0 });
      continue;
    }
    let deployments = [];
    try {
      deployments = pkg.resolve(loaded.data, {});
    } catch {
      rows.push({ id: pkg.id, loaded: false, hostCount: 0 });
      continue;
    }
    rows.push({ id: pkg.id, loaded: true, hostCount: deployments.length });
    for (const deployment of deployments) {
      if (skipHosts.includes(deployment.systemId)) continue;
      const configured = pkg.ssh(deployment);
      const session = bindHostSession(configured.user, configured.host);
      hosts.push({
        label: `${pkg.id}:${deployment.systemId}`,
        systemId: deployment.systemId,
        user: session.user,
        host: session.host,
        exec: session.exec,
        upload: session.upload,
      });
    }
  }
  const evaluated = evaluateAcmePackageLoads(rows, skipPackages);
  return { ...evaluated, hosts };
}

main().catch((e) => {
  errout.write(`[hdc] ${target} ${verb}: fatal: ${/** @type {Error} */ (e).stack || e}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, target, verb, message: String(/** @type {Error} */ (e).message || e) }, null, 2)}\n`,
  );
  process.exitCode = 1;
});
