/**
 * Skip one ACME host that is switched off during a TSIG rotation.
 * The reachability check uses the configured SSH user once. It does not fall back to root.
 */
import { spawnSync } from "node:child_process";
import { devNull } from "node:os";

export const SKIP_ACME_HOST_CONNECT_TIMEOUT_SEC = 3;

export const SKIPPED_ACME_HOST_WARNING =
  "A skipped host may still hold the old key, so its certificate renewals can fail once the old key is retired, until nginx-waf maintain rewrites its credential files.";

/**
 * Only a timeout, connection refused, or no route counts as switched off.
 * Any SSH answer, including permission denied or a host key problem, means the host is reachable.
 * @param {{ status?: number | null, stderr?: string | null, stdout?: string | null, error?: { code?: string, message?: string } | null }} result
 */
export function sshFailureMeansHostOff(result) {
  const text = `${result?.stderr ?? ""}\n${result?.stdout ?? ""}\n${result?.error?.message ?? ""}`;
  if (
    /permission denied|host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification/i.test(
      text,
    )
  ) {
    return false;
  }
  if (result?.error && (result.error.code === "ETIMEDOUT" || /timed out/i.test(String(result.error.message ?? "")))) {
    return true;
  }
  return /connection timed out|connection refused|no route to host|network is unreachable/i.test(text);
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
    timeout: (SKIP_ACME_HOST_CONNECT_TIMEOUT_SEC + 2) * 1000,
  });
  if ((result.status ?? 1) === 0) {
    return { off: false, detail: "ssh succeeded" };
  }
  if (sshFailureMeansHostOff(result)) {
    const detail = `${result.stderr ?? ""}`.trim() || `${result.error?.message ?? ""}`.trim() || "unreachable";
    return { off: true, detail };
  }
  const detail = `${result.stderr ?? ""}`.trim() || `exit ${result.status ?? 1}`;
  return { off: false, detail };
}

/**
 * @param {{ systemId: string, user: string, host: string }[]} hosts
 * @param {(command: string, args: string[], opts: object) => object} [spawn]
 */
export function assertSkippedAcmeHostsAreOff(hosts, spawn = spawnSync) {
  for (const host of hosts) {
    const probe = probeSkippedAcmeHost(host, spawn);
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
