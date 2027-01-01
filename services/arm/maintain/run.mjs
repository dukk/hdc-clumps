#!/usr/bin/env node
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { resolveGuestSshUser } from "hdc/package/guest-ssh-resolve.mjs";
import { createConfigureExec } from "../../postfix-relay/lib/postfix-relay-configure.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { ensureGuestLinuxBaseline } from "hdc/package/guest-linux-baseline.mjs";
import { guestBaselineResultFields } from "hdc/package/guest-baseline-report.mjs";
import { provisionLogFromConsole } from "hdc/package/host-provisioner.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";

import { resolveArmDeployments } from "../lib/deployments.mjs";
import { helpRequested, printUsage, ARM_MAINTAIN_USAGE } from "../lib/arm-cli.mjs";
import { renderFstabLine } from "../lib/nfs-client-mount.mjs";
import { composeDir } from "../lib/arm-render.mjs";
import { installArmOnHost } from "../lib/arm-install.mjs";
import { resolveArmSecrets } from "../lib/arm-secrets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");
const root = repoRoot();
const proxmoxRoot = join(root, "clumps", "infrastructure", "proxmox");

if (helpRequested(process.argv.slice(2))) {
  printUsage(ARM_MAINTAIN_USAGE);
  process.exit(0);
}

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function main() {
  errout.write(`[hdc] ${target} ${verb}: refresh ARM stack (stderr log; JSON on stdout).\n`);
  const flags = parseArgvFlags(process.argv.slice(2));
  const dry = flagGet(flags, "dry-run", "dry_run") !== undefined;
  const cfg = loadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/arm/config.example.json",
  }).data;
  const deployments = resolveArmDeployments(cfg, flags);
  const results = [];
  for (const deployment of deployments) {
    if (dry) {
      errout.write(`[hdc] ${target} ${verb}: [dry-run] would refresh ${deployment.systemId} in ${composeDir(deployment.install)}\n`);
      for (const mount of deployment.nfsMounts) {
        errout.write(`[hdc] ${target} ${verb}: [dry-run] fstab ${renderFstabLine(mount)}\n`);
      }
      results.push({ ok: true, system_id: deployment.systemId, dry_run: true });
      continue;
    }
    const ssh = isObject(deployment.configure) && isObject(deployment.configure.ssh) ? deployment.configure.ssh : {};
    const user = resolveGuestSshUser(ssh.user);
    const host = typeof ssh.host === "string" ? ssh.host.trim() : "";
    if (!host) {
      results.push({ ok: false, system_id: deployment.systemId, message: "configure.ssh.host required" });
      continue;
    }
    const vault = createPackageVaultAccess();
    const secrets = await resolveArmSecrets(vault, deployment.arm, (line) =>
      errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    );
    const exec = createConfigureExec("ssh", { user, host });
    const install = await installArmOnHost(
      exec,
      { user, host },
      deployment.arm,
      deployment.install,
      deployment.nfsMounts,
      secrets,
      host,
    );
    const baseline = await ensureGuestLinuxBaseline({
      exec,
      log: provisionLogFromConsole(console),
      flags,
      vaultAccess: vault,
      deployment,
      proxmoxPackageRoot: proxmoxRoot,
    });
    results.push({
      ok: install.ok && baseline.ok,
      system_id: deployment.systemId,
      web_url: install.web_url ?? null,
      ...guestBaselineResultFields(baseline),
    });
  }
  const ok = results.every((r) => r.ok !== false);
  const payload = { ok, target, verb, count: results.length, results };
  if (!dry) {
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
