/**
 * BIND TSIG rotation.
 *
 * BIND cannot hold two secrets under one key name. Prepare adds
 * `hdc-bind-xfer-next` and leaves `hdc-bind-xfer` on the live secret.
 * Retire, after ACME files use the next key, puts the new secret on both names.
 *
 * Key files are uploaded over SSH stdin. Guest SSH does not pass stdin, and a
 * secret in a remote command line is visible in the process list.
 */
import { spawnSync } from "node:child_process";
import { devNull } from "node:os";
import { TSIG_KEY_NAME } from "./bind-render.mjs";
import { generateBindTsigSecret } from "./bind-tsig.mjs";

export const TSIG_NEXT_KEY_NAME = "hdc-bind-xfer-next";
export const TSIG_KEY_PATH = "/etc/bind/hdc/tsig.key";
export const TSIG_LOCAL_PATH = "/etc/bind/hdc/local.conf";
/** BIND check-names rejects a leading underscore, so the reserved test owner has none. */
export const TSIG_TEST_OWNER = "hdc-tsig-test";

/** Same options as guest exec (`sshRemote`). Uploads must use this set. */
export const BIND_SSH_OPTS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  `UserKnownHostsFile=${devNull}`,
  "-o",
  "ConnectTimeout=15",
  "-o",
  "ServerAliveInterval=30",
  "-o",
  "ServerAliveCountMax=6",
];

const BIND_SSH_FALLBACK_USER = "root";

const KNOWN_KEYS = new Set([TSIG_KEY_NAME, TSIG_NEXT_KEY_NAME]);

/** @param {string} s */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {string} name
 * @param {string} secret
 */
export function renderNamedKey(name, secret) {
  const s = String(secret).trim().replace(/\s+/g, "");
  return [`key "${name}" {`, "  algorithm hmac-sha256;", `  secret "${s}";`, "};", ""].join("\n");
}

/** @param {{ name: string, secret: string }[]} keys */
export function renderTsigKeyFile(keys) {
  return keys.map((k) => renderNamedKey(k.name, k.secret)).join("");
}

/**
 * Parse key names and secrets. Callers must not log the result.
 * @param {string} text
 */
export function parseTsigKeyFile(text) {
  /** @type {{ name: string, secret: string }[]} */
  const keys = [];
  const re = /key\s+"([^"]+)"\s*\{[^}]*?secret\s+"([^"]+)"\s*;/g;
  let m;
  while ((m = re.exec(String(text)))) keys.push({ name: m[1], secret: m[2] });
  return keys;
}

/**
 * @param {string} text
 * @param {string} name
 */
export function secretForKey(text, name) {
  return parseTsigKeyFile(text).find((k) => k.name === name)?.secret ?? "";
}

/** @param {string} inner */
function aclUsesOnlyKnownKeys(inner) {
  const stripped = String(inner)
    .replace(/key\s+[A-Za-z0-9._-]+\s*;/g, (bit) => {
      const name = bit.replace(/^key\s+/, "").replace(/\s*;$/, "");
      return KNOWN_KEYS.has(name) ? "" : bit;
    })
    .replace(/[;\s]/g, "");
  return stripped === "";
}

/**
 * @param {string} text
 * @param {"primary" | "secondary"} role
 * @param {"overlap" | "promoted"} phase
 */
export function rewriteLocalKeyRefs(text, role, phase) {
  const both = `key ${TSIG_KEY_NAME}; key ${TSIG_NEXT_KEY_NAME};`;
  let out = String(text);
  if (role === "primary") {
    for (const directive of ["allow-transfer", "allow-update"]) {
      const re = new RegExp(`${directive}\\s*\\{([^}]*)\\};`, "g");
      let found = false;
      out = out.replace(re, (_full, inner) => {
        found = true;
        if (!aclUsesOnlyKnownKeys(inner)) {
          throw new Error(`${directive} contains entries other than the BIND TSIG keys; refusing to rewrite it`);
        }
        return `${directive} { ${both} };`;
      });
      if (!found) throw new Error(`primary local.conf has no ${directive} clause to update`);
    }
    return out;
  }
  const key = phase === "overlap" ? TSIG_NEXT_KEY_NAME : TSIG_KEY_NAME;
  let found = false;
  out = out.replace(/masters\s*\{([^}]*)\};/g, (_full, inner) => {
    found = true;
    const host = String(inner)
      .replace(/\s+key\s+[A-Za-z0-9._-]+\s*;?/g, "")
      .trim()
      .replace(/;$/, "")
      .trim();
    if (!/^[0-9a-fA-F:.]+(?:\s+port\s+\d+)?$/.test(host)) {
      throw new Error("secondary masters clause is not a single address plus TSIG key; refusing to rewrite it");
    }
    return `masters { ${host} key ${key}; };`;
  });
  if (!found) throw new Error("secondary local.conf has no masters clause to update");
  return out;
}

