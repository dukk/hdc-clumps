/**
 * `maintain --sync-env`: add-only sync of a WHITELISTED set of managed keys (the operator-console UI_* keys)
 * into the LXC's `/etc/grok-voice/grok-voice.env` over SSH (configure.ssh key).
 *
 * Rules (enforced here, covered by tests):
 * - Only keys in MANAGED_KEYS are ever touched. Every other line (comments, blanks, other keys) is kept
 *   byte-for-byte, in order. Nothing is removed.
 * - A key is rewritten only when its value differs; an absent key is appended. Unchanged => no write at all.
 * - Values are written literally (no quoting, no `$` expansion by us). The hash contains `$`; systemd's
 *   EnvironmentFile keeps it as-is. Values with whitespace, quotes, backslashes or control chars are refused.
 * - The file is backed up first (`cp -p`, same mode/owner), the new content is written to a temp file that
 *   copies mode+owner from the original, then renamed into place.
 * - Values travel on ssh STDIN only (never argv, never logs). Output and errors carry key names and
 *   changed/unchanged only. --dry-run makes no SSH connection unless --read-host is also given, in which case
 *   it performs one read-only `cat` and still prints no values.
 * - Never restarts unless `restart: true` is passed (CLI: `--restart`), and then only when something changed.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Keys this script may ever write. Anything else in config or a secrets file is ignored/rejected. */
