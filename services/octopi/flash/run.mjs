#!/usr/bin/env node
/**
 * Flash the pinned OctoPi image to a Windows removable disk and write first-boot files.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";

import { helpRequested, printUsage, OCTOPI_FLASH_USAGE } from "../lib/octopi-cli.mjs";
import { applyFlashOverrides, selectDeployment } from "../lib/octopi-config.mjs";
import { planOrFlash, readPublicKey, windowsIsAdmin } from "../lib/octopi-flash.mjs";
import { resolveWifiSecrets } from "../lib/octopi-vault.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");

if (helpRequested(process.argv.slice(2))) {
  printUsage(OCTOPI_FLASH_USAGE);
  process.exit(0);
}

const log = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);

log("flash the pinned OctoPi image and write first-boot files");

async function main() {
  const flags = parseArgvFlags(process.argv.slice(2));
  const dryRun = flagGet(flags, "dry-run", "dry_run") !== undefined;
  const firstbootOnly = flagGet(flags, "firstboot-only", "firstboot_only") !== undefined;
  const yes = flagGet(flags, "yes") !== undefined;
  const diskRaw = flagGet(flags, "disk");
  if (diskRaw === undefined) throw new Error("--disk <number> is required");
  const diskNumber = Number(diskRaw);
  if (!Number.isInteger(diskNumber) || diskNumber < 0) throw new Error("--disk must be a disk number");

  const loaded = tryLoadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/octopi/config.example.json",
  });
  if (!loaded.ok || !loaded.data) throw new Error("octopi config.json is missing");
  log(`config loaded`);
  let deployment = selectDeployment(loaded.data, flagGet(flags, "system-id", "system_id"));
  deployment = applyFlashOverrides(deployment, flags);

  const fixturePath = flagGet(flags, "disk-json");
  let diskFixture;
  if (fixturePath) {
    if (!dryRun) throw new Error("--disk-json is accepted only with --dry-run");
    diskFixture = JSON.parse(readFileSync(fixturePath, "utf8"));
  }

  if (!dryRun) {
    if (process.platform !== "win32") throw new Error("flash is Windows only");
    if (!windowsIsAdmin()) throw new Error("flash needs an elevated Administrator shell");
    log("elevated Administrator shell");
  } else if (process.platform === "win32") {
    log(windowsIsAdmin() ? "elevated Administrator shell" : "not an elevated Administrator shell");
  } else {
    log("elevation check skipped outside Windows");
  }

  const vault = createPackageVaultAccess();
  let wifi = { ssid: "", psk: "" };
  if (deployment.wifi) {
    log(`reading existing vault keys ${deployment.wifi.ssidVaultKey || "(literal ssid)"} and ${deployment.wifi.pskVaultKey}`);
    wifi = await resolveWifiSecrets(deployment, vault);
  }

  let sshPublicKey;
  try {
    sshPublicKey = readPublicKey(deployment.ssh.keyPath);
  } catch (error) {
    if (!dryRun) throw error;
    log(`SSH public key not readable for dry-run preview: ${error instanceof Error ? error.message : error}`);
    sshPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDryRunKeyMaterialForPreviewOnly hdc-octopi";
  }

  const result = await planOrFlash({
    deployment,
    diskNumber,
    dryRun,
    yes,
    log,
    wifi,
    sshPublicKey,
    diskFixture,
    vault,
    firstbootOnly,
  });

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