/**
 * Remote command used for stdin uploads. Non-root users go through passwordless sudo.
 * @param {string} user
 * @param {string} inner
 */
export function bindUploadRemoteCommand(user, inner) {
  const wrapped = user === "root" ? inner : `sudo -n bash -lc ${shellQuote(inner)}`;
  return `bash -lc ${shellQuote(wrapped)}`;
}

/**
 * @param {string} user
 * @param {string} host
 * @param {string} remote
 */
export function bindSshArgv(user, host, remote) {
  return [...BIND_SSH_OPTS, `${user}@${host}`, remote];
}

/**
 * @param {{ user: string, host: string }} target
 * @param {string} remote
 * @param {string} [input]
 */
function spawnBindSsh(target, remote, input) {
  return spawnSync("ssh", bindSshArgv(target.user, target.host, remote), {
    input: input ?? "",
    encoding: "utf8",
    timeout: 30000,
  });
}

/**
 * Resolve the SSH user once. Prefer the configured user, then root, using the upload command path.
 * @param {string} preferredUser
 * @param {string} host
 * @param {(user: string, host: string) => boolean} [probe]
 */
export function resolveBindSshUser(preferredUser, host, probe) {
  const preferred = String(preferredUser || "").trim() || BIND_SSH_FALLBACK_USER;
  const check =
    probe ??
    ((user, sshHost) => {
      const r = spawnBindSsh({ user, host: sshHost }, bindUploadRemoteCommand(user, "true"));
      return (r.status ?? 1) === 0;
    });
  if (check(preferred, host)) return preferred;
  if (preferred !== BIND_SSH_FALLBACK_USER && check(BIND_SSH_FALLBACK_USER, host)) {
    return BIND_SSH_FALLBACK_USER;
  }
  return preferred;
}

/**
 * @param {{ user: string, host: string }} target
 * @param {string} remotePath
 * @param {string} content
 */
export function uploadOverSshStdin(target, remotePath, content) {
  const inner = `umask 077 && cat > ${shellQuote(remotePath)}`;
  const remote = bindUploadRemoteCommand(target.user, inner);
  const r = spawnBindSsh(target, remote, content);
  if (r.status !== 0) {
    const detail = `${r.stderr ?? ""}`.trim() || `exit ${r.status ?? 1}`;
    throw new Error(`stdin upload to ${target.host} failed: ${detail}`);
  }
}

/**
 * Confirm the upload SSH path before a live change.
 * Dry-run writes nothing: it only runs `true` with the upload user and options.
 * @param {object} opts
 */
export function preflightBindUpload(opts) {
  const label = opts.label ?? opts.target.host;
  if (opts.dryRun) {
    const remote = bindUploadRemoteCommand(opts.target.user, "true");
    const r = (opts.spawn ?? spawnBindSsh)(opts.target, remote, "");
    if ((r.status ?? 1) !== 0) {
      const detail = `${r.stderr ?? ""}`.trim() || `exit ${r.status ?? 1}`;
      throw new Error(`upload SSH check failed on ${label}: ${detail}`);
    }
    return { ok: true, dry_run: true };
  }
  const made = opts.exec.run("mktemp /tmp/hdc-tsig-upload.XXXXXX", { capture: true });
  const path = String(made?.stdout ?? "").trim();
  if (!made || made.status !== 0 || !path) {
    throw new Error(`upload preflight mktemp failed on ${label}`);
  }
  const probe = "hdc-tsig-upload-probe\n";
  try {
    opts.upload(path, probe);
    const back = opts.exec.run(`cat ${shellQuote(path)}`, { capture: true });
    if (!back || back.status !== 0 || String(back.stdout ?? "") !== probe) {
      throw new Error(`upload preflight readback failed on ${label}`);
    }
  } finally {
    opts.exec.run(`rm -f ${shellQuote(path)}`, { capture: true });
  }
  return { ok: true, dry_run: false };
}

