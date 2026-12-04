/**
 * `maintain --sync-config`: push hdc-private `defaults.grok_voice.outbound_allowlist[]` into the LXC's
 * SQLite outbound allowlist through `grok-voice-cli` over SSH (configure.ssh key).
 *
 * Add-only: lists the DB allowlist first and skips patterns that already exist (the CLI's allowlist:add is
 * INSERT OR REPLACE, so re-adding would overwrite the note and created_at). Never removes entries, never
 * restarts the service, never writes the env file, never touches allowed_callers. --dry-run makes no SSH
 * connection at all.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Same rule as grok-voice `isValidPattern`: +E164 or +prefix*. */
export const PATTERN_RE = /^\+\d{1,15}\*?$/;
export const NOTE_MAX = 120;
/** Printable text only (no control chars); a leading "-" would be read as a CLI flag. @param {string} n */
export function isSafeNote(n) {
  return n.length <= NOTE_MAX && !/[\u0000-\u001f\u007f]/.test(n) && !n.startsWith("-");
}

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

/**
 * Validate `outbound_allowlist` entries ({pattern, note?}). Invalid entries are reported, not sent.
 * @param {unknown} raw
 * @returns {{ entries: { pattern: string; note: string | null }[]; errors: string[] }}
 */
export function normalizeAllowlist(raw) {
  /** @type {{ pattern: string; note: string | null }[]} */
  const entries = [];
  /** @type {string[]} */
  const errors = [];
  if (raw === undefined || raw === null) return { entries, errors };
  if (!Array.isArray(raw)) return { entries, errors: ["outbound_allowlist must be an array"] };
  const seen = new Set();
  raw.forEach((e, i) => {
    if (!isObject(e)) return errors.push(`outbound_allowlist[${i}] must be an object {pattern, note?}`);
    const pattern = typeof e.pattern === "string" ? e.pattern.trim() : "";
    if (!PATTERN_RE.test(pattern)) return errors.push(`outbound_allowlist[${i}].pattern must be +E164 or +prefix*`);
    let note = null;
    if (e.note !== undefined && e.note !== null) {
      if (typeof e.note !== "string") return errors.push(`outbound_allowlist[${i}].note must be a string`);
      const n = e.note.trim();
      if (n.length > NOTE_MAX) return errors.push(`outbound_allowlist[${i}].note longer than ${NOTE_MAX} chars`);
      if (!isSafeNote(n)) return errors.push(`outbound_allowlist[${i}].note has control chars or starts with "-"`);
      note = n || null;
    }
    if (seen.has(pattern)) return errors.push(`outbound_allowlist[${i}].pattern duplicates an earlier entry`);
    seen.add(pattern);
    entries.push({ pattern, note });
  });
  return { entries, errors };
}

/** Remote command: `grok-voice-cli allowlist:list` (read-only). */
export function buildListCommand() {
  return "grok-voice-cli allowlist:list";
}

/**
 * Remote command for one entry. Re-validates so a caller can't bypass normalizeAllowlist.
 * @param {{ pattern: string; note: string | null }} entry
 */
export function buildAddCommand(entry) {
  if (!PATTERN_RE.test(entry.pattern)) throw new Error("invalid pattern");
  const parts = ["grok-voice-cli", "allowlist:add", shQuote(entry.pattern)];
  if (entry.note) {
    if (!isSafeNote(entry.note)) throw new Error("invalid note");
    parts.push("--note", shQuote(entry.note));
  }
  return parts.join(" ");
}

/**
 * Parse `allowlist:list` stdout (`{ env: string[], db: [{pattern, note, created_at}] }`) or the
 * `allowlist:add` stdout (a bare db array).
 * @param {string} stdout
 * @returns {{ db: Map<string, string | null>; env: Set<string> } | null}
 */
