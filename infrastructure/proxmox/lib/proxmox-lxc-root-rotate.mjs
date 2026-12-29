import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { stderr as errout } from "node:process";

import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { servicesPackagesDir } from "hdc/package/clumps-root.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { fetchClusterVmResources } from "./proxmox-host-provisioner.mjs";
import { pveData, pveDataArray, pveJsonRequest } from "./pve-http.mjs";
import { authorizeProxmoxForHost } from "./proxmox-deploy-auth.mjs";
import { resolvePveSshForHost } from "./proxmox-pve-ssh.mjs";
import { loadProxmoxPackageConfig } from "./proxmox-package-config.mjs";
import {
  lxcRootPasswordVaultKey,
  readVaultSecret,
} from "./lxc-root-password.mjs";
import { parseRootHash } from "./lxc-shadow.mjs";

export const ROTATE_LXC_ROOT_FLAG = "rotate-lxc-root";
const REFUSED_VMID = 488;

/**
 * @param {string} line
 */
function defaultLog(line) {
  errout.write(`[proxmox] maintain: ${line}\n`);
}

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Strong password. Callers must not log the return value.
 */
export function generateLxcRootPassword() {
  return randomBytes(32).toString("base64url");
}

/**
 * @param {string} systemId
 * @param {{ servicesDir?: string }} [opts]
 */
