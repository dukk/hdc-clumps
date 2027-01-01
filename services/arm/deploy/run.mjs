#!/usr/bin/env node
/**
 * Deploy Automatic Ripping Machine on Proxmox QEMU with NFS media and optical passthrough.
 */
import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { deployTargetInventory, logDeployInventoryStatus } from "hdc/package/deploy-inventory.mjs";
import { provisionLogFromConsole } from "hdc/package/host-provisioner.mjs";
import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { resolveGuestSshUser } from "hdc/package/guest-ssh-resolve.mjs";
import { authorizeProxmoxForHost } from "../../../infrastructure/proxmox/lib/proxmox-deploy-auth.mjs";
import { guestResourceOptsFromBlock } from "../../../infrastructure/proxmox/lib/proxmox-guest-resources.mjs";
import { createProxmoxHostProvisioner } from "../../../infrastructure/proxmox/lib/proxmox-host-provisioner.mjs";
import { ensureQemuGuestAgentOnDeploy } from "../../../infrastructure/proxmox/lib/proxmox-qemu-guest-agent-install.mjs";
import { waitForCloneTaskAndEnableAgent } from "../../../infrastructure/proxmox/lib/proxmox-qemu-post-clone.mjs";
import { sshRemote } from "hdc/package/pve-pct-remote.mjs";
import { createConfigureExec } from "../../postfix-relay/lib/postfix-relay-configure.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { pveFormBody, pveJsonRequest, pveData, waitForPveTask } from "../../../infrastructure/proxmox/lib/pve-http.mjs";
import { extractPveUpid } from "../../../infrastructure/proxmox/lib/proxmox-qemu-post-clone.mjs";
import { resolvePveSshForHost } from "../../../infrastructure/proxmox/lib/proxmox-pve-ssh.mjs";

import { resolveArmDeployments } from "../lib/deployments.mjs";
import { helpRequested, printUsage, ARM_DEPLOY_USAGE } from "../lib/arm-cli.mjs";
import { renderFstabLine } from "../lib/nfs-client-mount.mjs";
import {
  markStorageMembership,
  opticalDiscoveryScript,
  opticalSymlinkPath,
  qemuArgsSyntaxFromVersion,
  renderQemuOpticalArgs,
  renderQmSetArgsCommand,
  renderUdevInstallScript,
  renderUdevRule,
  selectOpticalDevice,
  UDEV_RELOAD_TRIGGER,
} from "../lib/optical-passthrough.mjs";
import { installArmOnHost } from "../lib/arm-install.mjs";
import { resolveArmSecrets } from "../lib/arm-secrets.mjs";
import {
  applyQemuCloudInit,
  cloneQemuGuest,
  locateGuest,
  startQemuGuest,
  stopAndDestroyQemu,
  waitForQemuGuestSshAfterBoot,
} from "../../audiobookshelf/lib/proxmox-qemu-redeploy.mjs";
import { promptExistingGuestAction } from "../../audiobookshelf/lib/prompt-existing.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");
const CLUMP_CONFIG_EXAMPLE = "clumps/services/arm/config.example.json";

if (helpRequested(process.argv.slice(2))) {
  printUsage(ARM_DEPLOY_USAGE);
  process.exit(0);
}

const root = repoRoot();
const proxmoxRoot = join(root, "clumps", "infrastructure", "proxmox");

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function dryRun(flags) {
  return flagGet(flags, "dry-run", "dry_run") !== undefined;
}

function existingGuestPolicy(flags) {
  if (flagGet(flags, "skip-existing") !== undefined) return "skip";
  if (flagGet(flags, "redeploy-existing") !== undefined) return "redeploy";
  if (flagGet(flags, "destroy-existing") !== undefined) return "destroy";
  return "prompt";
}

/**
 * @param {ReturnType<typeof resolveArmDeployments>[number]} deployment
 */
