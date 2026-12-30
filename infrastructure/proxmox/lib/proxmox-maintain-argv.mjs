/**
 * Strict argv for `proxmox maintain`.
 * Unknown flags, stray positionals, value flags without a value, and boolean flags given a value
 * fail closed. A typo must not fall through into a live maintain.
 */

/** Scopes `--only` accepts. Anything else is an error. */
export const MAINTAIN_ONLY_SCOPES = Object.freeze(["ha", "storage", "pvestatd", "access", "power", "startup"]);

/** Flags that take a value. */
export const MAINTAIN_VALUE_FLAGS = Object.freeze([
  "report",
  "regenerate-service-token",
  "regenerate-service-password",
  "guest-rootfs-threshold",
  "guest-rootfs-increment-gb",
  "only",
  "node",
  "vmid",
  "disk",
  "temp-storage",
  "min-overmap-pct",
  "min-overmap-gib",
  "since-days",
  "min-free-pct",
  "storage",
  "task-timeout-min",
  "target-host",
  "target-storage",
  "timeout",
  "power",
  "ipconfig0",
  "system-id",
  "hostname",
  "vault-key",
  "ciuser",
  "nameserver",
  "searchdomain",
  "cloudinit-storage",
]);

/** Boolean flags maintain or its early-exit paths actually read. */
export const MAINTAIN_BOOLEAN_FLAGS = Object.freeze([
  "dry-run",
  "no-download",
  "no-build-qemu",
  "no-prune",
  "skip-storage",
  "skip-backups",
  "skip-backup-verify",
  "skip-notifications",
  "skip-replication",
  "skip-ha",
  "skip-startup",
  "skip-guest-tags",
  "skip-local-lvm",
  "skip-api-token",
  "skip-service-accounts",
  "skip-ssh-keys",
  "skip-os-updates",
  "skip-load-report",
  "skip-oem-license",
  "skip-guest-agent",
  "expand-guest-rootfs",
  "skip-host-firewall",
  "skip-guest-firewall",
  "skip-mail-relay",
  "skip-templates",
  "skip-pvestatd",
  "skip-access",
  "no-report",
  "no-discord-notify",
  "thin-overmap",
  "apply",
  "allow-ct",
  "backups",
  "backup-now",
  "migrate",
  "repair-console",
  "regen-cloudinit",
  "rotate-lxc-root",
  "resume",
  "online",
  "force-stop",
]);

/** Early-exit modes. They do not combine with `--only`. */
const EARLY_EXIT_FLAGS = Object.freeze([
  "thin-overmap",
  "backups",
  "migrate",
  "repair-console",
  "regen-cloudinit",
  "rotate-lxc-root",
]);

const SKIP_FLAG_FOR_SCOPE = Object.freeze({
  ha: "skip-ha",
  storage: "skip-storage",
  pvestatd: "skip-pvestatd",
  access: "skip-access",
  startup: "skip-startup",
});

/** Scopes that accept `--vmid`. */
const VMID_SCOPES = Object.freeze(["power", "startup"]);

export const PROXMOX_MAINTAIN_USAGE =
  "hdc run infrastructure proxmox maintain -- " +
  "[--dry-run] [--only ha|storage|pvestatd|access|power|startup[,…]] [--no-prune] [--no-discord-notify] [--no-report] " +
  "[--skip-ha] [--skip-storage] [--skip-pvestatd] [--skip-access] [--skip-* …]";

/**
 * @param {string} raw
 * @returns {{ ok: boolean, scopes: Set<string> | null, errors: string[] }}
 */
export function parseOnlyScopes(raw) {
  const parts = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) {
    return {
      ok: false,
      scopes: null,
      errors: ["--only needs a comma-separated scope list (ha, storage, pvestatd, access, power, startup)"],
    };
  }
  /** @type {string[]} */
  const errors = [];
  for (const part of parts) {
    if (!MAINTAIN_ONLY_SCOPES.includes(part)) {
      errors.push(
        `unknown scope ${JSON.stringify(part)} (expected ${MAINTAIN_ONLY_SCOPES.join(", ")})`,
      );
    }
  }
  if (errors.length) return { ok: false, scopes: null, errors };
  return { ok: true, scopes: new Set(parts), errors: [] };
}

