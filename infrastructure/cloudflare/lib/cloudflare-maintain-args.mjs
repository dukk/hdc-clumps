/**
 * Strict argv for `cloudflare maintain`.
 * Unknown flags, stray positionals, and `--only` mistakes fail closed before any API call.
 */

/** Sections `--only` accepts. */
export const MAINTAIN_ONLY_SECTIONS = Object.freeze([
  "dns",
  "page-rules",
  "email-routing",
  "access",
]);

/** Flags that take a value. `--record` is repeatable. */
export const MAINTAIN_VALUE_FLAGS = Object.freeze(["zone", "only", "report", "record"]);

/** Boolean flags maintain reads. */
export const MAINTAIN_BOOLEAN_FLAGS = Object.freeze([
  "dry-run",
  "prune",
  "skip-dns",
  "skip-page-rules",
  "skip-email-routing",
  "skip-access",
  "no-report",
  "help",
]);

const SKIP_FLAG_FOR_SECTION = Object.freeze({
  dns: "skip-dns",
  "page-rules": "skip-page-rules",
  "email-routing": "skip-email-routing",
  access: "skip-access",
});

export const CLOUDFLARE_MAINTAIN_USAGE = [
  "Usage: hdc run infrastructure cloudflare maintain -- [flags]",
  "",
  "Flags:",
  "  --zone <name>           Limit DNS, page rules, email routing, and Access to one zone",
  "  --record <fqdn>         Exact DNS FQDN to sync; repeatable. Requires DNS-only maintain",
  "  --dry-run               Plan only; no Cloudflare writes",
  "  --prune                 Delete live managed resources that are not in config",
  "  --skip-dns              Skip DNS plan and apply",
  "  --skip-page-rules       Skip page-rule plan and apply",
  "  --skip-email-routing    Skip email-routing plan and apply",
  "  --skip-access           Skip Cloudflare Access plan and apply",
  "  --only <sections>       Comma list of dns, page-rules, email-routing, access",
  "  --no-report             Do not write a markdown operation report",
  "  --report <path>         Override the operation report path",
  "  --help, -h              Print this usage and exit",
].join("\n");

/**
 * @param {string} raw
 * @returns {{ ok: boolean, sections: Set<string> | null, errors: string[] }}
 */
export function parseOnlySections(raw) {
  const parts = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) {
    return {
      ok: false,
      sections: null,
      errors: [
        `--only needs a comma-separated section list (${MAINTAIN_ONLY_SECTIONS.join(", ")})`,
      ],
    };
  }
  /** @type {string[]} */
  const errors = [];
  for (const part of parts) {
    if (!MAINTAIN_ONLY_SECTIONS.includes(part)) {
      errors.push(
        `unknown section ${JSON.stringify(part)} (expected ${MAINTAIN_ONLY_SECTIONS.join(", ")})`
      );
    }
  }
  if (errors.length) return { ok: false, sections: null, errors };
  return { ok: true, sections: new Set(parts), errors: [] };
}

/**
 * @param {string} section
 * @param {boolean} flagSkip
 * @param {Set<string> | null} only
 */
export function maintainSectionEnabled(section, flagSkip, only) {
  if (only && !only.has(section)) return false;
  return !flagSkip;
}

/**
 * Reject unknown flags, stray positionals, value flags without a value, and boolean flags given a value.
 * `-h` is treated as `--help`.
 * @param {string[]} argv
 * @returns {{
 *   ok: boolean;
 *   help: boolean;
 *   errors: string[];
 *   zone: string | undefined;
 *   records: string[];
 *   prune: boolean;
 *   skipDns: boolean;
 *   skipPageRules: boolean;
 *   skipEmailRouting: boolean;
 *   skipAccess: boolean;
 *   only: Set<string> | null;
 *   dryRun: boolean;
 *   noReport: boolean;
 *   reportPath: string | undefined;
 * }}
 */
export function parseCloudflareMaintainArgv(argv) {
  const values = new Set(MAINTAIN_VALUE_FLAGS);
  const bools = new Set(MAINTAIN_BOOLEAN_FLAGS);
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, string>} */
  const flags = {};
  /** @type {string | null} */
  let onlyRaw = null;
  /** @type {string[]} */
  const records = [];
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "-h" || a === "--help") {
      help = true;
      continue;
    }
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
    const hasValue = next !== undefined && !String(next).startsWith("-");
    if (values.has(key)) {
      if (!hasValue || String(next).trim() === "") {
        errors.push(`--${key} needs a value`);
      } else {
        flags[key] = String(next);
        if (key === "only") {
          if (onlyRaw !== null) errors.push("duplicate --only");
          onlyRaw = String(next);
        }
        if (key === "record") records.push(String(next));
        i += 1;
      }
      continue;
    }
    if (bools.has(key)) {
      if (hasValue) {
        errors.push(`--${key} takes no value (got ${JSON.stringify(String(next))})`);
        i += 1;
      }
      flags[key] = "1";
      continue;
    }
    errors.push(`unknown flag --${key}`);
  }

  /** @type {Set<string> | null} */
  let only = null;
  if (onlyRaw !== null) {
    const parsed = parseOnlySections(onlyRaw);
    if (!parsed.ok) errors.push(...parsed.errors);
    else only = parsed.sections;
  }

  if (only) {
    for (const section of only) {
      const skip = SKIP_FLAG_FOR_SECTION[section];
      if (skip && flags[skip] === "1") {
        errors.push(`--${skip} conflicts with --only ${section}`);
      }
    }
  }

  if (records.length) {
    const skipDns = flags["skip-dns"] === "1";
    const onlyDns = Boolean(only && only.size === 1 && only.has("dns"));
    const skipOthers =
      flags["skip-page-rules"] === "1" &&
      flags["skip-email-routing"] === "1" &&
      flags["skip-access"] === "1";
    if (skipDns || (only && !only.has("dns"))) {
      errors.push("--record requires DNS maintain; do not combine it with --skip-dns or --only that omits dns");
    } else if (!onlyDns && !skipOthers) {
      errors.push(
        "--record can change DNS only; add --only dns (or --skip-page-rules --skip-email-routing --skip-access)"
      );
    }
  }

  return {
    ok: errors.length === 0,
    help,
    errors,
    zone: flags.zone,
    records,
    prune: flags.prune === "1",
    skipDns: flags["skip-dns"] === "1",
    skipPageRules: flags["skip-page-rules"] === "1",
    skipEmailRouting: flags["skip-email-routing"] === "1",
    skipAccess: flags["skip-access"] === "1",
    only,
    dryRun: flags["dry-run"] === "1",
    noReport: flags["no-report"] === "1",
    reportPath: flags.report,
  };
}
