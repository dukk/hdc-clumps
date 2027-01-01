/**
 * Strict argv for bind maintain.
 * Unknown flags fail before any host call. Full maintain --dry-run is refused.
 */

export const BIND_MAINTAIN_ONLY_VALUES = Object.freeze(["record", "tsig", "zones"]);

const VALUE_FLAGS = new Set([
  "instance",
  "system-id",
  "system_id",
  "report",
  "only",
  "zone",
  "name",
  "phase",
  "skip-acme-package",
  "skip_acme_package",
  "skip-acme-host",
  "skip_acme_host",
  "clamav-profile",
  "clamav_profile",
]);

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "dry_run",
  "acme-updated",
  "acme_updated",
  "skip-guest-agent",
  "skip_guest_agent",
  "skip-apt",
  "skip_apt",
  "skip-disk-resize",
  "skip_disk_resize",
  "skip-log-purge",
  "skip_log_purge",
  "skip-admin-user",
  "skip_admin_user",
  "skip-admin-ssh-keys",
  "skip_admin_ssh_keys",
  "skip-hdc-user",
  "skip_hdc_user",
  "skip-hdc-ssh-keys",
  "skip_hdc_ssh_keys",
  "skip-clamav",
  "skip_clamav",
  "skip-clamav-scan",
  "skip_clamav_scan",
  "skip-unattended-upgrades",
  "skip_unattended_upgrades",
  "skip-mail-relay",
  "skip_mail_relay",
  "skip-crowdsec-agent",
  "skip_crowdsec_agent",
  "skip-wazuh-agent",
  "skip_wazuh_agent",
  "skip-disable-root",
  "skip_disable_root",
  "skip-startup",
  "skip_startup",
  "skip-guest-tags",
  "skip_guest_tags",
  "skip-resources",
  "skip_resources",
  "no-reboot",
  "no_reboot",
  "reboot",
  "no-report",
  "no_report",
  "help",
]);

export const BIND_MAINTAIN_USAGE = [
  "Usage: hdc run service bind maintain -- [flags]",
  "",
  "Flags:",
  "  --only record --zone <zone> --name <owner>",
  "                               Update one DNS owner on the live primary.",
  "                               Skips options, dnscrypt, other zones, log purge,",
  "                               guest agent, disk resize, guest setup, and passwords.",
  "  --only zones [--zone <origin>]...",
  "                               Render and publish zone files on the primary and",
  "                               rewrite named.conf.local on every server.",
  "                               Omit --zone to publish every configured zone.",
  "                               Skips options, dnscrypt, guest setup, and passwords.",
  "  --only tsig [--phase prepare|acme|retire] [--acme-updated]",
  "                               Rotate the BIND TSIG key. Default phase is prepare.",
  "                               acme updates RFC2136 credential files.",
  "                               retire requires --acme-updated.",
  "  --skip-acme-package <nginx|nginx-waf>",
  "                               With --only tsig, omit one ACME package that is not used.",
  "                               Repeat the flag to skip both. The skip is printed in the report.",
  "  --skip-acme-host <system-id>",
  "                               With --only tsig --phase acme or retire, skip one ACME host",
  "                               that is switched off. Repeatable. The id must match one nginx",
  "                               or nginx-waf system id. A reachable host is refused.",
  "  --dry-run                    With --only record, --only zones, or --only tsig, print the plan and write nothing.",
  "                               Without --only, maintain exits before any host call.",
  "  --instance <letter>          Limit full maintain to one instance",
  "  --skip-guest-agent           Skip QEMU guest agent ensure",
  "  --skip-disk-resize           Skip root disk grow",
  "  --skip-log-purge             Skip log-purge cron",
  "  --skip-admin-user            Skip local admin user baseline",
  "  --skip-clamav                Skip ClamAV baseline",
  "  --no-report                  Do not write an operation report",
  "  --report <path>              Override the operation report path",
  "  --help, -h                   Print this usage and exit",
].join("\n");

export const FULL_MAINTAIN_DRY_RUN_REFUSAL =
  "--dry-run writes nothing only with --only record --zone <zone> --name <owner>, --only zones, or --only tsig. A full maintain rewrites every zone, named options, and dnscrypt-proxy, then runs guest setup that resets passwords.";

/**
 * @param {string[]} argv
 */