/**
 * Reject unknown flags, stray positionals, value flags without a value, and boolean flags given a value.
 * @param {string[]} argv
 * @returns {{ ok: boolean, errors: string[], only: Set<string> | null }}
 */
export function validateProxmoxMaintainArgv(argv) {
  const values = new Set(MAINTAIN_VALUE_FLAGS);
  const bools = new Set(MAINTAIN_BOOLEAN_FLAGS);
  /** @type {string[]} */
  const errors = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string | null} */
  let onlyRaw = null;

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
        if (key === "only") {
          if (onlyRaw !== null) errors.push("duplicate --only");
          onlyRaw = String(next);
        }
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

  /** @type {Set<string> | null} */
  let only = null;
  if (onlyRaw !== null) {
    const parsed = parseOnlyScopes(onlyRaw);
    if (!parsed.ok) errors.push(...parsed.errors);
    else only = parsed.scopes;
  }

  if (only) {
    for (const early of EARLY_EXIT_FLAGS) {
      if (seen.has(early)) errors.push(`--${early} cannot be combined with --only`);
    }
    for (const scope of only) {
      const skip = SKIP_FLAG_FOR_SCOPE[scope];
      if (skip && seen.has(skip)) errors.push(`--${skip} conflicts with --only ${scope}`);
    }
    if (seen.has("vmid")) {
      for (const scope of only) {
        if (!VMID_SCOPES.includes(scope)) {
          errors.push(`--vmid is not supported with --only ${scope}`);
        }
      }
    }
    if (only.has("power") && !seen.has("vmid")) errors.push("--only power requires --vmid");
    if (only.has("power") && !seen.has("power")) errors.push("--only power requires --power shutdown|start");
  }

  if (seen.has("power") && !(only && only.has("power"))) {
    errors.push("--power requires --only power");
  }
  if (seen.has("force-stop") && !(only && only.has("power"))) {
    errors.push("--force-stop requires --only power");
  }
  if (seen.has("online") && !seen.has("migrate")) errors.push("--online requires --migrate");
  if (seen.has("target-storage") && !seen.has("migrate")) errors.push("--target-storage requires --migrate");
  if (seen.has("timeout") && !seen.has("migrate") && !(only && only.has("power"))) {
    errors.push("--timeout requires --migrate or --only power");
  }
  if (seen.has("power")) {
    const idx = argv.indexOf("--power");
    const value = idx >= 0 ? argv[idx + 1] : "";
    if (value !== "shutdown" && value !== "start") {
      errors.push("--power must be shutdown or start");
    }
  }

  return { ok: errors.length === 0, errors, only };
}

/**
 * @param {string} step
 * @param {boolean} flagSkip
 * @param {Set<string> | null} only
 */
export function maintainStepSkipped(step, flagSkip, only) {
  if (only && !only.has(step)) return true;
  return Boolean(flagSkip);
}

/**
 * Prune only objects in the selected scope. `--no-prune` wins.
 * With no `--only`, prune stays on for every step that already pruned (unless `--no-prune`).
 * @param {string} step
 * @param {{ only?: Set<string> | null, noPrune?: boolean }} [opts]
 */
export function maintainPruneEnabled(step, opts = {}) {
  if (opts.noPrune) return false;
  const only = opts.only ?? null;
  if (only && !only.has(step)) return false;
  return true;
}

/**
 * Dry-run never posts to Discord or any other notifier. `--no-discord-notify` also skips.
 * @param {{ dryRun?: boolean, flags?: { dryRun?: boolean, noDiscordNotify?: boolean } } | null | undefined} ctx
 */
export function maintainReportShouldNotify(ctx) {
  if (!ctx || typeof ctx !== "object") return false;
  if (ctx.dryRun === true) return false;
  const flags = ctx.flags;
  if (flags && typeof flags === "object") {
    if (flags.dryRun === true) return false;
    if (flags.noDiscordNotify === true) return false;
  }
  return true;
}