export function findGuestConfig(systemId, opts = {}) {
  const servicesDir = opts.servicesDir ?? servicesPackagesDir();
  /** @type {string[]} */
  const names = readdirSync(servicesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  for (const name of names) {
    const clumpRoot = join(servicesDir, name);
    let loaded;
    try {
      loaded = loadClumpConfigFromClumpRoot(clumpRoot, {
        exampleRel: `clumps/services/${name}/config.example.json`,
      });
    } catch {
      continue;
    }
    const cfg = loaded?.data;
    if (!isObject(cfg)) continue;
    const deployments = Array.isArray(cfg.deployments) ? cfg.deployments : [];
    for (const dep of deployments) {
      if (!isObject(dep)) continue;
      if (String(dep.system_id ?? "").trim() === systemId) {
        return { clump: name, deployment: dep, defaults: isObject(cfg.defaults) ? cfg.defaults : {} };
      }
    }
    const deploy = isObject(cfg.deploy) ? cfg.deploy : null;
    if (deploy && String(deploy.system_id ?? "").trim() === systemId) {
      return { clump: name, deployment: deploy, defaults: cfg };
    }
  }
  return null;
}

/**
 * @param {Record<string, unknown>} deployment
 * @param {Record<string, unknown>} defaults
 */
export function guestIdentityFromConfig(deployment, defaults) {
  const px = isObject(deployment.proxmox)
    ? deployment.proxmox
    : isObject(defaults.proxmox)
      ? defaults.proxmox
      : {};
  const lxc = isObject(px.lxc) ? px.lxc : {};
  const vmid = typeof lxc.vmid === "number" ? lxc.vmid : Number(lxc.vmid);
  const hostname = typeof lxc.hostname === "string" ? lxc.hostname.trim() : "";
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const password = typeof lxc.password === "string" ? lxc.password : "";
  return { vmid, hostname, hostId, lxc, exposedPassword: password };
}

/**
 * Decide whether this run generates a new password or finishes an interrupted one.
 *
 * @param {{ vaultStatus: string; vaultEqualsGuest: boolean | null; vaultEqualsExposed: boolean; resume: boolean }} input
 */
export function rotateStateCase(input) {
  if (input.vaultStatus === "missing") {
    return { case: "vault-missing", action: input.resume ? "refuse-resume" : "generate" };
  }
  if (input.vaultEqualsExposed) {
    return { case: "vault-equals-exposed", action: input.resume ? "refuse-resume" : "generate" };
  }
  if (input.vaultEqualsGuest === false) {
    return { case: "vault-differs-from-guest", action: "resume" };
  }
  if (input.vaultEqualsGuest === true) {
    return { case: "vault-equals-guest", action: input.resume ? "already-applied" : "generate" };
  }
  return { case: "guest-hash-unread", action: "unknown" };
}

/**
 * @param {string[]} argv
 */
function argvFlag(argv, name) {
  return argv.includes(`--${name}`);
}

/**
 * @param {string[]} argv
 * @param {string} name
 */
function argvValue(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  if (idx < 0) return "";
  const next = argv[idx + 1];
  if (!next || next.startsWith("--")) return "";
  return next;
}

/**
 * @param {object} auth
 * @param {string} node
 * @param {number} vmid
 */
async function readLxcConfig(auth, node, vmid) {
  const body = await pveJsonRequest(
    "GET",
    auth.host.apiBase,
    `/nodes/${encodeURIComponent(node)}/lxc/${vmid}/config`,
    auth.authorization,
    auth.rejectUnauthorized,
  );
  const data = pveData(body);
  return isObject(data) ? data : {};
}

/**
 * @param {object} auth
 * @param {string} node
 * @param {number} vmid
 */
async function readLxcStatus(auth, node, vmid) {
  const body = await pveJsonRequest(
    "GET",
    auth.host.apiBase,
    `/nodes/${encodeURIComponent(node)}/lxc/${vmid}/status/current`,
    auth.authorization,
    auth.rejectUnauthorized,
  );
  const data = pveData(body);
  return isObject(data) ? data : {};
}

/**
 * @param {object} auth
 * @param {string} node
 * @param {number} vmid
 */
async function listSnapshots(auth, node, vmid) {
  const body = await pveJsonRequest(
    "GET",
    auth.host.apiBase,
    `/nodes/${encodeURIComponent(node)}/lxc/${vmid}/snapshot`,
    auth.authorization,
    auth.rejectUnauthorized,
  );
  return pveDataArray(body).filter((row) => String(row.name ?? "") !== "current");
}

/**
 * @param {object} auth
 * @param {number} vmid
 */
async function backupRunning(auth, vmid) {
  const body = await pveJsonRequest(
    "GET",
    auth.host.apiBase,
    "/cluster/tasks",
    auth.authorization,
    auth.rejectUnauthorized,
  );
  return pveDataArray(body).some((task) => {
    const type = String(task.type ?? "");
    const id = String(task.id ?? "");
    const status = String(task.status ?? "");
    const end = task.endtime;
    const running = !end && status !== "stopped" && status !== "OK";
    return running && (type.includes("vzdump") || type.includes("backup")) && (id === String(vmid) || String(task.upid ?? "").includes(`:${vmid}:`));
  });
}

const LOCK_STATE_SCRIPT = `python3 -c 'import sys
line=next((l for l in open("/etc/shadow") if l.startswith("root:")), "")
h=line.split(":")[1] if line else ""
if h=="": print("empty")
elif h[0] in "!*": print("locked")
else: print("unlocked")
'`;

/**
 * Remote apply script. Password arrives only on stdin. Output is a status word, never a hash.
 */
export const APPLY_SCRIPT = `python3 -c '
import crypt, os, sys, tempfile
password = sys.stdin.read()
if password.endswith("\\n"):
    password = password[:-1]
path = os.environ.get("HDC_SHADOW_PATH", "/etc/shadow")
root = os.environ.get("HDC_MOUNT_ROOT", "")
if root:
    real_root = os.path.realpath(root)
    real_shadow = os.path.realpath(path)
    if os.path.islink(path) and not (real_shadow == real_root or real_shadow.startswith(real_root + os.sep)):
        print("symlink-escape")
        raise SystemExit(3)
    if os.path.islink(path):
        print("symlink")
        raise SystemExit(3)
lines = open(path, "r", encoding="utf-8").read().splitlines()
idx = next((i for i,l in enumerate(lines) if l.startswith("root:")), -1)
if idx < 0:
    print("no-root")
    raise SystemExit(3)
parts = lines[idx].split(":")
old = parts[1] if len(parts) > 1 else ""
if old == "":
    print("empty")
    raise SystemExit(4)
locked = old[0] in "!*"
prefix = ""
if locked:
    if old.startswith("!*"): prefix = "!*"
    elif old.startswith("!!"): prefix = "!!"
    elif old.startswith("!"): prefix = "!"
    else: prefix = "!"
new_hash = crypt.crypt(password, crypt.mksalt(crypt.METHOD_SHA512))
parts[1] = prefix + new_hash
lines[idx] = ":".join(parts)
st = os.stat(path)
fd, tmp = tempfile.mkstemp(prefix=".shadow.hdc-rotate.", dir=os.path.dirname(path))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write("\\n".join(lines) + "\\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.chown(tmp, st.st_uid, st.st_gid)
    os.chmod(tmp, st.st_mode & 0o777)
    os.rename(tmp, path)
    dirfd = os.open(os.path.dirname(path), os.O_RDONLY)
    try:
        os.fsync(dirfd)
    finally:
        os.close(dirfd)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
check = next(l for l in open(path, encoding="utf-8") if l.startswith("root:")).split(":")[1]
body = check[len(prefix):] if prefix and check.startswith(prefix) else check
ok = crypt.crypt(password, check if not prefix else body) == (check if not prefix else body) or crypt.crypt(password, body) == body
still_locked = check[:1] in "!*"
if (not ok) or (still_locked != locked):
    print("verify-failed")
    raise SystemExit(5)
print("locked" if still_locked else "unlocked")
'`;

/**
 * @param {{ user: string; host: string }} ssh
 * @param {string} script
 * @param {string} [stdinText]
 */
const MATCH_SCRIPT = `python3 -c '
import crypt, os, sys
password = sys.stdin.read()
if password.endswith("\\n"):
    password = password[:-1]
line = next((l for l in open(os.environ.get("HDC_SHADOW_PATH", "/etc/shadow")) if l.startswith("root:")), "")
h = line.split(":")[1] if line else ""
if h == "":
    print("empty")
    raise SystemExit(4)
body = h
while body[:1] in "!*" and not body.startswith("$"):
    body = body[1:]
print("match" if body and crypt.crypt(password, body) == body else "differ")
'`;

/**
 * @param {{ user: string; host: string }} ssh
 * @param {number} vmid
 * @param {string} password
 */
function guestPasswordMatches(ssh, vmid, password) {
  const r = sshWithStdin(ssh, `pct exec ${vmid} -- ${MATCH_SCRIPT}`, password);
  const word = String(r.stdout ?? "").trim();
  if (word === "match") return true;
  if (word === "differ") return false;
  return null;
}

/**
 * Read a stopped guest hash by mounting, then always unmount. Does not start the guest.
 * @param {{ user: string; host: string }} ssh
 * @param {number} vmid
 * @param {string} password
 * @param {(line: string) => void} log
 */
function stoppedGuestPasswordMatches(ssh, vmid, password, log) {
  const status = sshWithStdin(ssh, `pct status ${vmid}`);
  if (!String(status.stdout).includes("stopped")) return null;
  const mount = sshWithStdin(ssh, `pct mount ${vmid}`);
  if (mount.status !== 0) return null;
  const mountRoot = String(mount.stdout).trim().split(/\s+/).pop();
  try {
    const script = `HDC_SHADOW_PATH=${shellQuote(`${mountRoot}/etc/shadow`)} ${MATCH_SCRIPT}`;
    const r = sshWithStdin(ssh, script, password);
    const word = String(r.stdout ?? "").trim();
    if (word === "match") return true;
    if (word === "differ") return false;
    return null;
  } finally {
    const unmount = sshWithStdin(ssh, `pct unmount ${vmid}`);
    if (unmount.status !== 0) {
      log(`UNMOUNT FAILED for CT ${vmid}. Recovery: pct unmount ${vmid}`);
    }
  }
}

/**
 * @param {{ user: string; host: string }} ssh
 * @param {string} script
 * @param {string} [stdinText]
 */
export function sshWithStdin(ssh, script, stdinText) {
  const remote = `bash -lc ${JSON.stringify(script)}`;
  const r = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", `${ssh.user}@${ssh.host}`, remote],
    {
      input: stdinText ?? "",
      encoding: "utf8",
      timeout: 60_000,
      shell: false,
    },
  );
  return {
    status: typeof r.status === "number" ? r.status : 1,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    argv: ["ssh", remote],
  };
}

