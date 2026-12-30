import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createGuestSession,
  guestIdentityFromConfig,
  listConfiguredLxcGuests,
  maybeRunLxcRootRotate,
  remoteBashLc,
  runningApplyScript,
  sshWithStdin,
} from "./proxmox-lxc-root-rotate.mjs";
import { defaultLxcRootPasswordVaultKey } from "./lxc-root-password.mjs";

const FIXTURE = "fixture-rotate-secret-not-real";
const SPECIAL = "fx'\"$`\\ not-real";
const VAULT_KEY = "HDC_LXC_ROOT_PASSWORD_PI_HOLE_A";
const EXPLICIT_KEY = "HDC_LXC_ROOT_PASSWORD_COPY_FIXTURE";

/** @type {{ vmid: number; dir: string; pathWas: string }[]} */
const cleanups = [];

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r;
}

function opensslHash(password) {
  const r = spawnSync("openssl", ["passwd", "-6", "-stdin"], { input: password, encoding: "utf8" });
  if (r.status !== 0) throw new Error("openssl hash failed");
  return String(r.stdout).trim();
}

function writeFakeTools(dir) {
  const ssh = `#!/bin/bash
set -eu
log="\${HDC_SSH_ARGV_LOG:?}"
{
  printf 'ARGV'
  for a in "$@"; do printf '\\t%s' "$a"; done
  printf '\\n'
} >> "$log"
remote=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--" ]; then remote="$a"; fi
  prev="$a"
done
if [ -z "$remote" ]; then remote="\${@: -1}"; fi
if printf '%s\\n' "$remote" | grep -q 'pct mount '; then
  if ls "\${HDC_PCT_STATE:?}"/*/drop-ssh-mount >/dev/null 2>&1; then
    exit 255
  fi
fi
exec sudo -n env PATH="$PATH" HOME="\${HDC_TEST_HOME:?}" HDC_PCT_STATE="\${HDC_PCT_STATE:?}" bash -c "$remote"
`;
  const pct = `#!/bin/bash
set -eu
state="\${HDC_PCT_STATE:?}"
cmd="\${1:-}"
vmid="\${2:-}"
root="/var/lib/lxc/\${vmid}/rootfs"
printf '%s %s\\n' "$cmd" "$vmid" >> "$state/pct.log"
case "$cmd" in
  status)
    printf 'status: %s\\n' "$(cat "$state/$vmid/status")"
    ;;
  config)
    if [ -f "$state/$vmid/lock" ]; then
      printf 'lock: %s\\n' "$(cat "$state/$vmid/lock")"
    fi
    ;;
  mount)
    if [ -f "$state/$vmid/mount-delay" ]; then
      sleep "$(cat "$state/$vmid/mount-delay")"
    fi
    if [ -f "$state/$vmid/fail-mount" ]; then
      echo "pct mount failed" >&2
      exit 1
    fi
    if [ -f "$state/$vmid/lock" ]; then
      echo "CT $vmid is locked ($(cat "$state/$vmid/lock"))" >&2
      exit 1
    fi
    mkdir -p "$root"
    if ! mountpoint -q "$root"; then
      mount --bind "$state/$vmid/rootfs" "$root"
    fi
    printf 'mounted\\n' > "$state/$vmid/lock"
    printf "mounted CT %s in '%s'\\n" "$vmid" "$root"
    if [ -f "$state/$vmid/mount-then-fail" ]; then
      exit 1
    fi
    ;;
  unmount)
    if [ -f "$state/$vmid/fail-unmount" ]; then
      echo "pct unmount failed" >&2
      exit 1
    fi
    if mountpoint -q "$root"; then umount "$root"; fi
    rm -f "$state/$vmid/lock"
    ;;
  exec)
    shift 2
    if [ "\${1:-}" = "--" ]; then shift; fi
    printf 'exec %s\\n' "\${1:-}" >> "$state/pct.log"
    if [ -f "$state/$vmid/missing-chpasswd" ]; then
      PATH=/usr/bin:/bin
      export PATH
    fi
    if [ -f "$state/$vmid/apply-delay" ] && [ "\${1:-}" = "chpasswd" ]; then
      sleep "$(cat "$state/$vmid/apply-delay")"
    fi
    if [ -f "$state/$vmid/fail-chpasswd" ] && [ "\${1:-}" = "chpasswd" ]; then
      exit 1
    fi
    chroot "$state/$vmid/rootfs" "$@"
    status=$?
    if [ -f "$state/$vmid/corrupt-after-chpasswd" ] && [ "\${1:-}" = "chpasswd" ]; then
      awk -F: 'BEGIN{OFS=":"} $1=="root"{$2="!$6$corruptfixturehashnotrealsecret"} {print}' "$state/$vmid/rootfs/etc/shadow" > "$state/$vmid/rootfs/etc/shadow.bad"
      mv "$state/$vmid/rootfs/etc/shadow.bad" "$state/$vmid/rootfs/etc/shadow"
    fi
    exit $status
    ;;
  start)
    echo "pct start is refused by the test fixture" >&2
    exit 9
    ;;
  *)
    echo "unexpected pct $cmd" >&2
    exit 2
    ;;
esac
`;
  const openssl = `#!/bin/bash
set -eu
state="\${HDC_PCT_STATE:-}"
if [ -n "$state" ] && compgen -G "$state/*/fail-hash" >/dev/null; then
  input=$(cat)
  if [ "$input" != "preflight" ]; then
    printf 'not-a-hash\\n'
    exit 0
  fi
  printf '%s' "$input" | /usr/bin/openssl "$@"
  exit $?
fi
exec /usr/bin/openssl "$@"
`;
  writeFileSync(join(dir, "ssh"), ssh);
  writeFileSync(join(dir, "pct"), pct);
  writeFileSync(join(dir, "openssl"), openssl);
  chmodSync(join(dir, "ssh"), 0o755);
  chmodSync(join(dir, "pct"), 0o755);
  chmodSync(join(dir, "openssl"), 0o755);
}

function prepareRootfs(rootfs, hashField) {
  for (const name of ["bin", "usr", "lib", "lib64", "etc", "sbin", "usr/sbin"]) {
    mkdirSync(join(rootfs, name), { recursive: true });
  }
  writeFileSync(join(rootfs, "etc/passwd"), "root:x:0:0:root:/root:/bin/bash\n");
  writeFileSync(join(rootfs, "etc/shadow"), `root:${hashField}:0:0:99999:7:::\n`);
  writeFileSync(join(rootfs, "etc/group"), "root:x:0:\n");
  chmodSync(join(rootfs, "etc/shadow"), 0o640);
}

