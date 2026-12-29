/**
 * nginx-waf `maintain --dry-run`: render what maintain would push, change nothing on any host.
 *
 * How it works: the real site-push code (configureNginxWafSites / maintainModsecurityCrs) runs against a
 * recording exec instead of SSH. Uploads are captured as rendered files, every other mutating command
 * (mkdir, ln, rm, chmod, apt-get, nginx -t, systemctl …) is recorded as "would run" and never executed.
 *
 * Without --read-host no remote command is issued at all (no SSH): cert presence is assumed and
 * stale-site pruning is reported as unknown. With --read-host, only the read commands in
 * READ_ONLY_COMMAND_PATTERNS (test -f, ls -1, cat, nginx -V) are forwarded to the host through a guard that throws
 * on anything else, so files can be diffed against the live copies.
 *
 * Also: strict argv validation for maintain so unknown / typo'd flags fail instead of running live.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configureNginxWafSites, maintainModsecurityCrs } from "./nginx-waf-configure.mjs";
import { acmeChallengeProxyFor, findCertPrimaryDeployment, maintainSiteLists } from "./deployments.mjs";
import { acmeVhostOptions, certHaNodes, parseCertHaSettings } from "./cert-ha.mjs";
import { groupUsesModsecurity } from "./nginx-waf-policies.mjs";
import { planCertificateRetirement } from "./retire-certificates.mjs";
import { findRetiredCertificateConflicts } from "./retired-certificates.mjs";
import { createUploadCapture, noteUploadCommand } from "./nginx-waf-upload.mjs";

/** Flags that take a value (`--site <id>`). */
export const MAINTAIN_VALUE_FLAGS = Object.freeze([
  "site",
  "group",
  "instance",
  "system-id",
  "system_id",
  "clamav-profile",
  "clamav_profile",
  "render-dir",
]);

/** Boolean flags maintain (or the guest baseline / disk / wazuh steps it calls) actually reads. */
export const MAINTAIN_BOOLEAN_FLAGS = Object.freeze([
  "dry-run",
  "dry_run",
  "read-host",
  "sync-certs",
  "renew-certs",
  "retire-certs",
  "skip-certs",
  "skip-guest-agent",
  "skip-clamav",
  "skip_clamav",
  "skip-clamav-scan",
  "skip_clamav_scan",
  "skip-disk-resize",
  "skip_disk_resize",
  "skip-wazuh-log-collection",
  "skip_wazuh_log_collection",
  "skip-wazuh-agent",
  "skip_wazuh_agent",
  "skip-wazuh-mail",
  "skip_wazuh_mail",
  "skip-crowdsec-agent",
  "skip_crowdsec_agent",
  "skip-admin-user",
  "skip_admin_user",
  "skip-admin-ssh-keys",
  "skip_admin_ssh_keys",
  "skip-hdc-user",
  "skip_hdc_user",
  "skip-hdc-ssh-keys",
  "skip_hdc_ssh_keys",
  "skip-mail-relay",
  "skip_mail_relay",
  "skip-disable-root",
  "skip_disable_root",
  "skip-unattended-upgrades",
  "skip_unattended_upgrades",
  "skip-app-dump",
  "skip_app_dump",
  "skip-resources",
  "skip_resources",
  "skip-startup",
  "skip_startup",
  "skip-guest-tags",
  "skip_guest_tags",
  "first-boot-reboot",
  "first_boot_reboot",
  "skip-first-boot-reboot",
  "skip_first_boot_reboot",
  "reboot",
  "no-reboot",
  "no_reboot",
]);

export const MAINTAIN_USAGE =
  "hdc run service nginx-waf maintain -- [--group <id>] [--instance <a|b|…> | --system-id <id>] [--site <id>] " +
  "[--skip-certs | --sync-certs | --renew-certs | --retire-certs] [--skip-guest-agent] [--skip-disk-resize] [--skip-clamav] " +
  "[--skip-wazuh-log-collection] [guest baseline --skip-* flags] " +
  "[--dry-run [--read-host] [--render-dir <path>]]";

/**
 * Reject unknown flags, stray positionals, value flags without a value and boolean flags given a value
 * (parseArgvFlags would silently swallow or ignore all of those, and the run would go live).
 * @param {string[]} argv
 * @returns {{ ok: boolean; errors: string[] }}
 */