/**
 * Classify `test -f` for the live TSIG key. Only exit 1 means the file is absent.
 * @param {number | null | undefined} status
 */
export function classifyDeployKeyProbe(status) {
  if (status === 0) return "present";
  if (status === 1) return "absent";
  return "unreachable";
}

/**
 * @param {object} opts
 */
export function deployUnreachableAction(opts) {
  if (opts.firstCreate) return "skip";
  if (opts.destroyExisting && opts.allowUnreachableDestroy) return "skip";
  if (opts.destroyExisting) return "need-flag";
  return "refuse";
}

/** @param {{ run: Function }} exec @param {string} cmd */
function capture(exec, cmd) {
  return exec.run(cmd, { capture: true });
}

/** @param {{ run: Function }} exec @param {string} cmd */
function captureOk(exec, cmd) {
  const r = capture(exec, cmd);
  if (!r || r.status !== 0) {
    const detail = `${r?.stderr ?? ""}`.trim() || `exit ${r?.status ?? 1}`;
    throw new Error(detail);
  }
  return r;
}

/** @param {{ run: Function }} exec @param {string} path */
function readRemote(exec, path) {
  return String(captureOk(exec, `cat ${shellQuote(path)}`).stdout ?? "");
}

/**
 * Fresh backup of the live file for this run only.
 * @param {object} server
 * @param {string} path
 * @param {string} stamp
 */
function backupOne(server, path, stamp) {
  const bak = `${path}.bak.tsig.${stamp}`;
  captureOk(server.exec, `cp -a ${shellQuote(path)} ${shellQuote(bak)}`);
  server.backups.push({ path, bak });
}

/**
 * @param {object} server
 * @param {string} path
 * @param {string} content
 */
function installFile(server, path, content) {
  const tmp = `${path}.hdc-tsig.tmp`;
  server.temps = server.temps ?? [];
  server.temps.push(tmp);
  server.upload(tmp, content);
  captureOk(
    server.exec,
    `chown --reference=${shellQuote(path)} ${shellQuote(tmp)} && chmod --reference=${shellQuote(path)} ${shellQuote(tmp)} && mv -f ${shellQuote(tmp)} ${shellQuote(path)}`,
  );
}

/** @param {object} server */
function cleanupTemps(server) {
  for (const tmp of server.temps ?? []) {
    capture(server.exec, `rm -f ${shellQuote(tmp)}`);
  }
}

/** @param {object} server */
function restoreServer(server) {
  if (!server.backups?.length) return false;
  for (const item of server.backups) {
    const copied = capture(
      server.exec,
      `if [ -f ${shellQuote(item.bak)} ]; then cp -a ${shellQuote(item.bak)} ${shellQuote(item.path)}; else exit 1; fi`,
    );
    if (!copied || copied.status !== 0) return false;
  }
  const reload = capture(server.exec, server.reloadCmd);
  return Boolean(reload && reload.status === 0);
}

/**
 * Read one vault value. getSecret prefers Vaultwarden over a stale local copy.
 * @param {object} vault
 * @param {string} key
 */
async function vaultRead(vault, key) {
  if (typeof vault.getSecret === "function") {
    const value = await vault.getSecret(key, { optional: true });
    return typeof value === "string" ? value.trim() : "";
  }
  const data = await vault.readSecrets({});
  return data && typeof data[key] === "string" ? data[key].trim() : "";
}

/** @param {object} vault */
function assertConfirmedVault(vault) {
  if (typeof vault.setSecretConfirmed !== "function") {
    throw new Error(
      "live TSIG rotation requires vault.setSecretConfirmed; update hdc to a build that confirms Vaultwarden saves",
    );
  }
  if (typeof vault.deleteSecret !== "function") {
    throw new Error("live TSIG rotation requires vault.deleteSecret");
  }
}