/**
 * @param {string[]} argv
 * @param {string} clumpRoot
 * @param {Record<string, unknown>} [deps]
 */
export async function maybeRunLxcRootRotate(argv, clumpRoot, deps = {}) {
  if (!argvFlag(argv, ROTATE_LXC_ROOT_FLAG)) return { handled: false };
  const log = typeof deps.log === "function" ? deps.log : defaultLog;
  const dryRun = argvFlag(argv, "dry-run");
  const resume = argvFlag(argv, "resume");
  const systemId = argvValue(argv, "system-id");
  if (!systemId) {
    return fail(log, "rotate-lxc-root requires --system-id for exactly one guest");
  }
  if (argv.includes("--vmid") && argvValue(argv, "system-id") && argv.filter((a) => a === "--system-id").length > 1) {
    return fail(log, "rotate-lxc-root accepts one guest");
  }

  const found = typeof deps.findGuestConfig === "function" ? deps.findGuestConfig(systemId) : findGuestConfig(systemId);
  if (!found) return fail(log, `${systemId}: no service config declares this system id`);
  const identity = guestIdentityFromConfig(found.deployment, found.defaults);
  if (!Number.isFinite(identity.vmid) || identity.vmid <= 0) {
    return fail(log, `${systemId}: config has no proxmox.lxc.vmid`);
  }
  if (identity.vmid === REFUSED_VMID) {
    return fail(log, `CT ${REFUSED_VMID} is refused`);
  }
  if (!identity.hostname) {
    return fail(log, `${systemId}: config proxmox.lxc.hostname is required before a root password rotate`);
  }

  const vault = deps.vault ?? createPackageVaultAccess();
  if (!deps.vault && typeof vault.unlock === "function") {
    try {
      await vault.unlock({});
    } catch (err) {
      return fail(log, `vault is locked; guest was not touched (${String(err?.message || err)})`);
    }
  }

  const auth =
    typeof deps.authorize === "function"
      ? await deps.authorize(identity.hostId)
      : await authorizeProxmoxForHost({ clumpRoot, hostId: identity.hostId, vault });
  const resources =
    typeof deps.fetchResources === "function"
      ? await deps.fetchResources(auth)
      : await fetchClusterVmResources(auth.host.apiBase, auth.authorization, auth.rejectUnauthorized);
  const row = resources.find((r) => Number(r.vmid) === identity.vmid);
  if (!row) return fail(log, `${systemId}: CT ${identity.vmid} is not in the live cluster`);
  const liveNode = String(row.node ?? "").trim();
  const liveName = String(row.name ?? "").trim();
  const liveType = String(row.type ?? "").trim();
  if (liveType === "qemu") return fail(log, `${systemId}: CT ${identity.vmid} is a QEMU VM; refusing`);
  if (liveType && liveType !== "lxc") return fail(log, `${systemId}: guest type ${liveType} is not an LXC`);
  if (liveName !== identity.hostname) {
    return fail(log, `${systemId}: hostname mismatch: config ${identity.hostname}, live ${liveName}`);
  }
  const requestedNode = argvValue(argv, "node");
  if (requestedNode && requestedNode !== liveNode) {
    return fail(log, `${systemId}: live node is ${liveNode}, not ${requestedNode}`);
  }

  const cfg =
    typeof deps.readConfig === "function"
      ? await deps.readConfig(liveNode, identity.vmid)
      : await readLxcConfig(auth, liveNode, identity.vmid);
  const status =
    typeof deps.readStatus === "function"
      ? await deps.readStatus(liveNode, identity.vmid)
      : await readLxcStatus(auth, liveNode, identity.vmid);
  if (cfg.template === 1 || cfg.template === true || row.template === 1) {
    return fail(log, `${systemId}: CT ${identity.vmid} is a template`);
  }
  if (cfg.lock || row.lock) {
    return fail(log, `${systemId}: CT ${identity.vmid} is locked (${cfg.lock || row.lock})`);
  }
  const snapshots =
    typeof deps.listSnapshots === "function"
      ? await deps.listSnapshots(liveNode, identity.vmid)
      : await listSnapshots(auth, liveNode, identity.vmid);
  if (snapshots.length) return fail(log, `${systemId}: CT ${identity.vmid} has a snapshot`);
  const backingUp =
    typeof deps.backupRunning === "function"
      ? await deps.backupRunning(identity.vmid)
      : await backupRunning(auth, identity.vmid);
  if (backingUp) return fail(log, `${systemId}: backup in progress for CT ${identity.vmid}`);

  const running = String(status.status ?? row.status ?? "") === "running";
  let vaultKey;
  try {
    vaultKey = lxcRootPasswordVaultKey(identity.lxc, systemId, {
      requireExplicitVaultKey: found.clump === "postfix-relay",
    });
  } catch (err) {
    return fail(log, String(err?.message || err));
  }

  const vaultRead = await readVaultSecret(vault, vaultKey);
  if (vaultRead.status === "locked" || vaultRead.status === "failed") {
    return fail(log, `vault ${vaultRead.status} while reading ${vaultKey}; guest was not touched`);
  }

  let lockState = "unread";
  let vaultEqualsGuest = null;
  const ssh =
    typeof deps.sshForNode === "function"
      ? deps.sshForNode(liveNode)
      : resolvePveSshForHost(clumpRoot, nodeHostId(clumpRoot, liveNode, identity.hostId));

  if (typeof deps.readLockState === "function") {
    const lockRead = await deps.readLockState({ node: liveNode, vmid: identity.vmid, running, dryRun });
    const word = String(lockRead?.state ?? lockRead?.stdout ?? lockRead ?? "").trim();
    if (word === "empty") return fail(log, `${systemId}: root hash is empty; passwordless root is a security problem`);
    if (word === "locked" || word === "unlocked") lockState = word;
  } else if (running) {
    const lockRead = sshWithStdin(ssh, `pct exec ${identity.vmid} -- ${LOCK_STATE_SCRIPT}`);
    const word = String(lockRead.stdout ?? "").trim();
    if (word === "empty") return fail(log, `${systemId}: root hash is empty; passwordless root is a security problem`);
    if (word === "locked" || word === "unlocked") lockState = word;
  }

  if (vaultRead.status === "found") {
    if (typeof deps.guestMatchesPassword === "function") {
      vaultEqualsGuest = await deps.guestMatchesPassword(vaultRead.value);
    } else if (running) {
      vaultEqualsGuest = guestPasswordMatches(ssh, identity.vmid, vaultRead.value);
    } else if (!dryRun) {
      vaultEqualsGuest = stoppedGuestPasswordMatches(ssh, identity.vmid, vaultRead.value, log);
    }
  }

  const vaultEqualsExposed =
    vaultRead.status === "found" && identity.exposedPassword.length > 0 && vaultRead.value === identity.exposedPassword;
  const decision = rotateStateCase({
    vaultStatus: vaultRead.status,
    vaultEqualsGuest,
    vaultEqualsExposed,
    resume,
  });

  log(
    `${systemId}: node ${liveNode}, ${running ? "running" : "stopped"}, root ${lockState}, vault key ${vaultKey}, case ${decision.case}`,
  );

  if (dryRun) {
    return {
      handled: true,
      ok: true,
      result: {
        ok: true,
        dry_run: true,
        system_id: systemId,
        vmid: identity.vmid,
        node: liveNode,
        running,
        root_lock: lockState,
        vault_key: vaultKey,
        state_case: decision.case,
        action: decision.action,
      },
    };
  }

  if (decision.action === "refuse-resume") {
    return fail(log, `${systemId}: --resume cannot continue case ${decision.case}`);
  }
  if (decision.action === "already-applied") {
    return {
      handled: true,
      ok: true,
      result: { ok: true, system_id: systemId, resumed: true, changed: false, vault_key: vaultKey },
    };
  }
  if (decision.action === "unknown") {
    return fail(log, `${systemId}: could not compare the guest password with the vault; guest was not changed`);
  }

  const previousKey = `${vaultKey}_PREVIOUS`;
  let password = "";
  let generated = false;
  if (decision.action === "resume") {
    if (vaultRead.status !== "found") return fail(log, `${systemId}: resume needs the saved vault password`);
    password = vaultRead.value;
  } else {
    const gen = typeof deps.generatePassword === "function" ? deps.generatePassword : generateLxcRootPassword;
    password = gen();
    generated = true;
    if (vaultRead.status === "found") {
      try {
        await vault.setSecret(previousKey, vaultRead.value);
        const prevBack = await readVaultSecret(vault, previousKey);
        if (prevBack.status !== "found" || prevBack.value !== vaultRead.value) {
          return fail(log, `${systemId}: could not keep the previous vault password; guest was not touched`);
        }
      } catch (err) {
        return fail(log, `${systemId}: vault save failed; guest was not touched`);
      }
    }
    try {
      await vault.setSecret(vaultKey, password);
    } catch {
      return fail(log, `${systemId}: vault save failed; guest was not touched`);
    }
    const back = await readVaultSecret(vault, vaultKey);
    if (back.status !== "found" || back.value !== password) {
      return fail(log, `${systemId}: vault readback did not confirm ${vaultKey}; guest was not touched`);
    }
  }

  const apply =
    typeof deps.applyPassword === "function"
      ? await deps.applyPassword({
          node: liveNode,
          vmid: identity.vmid,
          running,
          password,
          ssh,
        })
      : await applyOnNode({ ssh, vmid: identity.vmid, running, password, log });

  password = "";
  if (!apply.ok) {
    return fail(log, apply.message || `${systemId}: guest password update failed`);
  }
  if (generated && vaultRead.status === "found" && typeof vault.deleteSecret === "function") {
    try {
      await vault.deleteSecret(previousKey);
    } catch {
      log(`${systemId}: new password verified; previous vault copy ${previousKey} is still stored`);
    }
  }
  return {
    handled: true,
    ok: true,
    result: {
      ok: true,
      system_id: systemId,
      vmid: identity.vmid,
      node: liveNode,
      vault_key: vaultKey,
      state_case: decision.case,
      generated,
      root_lock: apply.lockState ?? lockState,
    },
  };
}