export const MANAGED_KEYS = Object.freeze(["UI_USERNAME", "UI_PASSWORD_HASH", "UI_TOTP_SECRET", "UI_SESSION_SECRET", "UI_TRANSFER_NUMBER"]);
/** Keys whose values are secrets (must come from a secret source, never from config). */
export const SECRET_KEYS = Object.freeze(["UI_PASSWORD_HASH", "UI_TOTP_SECRET", "UI_SESSION_SECRET"]);
/** Literal-safe value: no whitespace, quotes, backslashes, `#`, or control chars. `$` is allowed. */
export const VALUE_RE = /^[A-Za-z0-9+/=_.,:@$%^~-]{1,512}$/;
/** Remote env file path: absolute, conservative charset. */
export const ENV_PATH_RE = /^\/[A-Za-z0-9._/-]{1,200}$/;
export const DEFAULT_ENV_FILE = "/etc/grok-voice/grok-voice.env";
export const MANAGED_HEADER = "# --- managed by hdc: grok-voice maintain --sync-env (UI_* keys) ---";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** @param {string} p */
function expandHome(p) {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/** POSIX single-quote a word for the remote shell. @param {string} s */
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** @param {string} v */
function digest(v) {
  return createHash("sha256").update(v).digest("hex");
}

/**
 * Validate `defaults.grok_voice.managed_env`:
 *   { plain: { UI_USERNAME: "justin", UI_TRANSFER_NUMBER: "+1..." },
 *     secret_vault_keys: { UI_PASSWORD_HASH: "HDC_...", UI_TOTP_SECRET: "HDC_...", UI_SESSION_SECRET: "HDC_..." } }
 * Plain values are non-secret config and are committed in hdc-private. Secret keys are REFERENCES only.
 * @param {unknown} raw
 * @returns {{ plain: Record<string, string>; secretRefs: Record<string, string>; errors: string[] }}
 */
export function normalizeManagedEnv(raw) {
  /** @type {Record<string, string>} */
  const plain = {};
  /** @type {Record<string, string>} */
  const secretRefs = {};
  /** @type {string[]} */
  const errors = [];
  if (raw === undefined || raw === null) return { plain, secretRefs, errors };
  if (!isObject(raw)) return { plain, secretRefs, errors: ["managed_env must be an object"] };
  const p = raw.plain ?? {};
  if (!isObject(p)) errors.push("managed_env.plain must be an object");
  else {
    for (const [k, v] of Object.entries(p)) {
      if (!MANAGED_KEYS.includes(k)) errors.push(`managed_env.plain.${k} is not a managed key`);
      else if (SECRET_KEYS.includes(k)) errors.push(`managed_env.plain.${k} is a secret; use secret_vault_keys (references only)`);
      else if (typeof v !== "string" || !VALUE_RE.test(v)) errors.push(`managed_env.plain.${k} has an unsupported value`);
      else plain[k] = v;
    }
  }
  const s = raw.secret_vault_keys ?? {};
  if (!isObject(s)) errors.push("managed_env.secret_vault_keys must be an object");
  else {
    for (const [k, v] of Object.entries(s)) {
      if (!SECRET_KEYS.includes(k)) errors.push(`managed_env.secret_vault_keys.${k} is not a managed secret key`);
      else if (typeof v !== "string" || !/^HDC_[A-Z0-9_]{1,80}$/.test(v)) errors.push(`managed_env.secret_vault_keys.${k} must be an HDC_* vault key name`);
      else secretRefs[k] = v;
    }
  }
  return { plain, secretRefs, errors };
}

/**
 * Read only whitelisted `KEY=VALUE` lines from a secrets file (e.g. the `grok-voice-cli ui:enroll` output).
 * Comment lines (which in that file include the otpauth URI and the password) are never read.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseSecretsFile(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && MANAGED_KEYS.includes(m[1])) out[m[1]] = m[2];
  }
  return out;
}

/**
 * Resolve the desired values. Secret order: --env-file, then process env `HDC_*` (clump .env), then hdc vault
 * (only consulted for keys still missing). Returns key names and source labels, never values, in `report`.
 * @param {{
 *   plain: Record<string, string>;
 *   secretRefs: Record<string, string>;
 *   fileValues?: Record<string, string>;
 *   env?: Record<string, string | undefined>;
 *   readVault?: () => Promise<Record<string, unknown> | null | undefined>;
 * }} o
 * @returns {Promise<{ values: Record<string, string>; report: { key: string; source: string }[]; missing: string[]; invalid: string[] }>}
 */
export async function resolveDesired(o) {
  /** @type {Record<string, string>} */
  const values = { ...o.plain };
  /** @type {{ key: string; source: string }[]} */
  const report = Object.keys(o.plain).map((key) => ({ key, source: "config" }));
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const invalid = [];
  const file = o.fileValues ?? {};
  const env = o.env ?? {};
  /** @type {Record<string, unknown> | null | undefined} */
  let vaultData;
  let vaultTried = false;
  for (const key of SECRET_KEYS) {
    const ref = o.secretRefs[key];
    // A secrets file may also supply UI_USERNAME/UI_TRANSFER_NUMBER, but config `plain` wins when set.
    let v = typeof file[key] === "string" && file[key] ? file[key] : "";
    let source = v ? "env-file" : "";
    if (!v && ref && typeof env[ref] === "string" && String(env[ref]).trim()) {
      v = String(env[ref]).trim();
      source = `env:${ref}`;
    }
    if (!v && ref && o.readVault) {
      if (!vaultTried) {
        vaultTried = true;
        try {
          vaultData = await o.readVault();
        } catch {
          vaultData = null;
        }
      }
      const raw = vaultData?.[ref];
      if (typeof raw === "string" && raw.trim()) {
        v = raw.trim();
        source = `vault:${ref}`;
      }
    }
    if (!ref && !file[key]) continue; // key not configured for management
    if (!v) missing.push(key);
    else if (!VALUE_RE.test(v)) invalid.push(key);
    else {
      values[key] = v;
      report.push({ key, source });
    }
  }
  if (typeof file.UI_USERNAME === "string" && !("UI_USERNAME" in values) && VALUE_RE.test(file.UI_USERNAME)) {
    values.UI_USERNAME = file.UI_USERNAME;
    report.push({ key: "UI_USERNAME", source: "env-file" });
  }
  return { values, report, missing, invalid };
}

/**
 * Compute the new file text. Only managed keys change; everything else is preserved verbatim.
 * The effective occurrence of a key is the LAST one (systemd EnvironmentFile semantics).
 * @param {string} currentText
 * @param {Record<string, string>} desired managed key -> value
 * @returns {{ newText: string; results: { key: string; status: "added" | "updated" | "unchanged" }[]; changed: boolean; duplicates: string[] }}
 */
export function planEnvSync(currentText, desired) {
  const text = String(currentText ?? "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const hadFinalNewline = text.length === 0 || text.endsWith("\n");
  const lines = text.length ? text.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "" && hadFinalNewline) lines.pop();
  /** @type {Map<string, number[]>} */
  const at = new Map();
  lines.forEach((l, i) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(l);
    if (m && MANAGED_KEYS.includes(m[1])) at.set(m[1], [...(at.get(m[1]) ?? []), i]);
  });
  const results = [];
  const duplicates = [];
  const toAppend = [];
  for (const key of MANAGED_KEYS) {
    if (!(key in desired)) continue;
    const want = desired[key];
    const idx = at.get(key);
    if (!idx) {
      toAppend.push(`${key}=${want}`);
      results.push({ key, status: /** @type {const} */ ("added") });
      continue;
    }
    if (idx.length > 1) duplicates.push(key);
    const last = idx[idx.length - 1];
    const cur = lines[last].slice(key.length + 1);
    if (cur === want) results.push({ key, status: /** @type {const} */ ("unchanged") });
    else {
      lines[last] = `${key}=${want}`;
      results.push({ key, status: /** @type {const} */ ("updated") });
    }
  }
  if (toAppend.length) {
    if (!lines.some((l) => l === MANAGED_HEADER)) {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      lines.push(MANAGED_HEADER);
    }
    lines.push(...toAppend);
  }
  const changed = results.some((r) => r.status !== "unchanged");
  const newText = changed ? lines.join(eol) + eol : text;
  return { newText, results, changed, duplicates };
}

