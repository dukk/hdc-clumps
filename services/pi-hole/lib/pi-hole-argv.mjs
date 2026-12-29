/**
 * Strict argv for pi-hole maintain and query.
 * Unknown flags fail before any instance call. --help prints usage and exits.
 */

export const MAINTAIN_ONLY_SECTIONS = Object.freeze(["groups", "lists", "clients", "webpassword"]);

const MAINTAIN_VALUE_FLAGS = new Set([
  "instance",
  "system-id",
  "system_id",
  "report",
  "webpassword",
  "only",
  "clamav-profile",
  "clamav_profile",
]);

const MAINTAIN_BOOLEAN_FLAGS = new Set([
  "dry-run",
  "dry_run",
  "prune",
  "skip-allowlist",
  "skip_allowlist",
  "skip-core-update",
  "skip_core_update",
  "skip-install",
  "skip_install",
  "apply-network",
  "apply_network",
  "skip-resources",
  "skip_resources",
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
  "no-reboot",
  "no_reboot",
  "reboot",
  "no-report",
  "no_report",
  "help",
]);

const QUERY_VALUE_FLAGS = new Set(["instance", "system-id", "system_id", "webpassword"]);
const QUERY_BOOLEAN_FLAGS = new Set(["live", "api", "help"]);

export const PIHOLE_MAINTAIN_USAGE = [
  "Usage: hdc run service pi-hole maintain -- [flags]",
  "",
  "Flags:",
  "  --instance <letter>          Limit to one instance (a, b, or pi-hole-a)",
  "  --system-id <id>             Limit to one system id",
  "  --only groups,lists,clients  Sync only declared group/list/client sections",
  "                               Skips gravity-all, core update, allowlist, baseline, and network",
  "  --only webpassword           Rotate the admin password on every Pi-hole and the homepage widget",
  "                               Skips every other maintain step",
  "  --dry-run                    With --only, show the planned change and write nothing",
  "                               Without --only, maintain exits before any call",
  "  --prune                      Delete undeclared items in declared sections only",
  "  --skip-allowlist             Skip allowlist sync",
  "  --skip-core-update           Skip pihole -up",
  "  --apply-network              Apply static LXC net0",
  "  --skip-resources             Skip guest CPU/RAM sync",
  "  --skip-admin-user            Skip local admin user baseline",
  "  --skip-clamav                Skip ClamAV baseline",
  "  --no-reboot / --reboot       Guest resource reboot policy",
  "  --webpassword <password>     Override the configured Pi-hole password",
  "  --no-report                  Do not write an operation report",
  "  --report <path>              Override the operation report path",
  "  --help, -h                   Print this usage and exit",
].join("\n");

export const PIHOLE_QUERY_USAGE = [
  "Usage: hdc run service pi-hole query -- [flags]",
  "",
  "Flags:",
  "  --instance <letter>   Limit to one instance",
  "  --system-id <id>      Limit to one system id",
  "  --live                Compare configured allowlist with the live allowlist",
  "  --api                 Require the groups/lists/clients listing; fail if it is unavailable",
  "  --webpassword <password>  Override the configured Pi-hole password",
  "  --help, -h            Print this usage and exit",
  "",
  "Query also tries a read-only listing of groups, lists, and clients.",
  "If that listing is unavailable, status still succeeds unless groups, lists, or clients",
  "are declared, or --api was passed.",
].join("\n");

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
 * @param {string} raw
 */
export function parseOnlySections(raw) {
  const parts = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) {
    return { ok: false, sections: null, errors: ["--only needs a comma-separated list (groups, lists, clients, webpassword)"] };
  }
  /** @type {string[]} */
  const errors = [];
  for (const part of parts) {
    if (!MAINTAIN_ONLY_SECTIONS.includes(part)) {
      errors.push(`unknown section ${JSON.stringify(part)} (expected groups, lists, clients, webpassword)`);
    }
  }
  if (errors.length) return { ok: false, sections: null, errors };
  if (parts.includes("webpassword") && parts.length !== 1) {
    return { ok: false, sections: null, errors: ["--only webpassword cannot be combined with other sections"] };
  }
  return { ok: true, sections: new Set(parts), errors: [] };
}

/**
 * @param {string[]} argv
 */
export function parsePiHoleMaintainArgv(argv) {
  const parsed = parseStrict(argv, MAINTAIN_VALUE_FLAGS, MAINTAIN_BOOLEAN_FLAGS);
  /** @type {Set<string> | null} */
  let only = null;
  if (parsed.flags.only !== undefined) {
    const onlyParsed = parseOnlySections(parsed.flags.only);
    if (!onlyParsed.ok) parsed.errors.push(...onlyParsed.errors);
    else only = onlyParsed.sections;
  }
  return {
    ok: parsed.errors.length === 0,
    help: parsed.help,
    errors: parsed.errors,
    flags: parsed.flags,
    only,
    dryRun: parsed.flags["dry-run"] === "1" || parsed.flags.dry_run === "1",
    prune: parsed.flags.prune === "1",
  };
}

/**
 * @param {string[]} argv
 */
export function parsePiHoleQueryArgv(argv) {
  const parsed = parseStrict(argv, QUERY_VALUE_FLAGS, QUERY_BOOLEAN_FLAGS);
  return {
    ok: parsed.errors.length === 0,
    help: parsed.help,
    errors: parsed.errors,
    flags: parsed.flags,
  };
}