function planDryRun(deployment) {
  const px = isObject(deployment.proxmox) ? deployment.proxmox : {};
  const q = isObject(px.qemu) ? px.qemu : {};
  const vmid = Number(q.vmid);
  const serial = typeof deployment.optical.serial === "string" ? deployment.optical.serial.trim() : "";
  const model = typeof deployment.optical.model === "string" ? deployment.optical.model.trim() : "";
  errout.write(`[hdc] ${target} ${verb}: [dry-run] ${deployment.systemId} vmid ${vmid} on ${px.host_id}\n`);
  for (const mount of deployment.nfsMounts) {
    errout.write(`[hdc] ${target} ${verb}: [dry-run] fstab ${renderFstabLine(mount)}\n`);
  }
  if (!serial && !model) {
    errout.write(`[hdc] ${target} ${verb}: [dry-run] optical.serial or optical.model is required before passthrough\n`);
    return { ok: false, message: "optical identity missing" };
  }
  const ruleSerial = serial && !serial.startsWith("REPLACE_") ? serial : "SERIAL";
  const ruleModel = model && !model.startsWith("REPLACE_") ? model : "MODEL";
  const ruleVendor =
    typeof deployment.optical.vendor === "string" && deployment.optical.vendor.trim()
      ? deployment.optical.vendor.trim()
      : "?*";
  const rule = renderUdevRule({
    vendor: ruleVendor,
    model: ruleModel,
    serial: serial && !serial.startsWith("REPLACE_") ? ruleSerial : "",
    serialEnv: "ID_SERIAL",
  });
  errout.write(`[hdc] ${target} ${verb}: [dry-run] udev rule:\n${rule}`);
  errout.write(`[hdc] ${target} ${verb}: [dry-run] ${UDEV_RELOAD_TRIGGER}\n`);
  errout.write(
    `[hdc] ${target} ${verb}: [dry-run] verify ${opticalSymlinkPath(ruleSerial)} resolves to /dev/sgN with SCSI type 5 before qm set\n`,
  );
  const syntax = "blockdev";
  const args = renderQemuOpticalArgs(opticalSymlinkPath(ruleSerial), syntax);
  const cmd = renderQmSetArgsCommand(vmid, args);
  errout.write(`[hdc] ${target} ${verb}: [dry-run] ${cmd}\n`);
  errout.write(
    `[hdc] ${target} ${verb}: [dry-run] PVE 8 / QEMU 8 fallback uses -drive if=none instead of -blockdev host_device\n`,
  );
  errout.write(`[hdc] ${target} ${verb}: [dry-run] qm set --args requires root@pam\n`);
  return {
    ok: true,
    dry_run: true,
    system_id: deployment.systemId,
    fstab: deployment.nfsMounts.map(renderFstabLine),
    udev_rule: rule,
    qm_set: cmd,
  };
}

/**
 * @param {string} hostId
 * @param {Record<string, unknown>} optical
 */
function discoverOpticalOnHost(hostId, optical) {
  const ssh = resolvePveSshForHost(proxmoxRoot, hostId);
  if (ssh.user !== "root") {
    throw new Error("optical passthrough requires SSH as root@pam");
  }
  const found = sshRemote(ssh.user, ssh.host, opticalDiscoveryScript(), { capture: true });
  if (found.status !== 0) throw new Error("optical discovery failed");
  const jsonLine = found.stdout.trim().split("\n").filter((line) => line.startsWith("[")).pop();
  const devices = JSON.parse(jsonLine || "[]");
  const pvs = sshRemote(ssh.user, ssh.host, "pvs --noheadings -o pv_name 2>/dev/null || true", { capture: true });
  const zpool = sshRemote(ssh.user, ssh.host, "zpool status -P 2>/dev/null || true", { capture: true });
  const marked = markStorageMembership(devices, { pvs: pvs.stdout, zpool: zpool.stdout });
  const selected = selectOpticalDevice(marked, {
    serial: typeof optical.serial === "string" ? optical.serial : "",
    model: typeof optical.model === "string" ? optical.model : "",
  });
  if (!selected.ok) throw new Error(selected.message);
  return { ssh, device: selected.device };
}

/**
 * @param {{ user: string, host: string }} ssh
 * @param {string} serial
 */
function installUdevRule(ssh, device) {
  const remote = renderUdevInstallScript(device);
  errout.write(`[hdc] ${target} ${verb}: writing optical udev rule and checking ${opticalSymlinkPath(device.serial)}\n`);
  const r = sshRemote(ssh.user, ssh.host, remote, { capture: true });
  if (r.status !== 0) {
    throw new Error(`optical symlink check failed: ${r.stderr || r.stdout || "udev verify failed"}`);
  }
  errout.write(`[hdc] ${target} ${verb}: optical symlink ${opticalSymlinkPath(device.serial)} is SCSI type 5\n`);
}

/**
 * @param {{ user: string, host: string }} ssh
 * @param {number} vmid
 * @param {string} serial
 */
