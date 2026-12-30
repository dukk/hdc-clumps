#!/usr/bin/env node
import { resolveGuestSshUser } from "hdc/package/guest-ssh-resolve.mjs";
/**
 * Deploy BIND primary/secondary on Proxmox QEMU (rebuild) or configure-only on SSH hosts.
 *
 * Usage: hdc run service bind deploy -- [--instance a|b] [--destroy-existing] [--allow-unreachable-destroy] [--skip-provision] [--reboot]
 *   [--regenerate-tsig]  Refused. Rotate with maintain --only tsig.
 *   [--skip-acme-host <system-id>]  Skip one ACME host that is switched off. Repeatable.
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { deployTargetInventory, logDeployInventoryStatus } from "hdc/package/deploy-inventory.mjs";
import { provisionLogFromConsole } from "hdc/package/host-provisioner.mjs";
import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { authorizeProxmoxForHost } from "../../../infrastructure/proxmox/lib/proxmox-deploy-auth.mjs";
import { fetchClusterVmResources } from "../../../infrastructure/proxmox/lib/proxmox-host-provisioner.mjs";
import { createProxmoxHostProvisioner } from "../../../infrastructure/proxmox/lib/proxmox-host-provisioner.mjs";
import { createBindVaultAccess } from "hdc/package/vault-deps.mjs";
import { resolveBindTsigSecret } from "hdc/package/bind-tsig.mjs";
import {
  assertDeploySafeForLiveKeys,
  classifyDeployKeyProbe,
  deployUnreachableAction,
  resolveBindSshUser,
} from "hdc/package/bind-tsig-rotate.mjs";
import { checkAcmeCredentialFiles, evaluateAcmePackageLoads } from "hdc/package/bind-tsig-acme.mjs";
import {
  SKIPPED_ACME_HOST_WARNING,
  assertSkippedAcmeHostsAreOff,
  matchSkipAcmeHosts,
  parseSkipAcmeHostArgv,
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
import {
  bindGlobalSettings,
  normalizeBindConfig,
  resolveBindDeployments,
} from "hdc/package/deployments.mjs";
import { configureBind, createConfigureExec } from "hdc/package/bind-configure.mjs";
import { soaSerialFromTimestamp } from "hdc/package/bind-zones.mjs";
import {
  allocateNextVmid,
  applyQemuCloudInit,
  cloneQemuGuest,
  locateGuestByName,
  startQemuGuest,
  stopAndDestroyQemu,
  waitForQemuGuestSshAfterBoot,
} from "hdc/package/proxmox-qemu-redeploy.mjs";
import { promptExistingGuestAction } from "hdc/package/prompt-existing.mjs";
import { ensureQemuGuestAgentForDeployment } from "../../../infrastructure/proxmox/lib/proxmox-qemu-guest-agent-for-deployment.mjs";
import { guestResourceOptsFromBlock } from "../../../infrastructure/proxmox/lib/proxmox-guest-resources.mjs";
import { waitForCloneTaskAndEnableAgent } from "../../../infrastructure/proxmox/lib/proxmox-qemu-post-clone.mjs";
import { bindReportExtraSections } from "hdc/package/bind-report.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import {
  growRootFilesystemInGuest,
  resizeQemuScsi0OnHypervisor,
  resolveRootfsGbFromDeployment,
  syncQemuRootfsOnMaintain,
} from "hdc/package/qemu-rootfs-resize.mjs";
import { resolvePveSshForHost } from "../../ollama/lib/ollama-install.mjs";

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
/** Set once by the deploy preflight, before any VM is changed or destroyed. */
let deployAcmeCanonical = false;
/** System ids skipped because the deploy preflight found them switched off. */
/** @type {string[]} */
let deploySkippedAcmeHosts = [];

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {Record<string, string>} flags
 */
function destroyPolicy(flags) {
  return flagGet(flags, "destroy-existing") !== undefined;
}

/**
 * @param {Record<string, string>} flags
 */
function skipProvision(flags) {
  return flagGet(flags, "skip-provision") !== undefined;
}

/**
 * @param {Record<string, string>} flags
 */
function existingGuestPolicy(flags) {
  if (flagGet(flags, "skip-existing") !== undefined) return "skip";
  if (flagGet(flags, "redeploy-existing") !== undefined) return "redeploy";
  if (destroyPolicy(flags)) return "destroy";
  return "prompt";
}

