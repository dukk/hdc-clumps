const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "dry_run",
  "prune",
  "skip-upgrade",
  "skip_upgrade",
  "skip-monitors",
  "skip_monitors",
  "skip-status-pages",
  "skip_status_pages",
  "skip-notifications",
  "skip_notifications",
  "skip-clamav",
  "skip_clamav",
  "skip-clamav-scan",
  "skip_clamav_scan",
  "skip-hdc-user",
  "skip_hdc_user",
  "skip-hdc-ssh-keys",
  "skip_hdc_ssh_keys",
  "skip-admin-user",
  "skip_admin_user",
  "skip-admin-ssh-keys",
  "skip_admin_ssh_keys",
  "skip-unattended-upgrades",
  "skip_unattended_upgrades",
  "skip-mail-relay",
  "skip_mail_relay",
  "skip-crowdsec-agent",
  "skip_crowdsec_agent",
  "skip-wazuh-agent",
  "skip_wazuh_agent",
  "skip-wazuh-log-collection",
  "skip_wazuh_log_collection",
  "skip-disable-root",
  "skip_disable_root",
  "skip-resources",
  "skip_resources",
  "skip-startup",
  "skip_startup",
  "skip-guest-tags",
  "skip_guest_tags",
  "reboot",
  "no-reboot",
  "no_reboot",
  "no-report",
  "no_report",
  "no-discord-notify",
  "no_discord_notify",
]);

const VALUE_FLAGS = new Set([
  "instance",
  "system-id",
  "system_id",
  "only",
  "monitor",
  "monitor-id",
  "monitor_id",
  "report",
  "clamav-profile",
  "clamav_profile",
]);

/**
 * @param {string[]} argv
 * @returns {{
 *   flags: Record<string, string>;
 *   monitors: string[];
 *   monitorIds: number[];
 *   namedPrune: boolean;
 * }}
 */
export function parseUptimeKumaMaintainArgv(argv) {
  /** @type {Record<string, string>} */
  const flags = {};
  /** @type {string[]} */
  const monitors = [];
  /** @type {number[]} */
  const monitorIds = [];

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) {
      throw new Error(`unexpected argument ${JSON.stringify(raw)}`);
    }
    const key = raw.slice(2);
    if (!BOOLEAN_FLAGS.has(key) && !VALUE_FLAGS.has(key)) {
      throw new Error(`unknown flag --${key}`);
    }
    if (VALUE_FLAGS.has(key)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`--${key} requires a value`);
      }
      i += 1;
      if (key === "monitor") {
        monitors.push(next);
        flags.monitor = next;
        continue;
      }
      if (key === "monitor-id" || key === "monitor_id") {
        const id = Number(next);
        if (!Number.isInteger(id) || id <= 0) {
          throw new Error(`--monitor-id must be a positive integer, got ${JSON.stringify(next)}`);
        }
        monitorIds.push(id);
        flags["monitor-id"] = String(id);
        continue;
      }
      flags[key] = next;
      continue;
    }
    flags[key] = "1";
  }

  const only = flags.only;
  const namedPrune = only === "prune";
  if (only !== undefined && only !== "prune") {
    throw new Error(`unknown --only ${JSON.stringify(only)} (supported: prune)`);
  }
  if (namedPrune && monitors.length === 0 && monitorIds.length === 0) {
    throw new Error("--only prune requires --monitor <name> or --monitor-id <id>");
  }
  if (!namedPrune && (monitors.length > 0 || monitorIds.length > 0)) {
    throw new Error("--monitor and --monitor-id require --only prune");
  }

  return { flags, monitors, monitorIds, namedPrune };
}
