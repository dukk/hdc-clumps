#!/usr/bin/env node
/**
 * Query OctoPrint version, printer profile, and connection state. No secrets.
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";

import { helpRequested, printUsage, OCTOPI_QUERY_USAGE } from "../lib/octopi-cli.mjs";
import { selectDeployment } from "../lib/octopi-config.mjs";
import { apiUrl, octoRequest } from "../lib/octopi-api.mjs";
import { readExistingSecret } from "../lib/octopi-vault.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");

if (helpRequested(process.argv.slice(2))) {
  printUsage(OCTOPI_QUERY_USAGE);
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
  const profiles = await octoRequest({ url: apiUrl(base, "/api/printerprofiles"), headers });
  const settings = await octoRequest({ url: apiUrl(base, "/api/settings"), headers });
  if (!version.ok) throw new Error(`version query failed: HTTP ${version.status}`);
  const settingsJson = settings.json && typeof settings.json === "object" ? settings.json : {};
  const payload = {
    ok: connection.ok && profiles.ok,
    system_id: deployment.systemId,
    version: version.json,
    connection: connection.json,
    profiles: profiles.json,
    settings: {
      webcamEnabled: settingsJson.webcam?.webcamEnabled ?? null,
      tracking: settingsJson.plugins?.tracking?.enabled ?? null,
      onlineCheck: settingsJson.server?.onlineCheck?.enabled ?? null,
      printerConnection: settingsJson.printerConnection ?? null,
    },
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (!payload.ok) process.exitCode = 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  errout.write(`[hdc] ${target} ${verb}: ${message}\n`);
  process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message }, null, 2)}\n`);
  process.exitCode = 1;
});
