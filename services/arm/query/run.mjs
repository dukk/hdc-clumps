#!/usr/bin/env node
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { repoRoot } from "hdc/cli/paths.mjs";
import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { resolveGuestSshUser } from "hdc/package/guest-ssh-resolve.mjs";
import { createConfigureExec } from "../../postfix-relay/lib/postfix-relay-configure.mjs";

import { listArmDeploymentSummaries, resolveArmDeployments } from "../lib/deployments.mjs";
import { helpRequested, printUsage, ARM_QUERY_USAGE } from "../lib/arm-cli.mjs";
import { composeDir, hostPort } from "../lib/arm-render.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");
const root = repoRoot();

if (helpRequested(process.argv.slice(2))) {
  printUsage(ARM_QUERY_USAGE);
  process.exit(0);
}

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function main() {
  const flags = parseArgvFlags(process.argv.slice(2));
  const loaded = tryLoadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: "clumps/services/arm/config.example.json",
  });
  const rel = loaded.path ? relative(root, loaded.path).replace(/\\/g, "/") : "";
  errout.write(`[hdc] ${target} ${verb}: config ${rel || "missing"} ${loaded.ok ? "loaded" : "not loaded"}.\n`);
  let deployments = [];
  let configError = null;
  if (loaded.ok && isObject(loaded.data)) {
    try {
      deployments = listArmDeploymentSummaries(loaded.data);
    } catch (e) {
      configError = String(/** @type {Error} */ (e).message || e);
    }
  }
  const live = flagGet(flags, "live") !== undefined;
  const liveResults = [];
  if (live && loaded.ok && !configError) {
    for (const d of resolveArmDeployments(loaded.data, flags)) {
      const ssh = isObject(d.configure) && isObject(d.configure.ssh) ? d.configure.ssh : {};
      const host = typeof ssh.host === "string" ? ssh.host.trim() : "";
      const user = resolveGuestSshUser(ssh.user);
      errout.write(`[hdc] ${target} ${verb}: live query ${d.systemId} on ${host}\n`);
      const exec = createConfigureExec("ssh", { user, host });
      const ps = exec.run(`cd '${composeDir(d.install)}' && docker compose ps`, { capture: true });
      liveResults.push({
        system_id: d.systemId,
        ok: ps.status === 0,
        port: hostPort(d.arm),
        compose: ps.status === 0 ? "up" : "unreachable",
      });
    }
  }
  const payload = {
    ok: !configError && (loaded.ok || loaded.missing),
    target,
    verb,
    config_path: rel,
    config_loaded: loaded.ok,
    config_error: configError,
    deployments,
    live,
    live_results: live ? liveResults : undefined,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = configError ? 1 : 0;
}

main().catch((e) => {
  errout.write(`[hdc] ${target} ${verb}: fatal: ${/** @type {Error} */ (e).stack || e}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, target, verb, message: String(/** @type {Error} */ (e).message || e) }, null, 2)}\n`,
  );
  process.exitCode = 1;
});