/**
 * @param {ReturnType<typeof bindGlobalSettings>} global
 * @param {ReturnType<typeof resolveBindDeployments>[number]} deployment
 * @param {string} tsigSecret
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} log
 */
function runConfigure(deployment, global, tsigSecret, log, bindBlock, flags) {
  const cfg = deployment.configure;
  const ssh = isObject(cfg) && isObject(cfg.ssh) ? cfg.ssh : {};
  const user = resolveGuestSshUser(ssh.user);
  const host = typeof ssh.host === "string" && ssh.host.trim() ? ssh.host.trim() : "";
  if (!host) {
    throw new Error(`${deployment.systemId}: configure.ssh.host required`);
  }
  const effective = resolveBindSshUser(user, host);
  const exec = createConfigureExec("ssh", { user: effective, host, useGuestSshFallback: false });
  const keyPresent = exec.run("test -f /etc/bind/hdc/tsig.key", { capture: true });
  const probe = classifyDeployKeyProbe(keyPresent.status);
  if (probe === "present") {
    assertDeploySafeForLiveKeys({
      servers: [{ label: deployment.systemId, exec }],
      acmeCanonical: deployAcmeCanonical,
    });
  } else if (probe === "unreachable") {
    throw new Error(
      `${deployment.systemId}: cannot read /etc/bind/hdc/tsig.key (ssh exit ${keyPresent.status ?? 1})`,
    );
  }
  return configureBind({
    exec,
    log,
    role: deployment.role,
    zoneIds: global.zoneIds,
    zoneDefinitions: global.zoneDefinitions,
    primaryIp: global.primaryIp,
    secondaryIp: global.secondaryIp,
    hostmaster: global.hostmaster,
    tsigSecret,
    allowQueryCidrs: global.allowQueryCidrs,
    recursion: global.recursion,
    dnssecValidation: global.dnssecValidation,
    forwarders: global.forwarders,
    forwardUpstream: global.forwardUpstream,
    serial: deployment.role === "primary" ? soaSerialFromTimestamp() : undefined,
    repoRoot: root,
    systemId: deployment.systemId,
    bindBlock,
    flags,
  });
}

/**
 * @typedef {ReturnType<typeof resolveBindDeployments>[number]} BindDeployment
 */

/**
 * @param {BindDeployment} deployment
 * @param {ReturnType<typeof bindGlobalSettings>} global
 */
function defaultSshHostForBind(deployment, global) {
  return deployment.role === "primary" ? global.primaryIp : global.secondaryIp;
}

/**
 * @param {BindDeployment} deployment
 * @param {ReturnType<typeof bindGlobalSettings>} global
 * @param {(line: string) => void} logLine
 */
async function ensureBindGuestAgent(deployment, global, logLine) {
  return ensureQemuGuestAgentForDeployment({
    proxmoxPackageRoot: proxmoxRoot,
    deployment,
    defaultSshHost: defaultSshHostForBind(deployment, global),
    log: logLine,
  });
}

/**
 * @param {BindDeployment} deployment
 * @param {Record<string, string>} flags
 * @param {ReturnType<typeof bindGlobalSettings>} global
 * @param {string} tsigSecret
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} log
 */