/**
 * Check that a rewrite touched only managed lines (used before writing and after read-back).
 * @param {string} before
 * @param {string} after
 */
export function onlyManagedLinesChanged(before, after) {
  const strip = (/** @type {string} */ t) =>
    String(t ?? "")
      .split(/\r?\n/)
      .filter((l) => l !== "" && l !== MANAGED_HEADER && !(MANAGED_KEYS.some((k) => l.startsWith(`${k}=`))));
  const a = strip(before);
  const b = strip(after);
  return a.length === b.length && a.every((l, i) => l === b[i]);
}

/** @param {string} envFile */
export function buildReadCommand(envFile) {
  if (!ENV_PATH_RE.test(envFile)) throw new Error("invalid env file path");
  return `cat -- ${shQuote(envFile)}`;
}

/**
 * Remote write: new content arrives on STDIN. Backs up first with `cp -p`, copies mode+owner onto the temp
 * file, then renames. Prints `backup=<path>` only.
 * @param {string} envFile
 */
export function buildWriteCommand(envFile) {
  if (!ENV_PATH_RE.test(envFile)) throw new Error("invalid env file path");
  const f = shQuote(envFile);
  return [
    "set -eu",
    `f=${f}`,
    't="$f.hdc-new.$$"',
    'b="$f.bak-$(date +%Y%m%d%H%M%S)"',
    "trap 'rm -f -- \"$t\"' EXIT",
    '[ -f "$f" ]',
    'cp -p -- "$f" "$b"',
    "umask 077",
    'cat > "$t"',
    'chown --reference="$f" -- "$t"',
    'chmod --reference="$f" -- "$t"',
    'mv -f -- "$t" "$f"',
    'echo "backup=$b"',
  ].join("; ");
}

export const RESTART_COMMAND = "systemctl restart grok-voice && sleep 2 && systemctl is-active grok-voice";

/**
 * @param {string[]} args
 * @param {string} [input]
 */
function defaultSsh(args, input) {
  const r = spawnSync("ssh", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error?.message };
}

/** Short, value-free error text: first stderr line only, capped, with ssh-sourced content never echoed from stdin. @param {string} s */
function brief(s) {
  return String(s ?? "").trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 160) ?? "";
}

/**
 * @param {{
 *   deployment: Record<string, unknown>;
 *   svc: Record<string, unknown>;
 *   desired: Record<string, string>;
 *   dryRun: boolean;
 *   readHost?: boolean;
 *   restart?: boolean;
 *   ssh?: (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string; error?: string };
 *   keyExists?: (p: string) => boolean;
 * }} o
 */
