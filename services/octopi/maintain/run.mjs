#!/usr/bin/env node
/**
 * Maintain OctoPi. --update refreshes OctoPrint only. --os-upgrade also runs apt.
 */
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";

import { helpRequested, printUsage, OCTOPI_MAINTAIN_USAGE } from "../lib/octopi-cli.mjs";
import { selectDeployment } from "../lib/octopi-config.mjs";
import { octoprintCli, resolveKeyPaths, sshArgv } from "../lib/octopi-ssh.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");

if (helpRequested(process.argv.slice(2))) {
  printUsage(OCTOPI_MAINTAIN_USAGE);
  process.exit(0);
}

const log = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);

function remotePlan(deployment, update, osUpgrade) {
  const steps = [];
  if (update) {
    const cli = octoprintCli(deployment.ssh.user);
    steps.push(`${cli} plugins softwareupdate:check octoprint`);
    steps.push(`${cli} plugins softwareupdate:update octoprint`);
  }
  if (osUpgrade) {
    steps.push("sudo -n apt-get update && sudo -n apt-get -y upgrade");
  }
  if (steps.length === 0) steps.push("true");
  return steps;
}

async function main() {
  const flags = parseArgvFlags(process.argv.slice(2));
  const dryRun = flagGet(flags, "dry-run", "dry_run") !== undefined;
  const update = flagGet(flags, "update") !== undefined;
  const osUpgrade = flagGet(flags, "os-upgrade", "os_upgrade") !== undefined;
  const loaded = tryLoadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/octopi/config.example.json",
  });
  if (!loaded.ok || !loaded.data) throw new Error("octopi config.json is missing");
  log("config loaded");
  const deployment = selectDeployment(loaded.data, flagGet(flags, "system-id", "system_id"));
  const steps = remotePlan(deployment, update, osUpgrade);
  const { privateKey } = resolveKeyPaths(deployment.ssh.keyPath);
  const commands = steps.map((remote) =>
    sshArgv({ user: deployment.ssh.user, host: deployment.host, privateKey, remote }),
  );

  if (dryRun) {
    log("dry-run: no SSH commands ran");
    process.stdout.write(`${JSON.stringify({ ok: true, dryRun: true, system_id: deployment.systemId, commands }, null, 2)}\n`);
    return;
  }

  for (const argv of commands) {
    log(`ssh ${deployment.ssh.user}@${deployment.host}`);
    const result = spawnSync("ssh", argv, { encoding: "utf8", timeout: 15 * 60 * 1000 });
    if (result.status !== 0) {
      throw new Error(`remote maintain failed: ${String(result.stderr || result.stdout || "").trim()}`);
    }
  }
  const payload = { ok: true, system_id: deployment.systemId, update, os_upgrade: osUpgrade };
  runOperationReportTail({
    clumpRoot,
    repoRoot: repoRoot(),
    verb,
    argv: process.argv.slice(2),
    payload,
    ok: true,
    log,
  });
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  errout.write(`[hdc] ${target} ${verb}: ${message}\n`);
  process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message }, null, 2)}\n`);
  process.exitCode = 1;
});