/**
 * @param {object} vault
 * @param {string} key
 * @param {string} value
 */
async function vaultSave(vault, key, value) {
  await vault.setSecretConfirmed(key, value);
  const stored = await vaultRead(vault, key);
  if (stored !== value) {
    throw new Error(`vault ${key} readback did not match the saved value`);
  }
}

/**
 * @param {object} vault
 * @param {string} key
 */
async function vaultDelete(vault, key) {
  const result = await vault.deleteSecret(key, { includeLocal: true });
  if (!result || typeof result !== "object" || result.local !== true || result.vaultwarden !== true) {
    throw new Error(`vault delete of ${key} was not confirmed on Vaultwarden and the local vault`);
  }
  const left = await vaultRead(vault, key);
  if (left) throw new Error(`vault ${key} was still readable after delete`);
}

/**
 * Signed AXFR with a key file from mktemp, so the secret is not an argument.
 * @param {object} opts
 */
export function proveSignedTransfer(opts) {
  const made = captureOk(opts.exec, "mktemp /tmp/hdc-tsig-proof.XXXXXX");
  const tmp = String(made.stdout ?? "").trim();
  if (!tmp) throw new Error("mktemp did not return a proof key path");
  try {
    opts.upload(tmp, renderNamedKey(opts.keyName, opts.secret));
    captureOk(opts.exec, `chmod 600 ${shellQuote(tmp)}`);
    const r = capture(
      opts.exec,
      `dig +time=2 +tries=1 @${opts.primaryHost} -p ${opts.port ?? 53} -k ${shellQuote(tmp)} AXFR ${shellQuote(opts.zone)}`,
    );
    const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    const failed = /Transfer failed|REFUSED|BADKEY|TSIG verify failure|communications error|timed out/i.test(text);
    const ok = r.status === 0 && !failed && /\bSOA\b/.test(text);
    return { ok, detail: ok ? "signed transfer succeeded" : "signed transfer failed" };
  } finally {
    capture(opts.exec, `rm -f ${shellQuote(tmp)}`);
  }
}

/**
 * Add and remove one TXT record with the given key. The secret stays in a key file.
 * @param {object} opts
 */
export function proveDnsUpdate(opts) {
  const made = captureOk(opts.exec, "mktemp /tmp/hdc-tsig-proof.XXXXXX");
  const keyFile = String(made.stdout ?? "").trim();
  const scriptMade = captureOk(opts.exec, "mktemp /tmp/hdc-tsig-update.XXXXXX");
  const script = String(scriptMade.stdout ?? "").trim();
  const owner = `${TSIG_TEST_OWNER}.${opts.zone}`;
  try {
    opts.upload(keyFile, renderNamedKey(opts.keyName, opts.secret));
    captureOk(opts.exec, `chmod 600 ${shellQuote(keyFile)}`);
    const add = [
      `server ${opts.server} ${opts.port ?? 53}`,
      `zone ${opts.zone}`,
      `update add ${owner} 60 TXT "hdc-tsig-test"`,
      "send",
      "",
    ].join("\n");
    opts.upload(script, add);
    captureOk(opts.exec, `nsupdate -k ${shellQuote(keyFile)} ${shellQuote(script)}`);
    const seen = capture(
      opts.exec,
      `dig +short @${opts.server} -p ${opts.port ?? 53} TXT ${shellQuote(owner)}`,
    );
    if (!String(seen.stdout ?? "").includes("hdc-tsig-test")) {
      throw new Error("DNS update test record was not visible on the primary");
    }
    const del = [
      `server ${opts.server} ${opts.port ?? 53}`,
      `zone ${opts.zone}`,
      `update delete ${owner} TXT`,
      "send",
      "",
    ].join("\n");
    opts.upload(script, del);
    captureOk(opts.exec, `nsupdate -k ${shellQuote(keyFile)} ${shellQuote(script)}`);
    const gone = capture(
      opts.exec,
      `dig +short @${opts.server} -p ${opts.port ?? 53} TXT ${shellQuote(owner)}`,
    );
    if (String(gone.stdout ?? "").includes("hdc-tsig-test")) {
      throw new Error("DNS update test record was still present after delete");
    }
    return { ok: true };
  } catch (err) {
    const del = [
      `server ${opts.server} ${opts.port ?? 53}`,
      `zone ${opts.zone}`,
      `update delete ${owner} TXT`,
      "send",
      "",
    ].join("\n");
    try {
      opts.upload(script, del);
      capture(opts.exec, `nsupdate -k ${shellQuote(keyFile)} ${shellQuote(script)}`);
    } catch {
      // The original failure is the one to report.
    }
    throw err;
  } finally {
    capture(opts.exec, `rm -f ${shellQuote(keyFile)} ${shellQuote(script)}`);
  }
}