export function parseBindMaintainArgv(argv) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, string>} */
  const flags = {};
  /** @type {string[]} */
  const skipAcmePackages = [];
  /** @type {string[]} */
  const skipAcmeHosts = [];
  /** @type {string[]} */
  const zones = [];
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "--") continue;
    if (a === "-h" || a === "--help") {
      help = true;
      flags.help = "1";
      continue;
    }
    if (!a.startsWith("--")) {
      errors.push(`unexpected argument ${JSON.stringify(a)}`);
      continue;
    }
    const key = a.slice(2);
    if (key.includes("=")) {
      errors.push(`use --${key.split("=")[0]} <value> instead of ${JSON.stringify(a)}`);
      continue;
    }
    const next = argv[i + 1];
    const hasValue = next !== undefined && !String(next).startsWith("-");
    if (VALUE_FLAGS.has(key)) {
      if (!hasValue || String(next).trim() === "") errors.push(`--${key} needs a value`);
      else {
        const value = String(next).trim();
        flags[key] = value;
        if (key === "zone") {
          const zone = value.replace(/\.$/, "").toLowerCase();
          if (!zones.includes(zone)) zones.push(zone);
        }
        if (key === "skip-acme-package" || key === "skip_acme_package") {
          if (value !== "nginx" && value !== "nginx-waf") {
            errors.push(`--skip-acme-package must be nginx or nginx-waf`);
          } else if (!skipAcmePackages.includes(value)) {
            skipAcmePackages.push(value);
          }
        }
        if (key === "skip-acme-host" || key === "skip_acme_host") {
          if (!skipAcmeHosts.includes(value)) skipAcmeHosts.push(value);
        }
        i += 1;
      }
      continue;
    }
    if (BOOLEAN_FLAGS.has(key)) {
      if (hasValue) {
        errors.push(`--${key} takes no value`);
        i += 1;
      }
      flags[key] = "1";
      continue;
    }
    errors.push(`unknown flag --${key}`);
  }

  const dryRun = flags["dry-run"] !== undefined || flags.dry_run !== undefined;
  const onlyRaw = flags.only;
  let onlyRecord = false;
  let onlyTsig = false;
  let onlyZones = false;
  if (onlyRaw !== undefined) {
    const only = String(onlyRaw).trim().toLowerCase();
    if (!BIND_MAINTAIN_ONLY_VALUES.includes(only)) {
      errors.push(`unsupported --only value ${JSON.stringify(onlyRaw)} (supported: record, tsig, zones)`);
    } else if (only === "record") {
      onlyRecord = true;
    } else if (only === "zones") {
      onlyZones = true;
    } else {
      onlyTsig = true;
    }
  }

  if (onlyRecord) {
    if (zones.length !== 1) errors.push("--only record requires one --zone");
    if (!flags.name || !String(flags.name).trim()) errors.push("--only record requires --name");
  } else if (onlyZones) {
    if (flags.name !== undefined) errors.push("--name requires --only record");
  } else if (flags.zone !== undefined || flags.name !== undefined) {
    errors.push("--zone and --name require --only record or --only zones");
  }

  const phaseRaw = flags.phase ? String(flags.phase).trim().toLowerCase() : "prepare";
  const acmeUpdated = flags["acme-updated"] !== undefined || flags.acme_updated !== undefined;
  if (onlyTsig) {
    if (phaseRaw !== "prepare" && phaseRaw !== "retire" && phaseRaw !== "acme") {
      errors.push(`unsupported --phase ${JSON.stringify(flags.phase)} (supported: prepare, acme, retire)`);
    }
    if (phaseRaw === "retire" && !acmeUpdated) {
      errors.push("--only tsig --phase retire requires --acme-updated");
    }
    if (phaseRaw !== "retire" && acmeUpdated) {
      errors.push("--acme-updated is only valid with --only tsig --phase retire");
    }
  } else if (flags.phase !== undefined || acmeUpdated) {
    errors.push("--phase and --acme-updated require --only tsig");
  }
  if (!onlyTsig && skipAcmePackages.length) {
    errors.push("--skip-acme-package requires --only tsig");
  }
  if (skipAcmeHosts.length && (!onlyTsig || (phaseRaw !== "acme" && phaseRaw !== "retire"))) {
    errors.push("--skip-acme-host requires --only tsig --phase acme or --phase retire");
  }

  if (dryRun && !onlyRecord && !onlyTsig && !onlyZones && errors.length === 0) {
    errors.push(FULL_MAINTAIN_DRY_RUN_REFUSAL);
  }

  return {
    ok: errors.length === 0,
    errors,
    flags,
    help,
    dryRun,
    onlyRecord,
    onlyTsig,
    onlyZones,
    zones,
    tsigPhase: onlyTsig ? phaseRaw : "",
    acmeUpdated,
    skipAcmePackages,
    skipAcmeHosts,
    zone: zones[0] ?? "",
    name: flags.name ? String(flags.name).trim() : "",
  };
}
