/**
 * Update or check certbot RFC2136 credential files for a BIND TSIG rotation.
 * Does not run certbot, reload nginx, or call nginx-waf maintain.
 * The secret is sent on SSH stdin and is never printed.
 */
import { TSIG_KEY_NAME } from "./bind-render.mjs";
import { TSIG_NEXT_KEY_NAME, shellQuote, uploadOverSshStdin } from "./bind-tsig-rotate.mjs";

const DEFAULT_CRED_ROOT = "/etc/letsencrypt";

/**
 * @param {string} text
 */
export function credentialKeyName(text) {
  const m = String(text).match(/^dns_rfc2136_name\s*=\s*(\S+)\s*$/m);
  return m ? m[1] : "";
}

/**
 * @param {string} text
 */
export function credentialSecret(text) {
  const m = String(text).match(/^dns_rfc2136_secret\s*=\s*(\S+)\s*$/m);
  return m ? m[1] : "";
}

/**
 * Replace only the name and secret lines. Other lines stay unchanged.
 * @param {string} text
 * @param {string} keyName
 * @param {string} secret
 */
export function rewriteCredentialFile(text, keyName, secret) {
  let sawName = false;
  let sawSecret = false;
  const lines = String(text).split("\n").map((line) => {
    if (/^dns_rfc2136_name\s*=/.test(line)) {
      sawName = true;
      return `dns_rfc2136_name = ${keyName}`;
    }
    if (/^dns_rfc2136_secret\s*=/.test(line)) {
      sawSecret = true;
      return `dns_rfc2136_secret = ${secret}`;
    }
    return line;
  });
  if (!sawName || !sawSecret) {
    throw new Error("credential file is missing dns_rfc2136_name or dns_rfc2136_secret");
  }
  return lines.join("\n");
}

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function capture(exec, cmd) {
  return exec.run(cmd, { capture: true });
}

/**
 * List credential files, including any path named by a renewal config.
 * @param {{ run: Function }} exec
 */