function bindHost(rootfs) {
  for (const name of ["bin", "usr", "lib", "lib64", "sbin", "dev"]) {
    const src = `/${name}`;
    if (!existsSync(src)) continue;
    mkdirSync(join(rootfs, name), { recursive: true });
    sh("sudo", ["-n", "mount", "--bind", src, join(rootfs, name)]);
  }
  // Host awk is an alternatives symlink into /etc, and the guest has its own /etc.
  mkdirSync(join(rootfs, "etc/alternatives"), { recursive: true });
  sh("sudo", ["-n", "mount", "--bind", "/etc/alternatives", join(rootfs, "etc/alternatives")]);
}

function unbindHost(rootfs) {
  for (const name of ["etc/alternatives", "usr/sbin", "dev", "sbin", "lib64", "lib", "usr", "bin"]) {
    const dest = join(rootfs, name);
    spawnSync("sudo", ["-n", "umount", dest], { encoding: "utf8" });
  }
}

function setupGuest(opts = {}) {
  const vmid = opts.vmid ?? 49001;
  const dir = mkdtempSync(join(tmpdir(), "hdc-rotate-"));
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  const home = join(dir, "home");
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(join(state, String(vmid), "rootfs"), { recursive: true });
  writeFakeTools(bin);
  // Login shells may reset PATH from /etc/profile. Restore the fake tools afterwards.
  writeFileSync(join(home, ".bash_profile"), `export PATH="${bin}:$PATH"\n`);
  writeFileSync(join(home, ".profile"), `export PATH="${bin}:$PATH"\n`);
  const hash = opts.hashField ?? `!${opensslHash(opts.guestPassword ?? "old-fixture-not-real")}`;
  prepareRootfs(join(state, String(vmid), "rootfs"), hash);
  if (opts.symlinkEtc) {
    rmSync(join(state, String(vmid), "rootfs/etc"), { recursive: true });
    mkdirSync(join(state, String(vmid), "outside-etc"));
    writeFileSync(join(state, String(vmid), "outside-etc/shadow"), `root:${hash}:0:0:99999:7:::\n`);
    symlinkSync(join(state, String(vmid), "outside-etc"), join(state, String(vmid), "rootfs/etc"));
  }
  if (opts.symlinkShadow) {
    const outside = join(state, String(vmid), "outside-shadow");
    writeFileSync(outside, `root:${hash}:0:0:99999:7:::\n`);
    rmSync(join(state, String(vmid), "rootfs/etc/shadow"));
    symlinkSync(outside, join(state, String(vmid), "rootfs/etc/shadow"));
  }
  writeFileSync(join(state, String(vmid), "status"), opts.running === false ? "stopped\n" : "running\n");
  writeFileSync(join(state, "pct.log"), "");
  if (opts.lock) writeFileSync(join(state, String(vmid), "lock"), `${opts.lock}\n`);
  if (opts.missingChpasswd) writeFileSync(join(state, String(vmid), "missing-chpasswd"), "1\n");
  if (opts.failChpasswd) writeFileSync(join(state, String(vmid), "fail-chpasswd"), "1\n");
  if (opts.failMount) writeFileSync(join(state, String(vmid), "fail-mount"), "1\n");
  if (opts.failUnmount) writeFileSync(join(state, String(vmid), "fail-unmount"), "1\n");
  if (opts.mountDelay) writeFileSync(join(state, String(vmid), "mount-delay"), `${opts.mountDelay}\n`);
  if (opts.mountThenFail) writeFileSync(join(state, String(vmid), "mount-then-fail"), "1\n");
  if (opts.dropSshMount) writeFileSync(join(state, String(vmid), "drop-ssh-mount"), "1\n");
  if (opts.failHash) writeFileSync(join(state, String(vmid), "fail-hash"), "1\n");
  if (opts.missingRoot) writeFileSync(join(state, String(vmid), "rootfs/etc/shadow"), "daemon:*:0:0:99999:7:::\n");
  if (opts.applyDelay) writeFileSync(join(state, String(vmid), "apply-delay"), `${opts.applyDelay}\n`);
  if (opts.corruptAfter) writeFileSync(join(state, String(vmid), "corrupt-after-chpasswd"), "1\n");
  bindHost(join(state, String(vmid), "rootfs"));
  sh("sudo", ["-n", "mkdir", "-p", `/var/lib/lxc/${vmid}/rootfs`]);
  const pathWas = process.env.PATH ?? "";
  process.env.PATH = `${bin}:${pathWas}`;
  process.env.HDC_PCT_STATE = state;
  process.env.HDC_TEST_HOME = home;
  process.env.HDC_SSH_ARGV_LOG = join(dir, "ssh-argv.log");
  writeFileSync(process.env.HDC_SSH_ARGV_LOG, "");
  cleanups.push({ vmid, dir, pathWas, rootfs: join(state, String(vmid), "rootfs") });
  return { vmid, dir, state, rootfs: join(state, String(vmid), "rootfs"), argvLog: process.env.HDC_SSH_ARGV_LOG };
}

afterEach(() => {
  while (cleanups.length) {
    const item = cleanups.pop();
    spawnSync("sudo", ["-n", "umount", `/var/lib/lxc/${item.vmid}/rootfs`], { encoding: "utf8" });
    unbindHost(item.rootfs);
    spawnSync("sudo", ["-n", "rm", "-rf", `/var/lib/lxc/${item.vmid}`], { encoding: "utf8" });
    process.env.PATH = item.pathWas;
    rmSync(item.dir, { recursive: true, force: true });
  }
  delete process.env.HDC_PCT_STATE;
  delete process.env.HDC_TEST_HOME;
  delete process.env.HDC_SSH_ARGV_LOG;
  process.exitCode = 0;
});