export function validateMaintainArgv(argv) {
  const values = new Set(MAINTAIN_VALUE_FLAGS);
  const bools = new Set(MAINTAIN_BOOLEAN_FLAGS);
  /** @type {string[]} */
  const errors = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "--") {
      errors.push("unexpected extra `--` separator");
      continue;
    }
    if (!a.startsWith("--")) {
      errors.push(`unexpected argument ${JSON.stringify(a)}`);
      continue;
    }
    const key = a.slice(2);
    if (key.includes("=")) {
      errors.push(`use \`--${key.split("=")[0]} <value>\` instead of ${JSON.stringify(a)}`);
      continue;
    }
    const next = argv[i + 1];
    const hasValue = next !== undefined && !String(next).startsWith("--");
    if (values.has(key)) {
      if (!hasValue || String(next).trim() === "") {
        errors.push(`--${key} needs a value`);
      } else {
        i += 1;
      }
      seen.add(key);
      continue;
    }
    if (bools.has(key)) {
      if (hasValue) errors.push(`--${key} takes no value (got ${JSON.stringify(String(next))})`);
      if (hasValue) i += 1;
      seen.add(key);
      continue;
    }
    errors.push(`unknown flag --${key}`);
  }
  const dry = seen.has("dry-run") || seen.has("dry_run");
  if (!dry && seen.has("read-host")) errors.push("--read-host only works with --dry-run");
  if (!dry && seen.has("render-dir")) errors.push("--render-dir only works with --dry-run");
  if (seen.has("reboot") && (seen.has("no-reboot") || seen.has("no_reboot"))) {
    errors.push("--reboot and --no-reboot conflict");
  }
  const certModes = ["skip-certs", "sync-certs", "renew-certs", "retire-certs"].filter((k) => seen.has(k));
  if (certModes.length > 1) errors.push(`conflicting flags: ${certModes.map((k) => `--${k}`).join(", ")}`);
  if (seen.has("retire-certs") && seen.has("site")) {
    errors.push("--retire-certs cannot be combined with --site");
  }
  return { ok: errors.length === 0, errors };
}

/** Remote commands --read-host may forward. Full-string matches only; anything else throws. */
export const READ_ONLY_COMMAND_PATTERNS = Object.freeze([
  /^test -f '[^'\n]+'$/,
  /^test -f \/etc\/letsencrypt\/live\/[A-Za-z0-9._-]+\/fullchain\.pem$/,
  /^test -e '\/etc\/letsencrypt\/(?:live|archive)\/[A-Za-z0-9][A-Za-z0-9._-]*'$/,
  /^test -f '\/etc\/letsencrypt\/renewal\/[A-Za-z0-9][A-Za-z0-9._-]*\.conf'$/,
  /^grep -R -F -l --dereference-recursive -- '\/etc\/letsencrypt\/live\/[A-Za-z0-9][A-Za-z0-9._-]*\/' '\/etc\/nginx'$/,
  /^ls -1 \/etc\/nginx\/sites-enabled\/hdc-\*\.conf 2>\/dev\/null \|\| true$/,
  /^ls -1 \/etc\/modsecurity\/hdc-waf-\*\.conf 2>\/dev\/null \|\| true$/,
  /^sh -c 'ls [A-Za-z0-9_./*-]+ 2>\/dev\/null \| head -1'$/,
  /^cat -- '[^'\n]+'$/,
  /^nginx -V 2>&1$/,
]);

/** @param {string} cmd */
export function isReadOnlyCommand(cmd) {
  const c = String(cmd);
  return READ_ONLY_COMMAND_PATTERNS.some((re) => re.test(c));
}

/**
 * Wrap a real exec so only READ_ONLY_COMMAND_PATTERNS reach the host.
 * @param {{ run: (cmd: string, opts?: { capture?: boolean }) => { status: number; stdout: string; stderr: string }; label?: string }} exec
 */
export function createReadOnlyExec(exec) {
  /** @type {string[]} */
  const issued = [];
  return {
    label: `read-only ${exec.label ?? "exec"}`,
    issued,
    /** @param {string} cmd */
    run(cmd) {
      if (!isReadOnlyCommand(cmd)) {
        throw new Error(`dry-run guard: refusing non-read command: ${String(cmd).split("\n")[0].slice(0, 80)}`);
      }
      issued.push(cmd);
      const r = exec.run(cmd, { capture: true });
      return { status: r.status ?? 1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
    },
  };
}

const UPLOAD_RE = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d > '([^'\n]+)'$/;
const LN_RE = /^ln -sf '([^'\n]+)' (\S+)$/;

