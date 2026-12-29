/**
 * Two-phase BIND TSIG rotation.
 *
 * BIND cannot hold two secrets under one key name. Phase one adds
 * `hdc-bind-xfer-next` and leaves `hdc-bind-xfer` on the old secret so ACME
 * clients keep working. Phase two, after ACME files use the next key, puts the
 * new secret on both names and drops the old secret. The alias stays so those
 * ACME files keep working until a later nginx maintain rewrites them.
 *
 * Key files are uploaded over SSH stdin. Guest `sshRemote` does not pass stdin,
 * and a secret in a remote command line is visible in the process list.
 */
import { spawnSync } from "node:child_process";
import { TSIG_KEY_NAME } from "./bind-render.mjs";
import { generateBindTsigSecret } from "./bind-tsig.mjs";

export const TSIG_NEXT_KEY_NAME = "hdc-bind-xfer-next";
export const TSIG_KEY_PATH = "/etc/bind/hdc/tsig.key";
export const TSIG_LOCAL_PATH = "/etc/bind/hdc/local.conf";

const SSH_OPTS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  "ConnectTimeout=10",
];

const KNOWN_KEYS = new Set([TSIG_KEY_NAME, TSIG_NEXT_KEY_NAME]);

/**
 * @param {string} s
 */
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

/**
 * @param {{ name: string, secret: string }[]} keys
 */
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
  while ((m = re.exec(String(text)))) {
    keys.push({ name: m[1], secret: m[2] });
  }
  return keys;
}

/**
 * @param {string} text
 * @param {string} name
 */
export function secretForKey(text, name) {
  return parseTsigKeyFile(text).find((k) => k.name === name)?.secret ?? "";
}

/**
 * @param {string} inner
 */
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
 * Rewrite only TSIG key references in named.conf.local.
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
 * Upload file bytes on SSH stdin so the secret is not an argument.
 * @param {{ user: string, host: string }} target
 * @param {string} remotePath
 * @param {string} content
 */
export function uploadOverSshStdin(target, remotePath, content) {
  const inner = `umask 077 && cat > ${shellQuote(remotePath)}`;
  const wrapped = target.user === "root" ? inner : `sudo -n bash -lc ${shellQuote(inner)}`;
  const remote = `bash -lc ${shellQuote(wrapped)}`;
  const r = spawnSync("ssh", [...SSH_OPTS, `${target.user}@${target.host}`, remote], {
    input: content,
    encoding: "utf8",
    timeout: 30000,
  });
  if (r.status !== 0) {
    const detail = `${r.stderr ?? ""}`.trim() || `exit ${r.status ?? 1}`;
    throw new Error(`stdin upload to ${target.host} failed: ${detail}`);
  }
}

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function capture(exec, cmd) {
  return exec.run(cmd, { capture: true });
}

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function captureOk(exec, cmd) {
  const r = capture(exec, cmd);
  if (!r || r.status !== 0) {
    const detail = `${r?.stderr ?? ""}`.trim() || `exit ${r?.status ?? 1}`;
    throw new Error(detail);
  }
  return r;
}

/**
 * Read a remote file. Content may contain a secret; callers must not log it.
 * @param {{ run: Function }} exec
 * @param {string} path
 */
function readRemote(exec, path) {
  return String(captureOk(exec, `cat ${shellQuote(path)}`).stdout ?? "");
}

/**
 * Keep the first backup so a rerun after a halfway stop can still restore the original.
 * @param {object} server
 * @param {string} path
 * @param {string} stamp
 */
function backupOne(server, path, stamp) {
  const listed = capture(server.exec, `ls -1 ${shellQuote(path)}.bak.tsig.* 2>/dev/null | head -n 1`);
  const existing = String(listed.stdout ?? "").trim().split("\n")[0];
  if (listed.status === 0 && existing) {
    server.backups.push({ path, bak: existing });
    return;
  }
  const bak = `${path}.bak.tsig.${stamp}`;
  captureOk(server.exec, `cp -a ${shellQuote(path)} ${shellQuote(bak)}`);
  server.backups.push({ path, bak });
}

