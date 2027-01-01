#!/usr/bin/env node
/**
 * Teardown ARM. NFS media is never deleted. The VM is removed only with --yes or a prompt.
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { resolveGuestSshUser } from "hdc/package/guest-ssh-resolve.mjs";
import { createConfigureExec } from "../../postfix-relay/lib/postfix-relay-configure.mjs";
import { authorizeProxmoxForHost } from "../../../infrastructure/proxmox/lib/proxmox-deploy-auth.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";

import { resolveArmDeployments } from "../lib/deployments.mjs";
import { helpRequested, printUsage, ARM_TEARDOWN_USAGE } from "../lib/arm-cli.mjs";
import { composeDir } from "../lib/arm-render.mjs";
import { buildComposeDownScript } from "../lib/arm-install.mjs";
import { findClusterGuest } from "../../audiobookshelf/lib/guest-exists.mjs";
import { stopAndDestroyQemu } from "../../audiobookshelf/lib/proxmox-qemu-redeploy.mjs";
import { confirmTeardown, teardownDryRun } from "../../ollama/lib/teardown-confirm.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");
const root = repoRoot();
const proxmoxRoot = join(root, "clumps", "infrastructure", "proxmox");

if (helpRequested(process.argv.slice(2))) {
  printUsage(ARM_TEARDOWN_USAGE);
  process.exit(0);
}

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function teardownOne(deployment, flags) {
  const px = isObject(deployment.proxmox) ? deployment.proxmox : {};
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const q = isObject(px.qemu) ? px.qemu : {};
  const vmid = Number(q.vmid);
  errout.write(`[hdc] ${target} ${verb}: NFS data is kept. Teardown removes the VM only.\n`);
  if (teardownDryRun(flags)) {
    errout.write(
      `[hdc] ${target} ${verb}: [dry-run] would destroy ${deployment.systemId} vmid ${vmid}; NFS exports stay\n`,
    );
    return { ok: true, system_id: deployment.systemId, dry_run: true, nfs_deleted: false, vmid };
  }
  const auth = await authorizeProxmoxForHost({ clumpRoot: proxmoxRoot, hostId });
  const located = await findClusterGuest(auth.host.apiBase, auth.authorization, auth.rejectUnauthorized, vmid);
  if (!located) {
    return { ok: true, system_id: deployment.systemId, skipped: true, message: "guest not found", nfs_deleted: false };
  }
  const detail = `vmid ${vmid} on ${located.node}`;
  const proceed = await confirmTeardown(deployment.systemId, detail, flags);
  if (!proceed) {
    return { ok: true, system_id: deployment.systemId, skipped: true, message: "cancelled", nfs_deleted: false };
  }
  if (flagGet(flags, "skip-compose-down") === undefined) {
    const ssh = isObject(deployment.configure) && isObject(deployment.configure.ssh) ? deployment.configure.ssh : {};
    const host = typeof ssh.host === "string" ? ssh.host.trim() : "";
    if (host) {
      const exec = createConfigureExec("ssh", { user: resolveGuestSshUser(ssh.user), host });
      exec.run(buildComposeDownScript(composeDir(deployment.install)));
    }
  }
  await stopAndDestroyQemu({
    apiBase: auth.host.apiBase,
    authorization: auth.authorization,
    rejectUnauthorized: auth.rejectUnauthorized,
    node: located.node,
    vmid,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });
  return { ok: true, system_id: deployment.systemId, destroyed: true, nfs_deleted: false, vmid };
}

async function main() {
  errout.write(`[hdc] ${target} ${verb}: tear down ARM VM; NFS data is never deleted.\n`);
  const flags = parseArgvFlags(process.argv.slice(2));
  const cfg = loadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/arm/config.example.json",
  }).data;
  const deployments = resolveArmDeployments(cfg, flags);
  const results = [];
  for (const deployment of deployments) {
    try {
      results.push(await teardownOne(deployment, flags));
    } catch (e) {
      const msg = String(/** @type {Error} */ (e).message || e);
      errout.write(`[hdc] ${target} ${verb}: ${deployment.systemId} failed: ${msg}\n`);
      results.push({ ok: false, system_id: deployment.systemId, message: msg });
    }
  }
  const ok = results.every((r) => r.ok);
  const payload = { ok, target, verb, count: results.length, results };
  if (!teardownDryRun(flags)) {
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