/** @param {string} cmd */
function classifyMutation(cmd) {
  const c = cmd.trim();
  if (/^rm -f\b/.test(c)) return "removals";
  if (/apt-get|dpkg|\bapt\b/.test(c)) return "package_installs";
  if (/^nginx -t$/.test(c)) return "validation";
  if (/systemctl/.test(c)) return "service_actions";
  return "commands";
}

/**
 * Recording exec for the dry run: never reaches SSH unless readExec (already read-only guarded) is given,
 * and then only for read commands.
 * @param {{ label: string; readExec?: ReturnType<typeof createReadOnlyExec> | null }} opts
 */
export function createDryRunExec(opts) {
  const readExec = opts.readExec ?? null;
  /** @type {Map<string, string>} */
  const files = new Map();
  const uploads = createUploadCapture();
  const plan = {
    /** @type {{ link: string; target: string }[]} */ symlinks: [],
    /** @type {string[]} */ removals: [],
    /** @type {string[]} */ package_installs: [],
    /** @type {string[]} */ validation: [],
    /** @type {string[]} */ service_actions: [],
    /** @type {string[]} */ commands: [],
    /** @type {string[]} */ assumptions: [],
    /** @type {string[]} */ host_reads: [],
  };
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  return {
    label: `dry-run ${opts.label}`,
    files,
    plan,
    /** @param {string} cmd */
    run(cmd) {
      const c = String(cmd);
      const up = c.match(UPLOAD_RE);
      if (up) {
        files.set(up[2], Buffer.from(up[1], "base64").toString("utf8"));
        return ok();
      }
      const chunked = noteUploadCommand(uploads, c);
      if (chunked.handled) {
        if (chunked.path && chunked.content != null) files.set(chunked.path, chunked.content);
        return ok();
      }
      if (isReadOnlyCommand(c)) {
        if (readExec) {
          plan.host_reads.push(c);
          return readExec.run(c);
        }
        if (c.startsWith("test -f")) {
          plan.assumptions.push(`${c.slice(8)} assumed present (no --read-host)`);
          return ok();
        }
        if (c.startsWith("ls -1 /etc/nginx/sites-enabled")) {
          plan.assumptions.push("stale hdc-* vhost pruning not computed (needs --read-host)");
          return ok();
        }
        if (c.startsWith("ls -1 /etc/modsecurity")) {
          plan.assumptions.push("stale ModSecurity profile pruning not computed (needs --read-host)");
          return ok();
        }
        if (c === "nginx -V 2>&1") {
          plan.assumptions.push("nginx http_auth_request_module assumed present (no --read-host)");
          return ok("nginx version: nginx/1.24.0\nconfigure arguments: --with-http_auth_request_module\n");
        }
        return ok("assumed\n");
      }
      const ln = c.match(LN_RE);
      if (ln) {
        plan.symlinks.push({ link: ln[2], target: ln[1] });
        return ok();
      }
      plan[classifyMutation(c)].push(c);
      return ok();
    },
  };
}

/**
 * Line diff counts (LCS); falls back to a multiset count on very large inputs.
 * @param {string} before
 * @param {string} after
 */
export function lineDiffCounts(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  if (before === after) return { added: 0, removed: 0 };
  if (a.length * b.length > 4_000_000) {
    const count = new Map();
    for (const l of a) count.set(l, (count.get(l) ?? 0) + 1);
    let common = 0;
    for (const l of b) {
      const n = count.get(l) ?? 0;
      if (n > 0) {
        common += 1;
        count.set(l, n - 1);
      }
    }
    return { added: b.length - common, removed: a.length - common };
  }
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  const lcs = prev[b.length];
  return { added: b.length - lcs, removed: a.length - lcs };
}

/** @param {string} s */
function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);
}

/** @param {string} p */
function safeRel(p) {
  return p.replace(/^\/+/, "").replace(/[^A-Za-z0-9._/-]/g, "_");
}