function applyOpticalArgs(ssh, vmid, serial) {
  const ver = sshRemote(ssh.user, ssh.host, "qemu-system-x86_64 --version", { capture: true });
  const syntax = qemuArgsSyntaxFromVersion(ver.stdout || ver.stderr);
  const args = renderQemuOpticalArgs(opticalSymlinkPath(serial), syntax);
  const cmd = renderQmSetArgsCommand(vmid, args);
  errout.write(`[hdc] ${target} ${verb}: ${cmd} (root@pam)\n`);
  const r = sshRemote(ssh.user, ssh.host, cmd, { capture: true });
  if (r.status !== 0) throw new Error(`qm set args failed: ${r.stderr || r.stdout}`);
  return { syntax, args, cmd };
}

async function deployOne(deployment, flags, vault) {
  if (dryRun(flags)) return planDryRun(deployment);

  const px = isObject(deployment.proxmox) ? deployment.proxmox : {};
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const q = isObject(px.qemu) ? px.qemu : {};
  const net = isObject(px.network) ? px.network : {};
  const vmid = Number(q.vmid);
  const templateVmid = Number(q.template_vmid);
  const ip = typeof q.ip === "string" ? q.ip.trim() : "";
  const gateway = typeof net.gateway === "string" && net.gateway.trim() ? net.gateway.trim() : "192.0.2.1";
  const hostname = deployment.hostname || deployment.systemId.replace(/^vm-/, "");
  const rootfsGb = Number(q.rootfs_gb);
  const guestIp = ip.split("/")[0];

  const secrets = await resolveArmSecrets(vault, deployment.arm, (line) =>
    errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  );

  if (deployment.mode === "configure-only" || flagGet(flags, "skip-provision") !== undefined) {
    const sshCfg = isObject(deployment.configure) && isObject(deployment.configure.ssh) ? deployment.configure.ssh : {};
    const user = resolveGuestSshUser(sshCfg.user);
    const host = typeof sshCfg.host === "string" ? sshCfg.host.trim() : guestIp;
    const exec = createConfigureExec("ssh", { user, host });
    return installArmOnHost(exec, { user, host }, deployment.arm, deployment.install, deployment.nfsMounts, secrets, host);
  }

  const optical = discoverOpticalOnHost(hostId, deployment.optical);
  installUdevRule(optical.ssh, optical.device);

  const auth = await authorizeProxmoxForHost({ clumpRoot: proxmoxRoot, hostId });
  const located = await locateGuest(auth.host.apiBase, auth.authorization, auth.rejectUnauthorized, vmid);
  const policy = existingGuestPolicy(flags);
  if (located) {
    let action = policy;
    if (policy === "prompt") action = await promptExistingGuestAction(deployment.systemId, vmid, located.node, located.name);
    if (action === "skip") return { ok: true, system_id: deployment.systemId, skipped_provision: true };
    if (action === "destroy" || policy === "destroy") {
      await stopAndDestroyQemu({
        apiBase: auth.host.apiBase,
        authorization: auth.authorization,
        rejectUnauthorized: auth.rejectUnauthorized,
        node: located.node,
        vmid,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
      });
    } else {
      applyOpticalArgs(optical.ssh, vmid, optical.device.serial);
      const sshCfg = isObject(deployment.configure) && isObject(deployment.configure.ssh) ? deployment.configure.ssh : {};
      const user = resolveGuestSshUser(sshCfg.user);
      const host = typeof sshCfg.host === "string" && sshCfg.host.trim() ? sshCfg.host.trim() : guestIp;
      const exec = createConfigureExec("ssh", { user, host });
      const configure = await installArmOnHost(
        exec,
        { user, host },
        deployment.arm,
        deployment.install,
        deployment.nfsMounts,
        secrets,
        host,
      );
      return { ok: configure.ok !== false, system_id: deployment.systemId, skipped_provision: true, configure };
    }
  }

  const prov = createProxmoxHostProvisioner({
    apiBase: auth.host.apiBase,
    pveNode: auth.host.pveNode,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    clumpId: target,
  });
  const log = provisionLogFromConsole(console);
  const provisionResult = await cloneQemuGuest({
    log,
    provisioner: prov,
    name: hostname,
    vmid,
    templateVmid,
    parameters: { ...q, vmid, template_vmid: templateVmid },
  });
  if (!provisionResult.ok) return { ok: false, system_id: deployment.systemId, provision: provisionResult };

  const { node: cloneNode, vmid: guestVmid } = await waitForCloneTaskAndEnableAgent(
    provisionResult,
    auth,
    vmid,
    (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    guestResourceOptsFromBlock(q, flags),
  );

  if (Number.isFinite(rootfsGb) && rootfsGb > 0) {
    const resizeBody = await pveJsonRequest(
      "PUT",
      auth.host.apiBase,
      `/nodes/${encodeURIComponent(cloneNode)}/qemu/${encodeURIComponent(String(guestVmid))}/resize`,
      auth.authorization,
      auth.rejectUnauthorized,
      pveFormBody({ disk: "scsi0", size: `${rootfsGb}G` }),
    );
    const resizeUpid = extractPveUpid(pveData(resizeBody));
    if (resizeUpid) {
      await waitForPveTask({
        apiBase: auth.host.apiBase,
        node: cloneNode,
        upid: resizeUpid,
        authorization: auth.authorization,
        rejectUnauthorized: auth.rejectUnauthorized,
        timeoutMs: 300_000,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
      });
    }
  }

  await applyQemuCloudInit({
    apiBase: auth.host.apiBase,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    node: cloneNode,
    vmid: guestVmid,
    hostname,
    ipCidr: ip,
    gateway,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });

  applyOpticalArgs(optical.ssh, guestVmid, optical.device.serial);

  await startQemuGuest({
    apiBase: auth.host.apiBase,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    node: cloneNode,
    vmid: guestVmid,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });

  const sshCfg = isObject(deployment.configure) && isObject(deployment.configure.ssh) ? deployment.configure.ssh : {};
  let sshUser = resolveGuestSshUser(sshCfg.user);
  const sshHost = typeof sshCfg.host === "string" && sshCfg.host.trim() ? sshCfg.host.trim() : guestIp;
  const sshWait = await waitForQemuGuestSshAfterBoot({
    user: sshUser,
    host: sshHost,
    apiBase: auth.host.apiBase,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    node: cloneNode,
    vmid: guestVmid,
    freshClone: true,
    proxmoxPackageRoot: proxmoxRoot,
    flags,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });
  sshUser = sshWait.user;
  await ensureQemuGuestAgentOnDeploy({
    apiBase: auth.host.apiBase,
    node: cloneNode,
    vmid: guestVmid,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    sshUser,
    sshHost,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });

  const exec = createConfigureExec("ssh", { user: sshUser, host: sshHost });
  const configure = await installArmOnHost(
    exec,
    { user: sshUser, host: sshHost },
    deployment.arm,
    deployment.install,
    deployment.nfsMounts,
    secrets,
    sshHost,
  );
  return {
    ok: configure.ok !== false,
    system_id: deployment.systemId,
    mode: "proxmox-qemu",
    ip: sshHost,
    configure,
  };
}

async function main() {
  errout.write(`[hdc] ${target} ${verb}: ARM QEMU deploy (stderr log; JSON on stdout).\n`);
  const flags = parseArgvFlags(process.argv.slice(2));
  const cfgPath = join(clumpRoot, "config.json");
  let cfg;
  try {
    cfg = loadClumpConfigFromClumpRoot(clumpRoot, { exampleRel: CLUMP_CONFIG_EXAMPLE }).data;
  } catch (e) {
    if (!existsSync(cfgPath)) {
      process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: "clump config missing" }, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }
    throw e;
  }
  const deployments = resolveArmDeployments(cfg, flags);
  const vault = dryRun(flags) ? null : createPackageVaultAccess();
  const results = [];
  for (const deployment of deployments) {
    const inv = deployTargetInventory(root, target, { systemIdOverride: deployment.systemId });
    logDeployInventoryStatus(target, verb, inv);
    try {
      results.push(await deployOne(deployment, flags, vault));
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} failed: ${msg}\n`);
      results.push({ ok: false, system_id: deployment.systemId, message: msg });
    }
  }
  const ok = results.every((r) => r.ok !== false);
  const payload = { ok, target, verb, count: results.length, results };
  if (!dryRun(flags)) {
    runOperationReportTail({
      clumpRoot,
      repoRoot: root,
      verb,
      argv: process.argv.slice(2),
      payload,
      ok,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  errout.write(`[hdc] ${target} ${verb}: fatal: ${/** @type {Error} */ (e).stack || e}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, target, verb, message: String(/** @type {Error} */ (e).message || e) }, null, 2)}\n`,
  );
  process.exitCode = 1;
});
