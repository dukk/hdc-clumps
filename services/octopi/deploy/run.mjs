#!/usr/bin/env node
/**
 * Finish OctoPrint first-run setup over the LAN after the Pi has booted.
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";

import { helpRequested, printUsage, OCTOPI_DEPLOY_USAGE } from "../lib/octopi-cli.mjs";
import { selectDeployment } from "../lib/octopi-config.mjs";
import { deployOctopi } from "../lib/octopi-deploy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");

if (helpRequested(process.argv.slice(2))) {
  printUsage(OCTOPI_DEPLOY_USAGE);
  process.exit(0);
}

const log = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);

log("finish OctoPrint first-run setup");

async function main() {
  const flags = parseArgvFlags(process.argv.slice(2));
  const dryRun = flagGet(flags, "dry-run", "dry_run") !== undefined;
  const loaded = tryLoadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/octopi/config.example.json",
  });
  if (!loaded.ok || !loaded.data) throw new Error("octopi config.json is missing");
  log("config loaded");
  const deployment = selectDeployment(loaded.data, flagGet(flags, "system-id", "system_id"));
  const vault = createPackageVaultAccess();
  const result = await deployOctopi({ deployment, vault, log, dryRun });
  if (!dryRun) {
    runOperationReportTail({
      clumpRoot,
      repoRoot: repoRoot(),
      verb,
      argv: process.argv.slice(2),
      payload: result,
      ok: result.ok,
      log,
    });
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  errout.write(`[hdc] ${target} ${verb}: ${message}\n`);
  process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message }, null, 2)}\n`);
  process.exitCode = 1;
});
