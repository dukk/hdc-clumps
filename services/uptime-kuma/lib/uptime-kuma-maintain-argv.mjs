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
  "confirm-delete",
  "confirm_delete",
]);

const VALUE_FLAGS = new Set([
  "instance",
  "system-id",
  "system_id",
  "only",
  "monitor",
  "monitor-id",
  "monitor_id",
  "monitor-action",
  "monitor_action",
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
 *   monitorAction: "pause" | "resume" | "delete" | null;
 *   actionMonitorIds: number[];
 *   confirmDelete: boolean;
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
      if (key === "monitor-action" || key === "monitor_action") {
        flags["monitor-action"] = next;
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
  const scopedMonitors = only === "monitors";
  if (only !== undefined && only !== "prune" && only !== "monitors") {
    throw new Error(`unknown --only ${JSON.stringify(only)} (supported: prune, monitors)`);
  }

  const actionRaw = flags["monitor-action"];
  const confirmDelete = flags["confirm-delete"] === "1" || flags.confirm_delete === "1";
  if (!scopedMonitors && (actionRaw !== undefined || confirmDelete)) {
    throw new Error("--monitor-action and --confirm-delete require --only monitors");
  }
  if (!scopedMonitors && monitors.length > 0 && !namedPrune) {
    throw new Error("--monitor requires --only prune or --only monitors");
  }
  if (!namedPrune && !scopedMonitors && monitorIds.length > 0) {
    throw new Error("--monitor-id requires --only prune");
  }

  if (namedPrune && monitors.length === 0 && monitorIds.length === 0) {
    throw new Error("--only prune requires --monitor <name> or --monitor-id <id>");
  }
  if (namedPrune && (monitors.length > 0 || monitorIds.length > 0) && actionRaw !== undefined) {
    throw new Error("--monitor-action requires --only monitors");
  }

  /** @type {"pause" | "resume" | "delete" | null} */
  let monitorAction = null;
  /** @type {number[]} */
  const actionMonitorIds = [];
  if (scopedMonitors) {
    if (monitorIds.length > 0) {
      throw new Error("--only monitors uses --monitor <id>[,<id>...], not --monitor-id");
    }
    if (monitors.length === 0) {
      throw new Error("--only monitors requires --monitor <id>[,<id>...]");
    }
    if (actionRaw !== "pause" && actionRaw !== "resume" && actionRaw !== "delete") {
      throw new Error("--only monitors requires --monitor-action pause|resume|delete");
    }
    monitorAction = actionRaw;
    const seen = new Set();
    for (const raw of monitors) {
      for (const part of raw.split(",")) {
        const token = part.trim();
        if (!token) continue;
        if (!/^[1-9][0-9]*$/.test(token)) {
          throw new Error(`--only monitors --monitor expects numeric ids, got ${JSON.stringify(token)}`);
        }
        const id = Number(token);
        if (!seen.has(id)) {
          seen.add(id);
          actionMonitorIds.push(id);
        }
      }
    }
    if (actionMonitorIds.length === 0) {
      throw new Error("--only monitors requires --monitor <id>[,<id>...]");
    }
    if (monitorAction === "delete" && !confirmDelete && flags["dry-run"] !== "1" && flags.dry_run !== "1") {
      throw new Error("--monitor-action delete requires --confirm-delete");
    }
  }

  return {
    flags,
    monitors,
    monitorIds,
    namedPrune,
    monitorAction,
    actionMonitorIds,
    confirmDelete,
  };
}