export function listCredentialFiles(exec, credRoot = DEFAULT_CRED_ROOT) {
  const root = credRoot.replace(/'/g, "");
  const listed = capture(
    exec,
    `sh -c 'for f in ${root}/hdc-dns-rfc2136.ini ${root}/hdc-dns-rfc2136-*.ini; do [ -f "$f" ] && printf "%s\\n" "$f"; done; ` +
      `for c in ${root}/renewal/*.conf; do [ -f "$c" ] || continue; ` +
      `sed -n "s/^dns_rfc2136_credentials[[:space:]]*=[[:space:]]*//p" "$c"; done'`,
  );
  if (!listed || listed.status !== 0) {
    throw new Error("could not list ACME credential files");
  }
  const paths = String(listed.stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(paths)];
}

/**
 * @param {object} host
 * @param {string} path
 */
function readFile(host, path) {
  const r = capture(host.exec, `cat ${shellQuote(path)}`);
  if (!r || r.status !== 0) throw new Error(`${host.label}: cannot read ${path}`);
  return String(r.stdout ?? "");
}

/**
 * Compare the file secret with an expected secret on the node. Prints only match or mismatch.
 * @param {object} host
 * @param {string} path
 * @param {string} secret
 */
function secretMatchesOnNode(host, path, secret) {
  const made = capture(host.exec, "mktemp /tmp/hdc-tsig-acme.XXXXXX");
  const tmp = String(made?.stdout ?? "").trim();
  if (!tmp) throw new Error(`${host.label}: mktemp failed`);
  host.upload(tmp, secret);
  try {
    const r = capture(
      host.exec,
      `got=$(awk -F= '/^dns_rfc2136_secret[[:space:]]*=/ { sub(/^[^=]*=[[:space:]]*/, ""); print; exit }' ${shellQuote(path)}); ` +
        `exp=$(cat ${shellQuote(tmp)}); [ "$got" = "$exp" ]`,
    );
    return r && r.status === 0;
  } finally {
    capture(host.exec, `rm -f ${shellQuote(tmp)}`);
  }
}

/**
 * @param {object} opts
 */
export async function runBindTsigAcme(opts) {
  const log = opts.log ?? (() => {});
  const keyName = opts.keyName ?? TSIG_NEXT_KEY_NAME;
  const secret = opts.secret;
  if (!secret) throw new Error("ACME phase needs the pending TSIG secret");
  const reports = [];
  for (const host of opts.hosts) {
    let files;
    try {
      files = listCredentialFiles(host.exec, opts.credRoot);
    } catch (err) {
      throw new Error(`${host.label}: unreachable or credential listing failed: ${err instanceof Error ? err.message : err}`);
    }
    if (!files.length) {
      log(`${host.label}: no RFC2136 credential files`);
      reports.push({ host: host.label, file: "", action: "none" });
      continue;
    }
    for (const path of files) {
      const text = readFile(host, path);
      const name = credentialKeyName(text);
      if (name !== TSIG_KEY_NAME && name !== TSIG_NEXT_KEY_NAME) {
        log(`${host.label}: left ${path} unchanged; dns_rfc2136_name is not a BIND TSIG key used by this rotation`);
        reports.push({ host: host.label, file: path, action: "left-unchanged", key_name: name || "(missing)" });
        continue;
      }
      const already = name === keyName && secretMatchesOnNode(host, path, secret);
      if (already) {
        log(`${host.label}: ${path} already uses ${keyName}`);
        reports.push({ host: host.label, file: path, action: "already-current", key_name: keyName });
        continue;
      }
      log(`${opts.dryRun ? "dry-run: would update" : "will update"} ${host.label}: ${path} to key ${keyName}`);
      if (opts.dryRun) {
        reports.push({ host: host.label, file: path, action: "would-update", key_name: keyName });
        continue;
      }
      const stamp = opts.stamp ?? new Date().toISOString().replace(/[-:]/g, "");
      const bak = `${path}.bak.tsig.${stamp}`;
      const installed = capture(host.exec, `cp -a ${shellQuote(path)} ${shellQuote(bak)}`);
      if (!installed || installed.status !== 0) throw new Error(`${host.label}: backup failed for ${path}`);
      const next = rewriteCredentialFile(text, keyName, secret);
      const tmp = `${path}.hdc-tsig.tmp`;
      try {
        host.upload(tmp, next.endsWith("\n") ? next : `${next}\n`);
        const moved = capture(
          host.exec,
          `chown --reference=${shellQuote(path)} ${shellQuote(tmp)} && chmod --reference=${shellQuote(path)} ${shellQuote(tmp)} && mv -f ${shellQuote(tmp)} ${shellQuote(path)}`,
        );
        if (!moved || moved.status !== 0) throw new Error(`${host.label}: install failed for ${path}`);
      } catch (err) {
        capture(host.exec, `rm -f ${shellQuote(tmp)}; if [ -f ${shellQuote(bak)} ]; then cp -a ${shellQuote(bak)} ${shellQuote(path)}; fi`);
        throw err;
      }
      reports.push({ host: host.label, file: path, action: "updated", key_name: keyName });
    }
  }
  return { ok: true, dry_run: opts.dryRun === true, phase: "acme", files: reports };
}

/**
 * Read-only check. Refuses when a host cannot be checked or a file still has the old secret.
 * @param {object} opts
 */
export function checkAcmeCredentialFiles(opts) {
  const problems = [];
  if (!opts.hosts?.length) {
    problems.push("no nginx or nginx-waf hosts were found to check");
  }
  for (const host of opts.hosts ?? []) {
    let files;
    try {
      files = listCredentialFiles(host.exec, opts.credRoot);
    } catch (err) {
      problems.push(`${host.label}: cannot check credential files`);
      continue;
    }
    for (const path of files) {
      let text;
      try {
        text = readFile(host, path);
      } catch {
        problems.push(`${host.label}: cannot read ${path}`);
        continue;
      }
      const name = credentialKeyName(text);
      const ours = name === TSIG_KEY_NAME || name === TSIG_NEXT_KEY_NAME;
      if (!ours) {
        const holdsOld = opts.rejectSecret && secretMatchesOnNode(host, path, opts.rejectSecret);
        const holdsExpected = opts.expectSecret && secretMatchesOnNode(host, path, opts.expectSecret);
        if (holdsOld || holdsExpected) {
          problems.push(`${host.label}: ${path} holds a TSIG secret used by this rotation`);
        }
        continue;
      }
      if (opts.expectName && name !== opts.expectName) {
        problems.push(`${host.label}: ${path} does not use ${opts.expectName}`);
      }
      if (opts.expectSecret && !secretMatchesOnNode(host, path, opts.expectSecret)) {
        problems.push(`${host.label}: ${path} does not hold the expected TSIG secret`);
      }
      if (opts.rejectSecret && secretMatchesOnNode(host, path, opts.rejectSecret)) {
        problems.push(`${host.label}: ${path} still holds the old TSIG secret`);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

export const ACME_PACKAGE_IDS = Object.freeze(["nginx", "nginx-waf"]);

/**
 * Decide which ACME packages can be checked. A missing config or zero hosts is a problem
 * unless that package was skipped with an explicit flag.
 * @param {{ id: string, loaded: boolean, hostCount: number }[]} rows
 * @param {string[]} [skipPackages]
 */
export function evaluateAcmePackageLoads(rows, skipPackages = []) {
  const skip = new Set(skipPackages);
  /** @type {string[]} */
  const skipped = [];
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const included = [];
  for (const row of rows) {
    if (skip.has(row.id)) {
      skipped.push(row.id);
      continue;
    }
    if (!row.loaded) {
      problems.push(`${row.id} config could not be loaded`);
      continue;
    }
    if (!row.hostCount) {
      problems.push(`${row.id} resolved to zero hosts`);
      continue;
    }
    included.push(row.id);
  }
  return { skipped, problems, included };
}

/**
 * ACME and retire must stop when a package could not be checked.
 * @param {{ skipped: string[], problems: string[], included: string[] }} evaluated
 * @param {string} phase
 * @param {number} hostCount
 */
export function requireAcmeHostsForPhase(evaluated, phase, hostCount) {
  if (evaluated.problems.length) {
    throw new Error(`TSIG ${phase} cannot check ACME hosts: ${evaluated.problems.join("; ")}`);
  }
  if (!hostCount) {
    const skipped = evaluated.skipped.length ? ` (skipped ${evaluated.skipped.join(", ")})` : "";
    throw new Error(`TSIG ${phase} found no ACME hosts${skipped}`);
  }
}

export { uploadOverSshStdin };