export function syncEnvToLxc(o) {
  const dep = o.deployment;
  const systemId = String(dep.system_id ?? "");
  const keys = Object.keys(o.desired).filter((k) => MANAGED_KEYS.includes(k));
  const envFile = typeof o.svc.env_file === "string" && o.svc.env_file ? o.svc.env_file : DEFAULT_ENV_FILE;
  const base = { system_id: systemId, dry_run: o.dryRun, env_file: envFile, keys };
  if (!keys.length) return { ok: true, ...base, message: "no managed_env keys configured; nothing to do", restart_needed: false };
  if (!ENV_PATH_RE.test(envFile)) return { ok: false, ...base, message: "grok_voice.env_file has unexpected characters" };
  for (const k of keys) if (!VALUE_RE.test(o.desired[k])) return { ok: false, ...base, message: `value for ${k} is not literal-safe; nothing sent` };

  const sshCfg = isObject(dep.configure) && isObject(dep.configure.ssh) ? dep.configure.ssh : {};
  const host = typeof sshCfg.host === "string" ? sshCfg.host : "";
  const user = typeof sshCfg.user === "string" && sshCfg.user ? sshCfg.user : "root";
  const key = typeof sshCfg.key === "string" && sshCfg.key ? expandHome(sshCfg.key) : "";
  if (!host) return { ok: false, ...base, message: "configure.ssh.host missing" };
  if (!/^[A-Za-z0-9._-]+$/.test(host) || !/^[A-Za-z0-9._-]+$/.test(user)) return { ok: false, ...base, message: "configure.ssh host/user has unexpected characters" };

  if (o.dryRun && !o.readHost) {
    return {
      ok: true,
      ...base,
      message: "dry-run: no SSH, nothing read or written. Re-run with --read-host for a read-only changed/unchanged comparison",
      would_set: keys.map((k) => ({ key: k, status: "set-if-differs" })),
      restart_needed: "unknown (no host read)",
      would_run: [buildReadCommand(envFile), "<backup + write new env on stdin>", ...(o.restart ? [RESTART_COMMAND] : [])],
    };
  }

  const keyExists = o.keyExists ?? existsSync;
  if (key && !keyExists(key)) return { ok: false, ...base, message: `ssh key not found: ${sshCfg.key}` };
  const ssh = o.ssh ?? defaultSsh;
  const sshBase = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(key ? ["-i", key] : []), `${user}@${host}`];

  const rd = ssh([...sshBase, buildReadCommand(envFile)]);
  if (rd.status !== 0) return { ok: false, ...base, failed_step: "read env file", status: rd.status, error: rd.error || brief(rd.stderr) };
  const plan = planEnvSync(rd.stdout, o.desired);
  const summary = { results: plan.results, duplicates_in_file: plan.duplicates };
  if (!onlyManagedLinesChanged(rd.stdout, plan.newText)) return { ok: false, ...base, ...summary, message: "internal check failed: a non-managed line would change; nothing written" };
  const restartNeeded = plan.changed;
  if (o.dryRun) return { ok: true, ...base, ...summary, message: "dry-run: read-only host read, nothing written", restart_needed: restartNeeded };
  if (!plan.changed) {
    return { ok: true, ...base, ...summary, message: "all managed keys already match; nothing written", restart_needed: false, restarted: false };
  }

  const wr = ssh([...sshBase, buildWriteCommand(envFile)], plan.newText);
  if (wr.status !== 0) return { ok: false, ...base, ...summary, failed_step: "backup+write env file", status: wr.status, error: wr.error || brief(wr.stderr) };
  const backup = /^backup=(\/[A-Za-z0-9._/-]+)$/m.exec(wr.stdout)?.[1] ?? null;

  const vr = ssh([...sshBase, buildReadCommand(envFile)]);
  if (vr.status !== 0) return { ok: false, ...base, ...summary, backup, failed_step: "verify read-back", error: vr.error || brief(vr.stderr) };
  const mismatched = keys.filter((k) => {
    const re = new RegExp(`^${k}=(.*)$`, "gm");
    let last = null;
    for (const m of vr.stdout.matchAll(re)) last = m[1];
    return last === null || digest(last) !== digest(o.desired[k]);
  });
  if (mismatched.length || !onlyManagedLinesChanged(rd.stdout, vr.stdout)) {
    return { ok: false, ...base, ...summary, backup, failed_step: "verify read-back", message: "read-back mismatch", mismatched_keys: mismatched, rollback: backup ? `cp -p ${backup} ${envFile}` : null };
  }

  let restarted = false;
  if (o.restart) {
    const rs = ssh([...sshBase, RESTART_COMMAND]);
    if (rs.status !== 0) return { ok: false, ...base, ...summary, backup, restart_needed: true, failed_step: "restart grok-voice", error: rs.error || brief(rs.stderr || rs.stdout) };
    restarted = /^active$/m.test(rs.stdout);
    if (!restarted) return { ok: false, ...base, ...summary, backup, restart_needed: true, failed_step: "restart grok-voice", error: "service not active after restart" };
  }
  return { ok: true, ...base, ...summary, backup, restart_needed: restartNeeded && !restarted, restarted };
}

/** Convenience: read a secrets file path (ignores a missing optional path). @param {string | undefined} p */
export function readSecretsFile(p) {
  if (!p) return {};
  if (!existsSync(p)) throw new Error(`env file not found: ${p}`);
  return parseSecretsFile(readFileSync(p, "utf8"));
}
