#!/usr/bin/env node
/**
 * Maintain grok-voice: optionally re-deploy the app tree and/or sync config into the LXC, then run `query`.
 *
 * Usage: hdc run service grok-voice maintain -- [--instance a] [--deploy [--repo <path>]] [--sync-config] [--dry-run] [--skip-public]
 *
 * Default (no --deploy / --sync-config): read-only checks only, no changes.
 * --deploy: build the local grok-voice checkout (npm ci && npm run build), tar it (no node_modules/.git/data/.env*),
 *   copy it to the LXC over SSH (configure.ssh key) and run deploy/install.sh. /etc/grok-voice/grok-voice.env is
 *   never written here. Twilio numbers/webhooks and LLM keys are never touched.
 * --sync-config: add each `defaults.grok_voice.outbound_allowlist[]` entry ({pattern, note?}) with
 *   `grok-voice-cli allowlist:add` over the same SSH path. Add-only: lists first and skips patterns already in the
 *   DB; never removes, restarts, writes the env file, or touches allowed_callers. With --dry-run, no SSH at all.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { runVerify, loadGrokVoiceConfig, selectDeployments } from "../lib/grok-voice-verify.mjs";
import { deployToLxc } from "../lib/grok-voice-deploy.mjs";
import { syncConfigToLxc } from "../lib/grok-voice-sync-config.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const clumpRoot = join(here, "..");
const flags = parseArgvFlags(process.argv.slice(2));
const dryRun = flagGet(flags, "dry-run", "dry_run") !== undefined;

/** @type {Record<string, unknown>} */
const out = { target: "grok-voice", verb: "maintain", ok: true, deploy: null, sync_config: null, verify: null };

if (flagGet(flags, "deploy") !== undefined) {
  const { svc, deployments } = loadGrokVoiceConfig(clumpRoot);
  const results = [];
  for (const dep of selectDeployments(deployments, flags)) {
    errout.write(`[grok-voice] deploy -> ${dep.system_id}\n`);
    const r = deployToLxc({
      deployment: dep,
      svc,
      repoPath: flagGet(flags, "repo") || (typeof svc.local_repo === "string" ? svc.local_repo : ""),
      dryRun,
    });
    results.push(r);
    if (!r.ok) out.ok = false;
  }
  out.deploy = results;
}

if (out.ok && flagGet(flags, "sync-config", "sync_config") !== undefined) {
  const { svc, deployments } = loadGrokVoiceConfig(clumpRoot);
  const results = [];
  for (const dep of selectDeployments(deployments, flags)) {
    errout.write(`[grok-voice] sync-config${dryRun ? " (dry-run)" : ""} -> ${dep.system_id}\n`);
    const r = syncConfigToLxc({ deployment: dep, svc, dryRun });
    results.push(r);
    if (!r.ok) out.ok = false;
  }
  out.sync_config = results;
}

if (out.ok) {
  const v = await runVerify({ clumpRoot, flags });
  out.verify = v;
  out.ok = v.ok;
}
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
process.exit(out.ok ? 0 : 1);
