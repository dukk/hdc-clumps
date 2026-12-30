/**
 * Skip one ACME host that is switched off during a TSIG rotation.
 * The reachability check uses the configured SSH user once. It does not fall back to root.
 */
import { spawnSync } from "node:child_process";
import { devNull } from "node:os";

export const SKIP_ACME_HOST_CONNECT_TIMEOUT_SEC = 3;
/** Spawn timeout is longer than ConnectTimeout so a slow ssh start is not treated as a hang. */
export const SKIP_ACME_HOST_SPAWN_TIMEOUT_MS = 10000;

export const SKIPPED_ACME_HOST_WARNING =
  "A skipped host may still hold the old key, so its certificate renewals can fail once the old key is retired, until nginx-waf maintain rewrites its credential files.";

/**
 * A spawn timeout is not a connect result. ConnectTimeout ends an off host first.
 * @param {{ error?: { code?: string, message?: string } | null }} result
 */
export function sshProbeSpawnTimedOut(result) {
  return result?.error?.code === "ETIMEDOUT";
}

/**
 * Only a connect-stage failure counts as switched off:
 * `connect to host ... port N: Connection timed out|Connection refused|No route to host|Network is unreachable`.
 * A failure after TCP connect, including banner exchange, kex, or a reset, means the host is on.
 * A spawn timeout is not off.
 * @param {{ status?: number | null, stderr?: string | null, stdout?: string | null, error?: { code?: string, message?: string } | null }} result
 */
export function sshFailureMeansHostOff(result) {
  if (sshProbeSpawnTimedOut(result)) return false;
  const text = `${result?.stderr ?? ""}\n${result?.stdout ?? ""}`;
  return /connect to host \S+ port \d+: (?:Connection timed out|Connection refused|No route to host|Network is unreachable)\b/i.test(
    text,
  );
}

/**
 * @param {string[]} requested
 * @param {{ systemId: string, packageId: string, user: string, host: string }[]} declared
 */
export function matchSkipAcmeHosts(requested, declared) {
  /** @type {string[]} */
  const errors = [];
  /** @type {{ systemId: string, packageId: string, user: string, host: string }[]} */
  const matched = [];
  const seen = new Set();
  for (const id of requested) {
    if (seen.has(id)) continue;
    seen.add(id);
    const hits = declared.filter((host) => host.systemId === id);
    if (hits.length === 0) {
      errors.push(
        `--skip-acme-host ${JSON.stringify(id)} does not match a system id declared by the nginx or nginx-waf config`,
      );
      continue;
    }
    if (hits.length > 1) {
      errors.push(`--skip-acme-host ${JSON.stringify(id)} matches more than one ACME host`);
      continue;
    }
    matched.push(hits[0]);
  }
  if (!errors.length && requested.length && declared.length && matched.length === declared.length) {
    errors.push("--skip-acme-host cannot skip every ACME host");
  }
  return { ok: errors.length === 0, errors, matched };
}

/**
 * One SSH attempt with a short connect timeout and the configured user only.
 * @param {{ systemId: string, user: string, host: string }} host
 * @param {(command: string, args: string[], opts: object) => { status?: number | null, stderr?: string | null, stdout?: string | null, error?: { code?: string, message?: string } | null }} [spawn]
 */
export function probeSkippedAcmeHost(host, spawn = spawnSync) {
  const argv = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    `UserKnownHostsFile=${devNull}`,
    "-o",
    `ConnectTimeout=${SKIP_ACME_HOST_CONNECT_TIMEOUT_SEC}`,
    `${host.user}@${host.host}`,
    "true",
  ];
  const result = spawn("ssh", argv, {
    encoding: "utf8",
    timeout: SKIP_ACME_HOST_SPAWN_TIMEOUT_MS,
  });
  if ((result.status ?? 1) === 0) {
    return { off: false, hung: false, detail: "ssh succeeded" };
  }
  if (sshProbeSpawnTimedOut(result)) {
    return {
      off: false,
      hung: true,
      detail: "ssh check timed out before a connect result",
    };
  }
  if (sshFailureMeansHostOff(result)) {
    const detail = `${result.stderr ?? ""}`.trim() || "unreachable";
    return { off: true, hung: false, detail };
  }
  const detail = `${result.stderr ?? ""}`.trim() || `exit ${result.status ?? 1}`;
  return { off: false, hung: false, detail };
}

/**
 * @param {{ systemId: string, user: string, host: string }[]} hosts
 * @param {(command: string, args: string[], opts: object) => object} [spawn]
 */
export function assertSkippedAcmeHostsAreOff(hosts, spawn = spawnSync) {
  for (const host of hosts) {
    const probe = probeSkippedAcmeHost(host, spawn);
    if (probe.hung) {
      throw new Error(
        `${host.systemId}: SSH check timed out before a connect result; --skip-acme-host cannot treat that as switched off`,
      );
    }
    if (!probe.off) {
      throw new Error(
        `${host.systemId} is reachable and must be updated; --skip-acme-host is only for a host that is switched off (${probe.detail})`,
      );
    }
  }
}

/**
 * Read --skip-acme-host values. A missing value is an error.
 * @param {string[]} argv
 */
export function parseSkipAcmeHostArgv(argv) {
  /** @type {string[]} */
  const ids = [];
  /** @type {string[]} */
  const errors = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg !== "--skip-acme-host" && arg !== "--skip_acme_host") continue;
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith("-") || String(next).trim() === "") {
      errors.push("--skip-acme-host needs a value");
      continue;
    }
    const id = String(next).trim();
    if (!ids.includes(id)) ids.push(id);
    i += 1;
  }
  return { ids, errors };
}