/** Silent provisioning log (the recorder's commands must not read as if they ran). */
const quietLog = new Proxy(
  {},
  {
    get: (_t, prop) =>
      prop === "warn" || prop === "error"
        ? (/** @type {string} */ m) => process.stderr.write(`[hdc] nginx-waf maintain (dry-run): ${m}\n`)
        : () => {},
  },
);

/**
 * Steps the live maintain would run that the dry run skips entirely (described, never executed).
 * @param {Record<string, string>} flags
 * @param {string[]} systemIds
 */
export function describeSkippedSteps(flags, systemIds) {
  const has = (...k) => k.some((x) => flags[x] !== undefined && flags[x] !== "");
  const nodes = systemIds.join(", ");
  /** @type {string[]} */
  const out = [];
  if (!has("skip-guest-agent")) out.push(`qemu-guest-agent ensure on ${nodes}`);
  if (!has("skip-disk-resize", "skip_disk_resize")) out.push(`root disk resize check on ${nodes}`);
  if (has("renew-certs")) out.push("certificate renew + peer sync");
  else if (has("sync-certs")) out.push("certificate sync to peers");
  else if (has("retire-certs")) out.push("certificate lineage retirement only (no site push, baseline, or cert obtain)");
  else {
    out.push("cert HA tool install on each node (when acme.cert_ha.enabled)");
    if (!has("skip-certs")) out.push("certificate obtain/expand check on the issuing node");
  }
  out.push(`guest Linux baseline (users, ClamAV, crowdsec, wazuh agent, mail relay, resources…) on ${nodes}`);
  if (!has("skip-wazuh-log-collection", "skip_wazuh_log_collection")) {
    out.push(`wazuh log collection on ${nodes}`);
  }
  out.push("certificate expiry query");
  out.push("operation report write");
  return out;
}

/**
 * Run maintain as a dry run. Never mutates a host; issues no remote command unless readHost.
 * @param {object} o
 * @param {Record<string, unknown>} o.cfg
 * @param {Record<string, string>} o.flags
 * @param {ReturnType<typeof import("./deployments.mjs").resolveNginxWafGroups>} o.groupContexts selected groups/nodes
 * @param {ReturnType<typeof import("./deployments.mjs").resolveNginxWafGroups>} o.allGroups unfiltered groups
 * @param {string | undefined} o.siteFilter
 * @param {boolean} o.readHost
 * @param {string | null} o.renderDir local dir for rendered files (null = don't write)
 * @param {(deployment: Record<string, any>) => { run: Function; label?: string }} o.makeExec real exec factory (only used with readHost)
 */