function baseDeps(guest, overrides = {}) {
  if (overrides.lock) {
    const lockPath = join(guest.state, String(guest.vmid), "lock");
    if (!existsSync(lockPath)) writeFileSync(lockPath, `${overrides.lock}\n`);
  }
  const store = { ...(overrides.store ?? {}) };
  const logs = [];
  const writes = [];
  const vault = {
    store,
    writes,
    async getSecret(key) {
      if (overrides.vaultMode === "locked") throw new Error("Vault is locked");
      if (overrides.vaultMode === "failed") throw new Error("vault read failed");
      return store[key] ?? "";
    },
    async setSecret(key, value) {
      if (overrides.saveFails) throw new Error("save failed");
      writes.push(`set:${key}`);
      store[key] = value;
    },
    async setSecretConfirmed(key, value) {
      if (overrides.saveFails) throw new Error(`setSecretConfirmed: ${key}: save failed`);
      writes.push(`confirm:${key}`);
      store[key] = value;
    },
    async deleteSecret(key, options) {
      writes.push(`delete:${key}:${options?.includeLocal ? "local" : "remote"}`);
      const had = Object.prototype.hasOwnProperty.call(store, key);
      delete store[key];
      if (options?.includeLocal) return { vaultwarden: had, local: had };
      return had;
    },
  };
  if (overrides.noConfirmed) delete vault.setSecretConfirmed;
  return {
    vault,
    log: (line) => logs.push(line),
    findGuestConfig: () => ({
      clump: "pi-hole",
      deployment: {
        system_id: "pi-hole-a",
        proxmox: {
          host_id: "pve-d",
          lxc: { vmid: guest.vmid, hostname: "pi-hole-a", password: "exposed-fixture-not-real" },
        },
      },
      defaults: {},
    }),
    listConfiguredLxcGuests: () =>
      overrides.configured ?? [
        { clump: "pi-hole", systemId: "pi-hole-a", vmid: guest.vmid, vaultKey: VAULT_KEY },
      ],
    authorize: async () => ({}),
    fetchResources: async () => [
      {
        vmid: overrides.liveVmid ?? guest.vmid,
        node: overrides.node ?? "pve-a",
        name: overrides.liveName ?? (overrides.explicit ? "postfix-relay-copy" : "pi-hole-a"),
        type: overrides.type ?? "lxc",
        status: overrides.running === false ? "stopped" : "running",
        template: overrides.template ? 1 : 0,
        lock: guestLock(guest, overrides),
      },
    ],
    readConfig: async () => ({ lock: guestLock(guest, overrides), template: overrides.template ? 1 : 0 }),
    readStatus: async () => ({ status: overrides.running === false ? "stopped" : "running" }),
    listSnapshots: async () => (overrides.snapshot ? [{ name: "snap1" }] : []),
    backupRunning: async () => Boolean(overrides.backup),
    generatePassword: () => overrides.generated ?? FIXTURE,
    sshTimeoutMs: overrides.sshTimeoutMs,
    mountPollMs: overrides.mountPollMs,
    mountPollAttempts: overrides.mountPollAttempts,
    sshForNode: () => ({ user: "root", host: "pve.example.invalid" }),
    logs,
  };
}