/**
 * Force a secondary transfer and confirm the serial matches the primary.
 * @param {object} opts
 */
export async function proveSecondaryRetransfer(opts) {
  const zone = opts.zone;
  const clock = captureOk(opts.secondaryExec, "date +%s");
  const started = Number(String(clock.stdout ?? "").trim());
  if (!Number.isFinite(started) || started <= 0) {
    throw new Error("secondary date +%s did not return a unix time");
  }
  captureOk(opts.secondaryExec, `${opts.retransferCmd ?? "rndc retransfer"} ${shellQuote(zone)}`);
  const deadline = Date.now() + opts.waitMs;
  let last = "secondary transfer not confirmed";
  while (Date.now() <= deadline) {
    const primary = capture(
      opts.primaryExec,
      `dig +short @${opts.primaryHost} -p ${opts.primaryPort ?? 53} SOA ${shellQuote(zone)}`,
    );
    const status = capture(
      opts.secondaryExec,
      `${opts.zonestatusCmd ?? "rndc zonestatus"} ${shellQuote(zone)}`,
    );
    const primarySerial = String(primary.stdout ?? "").trim().split(/\s+/)[2] ?? "";
    const statusText = `${status.stdout ?? ""}\n${status.stderr ?? ""}`;
    const secondarySerial = (statusText.match(/serial:\s*(\d+)/) ?? [])[1] ?? "";
    const transferLine =
      (statusText.match(/last transfer:\s*(.+)/i) ?? statusText.match(/last loaded:\s*(.+)/i) ?? [])[1] ?? "";
    const transferredAt = transferLine ? Date.parse(transferLine.trim()) : NaN;
    const fresh = Number.isFinite(transferredAt) && transferredAt / 1000 >= started;
    if (primarySerial && secondarySerial && primarySerial === secondarySerial && fresh) {
      return { ok: true, serial: primarySerial };
    }
    last = fresh
      ? "secondary serial does not match the primary yet"
      : "secondary has not completed a transfer since the reload";
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
  }
  return { ok: false, detail: last };
}

/** @param {object} opts */
async function poll(opts) {
  const deadline = Date.now() + opts.waitMs;
  let last = opts.failDetail;
  while (Date.now() <= deadline) {
    const r = await opts.once();
    if (r.ok) return r;
    last = r.detail || last;
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
  }
  return { ok: false, detail: last };
}

/**
 * @param {object} opts
 */