async function deployOne(deployment, flags, global, tsigSecret, log, bindBlock) {
  const inv = deployTargetInventory(root, target, { systemIdOverride: deployment.systemId });
  logDeployInventoryStatus(target, verb, inv);

  if (skipProvision(flags) || deployment.mode === "configure-only") {
    errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} configure-only …\n`);
    const logLine = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);
    const guestAgent = await ensureBindGuestAgent(deployment, global, logLine);
    const configure = runConfigure(deployment, global, tsigSecret, log, bindBlock, flags);
    return {
      ok: true,
      system_id: deployment.systemId,
      mode: "configure-only",
      guest_agent: guestAgent,
      configure,
    };
  }

  const px = deployment.proxmox;
  if (!isObject(px)) {
    return { ok: false, system_id: deployment.systemId, message: "missing proxmox config" };
  }
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  if (!hostId) {
    return { ok: false, system_id: deployment.systemId, message: "missing host_id" };
  }
  const q = isObject(px.qemu) ? px.qemu : {};
  const net = isObject(px.network) ? px.network : {};
  const templateVmid = typeof q.template_vmid === "number" ? q.template_vmid : Number(q.template_vmid);
  const ip = typeof q.ip === "string" ? q.ip.trim() : "";
  const vmidStartRaw = typeof q.vmid_start === "number" ? q.vmid_start : Number(q.vmid_start);
  const vmidStart = Number.isFinite(vmidStartRaw) && vmidStartRaw > 0 ? vmidStartRaw : 100;
  const gateway =
    typeof net.gateway === "string" && net.gateway.trim()
      ? net.gateway.trim()
      : typeof q.gateway === "string"
        ? q.gateway.trim()
        : "192.0.2.1";
  const hostname =
    deployment.hostname ||
    (typeof q.name === "string" && q.name.trim() ? q.name.trim() : deployment.systemId.replace(/^vm-/, ""));

  if (!Number.isFinite(templateVmid) || templateVmid <= 0 || !ip) {
    return { ok: false, system_id: deployment.systemId, message: "invalid qemu template_vmid or ip" };
  }

  const auth = await authorizeProxmoxForHost({ clumpRoot: proxmoxRoot, hostId });
  let resources = await fetchClusterVmResources(
    auth.host.apiBase,
    auth.authorization,
    auth.rejectUnauthorized,
  );
  const locatedByName = locateGuestByName(resources, hostname);
  const policy = existingGuestPolicy(flags);

  if (locatedByName) {
    const { vmid: existingVmid, node, name } = locatedByName;
    errout.write(
      `[hdc] ${target} ${verb}: found existing guest ${name} (vmid ${existingVmid}) on ${node} …\n`,
    );
    let action = policy;
    if (policy === "prompt") {
      action = await promptExistingGuestAction(deployment.systemId, existingVmid, node, name);
    }
    if (action === "skip") {
      errout.write(`[hdc] ${target} ${verb}: skipping provision for ${deployment.systemId}.\n`);
      return { ok: true, system_id: deployment.systemId, skipped_provision: true, vmid: existingVmid };
    }
    if (action === "destroy" || policy === "destroy") {
      await stopAndDestroyQemu({
        apiBase: auth.host.apiBase,
        authorization: auth.authorization,
        rejectUnauthorized: auth.rejectUnauthorized,
        node,
        vmid: existingVmid,
        log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
      });
      resources = await fetchClusterVmResources(
        auth.host.apiBase,
        auth.authorization,
        auth.rejectUnauthorized,
      );
    } else {
      errout.write(
        `[hdc] ${target} ${verb}: guest exists — configure only (use --destroy-existing to rebuild).\n`,
      );
      const logLine = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);
      const diskResize = await syncQemuRootfsOnMaintain({
        proxmoxPackageRoot: proxmoxRoot,
        deployment,
        flags,
        log: logLine,
      });
      const guestAgent = await ensureBindGuestAgent(deployment, global, logLine);
      const configure = runConfigure(deployment, global, tsigSecret, log, bindBlock, flags);
      return {
        ok: true,
        system_id: deployment.systemId,
        role: deployment.role,
        skipped_provision: true,
        vmid: existingVmid,
        disk_resize: diskResize,
        guest_agent: guestAgent,
        configure,
      };
    }
  }

  const vmid = allocateNextVmid(resources, vmidStart);
  errout.write(
    `[hdc] ${target} ${verb}: ${deployment.systemId} (${deployment.role}) on ${hostId} — allocated vmid ${vmid}, static IP ${ip} …\n`,
  );

  const prov = createProxmoxHostProvisioner({
    apiBase: auth.host.apiBase,
    pveNode: auth.host.pveNode,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    clumpId: target,
  });

  const provisionResult = await cloneQemuGuest({
    log,
    provisioner: prov,
    name: hostname,
    vmid,
    templateVmid,
    parameters: { ...q, vmid, template_vmid: templateVmid },
  });

  if (!provisionResult.ok) {
    return {
      ok: false,
      system_id: deployment.systemId,
      role: deployment.role,
      provision: provisionResult,
    };
  }

  const { node: cloneNode, vmid: guestVmid } = await waitForCloneTaskAndEnableAgent(
    provisionResult,
    auth,
    vmid,
    (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    guestResourceOptsFromBlock(q, flags),
  );

  const rootfsGb = resolveRootfsGbFromDeployment(deployment);
  if (rootfsGb) {
    const pveSsh = resolvePveSshForHost(proxmoxRoot, hostId);
    resizeQemuScsi0OnHypervisor({
      sshUser: pveSsh.user,
      sshHost: pveSsh.host,
      vmid: guestVmid,
      rootfsGb,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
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

  await startQemuGuest({
    apiBase: auth.host.apiBase,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    node: cloneNode,
    vmid: guestVmid,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });

  const sshCfg = isObject(deployment.configure) && isObject(deployment.configure.ssh)
    ? deployment.configure.ssh
    : {};
  let sshUser = resolveGuestSshUser(sshCfg.user);
  const sshHost = typeof sshCfg.host === "string" && sshCfg.host.trim() ? sshCfg.host.trim() : ip.split("/")[0];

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

  const logLine = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);
  if (rootfsGb) {
    const exec = createConfigureExec("ssh", { user: sshUser, host: sshHost });
    growRootFilesystemInGuest({ exec, log });
  }

  const guestAgent = await ensureBindGuestAgent(
    {
      ...deployment,
      configure: { ssh: { user: sshUser, host: sshHost } },
    },
    global,
    logLine,
  );

  const configure = runConfigure(
    {
      ...deployment,
      configure: { ssh: { user: sshUser, host: sshHost } },
    },
    global,
    tsigSecret,
    log,
    bindBlock,
    flags,
  );

  return {
    ok: true,
    system_id: deployment.systemId,
    role: deployment.role,
    vmid: guestVmid,
    ip,
    provision: provisionResult,
    guest_agent: guestAgent,
    configure,
  };
}

/**
 * @param {ReturnType<typeof resolveBindDeployments>[number]} deployment
 * @param {ReturnType<typeof bindGlobalSettings>} global
 */
async function guestExistsForDeploy(deployment, global) {
  if (deployment.mode === "configure-only") return true;
  const px = deployment.proxmox;
  if (!isObject(px)) return true;
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const q = isObject(px.qemu) ? px.qemu : {};
  if (!hostId) return true;
  const hostname =
    deployment.hostname ||
    (typeof q.name === "string" && q.name.trim() ? q.name.trim() : deployment.systemId.replace(/^vm-/, ""));
  const auth = await authorizeProxmoxForHost({ clumpRoot: proxmoxRoot, hostId });
  const resources = await fetchClusterVmResources(
    auth.host.apiBase,
    auth.authorization,
    auth.rejectUnauthorized,
  );
  return Boolean(locateGuestByName(resources, hostname));
}

/**
 * Load ACME hosts for the deploy guard. A package that cannot be loaded fails the check.
 */
function deploySkipAcmePackages() {
  /** @type {string[]} */
  const skipped = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a !== "--skip-acme-package" && a !== "--skip_acme_package") continue;
    const value = String(argv[i + 1] ?? "").trim();
    if (value !== "nginx" && value !== "nginx-waf") {
      throw new Error("--skip-acme-package must be nginx or nginx-waf");
    }
    if (!skipped.includes(value)) skipped.push(value);
    i += 1;
  }
  return skipped;
}

function listDeclaredDeployAcmeHosts(skipPackages) {
  /** @type {{ systemId: string, packageId: string, user: string, host: string }[]} */
  const hosts = [];
  const packages = [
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
  for (const pkg of packages) {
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
  return hosts;
}

function loadDeployAcmeHosts(skipHosts = []) {
  const skipPackages = deploySkipAcmePackages();
  /** @type {{ label: string, exec: { run: Function } }[]} */
  const hosts = [];
  const packages = [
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
  /** @type {{ id: string, loaded: boolean, hostCount: number }[]} */
  const rows = [];
  for (const pkg of packages) {
    if (skipPackages.includes(pkg.id)) {
      rows.push({ id: pkg.id, loaded: false, hostCount: 0 });
      errout.write(`[hdc] ${target} ${verb}: skipped ACME package ${pkg.id}\n`);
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
      const effective = resolveBindSshUser(configured.user, configured.host);
      hosts.push({
        label: `${pkg.id}:${deployment.systemId}`,
        exec: createConfigureExec("ssh", {
          user: effective,
          host: configured.host,
          useGuestSshFallback: false,
        }),
      });
    }
  }
  return { ...evaluateAcmePackageLoads(rows, skipPackages), hosts };
}

/**
 * Refuse deploy before vault writes, configure, or VM destroy.
 * @param {ReturnType<typeof resolveBindDeployments>} deployments
 * @param {ReturnType<typeof bindGlobalSettings>} global
 * @param {Record<string, string>} flags
 */
async function assertDeploySafeBeforeChanges(deployments, global, flags) {
  const destroyExisting = flagGet(flags, "destroy-existing") !== undefined;
  const allowUnreachableDestroy = flagGet(flags, "allow-unreachable-destroy") !== undefined;
  const skipProvision = flagGet(flags, "skip-provision") !== undefined;
  const skipHostArgv = parseSkipAcmeHostArgv(process.argv.slice(2));
  if (skipHostArgv.errors.length) throw new Error(skipHostArgv.errors.join("; "));
  deploySkippedAcmeHosts = [];
  if (skipHostArgv.ids.length) {
    const declared = listDeclaredDeployAcmeHosts(deploySkipAcmePackages());
    const matched = matchSkipAcmeHosts(skipHostArgv.ids, declared);
    if (!matched.ok) throw new Error(matched.errors.join("; "));
    assertSkippedAcmeHostsAreOff(matched.matched);
    deploySkippedAcmeHosts = matched.matched.map((host) => host.systemId);
    errout.write(`[hdc] ${target} ${verb}: skipped ACME host ${deploySkippedAcmeHosts.join(", ")}\n`);
    errout.write(`[hdc] ${target} ${verb}: ${SKIPPED_ACME_HOST_WARNING}\n`);
  }
  /** @type {{ label: string, exec: { run: Function } }[]} */
  const live = [];
  for (const deployment of deployments) {
    const ssh = isObject(deployment.configure) && isObject(deployment.configure.ssh) ? deployment.configure.ssh : {};
    const host = typeof ssh.host === "string" ? ssh.host.trim() : "";
    if (!host) continue;
    const user = resolveGuestSshUser(ssh.user);
    const effective = resolveBindSshUser(user, host);
    const exec = createConfigureExec("ssh", { user: effective, host, useGuestSshFallback: false });
    const present = exec.run("test -f /etc/bind/hdc/tsig.key", { capture: true });
    const probe = classifyDeployKeyProbe(present.status);
    if (probe === "present") {
      live.push({ label: deployment.systemId, exec });
      continue;
    }
    if (probe === "absent") continue;
    const configureOnly = skipProvision || deployment.mode === "configure-only";
    const exists = configureOnly ? true : await guestExistsForDeploy(deployment, global);
    const action = deployUnreachableAction({
      firstCreate: !exists,
      destroyExisting,
      allowUnreachableDestroy,
    });
    if (action === "skip") {
      errout.write(
        `[hdc] ${target} ${verb}: ${deployment.systemId} is unreachable; continuing because ` +
          `${exists ? "--destroy-existing --allow-unreachable-destroy" : "the guest is not present yet"}\n`,
      );
      continue;
    }
    if (action === "need-flag") {
      throw new Error(
        `${deployment.systemId} is unreachable during --destroy-existing; pass --allow-unreachable-destroy to rebuild it without reading the live TSIG key`,
      );
    }
    throw new Error(
      `${deployment.systemId}: cannot read /etc/bind/hdc/tsig.key (ssh exit ${present.status ?? 1}); refusing deploy`,
    );
  }
  if (!live.length) {
    deployAcmeCanonical = false;
    return;
  }
  let sawNext = false;
  for (const server of live) {
    const text = server.exec.run("cat /etc/bind/hdc/tsig.key", { capture: true });
    if (!text || text.status !== 0) {
      throw new Error(`${server.label}: cannot read /etc/bind/hdc/tsig.key`);
    }
    if (String(text.stdout ?? "").includes("hdc-bind-xfer-next")) sawNext = true;
  }
  if (!sawNext) {
    assertDeploySafeForLiveKeys({ servers: live, acmeCanonical: true });
    deployAcmeCanonical = true;
    return;
  }
  const acme = loadDeployAcmeHosts(deploySkippedAcmeHosts);
  if (acme.problems.length || !acme.hosts.length) {
    const detail = acme.problems.length ? acme.problems.join("; ") : "no ACME hosts were found";
    throw new Error(`live hdc-bind-xfer-next is present and ACME files could not be checked: ${detail}`);
  }
  const canonical = checkAcmeCredentialFiles({ hosts: acme.hosts, expectName: "hdc-bind-xfer" });
  deployAcmeCanonical = canonical.ok;
  if (!canonical.ok) {
    throw new Error(
      `live hdc-bind-xfer-next is present and ACME files do not all use hdc-bind-xfer: ${canonical.problems.join("; ")}. ` +
        "bind deploy writes only hdc-bind-xfer. Move every ACME credential file back to dns_rfc2136_name hdc-bind-xfer with the current HDC_BIND_TSIG_KEY secret, then rerun deploy. " +
        "nginx maintain writes that file only when --renew-certs obtains a missing certificate. " +
        "nginx-waf maintain writes it when cert HA is enabled, or when it obtains or expands a certificate.",
    );
  }
  assertDeploySafeForLiveKeys({ servers: live, acmeCanonical: true });
}

async function main() {
  errout.write(`[hdc] ${target} ${verb}: BIND DNS primary/secondary (stderr log; JSON on stdout).\n`);

  let cfg;
  let cfgPath;
  try {
    const loaded = ensurePackageConfig();
    cfg = loaded.data;
    cfgPath = loaded.path;
  } catch (e) {
    const inv = deployTargetInventory(root, target);
    logDeployInventoryStatus(target, verb, inv);
    errout.write(`[hdc] ${target} ${verb}: ${/** @type {Error} */ (e).message}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, target, verb, message: "clump config missing — see stderr" }, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const flags = parseArgvFlags(process.argv.slice(2));
  let normalized;
  let deployments;
  try {
    normalized = normalizeBindConfig(cfg);
    deployments = resolveBindDeployments(cfg, flags);
  } catch (e) {
    const msg = String(/** @type {Error} */ (e).message || e);
    errout.write(`[hdc] ${target} ${verb}: ${msg}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: msg }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const global = bindGlobalSettings(normalized);
  try {
    errout.write(`[hdc] ${target} ${verb}: checking live TSIG keys before any change …\n`);
    await assertDeploySafeBeforeChanges(deployments, global, flags);
  } catch (e) {
    const msg = String(/** @type {Error} */ (e).message || e);
    errout.write(`[hdc] ${target} ${verb}: ${msg}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: msg }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  const vault = createBindVaultAccess();
  const regenerateTsig = flagGet(flags, "regenerate-tsig") !== undefined;
  errout.write(`[hdc] ${target} ${verb}: resolving TSIG secret (key ${global.tsigVaultKey}) …\n`);
  let tsigSecret;
  try {
    tsigSecret = await resolveBindTsigSecret({
      cfgPath,
      cfg,
      global,
      vault,
      regenerate: regenerateTsig,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
  } catch (e) {
    const msg = String(/** @type {Error} */ (e).message || e);
    errout.write(`[hdc] ${target} ${verb}: TSIG resolution failed: ${msg}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message: msg }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  if (deployments.length > 1) {
    errout.write(`[hdc] ${target} ${verb}: deploying ${deployments.length} instance(s) (primary first) …\n`);
  }

  const log = provisionLogFromConsole(console);
  /** @type {Record<string, unknown>[]} */
  const results = [];
  for (const deployment of deployments) {
    try {
      results.push(await deployOne(deployment, flags, global, tsigSecret, log, normalized.bind));
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} failed: ${msg}\n`);
      results.push({ ok: false, system_id: deployment.systemId, message: msg });
    }
  }

  const ok = results.every((r) => r.ok);
  const payload = { ok, target, verb, count: results.length, results, skipped_acme_hosts: deploySkippedAcmeHosts };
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

main().catch((e) => {
  errout.write(`[hdc] ${target} ${verb}: fatal: ${/** @type {Error} */ (e).stack || e}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, target, verb, message: String(/** @type {Error} */ (e).message || e) }, null, 2)}\n`,
  );
  process.exitCode = 1;
});

