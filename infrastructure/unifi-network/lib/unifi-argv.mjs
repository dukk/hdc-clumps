/**
 * Strict argv for unifi-network query/maintain when SSID flags or --help are used.
 * Unknown flags fail closed. --help prints usage without contacting the controller.
 */

export const UNIFI_QUERY_USAGE = [
  "Usage: hdc run infrastructure unifi-network query -- [flags]",
  "",
  "Flags:",
  "  --ssid <id-or-name>     Limit SSID output to one id or exact name; repeatable",
  "  --network <id-or-name>  Limit network output to one id or exact name; repeatable",
  "  --switch-ports          List switch ports, profiles, native networks, and clients",
  "  --device <id-or-mac>    With --switch-ports, limit output to one switch",
  "  --export-inventory      Write automated inventory sidecars",
  "  --import-port-forwards  Replace port_forwards[] from the live controller",
  "  --prune                 With --export-inventory, prune stale automated sidecars",
  "  --yes                   Skip confirmation prompts",
  "  --help, -h              Print this usage and exit",
].join("\n");

export const UNIFI_MAINTAIN_USAGE = [
  "Usage: hdc run infrastructure unifi-network maintain -- [flags]",
  "",
  "Flags:",
  "  --only ssids            Apply declared ssids[] only (skip port forwards, aliases, IP blocks)",
  "  --only networks         Apply declared networks[] only",
  "  --only ssids,networks   Apply networks first, then SSIDs",
  "  --only firewall         Apply declared firewall zones and policies only",
  "  --only networks,firewall,ssids  Apply networks, then firewall, then SSIDs",
  "  --only reservations     Apply declared fixed-IP reservations only",
  "  --only switch-ports     Apply declared switch_ports[] native networks only",
  "  --prune-reservations    Clear undeclared reservations on networks with a non-empty reservations list",
  "  --allow-lockout-risk    Allow firewall changes that may block controller, DNS, or DHCP access",
  "  --ssid <id-or-name>     Limit SSID maintain to one id or exact name; repeatable",
  "  --network <id-or-name>  Limit network maintain to one id or exact name; repeatable",
  "  --allow-readdress       Allow subnet, gateway, or VLAN changes (not on the controller network)",
  "  --dry-run               Plan only; no controller writes",
  "  --prune                 Delete undeclared live SSIDs / networks / port forwards (never protected)",
  "  --rule <id>             Limit port-forward maintain to one managed rule id",
  "  --skip-port-forwards    Skip port-forward sync",
  "  --skip-client-aliases   Skip client alias sync",
  "  --with-port-forwards    Include port-forward sync during IP-block maintain",
  "  --block <ip>            Add an IP block",
  "  --unblock <ip>          Remove an IP block",
  "  --days <n>              IP-block lifetime in days",
  "  --reason <text>         IP-block reason",
  "  --prune-expired         Drop expired IP blocks from the local ledger",
  "  --no-report             Do not write a markdown operation report",
  "  --report <path>         Override the operation report path",
  "  --help, -h              Print this usage and exit",
].join("\n");

const QUERY_VALUE_FLAGS = new Set(["ssid", "network", "device"]);
const QUERY_BOOL_FLAGS = new Set(["export-inventory", "import-port-forwards", "prune", "yes", "help", "switch-ports"]);

const MAINTAIN_VALUE_FLAGS = new Set([
  "only",
  "ssid",
  "network",
  "rule",
  "block",
  "unblock",
  "days",
  "reason",
  "report",
]);
const MAINTAIN_BOOL_FLAGS = new Set([
  "dry-run",
  "prune",
  "skip-port-forwards",
  "skip-client-aliases",
  "with-port-forwards",
  "prune-expired",
  "no-report",
  "no-discord-notify",
  "allow-readdress",
  "allow-lockout-risk",
  "prune-reservations",
  "help",
]);

/**
 * @param {string[]} argv
 * @param {Set<string>} valueFlags
 * @param {Set<string>} boolFlags
 */
function parseStrictArgv(argv, valueFlags, boolFlags) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, string>} */
  const flags = {};
  /** @type {string[]} */
  const ssids = [];
  /** @type {string[]} */
  const networks = [];
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "-h" || a === "--help") {
      help = true;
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
    const hasValue = next !== undefined && !String(next).startsWith("-");
    if (valueFlags.has(key)) {
      if (!hasValue || String(next).trim() === "") {
        errors.push(`--${key} needs a value`);
      } else {
        flags[key] = String(next);
        if (key === "ssid") ssids.push(String(next));
        if (key === "network") networks.push(String(next));
        i += 1;
      }
      continue;
    }
    if (boolFlags.has(key)) {
      if (hasValue) {
        errors.push(`--${key} takes no value (got ${JSON.stringify(String(next))})`);
        i += 1;
      }
      flags[key] = "1";
      continue;
    }
    errors.push(`unknown flag --${key}`);
  }

  return { ok: errors.length === 0, help, errors, flags, ssids, networks };
}

/**
 * @param {string[]} argv
 */
export function parseUnifiQueryArgv(argv) {
  return parseStrictArgv(argv, QUERY_VALUE_FLAGS, QUERY_BOOL_FLAGS);
}

/**
 * @param {string[]} argv
 */
export function parseUnifiMaintainArgv(argv) {
  const parsed = parseStrictArgv(argv, MAINTAIN_VALUE_FLAGS, MAINTAIN_BOOL_FLAGS);
  const onlyRaw = parsed.flags.only;
  /** @type {Set<string> | null} */
  let only = null;
  if (onlyRaw !== undefined) {
    const parts = onlyRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) {
      parsed.errors.push("--only needs a section list (ssids, networks, firewall, reservations, switch-ports)");
    } else {
      for (const part of parts) {
        if (part !== "ssids" && part !== "networks" && part !== "firewall" && part !== "reservations" && part !== "switch-ports") {
          parsed.errors.push(
            `unknown section ${JSON.stringify(part)} (expected ssids, networks, firewall, reservations, switch-ports)`,
          );
        }
      }
      only = new Set(parts);
    }
  }
  return { ...parsed, ok: parsed.errors.length === 0, only };
}

/**
 * True when argv mentions SSID-specific flags or help.
 * @param {string[]} argv
 */
export function argvTouchesSsidOrHelp(argv) {
  return argv.some(
    (a) => a === "-h" || a === "--help" || a === "--ssid" || a === "--only" || a.startsWith("--ssid=") || a.startsWith("--only="),
  );
}