function assertNoSecrets(result, deps, argvLog, secrets) {
  const argv = existsSync(argvLog) ? readFileSync(argvLog, "utf8") : "";
  const blob = JSON.stringify(result) + deps.logs.join("\n") + argv;
  for (const secret of secrets) {
    expect(blob).not.toContain(secret);
  }
  // Scheme markers such as $6$ are part of the script. A real hash has salt and body.
  expect(argv).not.toMatch(/\$6\$[^$\s'"]{4,}\$[^$\s'"]{16,}/);
  expect(argv).not.toMatch(/\$y\$[^$\s'"]+\$[^$\s'"]+/);
}

async function run(argv, deps, guest, secrets = [FIXTURE, SPECIAL, "exposed-fixture-not-real", "old-fixture-not-real", "vault-fixture-not-real"]) {
  const result = await maybeRunLxcRootRotate(argv, "/tmp/proxmox", deps);
  assertNoSecrets(result, deps, guest.argvLog, secrets);
  return result;
}

function rootField(rootfs) {
  return readFileSync(join(rootfs, "etc/shadow"), "utf8").split("\n")[0].split(":")[1];
}

function guestLock(guest, overrides = {}) {
  const lockPath = join(guest.state, String(guest.vmid), "lock");
  if (existsSync(lockPath)) return readFileSync(lockPath, "utf8").trim();
  return overrides.lock ?? "";
}

function pctLog(guest) {
  const path = join(guest.state, "pct.log");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

describe("sshWithStdin", () => {
  it("returns the close code when SSH exits before reading stdin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hdc-lxc-ssh-"));
    const sshPath = join(dir, "ssh");
    writeFileSync(sshPath, "#!/bin/bash\nexec 0<&-; exit 255\n");
    chmodSync(sshPath, 0o755);
    const pathWas = process.env.PATH;
    process.env.PATH = `${dir}:${pathWas ?? ""}`;
    try {
      const result = await sshWithStdin(
        { user: "root", host: "example.invalid" },
        "true",
        `${"x".repeat(1024 * 1024)}\n`,
      );
      expect(result.status).toBe(255);
    } finally {
      process.env.PATH = pathWas;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rotate remote quoting", () => {
  it("keeps script newlines and does not JSON-quote the remote command", () => {
    const remote = remoteBashLc("echo one\necho two");
    expect(remote.startsWith("bash -lc '")).toBe(true);
    expect(remote).toContain("\n");
    expect(remote).not.toContain("\\n");
  });
});

describe("rotate-lxc-root scripts", () => {
  it("dry-run reports the live node and writes nothing", async () => {
    const guest = setupGuest();
    const before = rootField(guest.rootfs);
    const deps = baseDeps(guest, { store: { [VAULT_KEY]: "vault-fixture-not-real" } });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
    expect(result.ok).toBe(true);
    expect(result.result.node).toBe("pve-a");
    expect(result.result.dry_run).toBe(true);
    expect(rootField(guest.rootfs)).toBe(before);
    expect(deps.vault.store[VAULT_KEY]).toBe("vault-fixture-not-real");
  });

  it("rotates a locked root and keeps !, !!, *, and !* prefixes", async () => {
    for (const prefix of ["!", "!!", "*", "!*"]) {
      const body = prefix === "*" ? "" : opensslHash("old-fixture-not-real");
      const guest = setupGuest({ hashField: `${prefix}${body}`, vmid: 49010 + prefix.length });
      const deps = baseDeps(guest, { generated: SPECIAL });
      const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], deps, guest);
      expect(result.ok, prefix).toBe(true);
      const field = rootField(guest.rootfs);
      expect(field.startsWith("!")).toBe(true);
      expect(field.includes("$6$")).toBe(true);
      if (prefix === "!*") expect(field.startsWith("!*")).toBe(true);
      if (prefix === "!!") expect(field.startsWith("!!")).toBe(true);
    }
  });

  it("rotates an unlocked root and a stopped guest", async () => {
    const unlocked = setupGuest({ hashField: opensslHash("old-fixture-not-real"), vmid: 49021 });
    const unlockedDeps = baseDeps(unlocked);
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], unlockedDeps, unlocked)).ok).toBe(true);
    expect(rootField(unlocked.rootfs).startsWith("$6$")).toBe(true);

    const stopped = setupGuest({ running: false, vmid: 49022 });
    const stoppedDeps = baseDeps(stopped, { running: false });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], stoppedDeps, stopped);
    expect(result.ok).toBe(true);
    expect(rootField(stopped.rootfs).startsWith("!$6$")).toBe(true);
    expect(stoppedDeps.logs.some((line) => line.includes("pct unmount 49022"))).toBe(true);
    expect(existsSync(join(stopped.state, "49022/lock"))).toBe(false);
    const status = readFileSync(join(stopped.state, "49022/status"), "utf8");
    expect(status).toContain("stopped");
  });

  it("dry-run of a stopped guest does not mount, unmount, change the password, or write the vault", async () => {
    const guest = setupGuest({ running: false, vmid: 49050 });
    const before = rootField(guest.rootfs);
    const deps = baseDeps(guest, { running: false, store: { [VAULT_KEY]: "vault-fixture-not-real" } });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
    expect(result.ok).toBe(true);
    expect(result.result.root_lock).toBe("unread (guest is stopped)");
    expect(result.result.state_case).toBe("guest-hash-unread");
    expect(result.result.live_run_will_check).toMatch(/compare the vault password with the guest hash/);
    expect(rootField(guest.rootfs)).toBe(before);
    expect(pctLog(guest)).not.toMatch(/^mount /m);
    expect(pctLog(guest)).not.toMatch(/^unmount /m);
    expect(pctLog(guest)).not.toMatch(/chpasswd/);
    expect(deps.vault.writes).toEqual([]);
    expect(deps.vault.store[VAULT_KEY]).toBe("vault-fixture-not-real");
  });

  it("dry-run of a running guest does not mount or write the vault", async () => {
    const guest = setupGuest({ vmid: 49051 });
    const deps = baseDeps(guest, { store: { [VAULT_KEY]: "vault-fixture-not-real" } });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
    expect(result.ok).toBe(true);
    expect(pctLog(guest)).not.toMatch(/^mount /m);
    expect(pctLog(guest)).not.toMatch(/^unmount /m);
    expect(pctLog(guest)).not.toMatch(/chpasswd/);
    expect(deps.vault.writes).toEqual([]);
  });

  it("refuses a mounted lock that was already present and accepts it only after our mount", async () => {
    const held = setupGuest({ running: false, vmid: 49052, lock: "mounted" });
    const heldResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(held, { running: false }), held);
    expect(heldResult.ok).toBe(false);
    expect(heldResult.result.message).toMatch(/locked \(mounted\)/);
    expect(pctLog(held)).not.toMatch(/^mount /m);

    const stopped = setupGuest({ running: false, vmid: 49053 });
    const stoppedDeps = baseDeps(stopped, { running: false });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], stoppedDeps, stopped);
    expect(result.ok).toBe(true);
    expect(pctLog(stopped)).toMatch(/^mount 49053$/m);
    expect(pctLog(stopped)).toMatch(/^unmount 49053$/m);
  });

  it("fails the run when unmount fails and says whether the password changed", async () => {
    const guest = setupGuest({ running: false, vmid: 49054, failUnmount: true });
    const deps = baseDeps(guest, { running: false });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], deps, guest);
    expect(result.ok).toBe(false);
    expect(result.result.message).toMatch(/unmount failed/);
    expect(result.result.message).toMatch(/guest password was changed/);
    expect(result.result.message).toMatch(/pct unmount 49054/);
  });

  it("treats verify-failed as unknown and keeps pre-write failures unchanged", async () => {
    const hashed = setupGuest({ vmid: 49072, failHash: true });
    const hashedResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(hashed), hashed);
    expect(hashedResult.ok).toBe(false);
    expect(hashedResult.result.message).toMatch(/guest password update failed/);
    expect(hashedResult.result.message).not.toMatch(/unknown/);
  });

  it("treats a timed-out or dropped mount as uncertain when the guest stays unmounted", async () => {
    const timed = setupGuest({ running: false, vmid: 49073, mountDelay: 3 });
    const timedResult = await run(
      ["--rotate-lxc-root", "--system-id", "pi-hole-a"],
      baseDeps(timed, { running: false, sshTimeoutMs: 200, mountPollMs: 20, mountPollAttempts: 2 }),
      timed,
    );
    expect(timedResult.ok).toBe(false);
    expect(timedResult.result.message).toMatch(/pct unmount 49073/);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    try {
      sh("sudo", ["-n", "umount", "/var/lib/lxc/49073/rootfs"]);
    } catch {
      // The delayed mount may already have been cleaned up.
    }

    const dropped = setupGuest({ running: false, vmid: 49074, dropSshMount: true });
    const droppedResult = await run(
      ["--rotate-lxc-root", "--system-id", "pi-hole-a"],
      baseDeps(dropped, { running: false, mountPollMs: 20, mountPollAttempts: 2 }),
      dropped,
    );
    expect(droppedResult.ok).toBe(false);
    expect(droppedResult.result.message).toMatch(/pct unmount 49074/);
  }, 15000);

  it("does not unmount when pct mount itself fails", async () => {
    const guest = setupGuest({ running: false, vmid: 49055, failMount: true });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(guest, { running: false }), guest);
    expect(result.ok).toBe(false);
    expect(result.result.message).toMatch(/pct mount failed/);
    expect(pctLog(guest)).toMatch(/^mount 49055$/m);
    expect(pctLog(guest)).not.toMatch(/^unmount /m);
  });

  it("removes the previous vault copy after a resumed run is verified", async () => {
    const guest = setupGuest({ failChpasswd: true, vmid: 49056 });
    const firstDeps = baseDeps(guest, { store: { [VAULT_KEY]: "old-fixture-not-real" } });
    const first = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], firstDeps, guest);
    expect(first.ok).toBe(false);
    expect(firstDeps.vault.store[`${VAULT_KEY}_PREVIOUS`]).toBe("old-fixture-not-real");
    rmSync(join(guest.state, "49056/fail-chpasswd"));
    const secondDeps = baseDeps(guest, { store: { ...firstDeps.vault.store } });
    const second = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], secondDeps, guest);
    expect(second.ok).toBe(true);
    expect(second.result.generated).toBe(false);
    expect(secondDeps.vault.store[`${VAULT_KEY}_PREVIOUS`]).toBeUndefined();
    expect(secondDeps.logs.some((line) => line.includes(`removed previous vault copy ${VAULT_KEY}_PREVIOUS`))).toBe(true);
  });

  it("creates the running hash temp file once", () => {
    const script = runningApplyScript(49057);
    expect(script.match(/hashfile=\$\(mktemp\)/g)).toEqual(["hashfile=$(mktemp)"]);
  });

  it("unmounts after SIGINT during pct mount and after the mount", async () => {
    const during = setupGuest({ running: false, vmid: 49060, mountDelay: 1 });
    const duringSession = createGuestSession({
      ssh: { user: "root", host: "pve.example.invalid" },
      vmid: during.vmid,
      running: false,
      log: () => {},
    });
    const mounting = duringSession.ensureMounted();
    const started = Date.now();
    while (!pctLog(during).includes("mount 49060") && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.emit("SIGINT");
    const duringMount = await mounting;
    const duringClose = await duringSession.close();
    expect(duringMount.ok).toBe(false);
    expect(duringClose.ok).toBe(true);
    expect(duringSession.ownsMount()).toBe(false);
    expect(pctLog(during).match(/^unmount 49060$/gm)).toEqual(["unmount 49060"]);

    const after = setupGuest({ running: false, vmid: 49061 });
    const afterSession = createGuestSession({
      ssh: { user: "root", host: "pve.example.invalid" },
      vmid: after.vmid,
      running: false,
      log: () => {},
    });
    expect((await afterSession.ensureMounted()).ok).toBe(true);
    process.emit("SIGINT");
    const afterClose = await afterSession.close();
    expect(afterClose.ok).toBe(true);
    expect(afterSession.ownsMount()).toBe(false);
    expect(pctLog(after).match(/^unmount 49061$/gm)).toEqual(["unmount 49061"]);
  });

  it("unmounts when pct mount took effect but ssh returned non-zero", async () => {
    const guest = setupGuest({ running: false, vmid: 49062, mountThenFail: true });
    const session = createGuestSession({
      ssh: { user: "root", host: "pve.example.invalid" },
      vmid: guest.vmid,
      running: false,
      log: () => {},
    });
    const mounted = await session.ensureMounted();
    expect(mounted.ok).toBe(true);
    const closed = await session.close();
    expect(closed.ok).toBe(true);
    expect(pctLog(guest).match(/^unmount 49062$/gm)).toEqual(["unmount 49062"]);
    expect(existsSync(join(guest.state, "49062/lock"))).toBe(false);
  });

  it("reports the password result after an interrupt during apply and an apply timeout", async () => {
    const interrupted = setupGuest({ vmid: 49063, applyDelay: 1 });
    const interruptedDeps = baseDeps(interrupted);
    const running = run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], interruptedDeps, interrupted);
    const started = Date.now();
    while (!pctLog(interrupted).includes("chpasswd") && Date.now() - started < 4000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.emit("SIGINT");
    const interruptedResult = await running;
    expect(interruptedResult.ok).toBe(false);
    expect(interruptedResult.result.message).toMatch(/guest password was changed/);
    expect(process.exitCode).toBe(1);

    const timed = setupGuest({ vmid: 49064, applyDelay: 2 });
    const timedDeps = baseDeps(timed, { sshTimeoutMs: 400 });
    const timedResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], timedDeps, timed);
    expect(timedResult.ok).toBe(false);
    expect(timedResult.result.message).toMatch(/unknown/);
    expect(timedResult.result.message).toMatch(/--resume/);
    expect(timedResult.result.message).not.toMatch(/was not changed/);
  });

  it("refuses a live rotate without a confirmed vault save and lets a dry run continue", async () => {
    const guest = setupGuest({ vmid: 49065 });
    const liveDeps = baseDeps(guest, { noConfirmed: true });
    const live = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], liveDeps, guest);
    expect(live.ok).toBe(false);
    expect(live.result.message).toMatch(/hdc needs updating/);
    expect(liveDeps.vault.writes).toEqual([]);
    expect(pctLog(guest)).not.toMatch(/^mount /m);

    const dryDeps = baseDeps(guest, { noConfirmed: true, store: { [VAULT_KEY]: "vault-fixture-not-real" } });
    const dry = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], dryDeps, guest);
    expect(dry.ok).toBe(true);
    expect(dryDeps.logs.some((line) => line.includes("hdc needs updating"))).toBe(true);
    expect(dryDeps.vault.writes).toEqual([]);
  });

  it("unmounts once when close runs twice", async () => {
    const guest = setupGuest({ running: false, vmid: 49058 });
    const session = createGuestSession({
      ssh: { user: "root", host: "pve.example.invalid" },
      vmid: guest.vmid,
      running: false,
      log: () => {},
    });
    expect((await session.ensureMounted()).ok).toBe(true);
    const [first, second] = await Promise.all([session.close(), session.close()]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(pctLog(guest).match(/^unmount 49058$/gm)).toEqual(["unmount 49058"]);
    expect(existsSync(join(guest.state, "49058/lock"))).toBe(false);
  });

  it("treats a yescrypt hash as differing from the vault", async () => {
    const guest = setupGuest({ hashField: "!$y$j9T$fixturesalt$fixtureyescrypthashnotrealsecret", vmid: 49023 });
    const deps = baseDeps(guest, { store: { [VAULT_KEY]: "vault-fixture-not-real" } });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
    expect(result.ok).toBe(true);
    expect(result.result.state_case).toBe("vault-differs-from-guest");
    expect(result.result.action).toBe("resume");
  });

  it("refuses empty hash, symlinked shadow, symlinked /etc, and missing chpasswd", async () => {
    const empty = setupGuest({ hashField: "", vmid: 49024 });
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(empty), empty)).ok).toBe(false);

    const shadow = setupGuest({ symlinkShadow: true, running: false, vmid: 49025 });
    const shadowResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(shadow, { running: false }), shadow);
    expect(shadowResult.ok).toBe(false);
    expect(shadowResult.result.message).toMatch(/symlink/);

    const etc = setupGuest({ symlinkEtc: true, running: false, vmid: 49026 });
    const etcResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(etc, { running: false }), etc);
    expect(etcResult.ok).toBe(false);

    const missing = setupGuest({ missingChpasswd: true, vmid: 49027 });
    const missingResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(missing), missing);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.result.message).toMatch(/chpasswd/);
  });

  it("resumes after an interrupted apply and fails a bad verification", async () => {
    const interrupted = setupGuest({ failChpasswd: true, vmid: 49028 });
    const firstDeps = baseDeps(interrupted);
    const first = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], firstDeps, interrupted);
    expect(first.ok).toBe(false);
    expect(firstDeps.vault.store[VAULT_KEY]).toBe(FIXTURE);
    rmSync(join(interrupted.state, "49028/fail-chpasswd"));
    const secondDeps = baseDeps(interrupted, { store: { ...firstDeps.vault.store } });
    const second = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], secondDeps, interrupted);
    expect(second.ok).toBe(true);
    expect(second.result.generated).toBe(false);

    const bad = setupGuest({ corruptAfter: true, vmid: 49029 });
    const badResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(bad), bad);
    expect(badResult.ok).toBe(false);
    expect(badResult.result.message).toMatch(/verification failed/);
    expect(badResult.result.message).toMatch(/unknown/);
    expect(badResult.result.message).toMatch(/--resume/);
    expect(badResult.result.message).not.toMatch(/was not changed/);
  });

  it("warns about old snapshots and refuses CT 488, locks, and backups", async () => {
    const snap = setupGuest({ vmid: 49030 });
    const snapDeps = baseDeps(snap, { snapshot: true, store: { [VAULT_KEY]: opensslHash("old-fixture-not-real") } });
    // vault value is a password, not a hash; guestMatches uses the password. Use a real vault password.
    snapDeps.vault.store[VAULT_KEY] = "old-fixture-not-real";
    const snapResult = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], snapDeps, snap);
    expect(snapResult.ok).toBe(true);
    expect(snapDeps.logs.some((line) => line.includes("still contain the old password"))).toBe(true);

    const locked = setupGuest({ vmid: 49031 });
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(locked, { lock: "snapshot" }), locked)).ok).toBe(false);

    const backup = setupGuest({ vmid: 49032 });
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(backup, { backup: true }), backup)).ok).toBe(false);

    const refused = setupGuest({ vmid: 488 });
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps(refused), refused)).ok).toBe(false);
  });
});