export function runMaintainDryRun(o) {
  const syncCerts = o.flags["sync-certs"] !== undefined;
  const renewCerts = o.flags["renew-certs"] !== undefined;
  const retireCerts = o.flags["retire-certs"] !== undefined;
  const siteFilter = o.siteFilter;
  /** @type {Record<string, unknown>[]} */
  const nodes = [];
  const systemIds = o.groupContexts.flatMap((ctx) => ctx.deployments.map((d) => d.systemId));
  const renderRoot =
    o.renderDir === null
      ? null
      : o.renderDir
        ? o.renderDir
        : mkdtempSync(join(tmpdir(), "hdc-nginx-waf-dry-run-"));

  if (!syncCerts && !renewCerts && !retireCerts) {
    for (const ctx of o.groupContexts) {
      const global = ctx.global;
      const { allSites, partialSiteUpdate } = maintainSiteLists(global, o.cfg, o.siteFilter, ctx.groupId);
      const groupAll = o.allGroups.find((g) => g.groupId === ctx.groupId)?.deployments ?? ctx.deployments;
      const certPrimaryCfg = findCertPrimaryDeployment(groupAll, global.certPrimarySystemId);
      const haSettings = parseCertHaSettings(ctx.acme);
      const ha = haSettings.enabled
        ? { nodes: certHaNodes(groupAll, haSettings, global.certPrimarySystemId) }
        : null;
      for (const deployment of ctx.deployments) {
        const entry = {
          ok: true,
          system_id: deployment.systemId,
          deployment_group: ctx.groupId,
          role: deployment.role,
          read_host: o.readHost,
        };
        try {
          const readExec = o.readHost ? createReadOnlyExec(o.makeExec(deployment)) : null;
          const rec = createDryRunExec({ label: deployment.systemId, readExec });
          if (global.modsecurityEnabled && groupUsesModsecurity(global.groupPolicyPlan)) {
            maintainModsecurityCrs({ exec: rec, log: quietLog, global });
          }
          const configure = configureNginxWafSites({
            exec: rec,
            log: quietLog,
            global,
            sites: allSites,
            allSites,
            pruneStaleSites: !partialSiteUpdate,
            wafNodeId: deployment.systemId,
            ...acmeVhostOptions(ha, deployment, ha ? "" : acmeChallengeProxyFor(deployment, certPrimaryCfg, global)),
          });
          /** @type {Record<string, unknown>[]} */
          const files = [];
          for (const [path, content] of rec.files) {
            /** @type {Record<string, unknown>} */
            const f = { path, bytes: Buffer.byteLength(content, "utf8"), sha256: sha256(content) };
            let live = null;
            if (readExec) {
              const r = readExec.run(`cat -- '${path}'`);
              rec.plan.host_reads.push(`cat -- '${path}'`);
              live = r.status === 0 ? r.stdout : null;
              if (live === null) f.status = "create";
              else if (live === content) f.status = "unchanged";
              else {
                f.status = "update";
                Object.assign(f, lineDiffCounts(live, content));
              }
            } else {
              f.status = "unknown";
            }
            if (renderRoot) {
              const out = join(renderRoot, deployment.systemId, safeRel(path));
              mkdirSync(join(out, ".."), { recursive: true });
              writeFileSync(out, content, "utf8");
              if (live !== null && live !== content) writeFileSync(`${out}.live`, live, "utf8");
            }
            files.push(f);
          }
          const count = (s) => files.filter((f) => f.status === s).length;
          Object.assign(entry, {
            enabled_site_ids: configure.enabled_site_ids,
            prune_stale_sites: configure.prune_stale_sites,
            summary: {
              files: files.length,
              create: count("create"),
              update: count("update"),
              unchanged: count("unchanged"),
              unknown: count("unknown"),
              removals: rec.plan.removals.length,
              package_installs: rec.plan.package_installs.length,
            },
            files,
            symlinks: rec.plan.symlinks,
            removals: rec.plan.removals,
            package_installs: rec.plan.package_installs,
            would_validate: rec.plan.validation,
            would_reload: rec.plan.service_actions,
            other_commands: rec.plan.commands,
            assumptions: [...new Set(rec.plan.assumptions)],
            host_reads: readExec ? readExec.issued.length : 0,
          });
        } catch (e) {
          entry.ok = false;
          entry.message = String(/** @type {Error} */ (e).message || e);
        }
        nodes.push(entry);
      }
    }
  }

  const retirementSkipped = Boolean(siteFilter);
  let retirement = null;
  let retirementConflicts = [];
  if (retirementSkipped) {
    retirement = { skipped: true, message: "certificate retirements skipped because --site was set" };
  } else if (!syncCerts && !renewCerts) {
    retirementConflicts = findRetiredCertificateConflicts(
      o.cfg,
      o.groupContexts.map((g) => g.groupId),
    );
    retirement = planCertificateRetirement({
      cfg: o.cfg,
      groupContexts: o.groupContexts.map((ctx) => ({
        ...ctx,
        deployments: o.allGroups.find((g) => g.groupId === ctx.groupId)?.deployments ?? ctx.deployments,
      })),
      makeExec: (deployment) => (o.readHost ? createReadOnlyExec(o.makeExec(deployment)) : o.makeExec(deployment)),
      readHost: o.readHost,
      requireNoNginxRef: retireCerts,
      groupIds: o.groupContexts.map((g) => g.groupId),
    });
  }

  return {
    ok: nodes.every((n) => n.ok !== false) && retirementConflicts.length === 0 && (retirement === null || retirement.skipped || retirement.ok !== false),
    dry_run: true,
    read_host: o.readHost,
    remote_commands: o.readHost ? "read-only (test -f, test -e, ls -1, cat, grep)" : "none",
    retirement_conflicts: retirementConflicts,
    retirement,
    render_dir: renderRoot,
    nginx_config_test:
      "skipped: a local nginx -t cannot load the host's modules/certs/CRS, and a remote one would need an upload; the live run tests with nginx -t before reload",
    skipped_steps: describeSkippedSteps(o.flags, systemIds),
    results: nodes,
  };
}