export async function runBindTsigRotate(opts) {
  const log = opts.log ?? (() => {});
  const phase = opts.phase === "retire" ? "retire" : "prepare";
  const vaultKey = opts.vaultKey;
  const nextVaultKey = `${vaultKey}_NEXT`;
  const waitMs = opts.waitMs ?? 15000;
  const intervalMs = opts.intervalMs ?? 500;
  const servers = opts.servers;
  for (const server of [servers.primary, servers.secondary]) {
    server.reloadCmd = server.reloadCmd ?? "rndc reload";
    server.checkCmd = server.checkCmd ?? "named-checkconf";
    server.keyPath = server.keyPath ?? opts.keyPath ?? TSIG_KEY_PATH;
    server.localPath = server.localPath ?? opts.localPath ?? TSIG_LOCAL_PATH;
    server.backups = [];
    server.temps = [];
  }

  if (!opts.dryRun) assertConfirmedVault(opts.vault);

  await opts.vault.unlock({});
  const vaultCurrent = await vaultRead(opts.vault, vaultKey);
  const configSecret = String(opts.configSecret ?? "").trim();
  if (configSecret) {
    log("warning: bind.tsig_secret is set in config.json; rotation does not print the secret");
  }

  const primaryKeyText = readRemote(servers.primary.exec, servers.primary.keyPath);
  const secondaryKeyText = readRemote(servers.secondary.exec, servers.secondary.keyPath);
  const primaryMain = secretForKey(primaryKeyText, TSIG_KEY_NAME);
  const secondaryMain = secretForKey(secondaryKeyText, TSIG_KEY_NAME);
  const primaryNext = secretForKey(primaryKeyText, TSIG_NEXT_KEY_NAME);
  const secondaryNext = secretForKey(secondaryKeyText, TSIG_NEXT_KEY_NAME);
  if (!primaryMain) throw new Error("primary tsig.key has no hdc-bind-xfer secret");
  if (!secondaryMain) throw new Error("secondary tsig.key has no hdc-bind-xfer secret");

  let next = await vaultRead(opts.vault, nextVaultKey);
  const mains = [primaryMain, secondaryMain];
  const oldMains = [...new Set(mains.filter((secret) => !next || secret !== next))];
  if (oldMains.length > 1) {
    throw new Error("primary and secondary hdc-bind-xfer secrets differ; refusing to rotate");
  }
  const liveOld = oldMains[0] || primaryMain;
  if (primaryMain !== secondaryMain) {
    log("live files show a partial rotation; continuing from the server that still has the previous hdc-bind-xfer secret");
  }
  if (vaultCurrent && vaultCurrent !== liveOld) {
    log("warning: live hdc-bind-xfer secret differs from the vault; prepare keeps the live secret working and does not print either value");
  }
  const liveNext = primaryNext || secondaryNext;
  if (primaryNext && secondaryNext && primaryNext !== secondaryNext) {
    throw new Error("primary and secondary hdc-bind-xfer-next secrets differ; refusing to rotate");
  }

  if (phase === "prepare") {
    if (liveNext && liveNext !== next) {
      if (!opts.acmeCanonical) {
        throw new Error(
          "live hdc-bind-xfer-next exists and its secret is not the pending vault secret; refusing prepare until ACME files are checked and use hdc-bind-xfer",
        );
      }
      log("ACME files were checked and use hdc-bind-xfer; prepare may replace the leftover hdc-bind-xfer-next alias");
    }
    if (next && primaryMain === next && secondaryMain === next) {
      throw new Error("live servers already hold the pending secret on hdc-bind-xfer; finish retire instead of prepare");
    }
    if (!next) {
      if (opts.dryRun) {
        log(`dry-run: would generate a new TSIG secret and save it to vault ${nextVaultKey} before any server change`);
      } else {
        next = generateBindTsigSecret();
        await vaultSave(opts.vault, nextVaultKey, next);
        log(`saved pending TSIG secret to vault ${nextVaultKey}`);
      }
    } else {
      log(`reusing pending TSIG secret already in vault ${nextVaultKey}`);
    }
    log(
      `${opts.dryRun ? "dry-run: would" : "will"} add and remove TXT ${TSIG_TEST_OWNER} on the primary with the new key`,
    );
  } else {
    if (!opts.acmeUpdated) {
      throw new Error("phase retire requires --acme-updated");
    }
    if (!next) throw new Error(`vault ${nextVaultKey} has no pending TSIG secret; run --only tsig first`);
    if (typeof opts.checkAcme !== "function") {
      throw new Error("phase retire requires a read-only ACME credential check");
    }
    const alreadyRetired =
      primaryMain === next && secondaryMain === next && primaryNext === next && secondaryNext === next;
    const checked = opts.checkAcme({
      expectName: TSIG_NEXT_KEY_NAME,
      expectSecret: next,
      rejectSecret: alreadyRetired ? "" : liveOld,
    });
    if (!checked.ok) {
      throw new Error(`phase retire refused: ${checked.problems.join("; ")}`);
    }
    log("ACME credential files use hdc-bind-xfer-next and the pending secret");
  }

  const planned = [];
  for (const server of [servers.primary, servers.secondary]) {
    const keyText = readRemote(server.exec, server.keyPath);
    const localText = readRemote(server.exec, server.localPath);
    const serverOld = secretForKey(keyText, TSIG_KEY_NAME) || liveOld;
    const keyNext =
      phase === "prepare"
        ? renderTsigKeyFile([
            { name: TSIG_KEY_NAME, secret: serverOld },
            { name: TSIG_NEXT_KEY_NAME, secret: next || "pending-not-generated" },
          ])
        : renderTsigKeyFile([
            { name: TSIG_KEY_NAME, secret: next },
            { name: TSIG_NEXT_KEY_NAME, secret: next },
          ]);
    const localNext = rewriteLocalKeyRefs(localText, server.role, phase === "prepare" ? "overlap" : "promoted");
    planned.push({ server, keyNext, localNext, beforeKey: keyText, beforeLocal: localText });
    log(`${opts.dryRun ? "dry-run: would change" : "will change"} ${server.label}: ${server.keyPath}, ${server.localPath}`);
  }

  if (opts.dryRun) {
    return {
      ok: true,
      dry_run: true,
      phase,
      files: planned.map((p) => ({ server: p.server.label, files: [p.server.keyPath, p.server.localPath] })),
      vault_writes: false,
      dns_update_test: phase === "prepare",
    };
  }

  const stamp = (opts.nowStamp ?? (() => `${Date.now()}`))();
  let vaultConfirmed = false;
  try {
    for (const item of planned) {
      backupOne(item.server, item.server.keyPath, stamp);
      backupOne(item.server, item.server.localPath, stamp);
    }
    for (const item of planned) {
      installFile(item.server, item.server.keyPath, item.keyNext);
      installFile(item.server, item.server.localPath, item.localNext);
    }
    for (const item of planned) {
      captureOk(item.server.exec, item.server.checkCmd);
      log(`named-checkconf ok on ${item.server.label}`);
    }
    for (const item of planned) {
      const reload = capture(item.server.exec, item.server.reloadCmd);
      if (!reload || reload.status !== 0) throw new Error(`rndc reload failed on ${item.server.label}`);
      log(`rndc reload requested on ${item.server.label}`);
    }

    const proofKey = phase === "prepare" ? TSIG_NEXT_KEY_NAME : TSIG_KEY_NAME;
    const transferred = await poll({
      waitMs,
      intervalMs,
      failDetail: "signed transfer failed",
      once: async () => opts.transfer(proofKey, next),
    });
    if (!transferred.ok) throw new Error(`signed zone transfer with the new key failed: ${transferred.detail}`);
    log(`signed zone transfer succeeded with key ${proofKey}`);

    if (typeof opts.retransfer !== "function") {
      throw new Error("TSIG rotation requires a secondary retransfer proof");
    }
    const pulled = await opts.retransfer();
    if (!pulled.ok) throw new Error(`secondary retransfer failed: ${pulled.detail}`);
    log(`secondary retransfer completed with serial ${pulled.serial}`);

    if (phase === "prepare") {
      if (typeof opts.proveUpdate !== "function") throw new Error("prepare requires a DNS update proof");
      opts.proveUpdate(TSIG_NEXT_KEY_NAME, next);
      log(`DNS update with ${TSIG_NEXT_KEY_NAME} added and removed ${TSIG_TEST_OWNER}`);
      const oldStill = opts.transfer(TSIG_KEY_NAME, liveOld);
      if (!oldStill.ok) throw new Error("live hdc-bind-xfer secret stopped working during prepare");
      log("live hdc-bind-xfer secret still works");
    }

    if (phase === "retire") {
      if (liveOld === next) {
        log("live files already hold the pending secret on hdc-bind-xfer; the previous secret is no longer on the servers");
      } else {
        const refused = await poll({
          waitMs,
          intervalMs,
          failDetail: "old secret still accepted",
          once: async () => {
            const r = opts.transfer(TSIG_KEY_NAME, liveOld);
            return { ok: !r.ok, detail: r.ok ? "old secret still accepted" : "old secret refused" };
          },
        });
        if (!refused.ok) throw new Error("live hdc-bind-xfer secret was still accepted after retire");
        log("signed zone transfer with the previous live secret was refused");
      }

      // Save the main vault key only after the servers have retired the old secret.
      // A failed save then rolls the servers back to the overlap backups from this run,
      // and the pending vault copy stays until the main key readback matches.
      // The pending copy is deleted only after that confirmation. Backups are removed
      // after the vault save and before the pending delete, so a failed delete can be rerun.
      await vaultSave(opts.vault, vaultKey, next);
      vaultConfirmed = true;
      log(`vault ${vaultKey} confirmed the new TSIG secret`);
      for (const item of planned) {
        captureOk(item.server.exec, `rm -f ${shellQuote(item.server.keyPath)}.bak.tsig.* ${shellQuote(item.server.localPath)}.bak.tsig.*`);
      }
      log("removed TSIG rotation backups; they held the old secret");
      await vaultDelete(opts.vault, nextVaultKey);
      log(`removed pending vault copy ${nextVaultKey}`);
    }

    return {
      ok: true,
      dry_run: false,
      phase,
      servers: planned.map((p) => ({
        server: p.server.label,
        state: phase === "prepare" ? "overlap" : "retired",
      })),
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (vaultConfirmed) {
      throw new Error(
        `${detail}; vault ${vaultKey} already holds the new secret and the servers were left retired; rerun --phase retire --acme-updated`,
      );
    }
    const states = [];
    for (const server of [servers.primary, servers.secondary]) {
      cleanupTemps(server);
      const restored = restoreServer(server);
      states.push({
        server: server.label,
        state: restored ? "restored this run's key files and reloaded" : "restore not confirmed",
      });
    }
    const restoredPrimary = readRemote(servers.primary.exec, servers.primary.keyPath);
    const restoredNext = secretForKey(restoredPrimary, TSIG_NEXT_KEY_NAME);
    const restoredMain = secretForKey(restoredPrimary, TSIG_KEY_NAME);
    const rollbackKey = phase === "retire" || restoredNext ? TSIG_NEXT_KEY_NAME : TSIG_KEY_NAME;
    const rollbackSecret = rollbackKey === TSIG_NEXT_KEY_NAME ? restoredNext || next : restoredMain || liveOld;
    let rollbackOk = false;
    try {
      rollbackOk = opts.transfer(rollbackKey, rollbackSecret).ok === true;
    } catch {
      rollbackOk = false;
    }
    throw new Error(
      `${detail}; rollback ${rollbackOk ? `key ${rollbackKey} works` : `key ${rollbackKey} FAILED`}; ` +
        states.map((s) => `${s.server}: ${s.state}`).join("; "),
    );
  }
}

export const DEPLOY_NEXT_KEY_HELP =
  "bind deploy writes only hdc-bind-xfer, which would drop the key name the ACME files still use. " +
  "Move every ACME credential file back to dns_rfc2136_name hdc-bind-xfer with the current HDC_BIND_TSIG_KEY secret, then rerun deploy. " +
  "nginx maintain writes that file only when --renew-certs obtains a missing certificate. " +
  "nginx-waf maintain writes it when cert HA is enabled, or when it obtains or expands a certificate.";

/**
 * Refuse deploy during overlap, and refuse while hdc-bind-xfer-next is still live
 * unless every checked ACME file already uses hdc-bind-xfer.
 * @param {object} opts
 */
export function assertDeploySafeForLiveKeys(opts) {
  for (const server of opts.servers) {
    const text = readRemote(server.exec, server.keyPath ?? TSIG_KEY_PATH);
    const main = secretForKey(text, TSIG_KEY_NAME);
    const next = secretForKey(text, TSIG_NEXT_KEY_NAME);
    if (next && next !== main) {
      throw new Error(
        `${server.label} still has hdc-bind-xfer-next with a secret that differs from hdc-bind-xfer; finish TSIG rotation before bind deploy`,
      );
    }
    if (next && opts.acmeCanonical !== true) {
      throw new Error(`${server.label} still has hdc-bind-xfer-next. ${DEPLOY_NEXT_KEY_HELP}`);
    }
  }
}