/**
 * @param {string} clumpRoot
 * @param {string} liveNode
 * @param {string} fallbackHostId
 */
function nodeHostId(clumpRoot, liveNode, fallbackHostId) {
  try {
    const loaded = loadProxmoxPackageConfig(clumpRoot);
    const clusters = Array.isArray(loaded.data?.clusters) ? loaded.data.clusters : [];
    for (const cl of clusters) {
      if (!isObject(cl) || !Array.isArray(cl.hosts)) continue;
      for (const h of cl.hosts) {
        if (isObject(h) && String(h.pve_node ?? h.node ?? "") === liveNode && typeof h.id === "string") return h.id;
      }
    }
  } catch {
    // Fall back to the config host id only for SSH lookup after the live node is known.
  }
  return fallbackHostId;
}

/**
 * @param {{ ssh: { user: string; host: string }; vmid: number; running: boolean; password: string; log: (line: string) => void }} opts
 */
async function applyOnNode(opts) {
  const { ssh, vmid, running, password, log } = opts;
  let mounted = false;
  const unmount = () => {
    if (!mounted) return { ok: true };
    const r = sshWithStdin(ssh, `pct unmount ${vmid}`);
    if (r.status !== 0) {
      log(`UNMOUNT FAILED for CT ${vmid}. Recovery: pct unmount ${vmid}`);
      return { ok: false };
    }
    mounted = false;
    return { ok: true };
  };
  const onStop = () => {
    unmount();
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  try {
    if (!running) {
      const again = sshWithStdin(ssh, `pct status ${vmid}`);
      if (!String(again.stdout).includes("stopped")) {
        return { ok: false, message: `CT ${vmid} is no longer stopped; refusing to mount` };
      }
      const mount = sshWithStdin(ssh, `pct mount ${vmid}`);
      if (mount.status !== 0) return { ok: false, message: `pct mount failed for CT ${vmid}` };
      mounted = true;
      const mountRoot = String(mount.stdout).trim().split(/\s+/).pop();
      const script = `HDC_MOUNT_ROOT=${shellQuote(mountRoot)} HDC_SHADOW_PATH=${shellQuote(`${mountRoot}/etc/shadow`)} ${APPLY_SCRIPT}`;
      const applied = sshWithStdin(ssh, script, password);
      const unmounted = unmount();
      if (!unmounted.ok) return { ok: false, message: `UNMOUNT FAILED for CT ${vmid}. Recovery: pct unmount ${vmid}` };
      if (applied.status !== 0) return { ok: false, message: `shadow update failed for CT ${vmid}` };
      return { ok: true, lockState: String(applied.stdout).trim() };
    }
    const applied = sshWithStdin(ssh, `pct exec ${vmid} -- ${APPLY_SCRIPT}`, password);
    if (applied.status !== 0) {
      const word = String(applied.stdout).trim();
      if (word === "empty") return { ok: false, message: `CT ${vmid}: root hash is empty; passwordless root is a security problem` };
      return { ok: false, message: `guest password update failed for CT ${vmid}` };
    }
    return { ok: true, lockState: String(applied.stdout).trim() };
  } finally {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    if (mounted) unmount();
  }
}

/**
 * @param {string} value
 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {(line: string) => void} log
 * @param {string} message
 */
function fail(log, message) {
  log(message);
  return { handled: true, ok: false, result: { ok: false, message } };
}

export { parseRootHash };
