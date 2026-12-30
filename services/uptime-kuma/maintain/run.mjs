#!/usr/bin/env node
/**
 * Maintain Uptime Kuma (upgrade or restart) and reconcile monitors.
 *
 * Usage: hdc run service uptime-kuma maintain -- [--instance a | --system-id uptime-kuma-a]
 *        [--skip-upgrade] [--skip-clamav] [--skip-monitors] [--skip-status-pages] [--prune] [--dry-run]
 *        [--only prune --monitor <name> [--monitor <name> ...]] [--monitor-id <id>]
 *        [--only monitors --monitor 67,96 --monitor-action pause|resume|delete [--confirm-delete] [--dry-run]]
 */
import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { runOperationReportTail } from "hdc/package/operation-report.mjs";
import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { runUptimeKumaMaintain, uptimeKumaDryRunRequested } from "../lib/uptime-kuma-maintain-run.mjs";
import { parseUptimeKumaMaintainArgv } from "../lib/uptime-kuma-maintain-argv.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const target = basename(dirname(here));
const verb = basename(here);
const clumpRoot = join(here, "..");
const CLUMP_CONFIG_EXAMPLE = "clumps/services/uptime-kuma/config.example.json";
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

function readCfg() {
  return ensurePackageConfig().data;
}

async function main() {
  errout.write(`[hdc] ${target} ${verb}: Uptime Kuma upgrade/restart + monitor sync (stderr log; JSON on stdout).\n`);

  const argv = process.argv.slice(2);
  let parsed;
  try {
    parsed = parseUptimeKumaMaintainArgv(argv);
  } catch (e) {
    const message = String(/** @type {Error} */ (e).message || e);
    errout.write(`[hdc] ${target} ${verb}: ${message}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, target, verb, message }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  if (!existsSync(ensurePackageConfig().path)) {
    errout.write(`[hdc] ${target} ${verb}: missing clumps/services/uptime-kuma/config.json\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, target, verb, message: "clump config missing" }, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const cfg = readCfg();
  const flags = parsed.flags;
  const dryRun = uptimeKumaDryRunRequested(flags);
  const vaultAccess = createPackageVaultAccess();
  await vaultAccess.unlock({});

  const result = await runUptimeKumaMaintain({
    clumpRoot,
    repoRoot: root,
    proxmoxRoot,
    cfg,
    argv,
    vaultAccess,
    log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
  });

  const payload = {
    ok: result.ok,
    target,
    verb,
    count: result.count ?? 0,
    instances: result.instances ?? [],
    monitor_sync: result.monitor_sync ?? null,
    status_page_sync: result.status_page_sync ?? null,
    ...(result.named_prune ? { named_prune: result.named_prune } : {}),
    ...(result.monitor_action ? { monitor_action: result.monitor_action } : {}),
    ...(result.message ? { message: result.message } : {}),
    ...(dryRun ? { dry_run: true } : {}),
  };

  if (dryRun) {
    errout.write(`[hdc] ${target} ${verb}: dry-run: skipped operation report write and Discord notify\n`);
  } else {
    runOperationReportTail({
      clumpRoot,
      repoRoot: root,
      verb,
      argv,
      payload,
      ok: result.ok,
      log: (line) => errout.write(`[hdc] ${target} ${verb}: ${line}\n`),
    });
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((e) => {
  errout.write(`[hdc] ${target} ${verb}: fatal: ${/** @type {Error} */ (e).stack || e}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, target, verb, message: String(/** @type {Error} */ (e).message || e) }, null, 2)}\n`,
  );
  process.exitCode = 1;
});
