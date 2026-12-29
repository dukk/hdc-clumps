import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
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
  for (const guest of listConfiguredLxcGuests({ servicesDir })) {
    if (guest.systemId === systemId) {
      return { clump: guest.clump, deployment: guest.deployment, defaults: guest.defaults };
    }
  }
  return null;
}

/**
 * Every LXC a service config declares. Used to keep the unconfigured-guest form
 * from touching a guest that already has a system id.
 *
 * @param {{ servicesDir?: string }} [opts]
 */
export function listConfiguredLxcGuests(opts = {}) {
  const servicesDir = opts.servicesDir ?? servicesPackagesDir();
  /** @type {{ clump: string; systemId: string; vmid: number; vaultKey: string; deployment: Record<string, unknown>; defaults: Record<string, unknown> }[]} */
  const guests = [];
  let names = [];
  try {
    names = readdirSync(servicesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (err) {
    if (opts.strict) throw err;
    return guests;
  }
  for (const name of names) {
    const clumpRoot = join(servicesDir, name);
    let loaded;
    try {
      loaded = loadClumpConfigFromClumpRoot(clumpRoot, {
        exampleRel: `clumps/services/${name}/config.example.json`,
      });
    } catch (err) {
      if (opts.strict) throw new Error(`${name}: cannot read service config while checking declared guests`);
      continue;
    }
    const cfg = loaded?.data;
    if (!isObject(cfg)) continue;
    const defaults = isObject(cfg.defaults) ? cfg.defaults : cfg;
    for (const dep of deploymentsOf(cfg)) {
      const identity = guestIdentityFromConfig(dep, defaults);
      if (!Number.isFinite(identity.vmid) || identity.vmid <= 0) continue;
      const systemId = String(dep.system_id ?? "").trim();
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
      });
    }
  }
  return guests;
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
hashfile=$(mktemp)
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
 * Confirm pct mount output names the canonical rootfs and that it is mounted.
 * @param {number} vmid
 */
export function mountCheckScript(vmid) {
  const id = Number(vmid);
  const root = lxcRootfsPath(id);
  return `set -eu
root=${shellQuote(root)}
out=$(pct mount ${id})
printf '%s\\n' "$out" | grep -F -q ${shellQuote(root)}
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
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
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
      resolve({ status: 1, stdout, stderr, argv });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: typeof code === "number" ? code : 1,
        stdout,
        stderr,
        argv,
      });
    });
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
  try {
    configured =
      typeof deps.listConfiguredLxcGuests === "function"
        ? deps.listConfiguredLxcGuests()
        : listConfiguredLxcGuests({
            ...(deps.servicesDir ? { servicesDir: String(deps.servicesDir) } : {}),
            strict: target.mode === "explicit",
          });
  } catch (err) {
    return fail(log, String(err?.message || err));
  }

  let systemId = "";
  let vmid = 0;
  let hostname = "";
  let hostId = "";
  let vaultKey = "";
  let exposedPassword = "";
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
    exposedPassword = identity.exposedPassword;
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

  const ssh =
    typeof deps.sshForNode === "function"
      ? deps.sshForNode(live.node)
      : resolvePveSshForHost(clumpRoot, nodeHostId(clumpRoot, live.node, hostId));

  const preflight = await sshWithStdin(ssh, NODE_PREFLIGHT_SCRIPT);
  if (preflight.status !== 0 || !String(preflight.stdout).includes("preflight-ok")) {
    return fail(log, `${systemId}: node is missing openssl, perl, pct, or mountpoint; guest was not touched`);
  }

  const session = createGuestSession({ ssh, vmid, running: guard.running, log });
  try {
    if (!guard.running) {
      const mounted = await session.ensureMounted();
      if (!mounted.ok) return fail(log, mounted.message);
    } else {
      const probe = await sshWithStdin(ssh, chpasswdProbeScript(vmid));
      const word = String(probe.stdout ?? "").trim().split(/\n/).pop();
      if (probe.status !== 0 || word !== "chpasswd-e-ok") {
        return fail(log, `${systemId}: guest chpasswd -e is missing; guest was not touched`);
      }
    }

    const lockRead = await sshWithStdin(ssh, lockStateScript(vmid, guard.running));
    const lockWord = String(lockRead.stdout ?? "").trim().split(/\n/).pop();
    if (lockRead.status !== 0 || (lockWord !== "locked" && lockWord !== "unlocked" && lockWord !== "empty")) {
      return fail(log, `${systemId}: could not read the root lock state; guest was not touched`);
    }
    if (lockWord === "empty") {
      return fail(log, `${systemId}: root hash is empty; passwordless root is a security problem`);
    }
    const lockState = lockWord;

    const vaultRead = await readVaultSecret(vault, vaultKey);
    if (vaultRead.status === "locked" || vaultRead.status === "failed") {
      return fail(log, `vault ${vaultRead.status} while reading ${vaultKey}; guest was not touched`);
    }

    let vaultEqualsGuest = null;
    if (vaultRead.status === "found") {
      const matched = await sshWithStdin(ssh, guestMatchScript(vmid, guard.running), vaultRead.value);
      const word = String(matched.stdout ?? "").trim().split(/\n/).pop();
      if (matched.status === 0 && word === "match") vaultEqualsGuest = true;
      else if (matched.status === 0 && word === "differ") vaultEqualsGuest = false;
      else vaultEqualsGuest = null;
    }
    if (vaultRead.status === "found" && vaultEqualsGuest === null) {
      return fail(log, `${systemId}: could not compare the guest password with the vault; guest was not changed`);
    }

    const vaultEqualsExposed =
      hasExposedConfig &&
      vaultRead.status === "found" &&
      exposedPassword.length > 0 &&
      vaultRead.value === exposedPassword;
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
      return {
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
        result: { ok: true, system_id: target.mode === "system-id" ? systemId : undefined, vmid, resumed: true, changed: false, vault_key: vaultKey },
      };
    }
    if (decision.action === "unknown") {
      return fail(log, `${systemId}: could not compare the guest password with the vault; guest was not changed`);
    }

    const beforeWrite = await recheckGuest({
      deps,
      auth,
      vmid,
      node: live.node,
      running: guard.running,
      hostname,
      log,
      label: systemId,
    });
    if (!beforeWrite.ok) return beforeWrite.result;

    const previousKey = `${vaultKey}_PREVIOUS`;
    let password = "";
    let generated = false;
    if (decision.action === "resume") {
      if (vaultRead.status !== "found") return fail(log, `${systemId}: resume needs the saved vault password`);
      password = vaultRead.value;
    } else {
      const gen = typeof deps.generatePassword === "function" ? deps.generatePassword : generateLxcRootPassword;
      password = gen();
      if (!password || password.includes("\n")) {
        password = "";
        return fail(log, `${systemId}: generated password is unusable; guest was not touched`);
      }
      generated = true;
      if (vaultRead.status === "found") {
        try {
          await vault.setSecret(previousKey, vaultRead.value);
          const prevBack = await readVaultSecret(vault, previousKey);
          if (prevBack.status !== "found" || prevBack.value !== vaultRead.value) {
            return fail(log, `${systemId}: could not keep the previous vault password; guest was not touched`);
          }
        } catch {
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

    const beforeGuest = await recheckGuest({
      deps,
      auth,
      vmid,
      node: live.node,
      running: guard.running,
      hostname,
      log,
      label: systemId,
    });
    if (!beforeGuest.ok) {
      password = "";
      return beforeGuest.result;
    }

    const apply = guard.running
      ? await sshWithStdin(ssh, runningApplyScript(vmid), password)
      : await sshWithStdin(ssh, stoppedApplyScript(vmid), password);
    password = "";
    const applyWord = String(apply.stdout ?? "").trim().split(/\n/).pop();
    if (apply.status !== 0 || (applyWord !== "locked" && applyWord !== "unlocked")) {
      if (applyWord === "empty") return fail(log, `${systemId}: root hash is empty; passwordless root is a security problem`);
      if (applyWord === "verify-failed") return fail(log, `${systemId}: guest password verification failed`);
      return fail(log, `${systemId}: guest password update failed`);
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
        system_id: target.mode === "system-id" ? systemId : undefined,
        vmid,
        node: live.node,
        vault_key: vaultKey,
        state_case: decision.case,
        generated,
        root_lock: applyWord,
      },
    };
  } finally {
    await session.close();
  }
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
  const lock = cfg.lock || opts.row.lock;
  if (lock) {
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
function createGuestSession(opts) {
  let mounted = false;
  let closed = false;
  const unmount = async () => {
    if (!mounted) return { ok: true };
    const r = await sshWithStdin(opts.ssh, `pct unmount ${opts.vmid}`);
    if (r.status !== 0) {
      opts.log(`UNMOUNT FAILED for CT ${opts.vmid}. Recovery: pct unmount ${opts.vmid}`);
      return { ok: false };
    }
    mounted = false;
    return { ok: true };
  };
  const onStop = () => {
    void unmount();
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  return {
    async ensureMounted() {
      if (opts.running) return { ok: true };
      const status = await sshWithStdin(opts.ssh, `pct status ${opts.vmid}`);
      if (!String(status.stdout).includes("stopped")) {
        return { ok: false, message: `CT ${opts.vmid} is not stopped; refusing to mount` };
      }
      opts.log(`CT ${opts.vmid}: mounting stopped guest. If this run is interrupted, recover with: pct unmount ${opts.vmid}`);
      const mount = await sshWithStdin(opts.ssh, mountCheckScript(opts.vmid));
      if (mount.status !== 0 || !String(mount.stdout).includes("mounted")) {
        await sshWithStdin(opts.ssh, `pct unmount ${opts.vmid}`);
        const word = String(mount.stdout ?? "").trim().split(/\n/).pop();
        if (word === "symlink-etc" || word === "symlink-shadow" || word === "shadow-path") {
          return { ok: false, message: `CT ${opts.vmid}: refusing symlinked shadow path` };
        }
        return { ok: false, message: `pct mount failed for CT ${opts.vmid}` };
      }
      mounted = true;
      return { ok: true };
    },
    async close() {
      if (closed) return;
      closed = true;
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
      await unmount();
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
 * @param {(line: string) => void} log
 * @param {string} message
 */
function fail(log, message) {
  log(message);
  return { handled: true, ok: false, result: { ok: false, message } };
}

export { parseRootHash };