export function parseAllowlistOutput(stdout) {
  const text = String(stdout ?? "");
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  let j;
  try {
    j = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const dbRows = Array.isArray(j) ? j : isObject(j) && Array.isArray(j.db) ? j.db : null;
  if (!dbRows) return null;
  const db = new Map();
  for (const r of dbRows) if (isObject(r) && typeof r.pattern === "string") db.set(r.pattern, typeof r.note === "string" ? r.note : null);
  const env = new Set(isObject(j) && Array.isArray(j.env) ? j.env.map(String) : []);
  return { db, env };
}

/**
 * @param {{ pattern: string; note: string | null }[]} entries
 * @param {Map<string, string | null>} existing DB patterns -> note
 */
export function planSync(entries, existing) {
  const toAdd = [];
  const skipped = [];
  for (const e of entries) {
    if (existing.has(e.pattern)) {
      const cur = existing.get(e.pattern) ?? null;
      skipped.push({ pattern: e.pattern, reason: "already in db", ...(cur !== e.note ? { note_differs: true } : {}) });
    } else toAdd.push(e);
  }
  return { toAdd, skipped };
}

/** @param {string[]} args */
function defaultSsh(args) {
  const r = spawnSync("ssh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error?.message };
}

/** Keep stderr short; it never contains tokens (the CLI only prints JSON lists or usage). @param {string} s */
function brief(s) {
  return String(s ?? "").trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300);
}

/**
 * @param {{
 *   deployment: Record<string, unknown>;
 *   svc: Record<string, unknown>;
 *   dryRun: boolean;
 *   ssh?: (args: string[]) => { status: number | null; stdout: string; stderr: string; error?: string };
 *   keyExists?: (p: string) => boolean;
 * }} o
 */
export function syncConfigToLxc(o) {
  const dep = o.deployment;
  const systemId = String(dep.system_id ?? "");
  const { entries, errors } = normalizeAllowlist(o.svc.outbound_allowlist);
  const base = { system_id: systemId, dry_run: o.dryRun, configured: entries.length };
  if (errors.length) return { ok: false, ...base, message: "invalid outbound_allowlist; nothing sent", errors };
  if (!entries.length) return { ok: true, ...base, message: "defaults.grok_voice.outbound_allowlist empty or unset; nothing to do", added: [], skipped: [] };

  const sshCfg = isObject(dep.configure) && isObject(dep.configure.ssh) ? dep.configure.ssh : {};
  const host = typeof sshCfg.host === "string" ? sshCfg.host : "";
  const user = typeof sshCfg.user === "string" && sshCfg.user ? sshCfg.user : "root";
  const key = typeof sshCfg.key === "string" && sshCfg.key ? expandHome(sshCfg.key) : "";
  if (!host) return { ok: false, ...base, message: "configure.ssh.host missing" };
  if (!/^[A-Za-z0-9._-]+$/.test(host) || !/^[A-Za-z0-9._-]+$/.test(user)) return { ok: false, ...base, message: "configure.ssh host/user has unexpected characters" };

  if (o.dryRun) {
    return {
      ok: true,
      ...base,
      message: "dry-run: no SSH; patterns already in the DB are skipped at apply time (listed first)",
      would_run: [buildListCommand(), ...entries.map(buildAddCommand)],
      would_add: entries,
    };
  }

  const keyExists = o.keyExists ?? existsSync;
  if (key && !keyExists(key)) return { ok: false, ...base, message: `ssh key not found: ${sshCfg.key}` };
  const ssh = o.ssh ?? defaultSsh;
  const sshBase = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(key ? ["-i", key] : []), `${user}@${host}`];

  const lr = ssh([...sshBase, buildListCommand()]);
  if (lr.status !== 0) return { ok: false, ...base, failed_step: "allowlist:list", status: lr.status, error: lr.error || brief(lr.stderr) };
  const listed = parseAllowlistOutput(lr.stdout);
  if (!listed) return { ok: false, ...base, failed_step: "allowlist:list", error: "could not parse allowlist:list JSON" };

  const { toAdd, skipped } = planSync(entries, listed.db);
  const added = [];
  for (const e of toAdd) {
    const ar = ssh([...sshBase, buildAddCommand(e)]);
    if (ar.status !== 0) return { ok: false, ...base, failed_step: `allowlist:add ${e.pattern}`, status: ar.status, error: ar.error || brief(ar.stderr), added, skipped };
    const after = parseAllowlistOutput(ar.stdout);
    if (!after || !after.db.has(e.pattern)) return { ok: false, ...base, failed_step: `allowlist:add ${e.pattern}`, error: "pattern not in the DB list after add", added, skipped };
    added.push({ pattern: e.pattern, note: e.note, ...(listed.env.has(e.pattern) ? { also_in_env: true } : {}) });
  }
  return { ok: true, ...base, added, skipped };
}
