/**
 * Strict argv for mailcow maintain.
 * Unknown flags fail before any call. --help prints usage and exits.
 */

export const MAILCOW_MAINTAIN_USAGE = [
  "Usage: hdc run service mailcow maintain -- [flags]",
  "",
  "Flags:",
  "  --instance <letter>              Limit to one instance",
  "  --system-id <id>                 Limit to one system id",
  "  --skip-upgrade                   Skip image refresh",
  "  --skip-domains                   Skip domain/DKIM/relay reconcile",
  "  --skip-cloudflare-dkim           Skip Cloudflare DKIM publish",
  "  --skip-mailboxes                 Skip mailbox reconcile",
  "  --skip-aliases                   Skip alias reconcile",
  "  --prune                          Delete undeclared mailboxes/aliases",
  "  --rotate-mailbox-passwords       Rotate configured mailbox passwords",
  "  --skip-baseline                  Skip guest Linux baseline",
  "  --skip-clamav                    Skip ClamAV baseline",
  "  --only remove-domain             Targeted domain removal; does nothing else",
  "  --domain <name>                  Exact mail domain for --only remove-domain",
  "  --dry-run                        With --only remove-domain, read checks only",
  "                                   Without --only, maintain refuses to start",
  "  --no-report                      Do not write an operation report",
  "  --report <path>                  Override the operation report path",
  "  --help, -h                       Print this usage and exit",
  "",
  "Guest baseline also accepts its usual skip flags",
  "(--skip-admin-user, --skip-hdc-user, --skip-resources, --no-reboot, ...).",
  "",
  "Targeted removal:",
  "  hdc run service mailcow maintain -- --only remove-domain --domain dead.example.invalid --dry-run",
  "  hdc run service mailcow maintain -- --only remove-domain --domain dead.example.invalid",
  "",
  "The DKIM private key cannot be recovered after deletion.",
].join("\n");

const MAINTAIN_VALUE_FLAGS = new Set([
  "instance",
  "system-id",
  "system_id",
  "report",
  "only",
  "domain",
  "clamav-profile",
  "clamav_profile",
]);

const MAINTAIN_BOOLEAN_FLAGS = new Set([
  "dry-run",
  "dry_run",
  "skip-upgrade",
  "skip_upgrade",
  "skip-domains",
  "skip_domains",
  "skip-cloudflare-dkim",
  "skip_cloudflare_dkim",
  "skip-mailboxes",
  "skip_mailboxes",
  "skip-aliases",
  "skip_aliases",
  "prune",
  "rotate-mailbox-passwords",
  "rotate_mailbox_passwords",
  "skip-baseline",
  "skip_baseline",
  "skip-clamav",
  "skip_clamav",
  "skip-clamav-scan",
  "skip_clamav_scan",
  "skip-admin-user",
  "skip_admin_user",
  "skip-admin-ssh-keys",
  "skip_admin_ssh_keys",
  "skip-hdc-user",
  "skip_hdc_user",
  "skip-hdc-ssh-keys",
  "skip_hdc_ssh_keys",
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
  "skip-resources",
  "skip_resources",
  "skip-startup",
  "skip_startup",
  "skip-guest-tags",
  "skip_guest_tags",
  "no-reboot",
  "no_reboot",
  "reboot",
  "no-report",
  "no_report",
  "help",
]);

const REMOVE_DOMAIN_ALLOWED = new Set([
  "only",
  "domain",
  "dry-run",
  "dry_run",
  "instance",
  "system-id",
  "system_id",
  "report",
  "no-report",
  "no_report",
  "help",
]);

/**
 * @param {string[]} argv
 * @param {Set<string>} valueFlags
 * @param {Set<string>} booleanFlags
 */
function parseStrict(argv, valueFlags, booleanFlags) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, string>} */
  const flags = {};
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
    if (valueFlags.has(key)) {
      if (!hasValue || String(next).trim() === "") errors.push(`--${key} needs a value`);
      else {
        flags[key] = String(next);
        i += 1;
      }
      continue;
    }
    if (booleanFlags.has(key)) {
      if (hasValue) {
        errors.push(`--${key} takes no value`);
        i += 1;
      }
      flags[key] = "1";
      continue;
    }
    errors.push(`unknown flag --${key}`);
  }
  return { errors, flags, help };
}

/**
 * @param {string[]} argv
 */
export function parseMailcowMaintainArgv(argv) {
  const parsed = parseStrict(argv, MAINTAIN_VALUE_FLAGS, MAINTAIN_BOOLEAN_FLAGS);
  const onlyRaw = parsed.flags.only;
  const domainRaw = parsed.flags.domain;
  const dryRun = parsed.flags["dry-run"] === "1" || parsed.flags.dry_run === "1";
  /** @type {"remove-domain" | null} */
  let only = null;

  if (onlyRaw !== undefined) {
    if (onlyRaw !== "remove-domain") {
      parsed.errors.push(`unknown --only value ${JSON.stringify(onlyRaw)} (expected remove-domain)`);
    } else {
      only = "remove-domain";
    }
  }

  if (only === "remove-domain") {
    if (domainRaw === undefined) parsed.errors.push("--only remove-domain requires --domain <name>");
    for (const key of Object.keys(parsed.flags)) {
      if (!REMOVE_DOMAIN_ALLOWED.has(key)) {
        parsed.errors.push(`--${key} cannot be combined with --only remove-domain`);
      }
    }
  } else if (domainRaw !== undefined) {
    parsed.errors.push("--domain requires --only remove-domain");
  }

  if (dryRun && only !== "remove-domain") {
    parsed.errors.push(
      "mailcow maintain --dry-run is refused unless --only remove-domain is set; a full maintain dry run would otherwise change the live stack",
    );
  }

  return {
    ok: parsed.errors.length === 0,
    help: parsed.help,
    errors: parsed.errors,
    flags: parsed.flags,
    only,
    domain: domainRaw,
    dryRun,
  };
}
