#!/usr/bin/env node
/**
 * Maintain grok-voice: optionally re-deploy the app tree and/or sync config into the LXC, then run `query`.
 *
 * Usage: hdc run service grok-voice maintain -- [--instance a] [--deploy [--repo <path>]] [--sync-config] [--sync-env [--env-file <path>] [--read-host] [--restart]] [--dry-run] [--skip-public]
 *
 * Default (no --deploy / --sync-config): read-only checks only, no changes.
 * --deploy: build the local grok-voice checkout (npm ci && npm run build), tar it (no node_modules/.git/data/.env*),
 *   copy it to the LXC over SSH (configure.ssh key) and run deploy/install.sh. /etc/grok-voice/grok-voice.env is
 *   never written here. Twilio numbers/webhooks and LLM keys are never touched.
 * --sync-config: add each `defaults.grok_voice.outbound_allowlist[]` entry ({pattern, note?}) with
 *   `grok-voice-cli allowlist:add` over the same SSH path. Add-only: lists first and skips patterns already in the
 *   DB; never removes, restarts, writes the env file, or touches allowed_callers. With --dry-run, no SSH at all.
 * --sync-env: add-only sync of the whitelisted UI_* keys into /etc/grok-voice/grok-voice.env (see lib/grok-voice-sync-env.mjs).
 *   Plain keys come from defaults.grok_voice.managed_env.plain; secret keys are vault-key REFERENCES resolved from
 *   --env-file (or $HDC_GROK_VOICE_UI_ENV_FILE), then the clump .env, then the hdc vault. Backs up the file, preserves mode/owner,
 *   rewrites a key only when it differs, never prints values. --dry-run: no SSH (add --read-host for a read-only diff).
 *   Reports restart_needed; restarts only when --restart is also given. Runs before --deploy (install.sh restarts the service).
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { runVerify, loadGrokVoiceConfig, selectDeployments } from "../lib/grok-voice-verify.mjs";
import { deployToLxc } from "../lib/grok-voice-deploy.mjs";
import { normalizeManagedEnv, readSecretsFile, resolveDesired, syncEnvToLxc } from "../lib/grok-voice-sync-env.mjs";
import { syncConfigToLxc } from "../lib/grok-voice-sync-config.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const clumpRoot = join(here, "..");
const flags = parseArgvFlags(process.argv.slice(2));
const dryRun = flagGet(flags, "dry-run", "dry_run") !== undefined;

/** @type {Record<string, unknown>} */
const out = { target: "grok-voice", verb: "maintain", ok: true, sync_env: null, deploy: null, sync_config: null, verify: null };

if (flagGet(flags, "restart") !== undefined && flagGet(flags, "sync-env", "sync_env") === undefined) {
  errout.write("[grok-voice] --restart is only valid together with --sync-env\n");
  process.exit(2);
}

if (flagGet(flags, "sync-env", "sync_env") !== undefined) {
  const { svc, deployments } = loadGrokVoiceConfig(clumpRoot);
  const managed = normalizeManagedEnv(svc.managed_env);
  if (managed.errors.length) {
    out.ok = false;
    out.sync_env = { ok: false, message: "invalid managed_env; nothing sent", errors: managed.errors };
  } else {
    let fileValues = {};
    try {
      fileValues = readSecretsFile(flagGet(flags, "env-file", "env_file") || process.env.HDC_GROK_VOICE_UI_ENV_FILE || undefined);
    } catch (e) {
      out.ok = false;
      out.sync_env = { ok: false, message: e instanceof Error ? e.message : "could not read --env-file" };
    }
    if (out.ok) {
      const resolved = await resolveDesired({
        plain: managed.plain,
        secretRefs: managed.secretRefs,
        fileValues,
        env: process.env,
        readVault: async () => {
          const { createPackageVaultAccess } = await import("hdc/package/package-vault-access.mjs");
          return createPackageVaultAccess().readSecrets({ createIfMissing: false });
        },
      });
      if (resolved.missing.length || resolved.invalid.length) {
        out.ok = false;
        out.sync_env = {
          ok: false,
          message: "managed secrets not resolved; nothing sent (pass --env-file <ui:enroll output>, set the HDC_* key in the clump .env, or `hdc secrets set <key>`)",
          missing: resolved.missing,
          invalid: resolved.invalid,
          sources: resolved.report,
        };
      } else {
        const results = [];
        for (const dep of selectDeployments(deployments, flags)) {
          errout.write(`[grok-voice] sync-env${dryRun ? " (dry-run)" : ""} -> ${dep.system_id}\n`);
          const r = syncEnvToLxc({
            deployment: dep,
            svc,
            desired: resolved.values,
            dryRun,
            readHost: flagGet(flags, "read-host", "read_host") !== undefined,
            restart: flagGet(flags, "restart") !== undefined,
          });
          results.push({ ...r, sources: resolved.report });
          if (!r.ok) out.ok = false;
        }
        out.sync_env = results;
      }
    }
  }
}

if (out.ok && flagGet(flags, "deploy") !== undefined) {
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