/**
 * @param {object} server
 * @param {string} stamp
 * @param {string} keyPath
 * @param {string} localPath
 */
function backupServer(server, stamp, keyPath, localPath) {
  server.backups = [];
  backupOne(server, keyPath, stamp);
  backupOne(server, localPath, stamp);
}

/**
 * Install content while keeping the previous owner and mode.
 * @param {object} server
 * @param {string} path
 * @param {string} content
 */
function installFile(server, path, content) {
  const tmp = `${path}.hdc-tsig.tmp`;
  server.upload(tmp, content);
  captureOk(
    server.exec,
    `chown --reference=${shellQuote(path)} ${shellQuote(tmp)} && chmod --reference=${shellQuote(path)} ${shellQuote(tmp)} && mv -f ${shellQuote(tmp)} ${shellQuote(path)}`,
  );
}

/**
 * @param {object} server
 */
function restoreServer(server) {
  if (!server.backups?.length) return false;
  for (const item of server.backups) {
    const copied = capture(
      server.exec,
      `if [ -f ${shellQuote(item.bak)} ]; then cp -a ${shellQuote(item.bak)} ${shellQuote(item.path)}; fi`,
    );
    if (copied.status !== 0) return false;
  }
  const reload = capture(server.exec, server.reloadCmd);
  return reload.status === 0;
}

/**
 * @param {object} vault
 * @param {string} key
 */
async function vaultGet(vault, key) {
  const data = await vault.readSecrets({});
  return data && typeof data[key] === "string" ? data[key].trim() : "";
}

/**
 * Signed AXFR using a key file, so the secret is not a command argument.
 * @param {object} opts
 */