describe("unconfigured guest rotate refusals", () => {
  const explicit = ["--rotate-lxc-root", "--vmid", "49040", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY];

  it("requires all four flags and rejects combination with --system-id", async () => {
    const guest = setupGuest({ vmid: 49040, running: false });
    const deps = baseDeps(guest, { explicit: true, running: false, configured: [] });
    expect((await run(["--rotate-lxc-root", "--vmid", "49040", "--node", "pve-d", "--hostname", "postfix-relay-copy"], deps, guest)).ok).toBe(false);
    expect((await run([...explicit, "--system-id", "postfix-relay-a"], deps, guest)).ok).toBe(false);
  });

  it("refuses a live node, type, or hostname mismatch", async () => {
    const guest = setupGuest({ vmid: 49040, running: false });
    const node = baseDeps(guest, { explicit: true, running: false, node: "pve-a", configured: [] });
    expect((await run(explicit, node, guest)).result.message).toMatch(/live node/);
    const type = baseDeps(guest, { explicit: true, running: false, node: "pve-d", type: "qemu", configured: [] });
    expect((await run(explicit, type, guest)).ok).toBe(false);
    const host = baseDeps(guest, { explicit: true, running: false, node: "pve-d", liveName: "other-host", configured: [] });
    expect((await run(explicit, host, guest)).result.message).toMatch(/hostname mismatch/);
  });

  it("refuses a VMID a service config declares and a vault key a configured guest uses", async () => {
    const guest = setupGuest({ vmid: 49040, running: false });
    const declared = baseDeps(guest, {
      explicit: true,
      running: false,
      node: "pve-d",
      configured: [{ clump: "postfix-relay", systemId: "postfix-relay-a", vmid: 49040, vaultKey: "HDC_POSTFIX_RELAY_ROOT" }],
    });
    const declaredResult = await run(explicit, declared, guest);
    expect(declaredResult.ok).toBe(false);
    expect(declaredResult.result.message).toMatch(/--system-id/);

    const key = baseDeps(guest, {
      explicit: true,
      running: false,
      node: "pve-d",
      configured: [{ clump: "postfix-relay", systemId: "postfix-relay-a", vmid: 489, vaultKey: EXPLICIT_KEY }],
    });
    const keyResult = await run(explicit, key, guest);
    expect(keyResult.ok).toBe(false);
    expect(keyResult.result.message).toMatch(/already used/);
  });

  it("generates when the vault is missing and applies the saved password when it differs", async () => {
    const guest = setupGuest({ vmid: 49040, running: false });
    const deps = baseDeps(guest, { explicit: true, running: false, node: "pve-d", configured: [] });
    const dry = await run([...explicit, "--dry-run"], deps, guest);
    expect(dry.ok).toBe(true);
    expect(dry.result.state_case).toBe("vault-missing");
    expect(dry.result.action).toBe("generate");

    const live = await run(explicit, deps, guest);
    expect(live.ok).toBe(true);
    expect(deps.vault.store[EXPLICIT_KEY]).toBe(FIXTURE);

    const again = baseDeps(guest, {
      explicit: true,
      running: false,
      node: "pve-d",
      configured: [],
      store: { [EXPLICIT_KEY]: "vault-fixture-not-real" },
    });
    writeFileSync(join(guest.state, "pct.log"), "");
    const differ = await run([...explicit, "--dry-run"], again, guest);
    expect(differ.ok).toBe(true);
    expect(differ.result.root_lock).toBe("unread (guest is stopped)");
    expect(differ.result.state_case).toBe("guest-hash-unread");
    expect(differ.result.action).toBe("compare-on-live-run");
    expect(pctLog(guest)).not.toMatch(/^mount /m);
    expect(again.vault.writes).toEqual([]);
  });
});


