import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { stderr as errout } from "node:process";

import { tryLoadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { servicesPackagesDir } from "hdc/package/clumps-root.mjs";
import { createPackageVaultAccess } from "hdc/package/package-vault-access.mjs";
import { fetchClusterVmResources } from "./proxmox-host-provisioner.mjs";
import { pveData, pveDataArray, pveJsonRequest } from "./pve-http.mjs";
import { authorizeProxmoxForHost } from "./proxmox-deploy-auth.mjs";
import { resolvePveSshForHost } from "./proxmox-pve-ssh.mjs";
import { loadProxmoxPackageConfig } from "./proxmox-package-config.mjs";
import { collectDeploymentsFromPackageData } from "./proxmox-backup-maintain.mjs";
import {
  lxcRootPasswordVaultKey,
  readVaultSecret,
} from "./lxc-root-password.mjs";
import { parseRootHash } from "./lxc-shadow.mjs";

export const ROTATE_LXC_ROOT_FLAG = "rotate-lxc-root";
const REFUSED_VMID = 488;
const EXPLICIT_FLAGS = ["vmid", "node", "hostname", "vault-key"];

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
 * POSIX single-quote. Safe for a remote `bash -lc` payload, including Windows OpenSSH.
 * @param {string} value
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * One remote command string. Newlines stay newlines; `$` and backticks stay literal.
 * @param {string} script
 */
export function remoteBashLc(script) {
  return `bash -lc ${shellQuote(script)}`;
}

/**
 * Strong password. Callers must not log the return value.
 */
export function generateLxcRootPassword() {
  return randomBytes(32).toString("base64url");
}

/**
 * Canonical LXC rootfs path on a Proxmox node.
 * @param {number} vmid
 */
export function lxcRootfsPath(vmid) {
  return `/var/lib/lxc/${Number(vmid)}/rootfs`;
}

/**
 * @param {Record<string, unknown>} data
 * @returns {Record<string, unknown>[]}
 */
function deploymentsOf(data) {
  const rows = collectDeploymentsFromPackageData(data);
  const deploy = isObject(data.deploy) ? data.deploy : null;
  if (deploy) rows.push(deploy);
  return rows;
}

/**
 * @param {string} systemId
 * @param {{ servicesDir?: string }} [opts]
 */
export function findGuestConfig(systemId, opts = {}) {
  const servicesDir = opts.servicesDir ?? servicesPackagesDir();
  for (const guest of listConfiguredLxcGuests({ servicesDir }).guests) {
    if (guest.systemId === systemId) {
      return {
        clump: guest.clump,
        deployment: guest.deployment,
        defaults: guest.defaults,
        cfg: guest.cfg,
        exposedPasswords: guest.exposedPasswords,
      };
    }
  }
  return null;
}

/**
 * Same deep merge service deploy uses in mergeDeploymentEntry: defaults first,
 * then the deployment entry overrides nested objects field by field.
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} source
 */
function deepMerge(target, source) {
  for (const [key, val] of Object.entries(source)) {
    if (isObject(val) && isObject(target[key])) {
      deepMerge(/** @type {Record<string, unknown>} */ (target[key]), val);
    } else {
      target[key] = val;
    }
  }
  return target;
}

/**
 * @param {Record<string, unknown>} defaults
 * @param {Record<string, unknown>} entry
 */
export function mergeDeploymentEntry(defaults, entry) {
  const base = structuredClone(defaults);
  deepMerge(base, entry);
  return base;
}

/**
 * Defaults the way deploy normalizes them. A deployments[] config uses cfg.defaults.
 * A legacy deploy + proxmox config copies the flat proxmox block into defaults.
 * @param {Record<string, unknown>} cfg
 */
export function defaultsForDeployMerge(cfg) {
  if (Array.isArray(cfg.deployments) && cfg.deployments.length > 0) {
    return isObject(cfg.defaults) ? cfg.defaults : {};
  }
  /** @type {Record<string, unknown>} */
  const defaults = isObject(cfg.defaults) ? structuredClone(cfg.defaults) : {};
  if (isObject(cfg.proxmox)) defaults.proxmox = structuredClone(cfg.proxmox);
  return defaults;
}

/**
 * @param {unknown} lxc
 * @param {string[]} into
 */
function collectLxcPassword(lxc, into) {
  if (!isObject(lxc)) return;
  const password = lxc.password;
  if (typeof password === "string" && password.length > 0 && !into.includes(password)) into.push(password);
}

/**
 * Every plain-text root password deploy can read for this guest, including a
 * losing defaults or legacy value. Callers must not log the return value.
 * @param {Record<string, unknown>} cfg
 * @param {Record<string, unknown>} deployment
 * @param {Record<string, unknown>} defaults
 * @param {Record<string, unknown>} merged
 */
export function plaintextRootPasswords(cfg, deployment, defaults, merged) {
  /** @type {string[]} */
  const passwords = [];
  const depPx = isObject(deployment.proxmox) ? deployment.proxmox : null;
  const defPx = isObject(defaults.proxmox) ? defaults.proxmox : null;
  const cfgPx = isObject(cfg.proxmox) ? cfg.proxmox : null;
  const mergedPx = isObject(merged.proxmox) ? merged.proxmox : null;
  collectLxcPassword(depPx?.lxc, passwords);
  collectLxcPassword(defPx?.lxc, passwords);
  collectLxcPassword(cfgPx?.lxc, passwords);
  collectLxcPassword(mergedPx?.lxc, passwords);
  return passwords;
}

/**
 * Every LXC a service config declares. Used to keep the unconfigured-guest form
 * from touching a guest that already has a system id.
 *
 * @param {{ servicesDir?: string }} [opts]
 */
export function listConfiguredLxcGuests(opts = {}) {
  const servicesDir = opts.servicesDir ?? servicesPackagesDir();
  /** @type {{ clump: string; systemId: string; vmid: number; vaultKey: string; deployment: Record<string, unknown>; defaults: Record<string, unknown>; cfg: Record<string, unknown>; exposedPasswords: string[] }[]} */
  const guests = [];
  /** @type {string[]} */
  const skipped = [];
  let names = [];
  try {
    names = readdirSync(servicesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (err) {
    if (opts.strict) throw err;
    return { guests, skipped };
  }
  for (const name of names) {
    const clumpRoot = join(servicesDir, name);
    const loaded = tryLoadClumpConfigFromClumpRoot(clumpRoot, {
      exampleRel: `clumps/services/${name}/config.example.json`,
    });
    if (loaded.missing) {
      if (!loaded.resolved?.privateRoot) {
        throw new Error("hdc-private was not found while checking declared guests");
      }
      skipped.push(name);
      continue;
    }
    if (!loaded.ok || !isObject(loaded.data)) {
      throw new Error(`${name}: cannot read service config while checking declared guests`);
    }
    const cfg = loaded.data;
    const defaults = defaultsForDeployMerge(cfg);
    for (const dep of deploymentsOf(cfg)) {
      const merged = mergeDeploymentEntry(defaults, dep);
      const identity = guestIdentityFromConfig(merged, defaults);
      if (!Number.isFinite(identity.vmid) || identity.vmid <= 0) continue;
      const systemId = String(merged.system_id ?? dep.system_id ?? "").trim();
      let vaultKey = "";
      try {
        vaultKey = lxcRootPasswordVaultKey(identity.lxc, systemId, {
          requireExplicitVaultKey: name === "postfix-relay",
        });
      } catch {
        vaultKey = "";
      }
      guests.push({
        clump: name,
        systemId,
        vmid: identity.vmid,
        vaultKey,
        deployment: dep,
        defaults: isObject(defaults) ? defaults : {},
        cfg,
        exposedPasswords: plaintextRootPasswords(cfg, dep, defaults, merged),
      });
    }
  }
  if (opts.strict && guests.length === 0) {
    throw new Error("no declared guests found while checking service configs");
  }
  const owners = new Map();
  for (const guest of guests) {
    if (!guest.vaultKey) continue;
    const previous = owners.get(guest.vaultKey);
    if (previous) {
      throw new Error(
        `vault key ${guest.vaultKey} is shared by ${previous.systemId || previous.clump} and ${guest.systemId || guest.clump}`,
      );
    }
    owners.set(guest.vaultKey, guest);
  }
  return { guests, skipped };
}

/**
 * @param {Record<string, unknown>} deployment
 * @param {Record<string, unknown>} defaults
 */
export function guestIdentityFromConfig(deployment, defaults) {
  const merged = mergeDeploymentEntry(isObject(defaults) ? defaults : {}, deployment);
  const px = isObject(merged.proxmox) ? merged.proxmox : {};
  const lxc = isObject(px.lxc) ? px.lxc : {};
  const vmid = typeof lxc.vmid === "number" ? lxc.vmid : Number(lxc.vmid);
  const hostname = typeof lxc.hostname === "string" ? lxc.hostname.trim() : "";
  const hostId = typeof px.host_id === "string" ? px.host_id.trim() : "";
  const password = typeof lxc.password === "string" ? lxc.password : "";
  return { vmid, hostname, hostId, lxc, exposedPassword: password, merged };
}

/**
 * Decide whether this run generates a new password or finishes an interrupted one.
 * An unconfigured guest has no plain-text config value, so the exposed row does not apply:
 * vault missing generates, and vault different from the guest applies the saved password.
 *
 * @param {{ vaultStatus: string; vaultEqualsGuest: boolean | null; vaultEqualsExposed: boolean; resume: boolean; hasExposedConfig?: boolean }} input
 */
export function rotateStateCase(input) {
  if (input.vaultStatus === "missing") {
    return { case: "vault-missing", action: input.resume ? "refuse-resume" : "generate" };
  }
  if (input.hasExposedConfig !== false && input.vaultEqualsExposed) {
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
 * @param {string} name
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
 * @param {string[]} argv
 */
export function parseRotateTarget(argv) {
  const systemId = argvValue(argv, "system-id");
  const present = EXPLICIT_FLAGS.filter((name) => argv.includes(`--${name}`));
  if (systemId && present.length) {
    return { ok: false, message: "rotate-lxc-root cannot combine --system-id with --vmid, --node, --hostname, or --vault-key" };
  }
  if (systemId) return { ok: true, mode: "system-id", systemId };
  if (present.length === 0) {
    return { ok: false, message: "rotate-lxc-root requires --system-id, or --vmid, --node, --hostname, and --vault-key together" };
  }
  if (present.length !== EXPLICIT_FLAGS.length) {
    return { ok: false, message: "unconfigured guest rotate requires --vmid, --node, --hostname, and --vault-key together" };
  }
  const vmid = Number(argvValue(argv, "vmid"));
  const node = argvValue(argv, "node");
  const hostname = argvValue(argv, "hostname");
  const vaultKey = argvValue(argv, "vault-key");
  if (!Number.isInteger(vmid) || vmid <= 0) {
    return { ok: false, message: "rotate-lxc-root --vmid must be a positive integer" };
  }
  if (!node || !hostname || !vaultKey) {
    return { ok: false, message: "unconfigured guest rotate requires --vmid, --node, --hostname, and --vault-key together" };
  }
  return { ok: true, mode: "explicit", vmid, node, hostname, vaultKey };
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

/**
 * Node-side lock read. Prints locked, unlocked, empty, or missing. Never prints a hash.
 * @param {number} vmid
 * @param {boolean} running
 */
export function lockStateScript(vmid, running) {
  const id = Number(vmid);
  const shadow = running ? "/etc/shadow" : `${lxcRootfsPath(id)}/etc/shadow`;
  const reader = running
    ? `pct exec ${id} -- awk -F: '$1=="root"{print $2; found=1} END{if(!found) print ""}' /etc/shadow`
    : `awk -F: '$1=="root"{print $2; found=1} END{if(!found) print ""}' ${shellQuote(shadow)}`;
  return `set -eu
hash=$(${reader})
if [ -z "$hash" ]; then
  if ${running ? `pct exec ${id} -- awk -F: '$1=="root"{found=1} END{exit found?0:1}' /etc/shadow` : `awk -F: '$1=="root"{found=1} END{exit found?0:1}' ${shellQuote(shadow)}`}; then
    echo empty
  else
    echo missing
  fi
  exit 0
fi
case "$hash" in
  '!'*|'*'*) echo locked ;;
  *) echo unlocked ;;
esac
`;
}

/**
 * Compare a password on stdin with the guest root hash. Prints match or differ.
 * A scheme this tool cannot have written (`openssl passwd -6` writes only `$6$`) is differ.
 * The hash stays in a mode-600 temp file, never in argv.
 * @param {number} vmid
 * @param {boolean} running
 */
export function guestMatchScript(vmid, running) {
  const id = Number(vmid);
  const shadowPath = `${lxcRootfsPath(id)}/etc/shadow`;
  const loadHash = running
    ? `pct exec ${id} -- awk -F: '$1=="root"{print $2}' /etc/shadow > "$hashfile"`
    : `awk -F: '$1=="root"{print $2}' ${shellQuote(shadowPath)} > "$hashfile"`;
  return `set -eu
pwfile=$(mktemp)
hashfile=$(mktemp)
chmod 600 "$pwfile" "$hashfile"
trap 'rm -f "$pwfile" "$hashfile"' EXIT
cat > "$pwfile"
${loadHash}
perl -e '
  open my $pf, "<", $ARGV[0] or exit 2;
  my $pw = <$pf>;
  close $pf;
  $pw = "" unless defined $pw;
  $pw =~ s/\\n\\z//;
  open my $hf, "<", $ARGV[1] or exit 2;
  my $hash = <$hf>;
  close $hf;
  $hash = "" unless defined $hash;
  $hash =~ s/\\n\\z//;
  if ($hash eq "") { print "empty\\n"; exit 4 }
  my $body = $hash;
  $body =~ s/^[!*]+//;
  if ($body eq "") { print "empty\\n"; exit 4 }
  if ($body !~ /^\\$6\\$/) { print "differ\\n"; exit 0 }
  my $got = crypt($pw, $body);
  print(($got eq $body) ? "match\\n" : "differ\\n");
' "$pwfile" "$hashfile"
`;
}

/**
 * Running guest: hash on the node, apply with chpasswd -e, keep the lock prefix.
 * Password arrives on stdin. Prints locked or unlocked.
 * @param {number} vmid
 */
export function runningApplyScript(vmid) {
  const id = Number(vmid);
  return `set -eu
pwfile=$(mktemp)
hashfile=$(mktemp)
chmod 600 "$pwfile" "$hashfile"
trap 'rm -f "$pwfile" "$hashfile"' EXIT
cat > "$pwfile"
hash=$(pct exec ${id} -- awk -F: '$1=="root"{print $2}' /etc/shadow)
prefix=""
case "$hash" in
  "") echo empty; exit 4 ;;
  '!*'*) prefix='!*' ;;
  '!!'*) prefix='!!' ;;
  '!'*) prefix='!' ;;
  '*'*) prefix='!' ;;
esac
newhash=$(openssl passwd -6 -stdin < "$pwfile")
case "$newhash" in
  '$6$'*) ;;
  *) echo hash-failed; exit 5 ;;
esac
printf 'root:%s%s\\n' "$prefix" "$newhash" | pct exec ${id} -- chpasswd -e
: > "$hashfile"
chmod 600 "$hashfile"
pct exec ${id} -- awk -F: '$1=="root"{print $2}' /etc/shadow > "$hashfile"
perl -e '
  open my $fh, "<", $ARGV[0] or exit 2;
  my $pw = <$fh>; close $fh; $pw="" unless defined $pw; $pw =~ s/\\n\\z//;
  open my $hf, "<", $ARGV[1] or exit 2;
  my $hash = <$hf>; close $hf; $hash="" unless defined $hash; $hash =~ s/\\n\\z//;
  my $prefix = $ARGV[2] // "";
  my $body = $hash;
  $body =~ s/^[!*]+//;
  my $locked = ($hash =~ /^[!*]/) ? 1 : 0;
  my $want = ($prefix eq "") ? 0 : 1;
  if ($body !~ /^\\$6\\$/ || crypt($pw, $body) ne $body || $locked != $want) { print "verify-failed\\n"; exit 5 }
  print $locked ? "locked\\n" : "unlocked\\n";
' "$pwfile" "$hashfile" "$prefix"
`;
}

/**
 * Stopped guest: edit the mounted shadow on the node. Password on stdin.
 * @param {number} vmid
 */
export function stoppedApplyScript(vmid) {
  const id = Number(vmid);
  const root = lxcRootfsPath(id);
  return `set -eu
root=${shellQuote(root)}
shadow="$root/etc/shadow"
pwfile=$(mktemp)
trap 'rm -f "$pwfile"' EXIT
cat > "$pwfile"
${shadowGuardScript(id)}
HDC_ROOT="$root" perl -e '
  use strict;
  use File::Temp qw(tempfile);
  use Fcntl qw(SEEK_SET);
  my $root = $ENV{HDC_ROOT};
  my $shadow = "$root/etc/shadow";
  open my $pf, "<", $ARGV[0] or exit 2;
  my $pw = <$pf>; close $pf; $pw="" unless defined $pw; $pw =~ s/\\n\\z//;
  open my $sf, "<", $shadow or exit 2;
  my @lines = <$sf>; close $sf;
  my $idx = -1;
  for my $i (0..$#lines) { if ($lines[$i] =~ /^root:/) { $idx = $i; last } }
  if ($idx < 0) { print "missing\\n"; exit 3 }
  my @parts = split /:/, $lines[$idx], -1;
  my $old = $parts[1] // "";
  if ($old eq "") { print "empty\\n"; exit 4 }
  my $prefix = "";
  if ($old =~ /^\\!\\*/) { $prefix = "!*"; }
  elsif ($old =~ /^\\!\\!/) { $prefix = "!!"; }
  elsif ($old =~ /^\\!/) { $prefix = "!"; }
  elsif ($old =~ /^\\*/) { $prefix = "!"; }
  my $newhash = "";
  my $pid = open(my $oh, "-|");
  die "openssl" unless defined $pid;
  if ($pid == 0) {
    open STDIN, "<", $ARGV[0] or exit 2;
    exec "openssl", "passwd", "-6", "-stdin";
  }
  $newhash = <$oh>; close $oh;
  $newhash = "" unless defined $newhash;
  $newhash =~ s/\\n\\z//;
  if ($newhash !~ /^\\$6\\$/) { print "hash-failed\\n"; exit 5 }
  $parts[1] = $prefix . $newhash;
  $lines[$idx] = join(":", @parts);
  my @st = stat($shadow);
  my ($tfh, $tmp) = tempfile(".shadow.hdc-rotate.XXXXXX", DIR => "$root/etc", UNLINK => 0);
  print $tfh @lines;
  $tfh->flush;
  $tfh->sync if $tfh->can("sync");
  close $tfh;
  chmod($st[2] & 07777, $tmp);
  chown($st[4], $st[5], $tmp);
  if (system("sh", "-c", "command -v getfacl >/dev/null && command -v setfacl >/dev/null") == 0) {
    open my $acl, "-|", "getfacl", "-p", "--", $shadow;
    my $aclText = do { local $/; <$acl> };
    close $acl;
    if (defined $aclText && $aclText ne "") {
      open my $set, "|-", "setfacl", "--set-file=-", "--", $tmp;
      print $set $aclText;
      close $set;
    }
  }
  rename($tmp, $shadow) or die "rename";
  open my $df, "<", "$root/etc" or exit 2;
  # directory fsync is best-effort on this descriptor
  close $df;
  open my $cf, "<", $shadow or exit 2;
  my $check = "";
  while (my $line = <$cf>) { if ($line =~ /^root:([^:]*):/) { $check = $1; last } }
  close $cf;
  my $body = $check; $body =~ s/^[!*]+//;
  my $locked = ($check =~ /^[!*]/) ? 1 : 0;
  my $want = ($prefix eq "") ? 0 : 1;
  if ($body !~ /^\\$6\\$/ || crypt($pw, $body) ne $body || $locked != $want) { print "verify-failed\\n"; exit 5 }
  print $locked ? "locked\\n" : "unlocked\\n";
' "$pwfile"
`;
}

/**
 * Refuse a mount that is not the canonical rootfs, a symlinked /etc, or a symlinked shadow.
 * @param {number} vmid
 */
export function shadowGuardScript(vmid) {
  const id = Number(vmid);
  const root = lxcRootfsPath(id);
  return `root=${shellQuote(root)}
shadow="$root/etc/shadow"
if [ ! -d "$root" ] || ! mountpoint -q "$root"; then
  echo mount-missing
  exit 3
fi
if [ -L "$root/etc" ]; then
  echo symlink-etc
  exit 3
fi
if [ -L "$shadow" ]; then
  echo symlink-shadow
  exit 3
fi
resolved=$(readlink -f "$shadow")
if [ "$resolved" != "$shadow" ]; then
  echo shadow-path
  exit 3
fi
`;
}

/**
 * Mount a stopped guest. A non-zero status means this call did not mount it.
 * @param {number} vmid
 */
export function mountGuestScript(vmid) {
  return `pct mount ${Number(vmid)}`;
}

/**
 * Read whether the guest lock is mounted and whether the canonical rootfs is a mountpoint.
 * @param {number} vmid
 */
export function mountStateScript(vmid) {
  const id = Number(vmid);
  const root = lxcRootfsPath(id);
  return `set -eu
lock=$(pct config ${id} | awk -F': ' '$1=="lock"{print $2}')
if mountpoint -q ${shellQuote(root)}; then mp=yes; else mp=no; fi
printf 'lock=%s\\n' "\${lock:-none}"
printf 'mountpoint=%s\\n' "$mp"
`;
}

/**
 * Confirm the canonical rootfs is mounted and the shadow path is safe.
 * Does not mount.
 * @param {number} vmid
 */
export function mountCheckScript(vmid) {
  const id = Number(vmid);
  const root = lxcRootfsPath(id);
  return `set -eu
root=${shellQuote(root)}
mountpoint -q "$root"
${shadowGuardScript(id)}
echo mounted
`;
}

/**
 * @param {number} vmid
 */
export function chpasswdProbeScript(vmid) {
  const id = Number(vmid);
  return `set -eu
pct exec ${id} -- sh -c 'command -v chpasswd >/dev/null 2>&1 || { echo missing-chpasswd; exit 2; }
err=$(chpasswd -e </dev/null 2>&1) || true
case "$err" in
  *"invalid option"*|*"unrecognized option"*|*"illegal option"*|*"Unknown option"*|*"unknown option"*) echo missing-chpasswd-e; exit 2 ;;
esac
echo chpasswd-e-ok
'
`;
}

export const NODE_PREFLIGHT_SCRIPT = `set -eu
command -v openssl >/dev/null
command -v perl >/dev/null
command -v pct >/dev/null
command -v mountpoint >/dev/null
command -v awk >/dev/null
printf '%s\\n' 'preflight' | openssl passwd -6 -stdin >/dev/null
perl -e 'exit(crypt("preflight", "\\$6\\$abcdefgh") =~ /^\\$6\\$/ ? 0 : 1)'
echo preflight-ok
`;

/**
 * SSH a remote bash script. Password or other secret input stays on stdin.
 * The remote command is one single-quoted bash -lc payload.
 *
 * @param {{ user: string; host: string }} ssh
 * @param {string} script
 * @param {string} [stdinText]
 * @param {{ timeoutMs?: number }} [opts]
 */
export function sshWithStdin(ssh, script, stdinText, opts = {}) {
  const remote = remoteBashLc(script);
  const argv = ["ssh", "-o", "BatchMode=yes", `${ssh.user}@${ssh.host}`, "--", remote];
  return new Promise((resolve) => {
    const child = spawn("ssh", argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
    }, opts.timeoutMs ?? 60_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr, argv, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: typeof code === "number" ? code : 1,
        stdout,
        stderr,
        argv,
        timedOut,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText ?? "");
  });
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
  const target = parseRotateTarget(argv);
  if (!target.ok) return fail(log, target.message);

  let configured = [];
  let skippedConfigs = [];
  try {
    if (typeof deps.listConfiguredLxcGuests === "function") {
      configured = deps.listConfiguredLxcGuests();
    } else {
      const listed = listConfiguredLxcGuests({
        ...(deps.servicesDir ? { servicesDir: String(deps.servicesDir) } : {}),
        strict: target.mode === "explicit",
      });
      configured = listed.guests;
      skippedConfigs = listed.skipped;
    }
  } catch (err) {
    return fail(log, String(err?.message || err));
  }
  if (skippedConfigs.length) {
    log(`skipped service configs with no file: ${skippedConfigs.join(", ")}`);
  }

  let systemId = "";
  let vmid = 0;
  let hostname = "";
  let hostId = "";
  let vaultKey = "";
  let exposedPasswords = [];
  let hasExposedConfig = true;
  let requestedNode = "";

  if (target.mode === "system-id") {
    systemId = target.systemId;
    const found =
      typeof deps.findGuestConfig === "function"
        ? deps.findGuestConfig(systemId)
        : findGuestConfig(systemId, deps.servicesDir ? { servicesDir: String(deps.servicesDir) } : {});
    if (!found) return fail(log, `${systemId}: no service config declares this system id`);
    const identity = guestIdentityFromConfig(found.deployment, found.defaults);
    vmid = identity.vmid;
    hostname = identity.hostname;
    hostId = identity.hostId;
    exposedPasswords = Array.isArray(found.exposedPasswords) && found.exposedPasswords.length
      ? found.exposedPasswords
      : plaintextRootPasswords(found.cfg ?? {}, found.deployment ?? {}, found.defaults ?? {}, identity.merged ?? {});
    if (identity.exposedPassword && !exposedPasswords.includes(identity.exposedPassword)) {
      exposedPasswords = [...exposedPasswords, identity.exposedPassword];
    }
    if (!Number.isFinite(vmid) || vmid <= 0) return fail(log, `${systemId}: config has no proxmox.lxc.vmid`);
    if (!hostname) return fail(log, `${systemId}: config proxmox.lxc.hostname is required before a root password rotate`);
    try {
      vaultKey = lxcRootPasswordVaultKey(identity.lxc, systemId, {
        requireExplicitVaultKey: found.clump === "postfix-relay",
      });
    } catch (err) {
      return fail(log, String(err?.message || err));
    }
    requestedNode = argvValue(argv, "node");
  } else {
    vmid = target.vmid;
    hostname = target.hostname;
    vaultKey = target.vaultKey;
    requestedNode = target.node;
    hasExposedConfig = false;
    systemId = `ct-${vmid}`;
    if (typeof deps.authorize !== "function") {
      try {
        hostId = resolveHostIdForNode(clumpRoot, target.node);
      } catch (err) {
        return fail(log, String(err?.message || err));
      }
    }
    const declared = configured.find((guest) => Number(guest.vmid) === vmid);
    if (declared) {
      return fail(log, `CT ${vmid} is declared by service config ${declared.systemId || declared.clump}; use --system-id`);
    }
    const keyOwner = configured.find(
      (guest) => guest.vaultKey && (guest.vaultKey === vaultKey || `${guest.vaultKey}_PREVIOUS` === vaultKey),
    );
    if (keyOwner) {
      return fail(log, `vault key ${vaultKey} is already used by configured guest ${keyOwner.systemId || keyOwner.clump}`);
    }
  }

  if (vmid === REFUSED_VMID) return fail(log, `CT ${REFUSED_VMID} is refused`);

  const vault = deps.vault ?? createPackageVaultAccess();
  const vaultConfirmed = typeof vault.setSecretConfirmed === "function" && typeof vault.deleteSecret === "function";
  if (!vaultConfirmed) {
    const message = "hdc needs updating: this rotate requires setSecretConfirmed and deleteSecret";
    if (!dryRun) return fail(log, `${message}; guest was not touched`);
    log(message);
  }
  if (!deps.vault && typeof vault.unlock === "function") {
    try {
      await vault.unlock({});
    } catch (err) {
      return fail(log, `vault is locked; guest was not touched (${String(err?.message || err)})`);
    }
  }

  const auth =
    typeof deps.authorize === "function"
      ? await deps.authorize(hostId)
      : await authorizeProxmoxForHost({ clumpRoot, hostId, vault });

  const live = await readLiveGuest({ deps, auth, vmid, log, label: systemId });
  if (!live.ok) return live.result;
  if (live.type !== "lxc") {
    return fail(log, `${systemId}: guest type ${live.type || "unknown"} is not lxc`);
  }
  if (live.name !== hostname) {
    return fail(log, `${systemId}: hostname mismatch: expected ${hostname}, live ${live.name}`);
  }
  if (requestedNode && requestedNode !== live.node) {
    return fail(log, `${systemId}: live node is ${live.node}, not ${requestedNode}`);
  }
  if (target.mode === "explicit" && live.node !== target.node) {
    return fail(log, `${systemId}: live node is ${live.node}, not ${target.node}`);
  }

  const guard = await readGuestGuards({ deps, auth, node: live.node, vmid, row: live.row, log, label: systemId });
  if (!guard.ok) return guard.result;

  let sshHostId = hostId;
  if (typeof deps.sshForNode !== "function") {
    try {
      sshHostId = resolveHostIdForNode(clumpRoot, live.node);
    } catch (err) {
      return fail(log, String(err?.message || err));
    }
  }
  const ssh =
    typeof deps.sshForNode === "function"
      ? deps.sshForNode(live.node)
      : resolvePveSshForHost(clumpRoot, sshHostId);

  if (dryRun && !guard.running) {
    return stoppedDryRun({
      vault,
      vaultKey,
      systemId,
      vmid,
      live,
      resume,
      hasExposedConfig,
      exposedPasswords,
      skippedConfigs,
      log,
      targetMode: target.mode,
    });
  }

  const preflight = await sshWithStdin(ssh, NODE_PREFLIGHT_SCRIPT);
  if (preflight.status !== 0 || !String(preflight.stdout).includes("preflight-ok")) {
    return fail(log, `${systemId}: node is missing openssl, perl, pct, or mountpoint; guest was not touched`);
  }

  const sshTimeoutMs = typeof deps.sshTimeoutMs === "number" ? deps.sshTimeoutMs : undefined;
  const session = createGuestSession({
    ssh,
    vmid,
    running: guard.running,
    log,
    timeoutMs: sshTimeoutMs,
    mountPollMs: deps.mountPollMs,
    mountPollAttempts: deps.mountPollAttempts,
  });
  let passwordState = "unchanged";
  let outcome = null;
  try {
    if (!guard.running) {
      const mounted = await session.ensureMounted();
      if (!mounted.ok) outcome = fail(log, mounted.message);
      else if (session.wasInterrupted()) outcome = fail(log, `${systemId}: interrupted; guest password was not changed`);
    } else {
      const probe = await sshWithStdin(ssh, chpasswdProbeScript(vmid));
      const word = String(probe.stdout ?? "").trim().split(/\n/).pop();
      if (probe.status !== 0 || word !== "chpasswd-e-ok") {
        outcome = fail(log, `${systemId}: guest chpasswd -e is missing; guest was not touched`);
      }
    }

    let lockState = "";
    if (!outcome) {
      const lockRead = await sshWithStdin(ssh, lockStateScript(vmid, guard.running));
      const lockWord = String(lockRead.stdout ?? "").trim().split(/\n/).pop();
      if (lockRead.status !== 0 || (lockWord !== "locked" && lockWord !== "unlocked" && lockWord !== "empty")) {
        outcome = fail(log, `${systemId}: could not read the root lock state; guest was not touched`);
      } else if (lockWord === "empty") {
        outcome = fail(log, `${systemId}: root hash is empty; passwordless root is a security problem`);
      } else {
        lockState = lockWord;
      }
    }

    let vaultRead = { status: "missing" };
    if (!outcome) {
      vaultRead = await readVaultSecret(vault, vaultKey);
      if (vaultRead.status === "locked" || vaultRead.status === "failed") {
        outcome = fail(log, `vault ${vaultRead.status} while reading ${vaultKey}; guest was not touched`);
      }
    }

    let vaultEqualsGuest = null;
    if (!outcome && vaultRead.status === "found") {
      const matched = await sshWithStdin(ssh, guestMatchScript(vmid, guard.running), vaultRead.value);
      const word = String(matched.stdout ?? "").trim().split(/\n/).pop();
      if (matched.status === 0 && word === "match") vaultEqualsGuest = true;
      else if (matched.status === 0 && word === "differ") vaultEqualsGuest = false;
      if (vaultEqualsGuest === null) {
        outcome = fail(log, `${systemId}: could not compare the guest password with the vault; guest was not changed`);
      }
    }

    if (!outcome) {
      const vaultEqualsExposed =
        hasExposedConfig &&
        vaultRead.status === "found" &&
        exposedPasswords.includes(vaultRead.value);
      const decision = rotateStateCase({
        vaultStatus: vaultRead.status,
        vaultEqualsGuest,
        vaultEqualsExposed,
        resume,
        hasExposedConfig,
      });

      log(
        `${systemId}: node ${live.node}, ${guard.running ? "running" : "stopped"}, root ${lockState}, vault key ${vaultKey}, case ${decision.case}`,
      );

      if (dryRun) {
        outcome = {
          handled: true,
          ok: true,
          result: {
            ok: true,
            dry_run: true,
            system_id: target.mode === "system-id" ? systemId : undefined,
            vmid,
            node: live.node,
            hostname: live.name,
            running: guard.running,
            root_lock: lockState,
            vault_key: vaultKey,
            state_case: decision.case,
            action: decision.action,
            skipped_configs: skippedConfigs,
          },
        };
      } else if (decision.action === "refuse-resume") {
        outcome = fail(log, `${systemId}: --resume cannot continue case ${decision.case}`);
      } else if (decision.action === "already-applied") {
        await dropPreviousCopy(vault, `${vaultKey}_PREVIOUS`, systemId, log);
        outcome = {
          handled: true,
          ok: true,
          result: { ok: true, system_id: target.mode === "system-id" ? systemId : undefined, vmid, resumed: true, changed: false, vault_key: vaultKey },
        };
      } else if (decision.action === "unknown") {
        outcome = fail(log, `${systemId}: could not compare the guest password with the vault; guest was not changed`);
      } else {
        const beforeWrite = await recheckGuest({
          deps,
          auth,
          vmid,
          node: live.node,
          running: guard.running,
          hostname,
          log,
          label: systemId,
          allowMountedLock: session.ownsMount(),
        });
        if (!beforeWrite.ok) outcome = beforeWrite.result;

        const previousKey = `${vaultKey}_PREVIOUS`;
        let password = "";
        let generated = false;
        if (!outcome && decision.action === "resume") {
          if (vaultRead.status !== "found") outcome = fail(log, `${systemId}: resume needs the saved vault password`);
          else password = vaultRead.value;
        } else if (!outcome) {
          const gen = typeof deps.generatePassword === "function" ? deps.generatePassword : generateLxcRootPassword;
          password = gen();
          if (!password || password.includes("\n")) {
            password = "";
            outcome = fail(log, `${systemId}: generated password is unusable; guest was not touched`);
          } else {
            generated = true;
            if (vaultRead.status === "found") {
              try {
                await vault.setSecretConfirmed(previousKey, vaultRead.value);
              } catch {
                outcome = fail(log, `${systemId}: could not keep the previous vault password; guest was not touched`);
              }
            }
            if (!outcome) {
              try {
                await vault.setSecretConfirmed(vaultKey, password);
              } catch {
                outcome = fail(log, `${systemId}: vault save failed; guest was not touched`);
              }
            }
          }
        }

        if (!outcome) {
          const beforeGuest = await recheckGuest({
            deps,
            auth,
            vmid,
            node: live.node,
            running: guard.running,
            hostname,
            log,
            label: systemId,
            allowMountedLock: session.ownsMount(),
          });
          if (!beforeGuest.ok) {
            password = "";
            outcome = beforeGuest.result;
          }
        }

        if (!outcome && session.wasInterrupted()) {
          password = "";
          outcome = fail(log, `${systemId}: interrupted; guest password was not changed`);
        }

        if (!outcome) {
          const apply = guard.running
            ? await sshWithStdin(ssh, runningApplyScript(vmid), password, { timeoutMs: sshTimeoutMs })
            : await sshWithStdin(ssh, stoppedApplyScript(vmid), password, { timeoutMs: sshTimeoutMs });
          password = "";
          const applyWord = String(apply.stdout ?? "").trim().split(/\n/).pop();
          const beforeWrite = applyWord === "empty" || applyWord === "hash-failed" || applyWord === "missing";
          if (beforeWrite) {
            passwordState = "unchanged";
            if (applyWord === "empty") outcome = fail(log, `${systemId}: root hash is empty; passwordless root is a security problem`);
            else outcome = fail(log, `${systemId}: guest password update failed`);
          } else if ((applyWord === "locked" || applyWord === "unlocked") && apply.status === 0) {
            passwordState = "changed";
            await dropPreviousCopy(vault, previousKey, systemId, log);
            outcome = {
              handled: true,
              ok: true,
              result: {
                ok: true,
                system_id: target.mode === "system-id" ? systemId : undefined,
                vmid,
                node: live.node,
                vault_key: vaultKey,
                state_case: decision.case,
                generated,
                root_lock: applyWord,
              },
            };
          } else {
            passwordState = "unknown";
            const why = applyWord === "verify-failed"
              ? "guest password verification failed"
              : "guest password state is unknown after the apply step";
            outcome = fail(log, `${systemId}: ${why}; whether the guest password was changed is unknown; re-run with --resume`);
          }
          if (session.wasInterrupted()) {
            process.exitCode = 1;
            const detail =
              passwordState === "changed"
                ? "the guest password was changed"
                : passwordState === "unknown"
                  ? "whether the guest password was changed is unknown; re-run with --resume"
                  : "the guest password was not changed";
            outcome = fail(log, `${systemId}: interrupted; ${detail}`);
          }
        }
      }
    }
  } finally {
    const closed = await session.close();
    if (!closed.ok) {
      const changed =
        passwordState === "changed"
          ? "the guest password was changed"
          : passwordState === "unknown"
            ? "whether the guest password was changed is unknown; re-run with --resume"
            : "the guest password was not changed";
      outcome = fail(
        log,
        `${systemId}: unmount failed for CT ${vmid}; ${changed}. Recovery: pct unmount ${vmid}`,
      );
    }
    if (session.wasInterrupted()) process.exitCode = 1;
  }
  return outcome ?? fail(log, `${systemId}: rotate did not finish`);
}

/**
 * @param {{ deps: Record<string, unknown>; auth: object; vmid: number; log: (line: string) => void; label: string }} opts
 */
async function readLiveGuest(opts) {
  const resources =
    typeof opts.deps.fetchResources === "function"
      ? await opts.deps.fetchResources(opts.auth)
      : await fetchClusterVmResources(opts.auth.host.apiBase, opts.auth.authorization, opts.auth.rejectUnauthorized);
  const row = resources.find((r) => Number(r.vmid) === opts.vmid);
  if (!row) return { ok: false, result: fail(opts.log, `${opts.label}: CT ${opts.vmid} is not in the live cluster`) };
  return {
    ok: true,
    row,
    node: String(row.node ?? "").trim(),
    name: String(row.name ?? "").trim(),
    type: String(row.type ?? "").trim(),
  };
}

/**
 * @param {object} opts
 */
async function readGuestGuards(opts) {
  const cfg =
    typeof opts.deps.readConfig === "function"
      ? await opts.deps.readConfig(opts.node, opts.vmid)
      : await readLxcConfig(opts.auth, opts.node, opts.vmid);
  const status =
    typeof opts.deps.readStatus === "function"
      ? await opts.deps.readStatus(opts.node, opts.vmid)
      : await readLxcStatus(opts.auth, opts.node, opts.vmid);
  if (cfg.template === 1 || cfg.template === true || opts.row.template === 1) {
    return { ok: false, result: fail(opts.log, `${opts.label}: CT ${opts.vmid} is a template`) };
  }
  const lock = String(cfg.lock || opts.row.lock || "");
  // pct mount sets lock to exactly "mounted" until pct unmount. Accept that only after our own mount.
  if (lock && !(opts.allowMountedLock && lock === "mounted")) {
    return { ok: false, result: fail(opts.log, `${opts.label}: CT ${opts.vmid} is locked (${lock})`) };
  }
  const snapshots =
    typeof opts.deps.listSnapshots === "function"
      ? await opts.deps.listSnapshots(opts.node, opts.vmid)
      : await listSnapshots(opts.auth, opts.node, opts.vmid);
  if (snapshots.length) {
    opts.log(`${opts.label}: CT ${opts.vmid} has ${snapshots.length} snapshot(s); they still contain the old password`);
  }
  const backingUp =
    typeof opts.deps.backupRunning === "function"
      ? await opts.deps.backupRunning(opts.vmid)
      : await backupRunning(opts.auth, opts.vmid);
  if (backingUp) return { ok: false, result: fail(opts.log, `${opts.label}: backup in progress for CT ${opts.vmid}`) };
  const statusText = String(status.status ?? opts.row.status ?? "");
  if (statusText !== "running" && statusText !== "stopped") {
    return { ok: false, result: fail(opts.log, `${opts.label}: CT ${opts.vmid} status is unreadable`) };
  }
  return { ok: true, running: statusText === "running" };
}

/**
 * @param {object} opts
 */
async function recheckGuest(opts) {
  const live = await readLiveGuest(opts);
  if (!live.ok) return live;
  if (live.node !== opts.node) {
    return { ok: false, result: fail(opts.log, `${opts.label}: guest moved from ${opts.node} to ${live.node}; refusing to write`) };
  }
  if (live.type !== "lxc" || live.name !== opts.hostname) {
    return { ok: false, result: fail(opts.log, `${opts.label}: live guest identity changed; refusing to write`) };
  }
  const guard = await readGuestGuards({ ...opts, row: live.row, node: live.node });
  if (!guard.ok) return guard;
  if (guard.running !== opts.running) {
    return { ok: false, result: fail(opts.log, `${opts.label}: guest running state changed; refusing to write`) };
  }
  return { ok: true };
}

/**
 * Mount a stopped guest once. Always unmounts. Never starts the guest.
 * @param {{ ssh: { user: string; host: string }; vmid: number; running: boolean; log: (line: string) => void }} opts
 */
export function createGuestSession(opts) {
  let mounted = false;
  let mountUncertain = false;
  let interrupted = false;
  let sawUnlocked = false;
  /** @type {Promise<void> | null} */
  let mountPromise = null;
  /** @type {Promise<{ ok: boolean }> | null} */
  let unmountPromise = null;
  /** @type {Promise<{ ok: boolean }> | null} */
  let closePromise = null;
  const sshOpts = opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {};
  const pollAttempts = opts.mountPollAttempts ?? 4;
  const pollMs = opts.mountPollMs ?? 250;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const droppedMount = (result) => result.timedOut || result.status === 255;
  const pollMount = async () => {
    let last = { known: false, mounted: false };
    for (let i = 0; i < pollAttempts; i += 1) {
      last = await readMountState();
      if (!last.known || last.mounted || i === pollAttempts - 1) return last;
      await sleep(pollMs);
    }
    return last;
  };
  const readMountState = async () => {
    const state = await sshWithStdin(opts.ssh, mountStateScript(opts.vmid), "", sshOpts);
    const text = String(state.stdout ?? "");
    const lock = (text.match(/^lock=(.*)$/m) || [])[1];
    const mountpoint = (text.match(/^mountpoint=(.*)$/m) || [])[1];
    if (state.status !== 0 || (lock !== "mounted" && lock !== "none" && lock !== "") || (mountpoint !== "yes" && mountpoint !== "no")) {
      return { known: false, mounted: false };
    }
    const lockedMounted = lock === "mounted";
    const isMountpoint = mountpoint === "yes";
    if (lockedMounted !== isMountpoint) return { known: false, mounted: false };
    return { known: true, mounted: lockedMounted && isMountpoint };
  };
  const unmountOnce = () => {
    if (unmountPromise) return unmountPromise;
    unmountPromise = (async () => {
      if (mountPromise) await mountPromise;
      if (mountUncertain) {
        opts.log(`UNMOUNT FAILED for CT ${opts.vmid}. Recovery: pct unmount ${opts.vmid}`);
        return { ok: false };
      }
      if (!mounted) return { ok: true };
      const r = await sshWithStdin(opts.ssh, `pct unmount ${opts.vmid}`, "", sshOpts);
      if (r.status !== 0) {
        opts.log(`UNMOUNT FAILED for CT ${opts.vmid}. Recovery: pct unmount ${opts.vmid}`);
        return { ok: false };
      }
      mounted = false;
      return { ok: true };
    })();
    return unmountPromise;
  };
  const onStop = () => {
    interrupted = true;
    process.exitCode = 1;
    void unmountOnce();
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  return {
    ownsMount() {
      return mounted;
    },
    wasInterrupted() {
      return interrupted;
    },
    async ensureMounted() {
      if (opts.running) return { ok: true };
      const status = await sshWithStdin(opts.ssh, `pct status ${opts.vmid}`, "", sshOpts);
      if (!String(status.stdout).includes("stopped")) {
        return { ok: false, message: `CT ${opts.vmid} is not stopped; refusing to mount` };
      }
      const before = await readMountState();
      if (!before.known) {
        return { ok: false, message: `CT ${opts.vmid}: could not tell whether the guest is mounted. Recovery: pct unmount ${opts.vmid}` };
      }
      if (before.mounted) {
        return { ok: false, message: `CT ${opts.vmid} is locked (mounted)` };
      }
      sawUnlocked = true;
      opts.log(`CT ${opts.vmid}: mounting stopped guest. If this run is interrupted, recover with: pct unmount ${opts.vmid}`);
      let mountResult = { ok: false, message: `pct mount failed for CT ${opts.vmid}` };
      mountPromise = (async () => {
        const mount = await sshWithStdin(opts.ssh, mountGuestScript(opts.vmid), "", sshOpts);
        if (mount.status === 0) {
          mounted = true;
          if (!String(mount.stdout ?? "").includes(lxcRootfsPath(opts.vmid))) {
            mountResult = { ok: false, message: `pct mount failed for CT ${opts.vmid}` };
            return;
          }
        } else if (sawUnlocked && droppedMount(mount)) {
          const after = await pollMount();
          if (after.known && after.mounted) mounted = true;
          else {
            mountUncertain = true;
            mountResult = { ok: false, message: `pct mount result is unknown for CT ${opts.vmid}. Recovery: pct unmount ${opts.vmid}` };
            return;
          }
        } else if (sawUnlocked) {
          const after = await readMountState();
          if (after.known && after.mounted) mounted = true;
          else {
            mountResult = { ok: false, message: `pct mount failed for CT ${opts.vmid}` };
            return;
          }
        } else {
          mountResult = { ok: false, message: `pct mount failed for CT ${opts.vmid}` };
          return;
        }
        const check = await sshWithStdin(opts.ssh, mountCheckScript(opts.vmid), "", sshOpts);
        if (check.status !== 0 || !String(check.stdout).includes("mounted")) {
          const word = String(check.stdout ?? "").trim().split(/\n/).pop();
          if (word === "symlink-etc" || word === "symlink-shadow" || word === "shadow-path") {
            mountResult = { ok: false, message: `CT ${opts.vmid}: refusing symlinked shadow path` };
          } else {
            mountResult = { ok: false, message: `mounted rootfs check failed for CT ${opts.vmid}` };
          }
          return;
        }
        mountResult = { ok: true };
      })();
      await mountPromise;
      if (interrupted) {
        await unmountOnce();
        if (!mountResult.ok && mountUncertain) return mountResult;
        return { ok: false, message: `CT ${opts.vmid}: interrupted during mount` };
      }
      return mountResult;
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (mountPromise) await mountPromise;
        const result = await unmountOnce();
        process.off("SIGINT", onStop);
        process.off("SIGTERM", onStop);
        return result;
      })();
      return closePromise;
    },
  };
}

/**
 * Remove the previous vault copy after the guest password is verified.
 * @param {{ deleteSecret?: (key: string) => Promise<void>; getSecret: (key: string) => Promise<string> }} vault
 * @param {string} previousKey
 * @param {string} systemId
 * @param {(line: string) => void} log
 */
async function dropPreviousCopy(vault, previousKey, systemId, log) {
  if (typeof vault.deleteSecret !== "function") return;
  const previous = await readVaultSecret(vault, previousKey);
  if (previous.status !== "found") return;
  try {
    const removed = await vault.deleteSecret(previousKey, { includeLocal: true });
    if (!removed || removed.vaultwarden !== true && removed.local !== true) {
      log(`${systemId}: guest password verified; previous vault copy ${previousKey} is still stored`);
      return;
    }
    log(`${systemId}: removed previous vault copy ${previousKey} after the guest password was verified`);
  } catch {
    log(`${systemId}: guest password verified; previous vault copy ${previousKey} is still stored`);
  }
}

/**
 * Dry-run a stopped guest without mounting it. The root hash stays unread.
 * @param {object} opts
 */
async function stoppedDryRun(opts) {
  const vaultRead = await readVaultSecret(opts.vault, opts.vaultKey);
  if (vaultRead.status === "locked" || vaultRead.status === "failed") {
    return fail(opts.log, `vault ${vaultRead.status} while reading ${opts.vaultKey}; guest was not touched`);
  }
  const exposedPasswords = Array.isArray(opts.exposedPasswords) ? opts.exposedPasswords : [];
  const vaultEqualsExposed =
    opts.hasExposedConfig &&
    vaultRead.status === "found" &&
    exposedPasswords.includes(vaultRead.value);
  let decision;
  let liveCheck;
  if (vaultRead.status === "missing" || (opts.hasExposedConfig !== false && vaultEqualsExposed)) {
    decision = rotateStateCase({
      vaultStatus: vaultRead.status,
      vaultEqualsGuest: null,
      vaultEqualsExposed,
      resume: opts.resume,
      hasExposedConfig: opts.hasExposedConfig,
    });
    liveCheck =
      decision.action === "refuse-resume"
        ? "the live run will refuse --resume for this vault state"
        : "the live run will mount the stopped guest, read the root lock, and generate a new password";
  } else {
    decision = { case: "guest-hash-unread", action: "compare-on-live-run" };
    liveCheck = opts.resume
      ? "the live run will mount the stopped guest, read the root lock, and compare the vault password with the guest hash"
      : "the live run will mount the stopped guest, read the root lock, and compare the vault password with the guest hash before choosing resume or generate";
  }
  opts.log(
    `${opts.systemId}: node ${opts.live.node}, stopped, root unread (guest is stopped), vault key ${opts.vaultKey}, case ${decision.case}`,
  );
  opts.log(`${opts.systemId}: ${liveCheck}`);
  if (decision.action === "refuse-resume") {
    return fail(opts.log, `${opts.systemId}: --resume cannot continue case ${decision.case}`);
  }
  return {
    handled: true,
    ok: true,
    result: {
      ok: true,
      dry_run: true,
      system_id: opts.targetMode === "system-id" ? opts.systemId : undefined,
      vmid: opts.vmid,
      node: opts.live.node,
      hostname: opts.live.name,
      running: false,
      root_lock: "unread (guest is stopped)",
      vault_key: opts.vaultKey,
      state_case: decision.case,
      action: decision.action,
      live_run_will_check: liveCheck,
      skipped_configs: opts.skippedConfigs ?? [],
    },
  };
}

/**
 * Node name for a configured host. A host with no pve_node uses its id, same as proxmox-config.
 * @param {Record<string, unknown>} host
 */
function configuredNodeName(host) {
  const pveNode = typeof host.pve_node === "string" ? host.pve_node.trim() : "";
  if (pveNode) return pveNode;
  const node = typeof host.node === "string" ? host.node.trim() : "";
  if (node) return node;
  return typeof host.id === "string" ? host.id.trim() : "";
}

/**
 * Resolve the config host id for a Proxmox node name. Refuses an unknown or ambiguous node.
 * A single matching host is returned even when it is marked down, so authorize can report that.
 * @param {string} clumpRoot
 * @param {string} node
 */
export function resolveHostIdForNode(clumpRoot, node) {
  const want = String(node ?? "").trim();
  const loaded = loadProxmoxPackageConfig(clumpRoot);
  const clusters = Array.isArray(loaded.data?.clusters) ? loaded.data.clusters : [];
  /** @type {string[]} */
  const matches = [];
  for (const cl of clusters) {
    if (!isObject(cl) || !Array.isArray(cl.hosts)) continue;
    for (const host of cl.hosts) {
      if (!isObject(host) || typeof host.id !== "string" || !host.id.trim()) continue;
      if (configuredNodeName(host) === want) matches.push(host.id.trim());
    }
  }
  if (!want || matches.length === 0) {
    throw new Error(`no configured Proxmox host has node ${want || "(empty)"}`);
  }
  if (matches.length > 1) {
    throw new Error(`node ${want} is ambiguous: ${matches.join(", ")}`);
  }
  return matches[0];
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