export function proveSignedTransfer(opts) {
  const tmp = opts.keyFile;
  opts.upload(tmp, renderNamedKey(opts.keyName, opts.secret));
  try {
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
 * @param {object} opts
 */
async function pollTransfer(opts) {
  const deadline = Date.now() + opts.waitMs;
  let last = "signed transfer failed";
  while (Date.now() <= deadline) {
    const r = opts.transfer(opts.keyName, opts.secret);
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
  const keyPath = opts.keyPath ?? TSIG_KEY_PATH;
  const localPath = opts.localPath ?? TSIG_LOCAL_PATH;
  const servers = opts.servers;
  for (const server of [servers.primary, servers.secondary]) {
    server.reloadCmd = server.reloadCmd ?? "rndc reload";
    server.checkCmd = server.checkCmd ?? "named-checkconf";
    server.keyPath = server.keyPath ?? keyPath;
    server.localPath = server.localPath ?? localPath;
  }

  await opts.vault.unlock({});
  const vaultCurrent = await vaultGet(opts.vault, vaultKey);
  const configSecret = String(opts.configSecret ?? "").trim();
  const current = vaultCurrent || configSecret;
  if (!current) throw new Error(`vault ${vaultKey} has no TSIG secret`);
  if (configSecret) {
    log(
      "warning: bind.tsig_secret is set in config.json; rotation uses the vault when it has a value and does not print the secret",
    );
  }

  let next = await vaultGet(opts.vault, nextVaultKey);
  const primaryKeyText = readRemote(servers.primary.exec, servers.primary.keyPath);
  const liveOld = secretForKey(primaryKeyText, TSIG_KEY_NAME) || current;

  if (phase === "prepare") {
    if (!next) {
      if (opts.dryRun) {
        log(`dry-run: would generate a new TSIG secret and save it to vault ${nextVaultKey} before any server change`);
      } else {
        next = generateBindTsigSecret();
        await opts.vault.setSecret(nextVaultKey, next);
        log(`saved pending TSIG secret to vault ${nextVaultKey}`);
      }
    } else {
      log(`reusing pending TSIG secret already in vault ${nextVaultKey}`);
    }
  } else {
    if (!opts.acmeUpdated) {
      throw new Error(
        "phase retire refuses to remove the old key until --acme-updated says the ACME credential files use hdc-bind-xfer-next and the pending secret",
      );
    }
    if (!next) throw new Error(`vault ${nextVaultKey} has no pending TSIG secret; run --only tsig first`);
  }

  const planned = [];
  for (const server of [servers.primary, servers.secondary]) {
    const keyText = readRemote(server.exec, server.keyPath);
    const localText = readRemote(server.exec, server.localPath);
    const oldSecret = secretForKey(keyText, TSIG_KEY_NAME) || liveOld;
    const keyNext =
      phase === "prepare"
        ? renderTsigKeyFile([
            { name: TSIG_KEY_NAME, secret: oldSecret },
            { name: TSIG_NEXT_KEY_NAME, secret: next || "pending-not-generated" },
          ])
        : renderTsigKeyFile([
            { name: TSIG_KEY_NAME, secret: next },
            { name: TSIG_NEXT_KEY_NAME, secret: next },
          ]);
    const localNext = rewriteLocalKeyRefs(localText, server.role, phase === "prepare" ? "overlap" : "promoted");
    planned.push({ server, keyNext, localNext });
    log(`${opts.dryRun ? "dry-run: would change" : "will change"} ${server.label}: ${server.keyPath}, ${server.localPath}`);
  }

  if (opts.dryRun) {
    return {
      ok: true,
      dry_run: true,
      phase,
      files: planned.map((p) => ({
        server: p.server.label,
        files: [p.server.keyPath, p.server.localPath],
      })),
      vault_writes: false,
    };
  }

  const stamp = (opts.nowStamp ?? (() => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")))();
  try {
    for (const item of planned) {
      backupServer(item.server, stamp, item.server.keyPath, item.server.localPath);
      installFile(item.server, item.server.keyPath, item.keyNext);
      installFile(item.server, item.server.localPath, item.localNext);
    }
    for (const item of planned) {
      captureOk(item.server.exec, item.server.checkCmd);
      log(`named-checkconf ok on ${item.server.label}`);
    }
    for (const item of planned) {
      const reload = capture(item.server.exec, item.server.reloadCmd);
      if (!reload || reload.status !== 0) {
        throw new Error(`rndc reload failed on ${item.server.label}`);
      }
      log(`rndc reload requested on ${item.server.label}`);
    }

    const proofKey = phase === "prepare" ? TSIG_NEXT_KEY_NAME : TSIG_KEY_NAME;
    const transferred = await pollTransfer({
      transfer: opts.transfer,
      keyName: proofKey,
      secret: next,
      waitMs,
      intervalMs,
    });
    if (!transferred.ok) {
      throw new Error(`signed zone transfer with the new key failed: ${transferred.detail}`);
    }
    log(`signed zone transfer succeeded with key ${proofKey}`);

    if (phase === "retire") {
      const refused = await pollTransfer({
        transfer: (keyName, secret) => {
          const r = opts.transfer(keyName, secret);
          return { ok: !r.ok, detail: r.ok ? "old secret still accepted" : "old secret refused" };
        },
        keyName: TSIG_KEY_NAME,
        secret: current,
        waitMs,
        intervalMs,
      });
      if (!refused.ok) throw new Error("old TSIG secret was still accepted after retire");
      log("signed zone transfer with the old secret was refused");
      await opts.vault.setSecret(vaultKey, next);
      if (typeof opts.vault.deleteSecret === "function") {
        await opts.vault.deleteSecret(nextVaultKey);
      }
      log(`vault ${vaultKey} now holds the new TSIG secret; pending copy removed`);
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
    const states = [];
    for (const server of [servers.primary, servers.secondary]) {
      const restored = restoreServer(server);
      states.push({
        server: server.label,
        state: restored ? "restored previous key files and reloaded" : "restore not confirmed",
      });
    }
    let oldOk = false;
    try {
      const oldTransfer = opts.transfer(TSIG_KEY_NAME, current);
      oldOk = oldTransfer.ok === true;
    } catch {
      oldOk = false;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${detail}; rollback ${oldOk ? "transfer with the previous key works" : "transfer with the previous key FAILED"}; ` +
        states.map((s) => `${s.server}: ${s.state}`).join("; "),
    );
  }
}