describe("rotate against the reviewed hdc vault methods", () => {
  it("confirms the Vaultwarden save and removes the previous copy locally", async (ctx) => {
    const vaultAccess = await import("hdc/cli/lib/vault-access.mjs");
    const vaultFileMod = await import("hdc/cli/vault.mjs");
    const probe = vaultAccess.createVaultAccess(
      vaultAccess.vaultDepsFromCli({
        env: { HDC_SECRET_BACKEND: "local" },
        log: () => {},
        error: () => {},
        warn: () => {},
        defaultVaultPath: () => join(tmpdir(), "hdc-rotate-probe.enc"),
        existsSync,
        readLineQuestion: async () => "",
        spawnSync,
      }),
    );
    if (typeof probe.setSecretConfirmed !== "function") {
      ctx.skip();
      return;
    }

    const root = mkdtempSync(join(tmpdir(), "hdc-rotate-vault-"));
    const bwVault = join(root, "bw.json");
    const localVault = join(root, "vault.enc");
    const argvLog = join(root, "bw-argv.log");
    const fakeBw = [
      process.env.HDC_ROOT,
      process.cwd(),
      join(process.cwd(), "..", "hdc"),
    ]
      .filter(Boolean)
      .map((root) => join(root, "apps/hdc-cli/test/fake-bw.mjs"))
      .find((candidate) => existsSync(candidate));
    if (!fakeBw) throw new Error("fake-bw.mjs from the reviewed hdc vault branch was not found");
    chmodSync(fakeBw, 0o755);
    writeFileSync(argvLog, "");
    writeFileSync(
      bwVault,
      JSON.stringify({
        nextId: 100,
        organizations: [{ id: "org-rotate", name: "HDC" }],
        collections: [{ id: "coll-rotate", name: "HDC", organizationId: "org-rotate" }],
        items: [],
      }),
    );
    vaultFileMod.writeVault(localVault, "pw", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    vaultAccess.clearVaultPassphraseProcessCache();

    const access = vaultAccess.createVaultAccess(
      vaultAccess.vaultDepsFromCli({
        env: {
          ...process.env,
          HDC_VAULT_PASSPHRASE: "pw",
          HDC_SECRET_BACKEND: "auto",
          HDC_BW_EXECUTABLE: fakeBw,
          HDC_VAULTWARDEN_URL: "https://vault.example.test",
          HDC_VAULTWARDEN_EMAIL: "ops@example.test",
          HDC_VAULTWARDEN_ORGANIZATION_ID: "org-rotate",
          HDC_VAULTWARDEN_COLLECTION_ID: "coll-rotate",
          FAKE_BW_VAULT: bwVault,
          FAKE_BW_ARGV_LOG: argvLog,
        },
        log: () => {},
        error: () => {},
        warn: () => {},
        defaultVaultPath: () => localVault,
        existsSync,
        readLineQuestion: async () => "",
        spawnSync,
      }),
    );

    const guest = setupGuest({ vmid: 49070, failChpasswd: true });
    const deps = baseDeps(guest, { generated: FIXTURE });
    deps.vault = access;
    const first = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], deps, guest);
    expect(first.ok).toBe(false);
    const stored = JSON.parse(readFileSync(bwVault, "utf8")).items ?? [];
    expect(stored.some((item) => item.name === VAULT_KEY && item.login?.password === FIXTURE)).toBe(true);
    expect(vaultFileMod.readVault(localVault, "pw")[VAULT_KEY]).toBe(FIXTURE);
    expect(readFileSync(argvLog, "utf8")).not.toContain(FIXTURE);

    rmSync(join(guest.state, "49070/fail-chpasswd"));
    await access.setSecretConfirmed(`${VAULT_KEY}_PREVIOUS`, "old-fixture-not-real");
    const secondDeps = baseDeps(guest, { generated: "second-fixture-not-real" });
    secondDeps.vault = access;
    const second = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], secondDeps, guest);
    expect(second.ok).toBe(true);
    expect(vaultFileMod.readVault(localVault, "pw")[`${VAULT_KEY}_PREVIOUS`]).toBeUndefined();
    const after = JSON.parse(readFileSync(bwVault, "utf8")).items ?? [];
    expect(after.some((item) => item.name === `${VAULT_KEY}_PREVIOUS` && !item.deletedDate)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("declared guest config scan", () => {
  const losing = "defaults-fixture-not-real";
  const winning = "deployment-fixture-not-real";

  async function withConfigs(files, fn) {
    const root = mkdtempSync(join(tmpdir(), "hdc-rotate-cfg-"));
    const servicesDir = join(root, "services");
    const privateRoot = join(root, "private");
    mkdirSync(join(privateRoot, "clumps", "services"), { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(servicesDir, name), { recursive: true });
      if (body == null) continue;
      const dir = join(privateRoot, "clumps", "services", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "config.json"), typeof body === "string" ? body : `${JSON.stringify(body, null, 2)}\n`);
    }
    const previous = process.env.HDC_PRIVATE_ROOT;
    process.env.HDC_PRIVATE_ROOT = privateRoot;
    try {
      return await fn({ servicesDir, privateRoot, root });
    } finally {
      if (previous === undefined) delete process.env.HDC_PRIVATE_ROOT;
      else process.env.HDC_PRIVATE_ROOT = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }

  function guestConfig(overrides = {}) {
    return {
      schema_version: 2,
      defaults: {
        proxmox: {
          host_id: "pve-d",
          lxc: overrides.defaultPassword ? { password: overrides.defaultPassword } : {},
          ...(overrides.defaultVaultKey ? { lxc: { password_vault_key: overrides.defaultVaultKey } } : {}),
        },
      },
      deployments: [
        {
          system_id: overrides.systemId ?? "pi-hole-a",
          proxmox: {
            lxc: {
              vmid: overrides.vmid ?? 49080,
              hostname: overrides.hostname ?? "pi-hole-a",
              ...(overrides.deploymentPassword ? { password: overrides.deploymentPassword } : {}),
            },
          },
        },
      ],
    };
  }

  function realDeps(guest, servicesDir, overrides = {}) {
    const deps = baseDeps(guest, overrides);
    delete deps.findGuestConfig;
    delete deps.listConfiguredLxcGuests;
    deps.servicesDir = servicesDir;
    return deps;
  }

  it("skips a missing config, lists it, and still refuses a declared vmid", async () => {
    const guest = setupGuest({ vmid: 49080 });
    await withConfigs(
      {
        "pi-hole": guestConfig({ vmid: 49080 }),
        "a2a-registry": null,
      },
      async ({ servicesDir }) => {
        const listed = listConfiguredLxcGuests({ servicesDir, strict: true });
        expect(listed.skipped).toEqual(["a2a-registry"]);
        expect(listed.guests.map((row) => row.vmid)).toEqual([49080]);
        const deps = realDeps(guest, servicesDir, { explicit: true, liveVmid: 49081, liveName: "postfix-relay-copy", node: "pve-d" });
        const other = setupGuest({ vmid: 49081, running: false });
        const depsOther = realDeps(other, servicesDir, {
          explicit: true,
          running: false,
          node: "pve-d",
          liveName: "postfix-relay-copy",
        });
        const dry = await run(
          ["--rotate-lxc-root", "--vmid", "49081", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY, "--dry-run"],
          depsOther,
          other,
        );
        expect(dry.ok).toBe(true);
        expect(depsOther.logs.join("\n")).toContain("a2a-registry");
        expect(dry.result.skipped_configs).toEqual(["a2a-registry"]);

        const declared = realDeps(guest, servicesDir, { explicit: true, node: "pve-d", liveName: "pi-hole-a" });
        const refused = await run(
          ["--rotate-lxc-root", "--vmid", "49080", "--node", "pve-d", "--hostname", "pi-hole-a", "--vault-key", EXPLICIT_KEY],
          declared,
          guest,
        );
        expect(refused.ok).toBe(false);
        expect(refused.result.message).toMatch(/--system-id/);
        void deps;
      },
    );
  });

  it("refuses a malformed config, a broken include, and a missing private repo", async () => {
    const guest = setupGuest({ vmid: 49082 });
    await withConfigs({ "pi-hole": "{", glances: guestConfig({ systemId: "glances-a", vmid: 49083, hostname: "glances-a" }) }, async ({ servicesDir }) => {
      const deps = realDeps(guest, servicesDir);
      const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
      expect(result.ok).toBe(false);
      expect(result.result.message).toMatch(/pi-hole: cannot read service config/);
    });
    await withConfigs(
      {
        "pi-hole": {
          ...guestConfig({ vmid: 49082 }),
          "$hdc.include": "missing-fragment.json",
        },
      },
      async ({ servicesDir }) => {
        const deps = realDeps(guest, servicesDir);
        const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
        expect(result.ok).toBe(false);
        expect(result.result.message).toMatch(/pi-hole: cannot read service config/);
      },
    );
    await withConfigs({ "pi-hole": null }, async ({ servicesDir }) => {
      const previous = process.env.HDC_PRIVATE_ROOT;
      process.env.HDC_PRIVATE_ROOT = join(tmpdir(), "hdc-private-missing-rotate-fixture");
      try {
        const deps = realDeps(guest, servicesDir, { explicit: true });
        const result = await run(
          ["--rotate-lxc-root", "--vmid", "49082", "--node", "pve-a", "--hostname", "pi-hole-a", "--vault-key", EXPLICIT_KEY, "--dry-run"],
          deps,
          guest,
        );
        expect(result.ok).toBe(false);
        expect(result.result.message).toMatch(/hdc-private was not found/);
      } finally {
        if (previous === undefined) delete process.env.HDC_PRIVATE_ROOT;
        else process.env.HDC_PRIVATE_ROOT = previous;
      }
    });
    await withConfigs({ "pi-hole": null, glances: null }, async ({ servicesDir }) => {
      const deps = realDeps(guest, servicesDir, { explicit: true });
      const result = await run(
        ["--rotate-lxc-root", "--vmid", "49082", "--node", "pve-a", "--hostname", "pi-hole-a", "--vault-key", EXPLICIT_KEY, "--dry-run"],
        deps,
        guest,
      );
      expect(result.ok).toBe(false);
      expect(result.result.message).toMatch(/no declared guests/);
    });
  });

  it("treats a defaults-only password as exposed and keeps the derived vault key", async () => {
    const guest = setupGuest({ vmid: 49084 });
    await withConfigs({ "pi-hole": guestConfig({ vmid: 49084, defaultPassword: losing }) }, async ({ servicesDir }) => {
      const listed = listConfiguredLxcGuests({ servicesDir });
      expect(listed.guests[0].vaultKey).toBe(defaultLxcRootPasswordVaultKey("pi-hole-a"));
      const identity = guestIdentityFromConfig(listed.guests[0].deployment, listed.guests[0].defaults);
      expect(identity.exposedPassword).toBe(losing);
      expect(identity.vmid).toBe(49084);

      const resumeDeps = realDeps(guest, servicesDir, { store: { [VAULT_KEY]: losing } });
      const resumed = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--resume", "--dry-run"], resumeDeps, guest, [FIXTURE, losing]);
      expect(resumed.ok).toBe(true);
      expect(resumed.result.state_case).toBe("vault-equals-exposed");
      expect(resumed.result.action).toBe("refuse-resume");
      const liveResume = realDeps(guest, servicesDir, { store: { [VAULT_KEY]: losing } });
      const liveRefused = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--resume"], liveResume, guest, [FIXTURE, losing]);
      expect(liveRefused.ok).toBe(false);
      expect(liveRefused.result.message).toMatch(/vault-equals-exposed/);

      const genDeps = realDeps(guest, servicesDir, { store: { [VAULT_KEY]: losing } });
      const generated = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], genDeps, guest, [FIXTURE, losing]);
      expect(generated.ok).toBe(true);
      expect(generated.result.state_case).toBe("vault-equals-exposed");
      expect(generated.result.action).toBe("generate");
      expect(generated.result.vault_key).toBe(VAULT_KEY);
    });
  });

  it("treats the losing defaults password as exposed and refuses a shared vault key", async () => {
    const guest = setupGuest({ vmid: 49085 });
    await withConfigs(
      {
        "pi-hole": guestConfig({ vmid: 49085, defaultPassword: losing, deploymentPassword: winning }),
      },
      async ({ servicesDir }) => {
        const deps = realDeps(guest, servicesDir, { store: { [VAULT_KEY]: losing } });
        const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest, [FIXTURE, losing, winning]);
        expect(result.ok).toBe(true);
        expect(result.result.state_case).toBe("vault-equals-exposed");
      },
    );
    await withConfigs(
      {
        "pi-hole": guestConfig({ vmid: 49085, defaultVaultKey: "HDC_SHARED_LXC_ROOT" }),
        glances: guestConfig({ systemId: "glances-a", vmid: 49086, hostname: "glances-a", defaultVaultKey: "HDC_SHARED_LXC_ROOT" }),
      },
      async ({ servicesDir }) => {
        const deps = realDeps(guest, servicesDir);
        const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps, guest);
        expect(result.ok).toBe(false);
        expect(result.result.message).toMatch(/pi-hole-a/);
        expect(result.result.message).toMatch(/glances-a/);
        expect(result.result.message).toMatch(/HDC_SHARED_LXC_ROOT/);
      },
    );
  });
});

describe("every LXC deploy caller uses resolveLxcRootPassword", () => {
  it("finds no deploy script that sets an LXC password without the helper", () => {
    const root = join(process.cwd(), "..", "hdc-clumps", "services");
    const offenders = [];
    for (const name of readdirSync(root)) {
      const file = join(root, name, "deploy", "run.mjs");
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!text.includes("createContainer")) continue;
      if (!text.includes("resolveLxcRootPassword")) offenders.push(name);
      if (text.includes("HDC_PROXMOX_LXC_ROOT_PASSWORD")) offenders.push(`${name}:env-bypass`);
    }
    expect(offenders).toEqual([]);
  });
});
