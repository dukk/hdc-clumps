#!/usr/bin/env node
/**
 * Health: GET /api/version and /api/connection with X-Api-Key.
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";

import { helpRequested, printUsage, OCTOPI_HEALTH_USAGE } from "../lib/octopi-cli.mjs";
import { selectDeployment } from "../lib/octopi-config.mjs";
import { apiUrl, octoRequest } from "../lib/octopi-api.mjs";
import { readExistingSecret } from "../lib/octopi-vault.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");

if (helpRequested(process.argv.slice(2))) {
  printUsage(OCTOPI_HEALTH_USAGE);
  process.exit(0);
}

const log = (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`);

async function main() {
  const flags = parseArgvFlags(process.argv.slice(2));
  const loaded = tryLoadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/octopi/config.example.json",
  });
  if (!loaded.ok || !loaded.data) throw new Error("octopi config.json is missing");
  log("config loaded");
  const deployment = selectDeployment(loaded.data, flagGet(flags, "system-id", "system_id"));
  const vault = createPackageVaultAccess();
  const apiKey = await readExistingSecret(vault, deployment.octoprint.apiKeyEnv, "OctoPrint application key");
  const base = `http://${deployment.host}`;
  const headers = { "X-Api-Key": apiKey };
  const version = await octoRequest({ url: apiUrl(base, "/api/version"), headers });
  const connection = await octoRequest({ url: apiUrl(base, "/api/connection"), headers });
  const ok = version.ok && connection.ok;
  log(ok ? "health ok" : `health failed: version HTTP ${version.status}, connection HTTP ${connection.status}`);
  process.stdout.write(
    `${JSON.stringify({
      ok,
      system_id: deployment.systemId,
      version_status: version.status,
      connection_status: connection.status,
      server: version.json && typeof version.json === "object" ? version.json.server ?? null : null,
    }, null, 2)}\n`,
  );
  process.exitCode = ok ? 0 : 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  errout.write(`[hdc] ${target} ${verb}: ${message}\n`);
  process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message }, null, 2)}\n`);
  process.exitCode = 1;
});
