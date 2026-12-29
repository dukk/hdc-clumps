#!/usr/bin/env node
/**
 * Cloudflare maintain: apply DNS, page rules, email routing, and Access from config.
 *
 * Usage: hdc run infrastructure cloudflare maintain --
 *   [--zone <name>] [--record <fqdn>] [--dry-run] [--prune]
 *   [--skip-dns] [--skip-page-rules] [--skip-email-routing] [--skip-access]
 *   [--only dns,page-rules,email-routing,access]
 *   [--no-report] [--report <path>] [--help]
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import {
  createOperationReportContext,
  recordStep,
  runOperationReportTail,
  setOutcome,
  setStdoutPayload,
  pushWarning,
} from "hdc/package/operation-report.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { createCloudflareClient } from "hdc/package/cloudflare-api.mjs";
import { normalizeCloudflareConfig } from "hdc/package/cloudflare-config.mjs";
import {
  CLOUDFLARE_MAINTAIN_USAGE,
  parseCloudflareMaintainArgv,
} from "hdc/package/cloudflare-maintain-args.mjs";
import { runCloudflareMaintain } from "hdc/package/cloudflare-maintain.mjs";
import { createCloudflareVaultAccess, resolveCloudflareToken } from "hdc/package/vault-deps.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const verb = basename(here);
const clumpRoot = join(here, "..");
const CLUMP_CONFIG_EXAMPLE = "clumps/infrastructure/cloudflare/config.example.json";

const MANIFEST_NEXT_STEPS = [
  "Run `hdc run infrastructure cloudflare query --` to verify diffs after maintain.",
  "Bootstrap rules: `query -- --import-page-rules --yes` or `--import-email-routing --yes`.",
  "Update registrar NS to Cloudflare when migrating public zones from BIND.",
];

/**
 * @param {string} line
 */
function log(line) {
  errout.write(`[cloudflare] ${line}\n`);
}

/**
 * @param {number} code
 */
function exitProcess(code) {
  process.exitCode = code;
  process.exit(code);
}

async function main() {
  const argv = process.argv.slice(2);
  const parsed = parseCloudflareMaintainArgv(argv);

  if (parsed.help && parsed.ok) {
    errout.write(`${CLOUDFLARE_MAINTAIN_USAGE}\n`);
    exitProcess(0);
  }

  if (!parsed.ok) {
    for (const err of parsed.errors) {
      log(`maintain: ${err}`);
    }
    errout.write(`${CLOUDFLARE_MAINTAIN_USAGE}\n`);
    exitProcess(1);
  }

  const zoneName = parsed.zone;
  const records = parsed.records;
  const prune = parsed.prune;
  const skipDns = parsed.skipDns;
  const skipPageRules = parsed.skipPageRules;
  const skipEmailRouting = parsed.skipEmailRouting;
  const skipAccess = parsed.skipAccess;
  const only = parsed.only;

  const reportCtx = createOperationReportContext({
    clumpId: "cloudflare",
    clumpTitle: "Cloudflare",
    verb,
    argv,
    manifestNextSteps: MANIFEST_NEXT_STEPS,
    extraFlags: {
      prune,
      skipDns,
      skipPageRules,
      skipEmailRouting,
      skipAccess,
      only: only ? [...only] : null,
      records,
    },
  });

  log(
    `${verb}: starting${reportCtx.dryRun ? " (dry-run)" : ""}${prune ? " (prune)" : ""}${skipDns ? " (skip dns)" : ""}${skipPageRules ? " (skip page rules)" : ""}${skipEmailRouting ? " (skip email routing)" : ""}${skipAccess ? " (skip access)" : ""}${only ? ` (only ${[...only].join(",")})` : ""}${records.length ? ` (record ${records.join(",")})` : ""}`
  );

  const { data: cfgRaw, source } = loadClumpConfigFromClumpRoot(clumpRoot, {
    exampleRel: CLUMP_CONFIG_EXAMPLE,
    log: (line) => errout.write(line),
  });
  log(`config loaded (${source})`);

  const config = normalizeCloudflareConfig(cfgRaw);
  const vault = createCloudflareVaultAccess();
  const token = await resolveCloudflareToken(vault);
  log("API token loaded");

  const api = createCloudflareClient({
    token,
    baseUrl: config.apiBase,
    accountId: config.accountId,
  });

  const result = await runCloudflareMaintain({
    api,
    config,
    zoneName,
    records,
    prune,
    dryRun: reportCtx.dryRun,
    skipDns,
    skipPageRules,
    skipEmailRouting,
    skipAccess,
    only,
    log,
    report: {
      pushWarning: (warning) => pushWarning(reportCtx, warning),
      recordStep: (step) => recordStep(reportCtx, step),
    },
  });

  const snapshot = result.snapshot;
  setOutcome(reportCtx, { ok: result.ok, dryRun: reportCtx.dryRun, exitCode: result.ok ? 0 : 1 });
  setStdoutPayload(reportCtx, {
    managed_zones: snapshot?.account_zones ?? [],
    missing_configured_zones: snapshot?.missing_configured_zones ?? [],
    snapshot: Boolean(snapshot),
  });

  await runOperationReportTail({
    reportCtx,
    clumpRoot,
    repoRoot: repoRoot(),
    ok: result.ok,
    payload: reportCtx.stdoutPayload,
    log,
  });

  log(result.ok ? `${verb}: completed successfully` : `${verb}: completed with errors`);
  exitProcess(result.ok ? 0 : 1);
}

main().catch((e) => {
  log(`failed: ${e instanceof Error ? e.message : String(e)}`);
  exitProcess(1);
});
