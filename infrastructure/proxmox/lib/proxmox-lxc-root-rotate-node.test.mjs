import { spawnSync } from "node:child_process";
import { createServer } from "node:https";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { maybeRunLxcRootRotate } from "./proxmox-lxc-root-rotate.mjs";

const CLUMP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "fixture-api-token-not-real";
const FIXTURE = "fixture-rotate-secret-not-real";
const OLD = "old-fixture-not-real";
const EXPLICIT_KEY = "HDC_LXC_ROOT_PASSWORD_COPY_FIXTURE";
const SYSTEM_KEY = "HDC_LXC_ROOT_PASSWORD_PI_HOLE_A";

/** @type {{ close: () => Promise<void> }[]} */
const servers = [];
/** @type {{ vmid: number; dir: string; pathWas: string; rootfs: string; envWas: Record<string, string | undefined> }[]} */
const cleanups = [];

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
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
  status) printf 'status: %s\\n' "$(cat "$state/$vmid/status")" ;;
  config)
    if [ -f "$state/$vmid/lock" ]; then printf 'lock: %s\\n' "$(cat "$state/$vmid/lock")"; fi
    ;;
  mount)
    if [ -f "$state/$vmid/lock" ]; then echo "CT $vmid is locked" >&2; exit 1; fi
    mkdir -p "$root"
    if ! mountpoint -q "$root"; then mount --bind "$state/$vmid/rootfs" "$root"; fi
    printf 'mounted\\n' > "$state/$vmid/lock"
    printf "mounted CT %s in '%s'\\n" "$vmid" "$root"
    ;;
  unmount)
    if mountpoint -q "$root"; then umount "$root"; fi
    rm -f "$state/$vmid/lock"
    ;;
  exec)
    shift 2
    if [ "\${1:-}" = "--" ]; then shift; fi
    printf 'exec %s\\n' "\${1:-}" >> "$state/pct.log"
    chroot "$state/$vmid/rootfs" "$@"
    ;;
  start)
    echo "pct start is refused by the test fixture" >&2
    exit 9
    ;;
  *) echo "unexpected pct $cmd" >&2; exit 2 ;;
esac
`;
  writeFileSync(join(dir, "ssh"), ssh);
  writeFileSync(join(dir, "pct"), pct);
  chmodSync(join(dir, "ssh"), 0o755);
  chmodSync(join(dir, "pct"), 0o755);
}

function bindHost(rootfs) {
  for (const name of ["bin", "usr", "lib", "lib64", "sbin", "dev"]) {
    if (!existsSync(`/${name}`)) continue;
    mkdirSync(join(rootfs, name), { recursive: true });
    sh("sudo", ["-n", "mount", "--bind", `/${name}`, join(rootfs, name)]);
  }
  mkdirSync(join(rootfs, "etc/alternatives"), { recursive: true });
  sh("sudo", ["-n", "mount", "--bind", "/etc/alternatives", join(rootfs, "etc/alternatives")]);
}

function setupGuest(opts) {
  const vmid = opts.vmid;
  const dir = mkdtempSync(join(tmpdir(), "hdc-rotate-node-"));
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  const home = join(dir, "home");
  const rootfs = join(state, String(vmid), "rootfs");
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(join(rootfs, "etc"), { recursive: true });
  writeFakeTools(bin);
  writeFileSync(join(home, ".bash_profile"), `export PATH="${bin}:$PATH"\n`);
  writeFileSync(join(home, ".profile"), `export PATH="${bin}:$PATH"\n`);
  writeFileSync(join(rootfs, "etc/passwd"), "root:x:0:0:root:/root:/bin/bash\n");
  writeFileSync(join(rootfs, "etc/shadow"), `root:!${opensslHash(OLD)}:0:0:99999:7:::\n`);
  writeFileSync(join(rootfs, "etc/group"), "root:x:0:\n");
  chmodSync(join(rootfs, "etc/shadow"), 0o640);
  writeFileSync(join(state, String(vmid), "status"), opts.running === false ? "stopped\n" : "running\n");
  writeFileSync(join(state, "pct.log"), "");
  bindHost(rootfs);
  sh("sudo", ["-n", "mkdir", "-p", `/var/lib/lxc/${vmid}/rootfs`]);
  const pathWas = process.env.PATH ?? "";
  const envWas = {
    HDC_PRIVATE_ROOT: process.env.HDC_PRIVATE_ROOT,
    HDC_PROXMOX_TLS_INSECURE: process.env.HDC_PROXMOX_TLS_INSECURE,
    HDC_PCT_STATE: process.env.HDC_PCT_STATE,
    HDC_TEST_HOME: process.env.HDC_TEST_HOME,
    HDC_SSH_ARGV_LOG: process.env.HDC_SSH_ARGV_LOG,
  };
  process.env.PATH = `${bin}:${pathWas}`;
  process.env.HDC_PCT_STATE = state;
  process.env.HDC_TEST_HOME = home;
  process.env.HDC_SSH_ARGV_LOG = join(dir, "ssh-argv.log");
  process.env.HDC_PROXMOX_TLS_INSECURE = "1";
  writeFileSync(process.env.HDC_SSH_ARGV_LOG, "");
  cleanups.push({ vmid, dir, pathWas, rootfs, envWas });
  return { vmid, dir, state, rootfs, argvLog: process.env.HDC_SSH_ARGV_LOG };
}

afterEach(async () => {
  while (servers.length) await servers.pop().close();
  while (cleanups.length) {
    const item = cleanups.pop();
    spawnSync("sudo", ["-n", "umount", `/var/lib/lxc/${item.vmid}/rootfs`], { encoding: "utf8" });
    for (const name of ["etc/alternatives", "dev", "sbin", "lib64", "lib", "usr", "bin"]) {
      spawnSync("sudo", ["-n", "umount", join(item.rootfs, name)], { encoding: "utf8" });
    }
    spawnSync("sudo", ["-n", "rm", "-rf", `/var/lib/lxc/${item.vmid}`], { encoding: "utf8" });
    process.env.PATH = item.pathWas;
    for (const [key, value] of Object.entries(item.envWas)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(item.dir, { recursive: true, force: true });
  }
  process.exitCode = 0;
});

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function startCluster(name, cert, key, guests) {
  const requests = [];
  const server = createServer({ cert, key }, (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const url = new URL(req.url ?? "/", "https://127.0.0.1");
    const path = url.pathname.replace(/^\/api2\/json/, "");
    const send = (data) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data }));
    };
    if (path === "/version") return send({ version: "8.2.4", release: "8.2" });
    if (path === "/cluster/resources") {
      return send(guests.map((guest) => ({
        vmid: guest.vmid,
        node: guest.node,
        name: guest.name,
        type: "lxc",
        status: guest.running ? "running" : "stopped",
        template: 0,
      })));
    }
    if (path === "/cluster/tasks") return send([]);
    const status = path.match(/^\/nodes\/([^/]+)\/lxc\/(\d+)\/status\/current$/);
    if (status) {
      const guest = guests.find((row) => row.vmid === Number(status[2]) && row.node === decodeURIComponent(status[1]));
      return send({ status: guest?.running ? "running" : "stopped" });
    }
    const config = path.match(/^\/nodes\/([^/]+)\/lxc\/(\d+)\/config$/);
    if (config) return send({ hostname: guests.find((row) => row.vmid === Number(config[2]))?.name ?? "" });
    const snap = path.match(/^\/nodes\/([^/]+)\/lxc\/(\d+)\/snapshot$/);
    if (snap) return send([{ name: "current" }]);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: null }));
  });
  const port = await listen(server);
  servers.push({
    close: () => new Promise((resolve) => server.close(() => resolve())),
  });
  return { name, port, requests, base: `https://127.0.0.1:${port}` };
}

function vaultFixture(store = {}) {
  const writes = [];
  return {
    store,
    writes,
    async getSecret(key) {
      return store[key] ?? "";
    },
    async setSecretConfirmed(key, value) {
      writes.push(`confirm:${key}`);
      store[key] = value;
    },
    async deleteSecret(key) {
      writes.push(`delete:${key}`);
      const had = Object.prototype.hasOwnProperty.call(store, key);
      delete store[key];
      return { vaultwarden: had, local: had };
    },
  };
}

async function withSite(guest, spec, fn) {
  const root = mkdtempSync(join(tmpdir(), "hdc-rotate-site-"));
  const certDir = mkdtempSync(join(tmpdir(), "hdc-rotate-cert-"));
  sh("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"), "-days", "1", "-nodes", "-subj", "/CN=localhost"]);
  const cert = readFileSync(join(certDir, "cert.pem"));
  const key = readFileSync(join(certDir, "key.pem"));
  const clusterA = await startCluster("a", cert, key, spec.clusterA ?? []);
  const clusterB = await startCluster("b", cert, key, spec.clusterB ?? []);
  const privateRoot = join(root, "private");
  mkdirSync(join(privateRoot, "clumps", "infrastructure", "proxmox"), { recursive: true });
  mkdirSync(join(privateRoot, "clumps", "services", "pi-hole"), { recursive: true });
  const hostsB = spec.hostsB ?? [
    { id: "hypervisor-d", pve_node: "pve-d", web_ui: clusterB.base, ssh: "ssh://root@pve-d.example.invalid" },
    { id: "hypervisor-e", web_ui: clusterB.base, ssh: "ssh://root@hypervisor-e.example.invalid" },
  ];
  writeFileSync(join(privateRoot, "clumps", "infrastructure", "proxmox", "config.json"), `${JSON.stringify({
    schema_version: 1,
    clusters: [
      {
        id: "cluster-a",
        hosts: [{ id: "hypervisor-a", pve_node: "pve-a", web_ui: clusterA.base, ssh: "ssh://root@pve-a.example.invalid" }],
      },
      { id: "cluster-b", hosts: hostsB.map((host) => ({ ...host, web_ui: host.web_ui ?? clusterB.base })) },
    ],
  }, null, 2)}\n`);
  writeFileSync(join(privateRoot, "clumps", "services", "pi-hole", "config.json"), `${JSON.stringify(spec.service ?? {
    schema_version: 2,
    defaults: { proxmox: { host_id: "hypervisor-d", lxc: {} } },
    deployments: [{ system_id: "pi-hole-a", proxmox: { lxc: { vmid: 49101, hostname: "pi-hole-a" } } }],
  }, null, 2)}\n`);
  process.env.HDC_PRIVATE_ROOT = privateRoot;
  const logs = [];
  const vault = vaultFixture({ HDC_PROXMOX_API_TOKEN: TOKEN, ...(spec.store ?? {}) });
  try {
    return await fn({ clusterA, clusterB, vault, logs, guest });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(certDir, { recursive: true, force: true });
  }
}

async function runRotate(argv, site) {
  const deps = {
    vault: site.vault,
    log: (line) => site.logs.push(line),
    generatePassword: () => FIXTURE,
  };
  let result;
  try {
    result = await maybeRunLxcRootRotate(argv, CLUMP_ROOT, deps);
  } catch (err) {
    result = { handled: true, ok: false, result: { ok: false, message: String(err?.message || err) } };
  }
  const blob = JSON.stringify(result) + site.logs.join("\n") + (existsSync(site.guest.argvLog) ? readFileSync(site.guest.argvLog, "utf8") : "");
  for (const secret of [FIXTURE, OLD, TOKEN]) expect(blob).not.toContain(secret);
  return result;
}

function pctLog(guest) {
  return readFileSync(join(guest.state, "pct.log"), "utf8");
}

function shadow(guest) {
  return readFileSync(join(guest.rootfs, "etc/shadow"), "utf8");
}

describe("rotate node resolution past sign-in", () => {
  it("dry-runs the explicit form on a stopped guest without writing or mounting", async () => {
    const guest = setupGuest({ vmid: 49110, running: false });
    await withSite(guest, {
      clusterB: [{ vmid: 49110, node: "pve-d", name: "postfix-relay-copy", running: false }],
    }, async (site) => {
      const before = shadow(guest);
      const result = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49110", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY, "--dry-run"],
        site,
      );
      expect(result.ok, result.result?.message).toBe(true);
      expect(site.clusterB.requests.some((line) => line.includes("/cluster/resources"))).toBe(true);
      expect(site.clusterA.requests).toEqual([]);
      expect(site.vault.writes).toEqual([]);
      expect(shadow(guest)).toBe(before);
      expect(pctLog(guest)).not.toMatch(/^mount /m);
    });
  });

  it("rotates a stopped explicit guest on the requested node and unmounts it", async () => {
    const guest = setupGuest({ vmid: 49111, running: false });
    await withSite(guest, {
      clusterB: [{ vmid: 49111, node: "pve-d", name: "postfix-relay-copy", running: false }],
    }, async (site) => {
      const result = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49111", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY],
        site,
      );
      expect(result.ok, result.result?.message).toBe(true);
      expect(site.vault.store[EXPLICIT_KEY]).toBe(FIXTURE);
      expect(shadow(guest)).toContain("$6$");
      expect(pctLog(guest)).toMatch(/^mount 49111$/m);
      expect(pctLog(guest)).toMatch(/^unmount 49111$/m);
      expect(pctLog(guest)).not.toMatch(/^start /m);
      expect(readFileSync(guest.argvLog, "utf8")).toContain("pve-d.example.invalid");
      expect(readFileSync(guest.argvLog, "utf8")).not.toContain("pve-a.example.invalid");
      expect(site.clusterA.requests).toEqual([]);
    });
  });

  it("rotates a running explicit guest", async () => {
    const guest = setupGuest({ vmid: 49112, running: true });
    await withSite(guest, {
      clusterB: [{ vmid: 49112, node: "pve-d", name: "postfix-relay-copy", running: true }],
    }, async (site) => {
      const result = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49112", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY],
        site,
      );
      expect(result.ok, result.result?.message).toBe(true);
      expect(site.vault.store[EXPLICIT_KEY]).toBe(FIXTURE);
      expect(shadow(guest)).toContain("$6$");
      expect(pctLog(guest)).not.toMatch(/^mount /m);
      expect(readFileSync(guest.argvLog, "utf8")).toContain("pve-d.example.invalid");
    });
  });

  it("uses the live node for SSH when the config host differs", async () => {
    const guest = setupGuest({ vmid: 49101, running: true });
    await withSite(guest, {
      clusterB: [{ vmid: 49101, node: "hypervisor-e", name: "pi-hole-a", running: true }],
      service: {
        schema_version: 2,
        defaults: { proxmox: { host_id: "hypervisor-d", lxc: {} } },
        deployments: [{ system_id: "pi-hole-a", proxmox: { lxc: { vmid: 49101, hostname: "pi-hole-a" } } }],
      },
    }, async (site) => {
      const result = await runRotate(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], site);
      expect(result.ok, result.result?.message).toBe(true);
      const argv = readFileSync(guest.argvLog, "utf8");
      expect(argv).toContain("hypervisor-e.example.invalid");
      expect(argv).not.toContain("pve-d.example.invalid");
    });
  });

  it("refuses an unknown node, an ambiguous node, a wrong hostname, and a guest on another node", async () => {
    const guest = setupGuest({ vmid: 49113, running: false });
    await withSite(guest, {
      clusterB: [{ vmid: 49113, node: "pve-d", name: "postfix-relay-copy", running: false }],
    }, async (site) => {
      const unknown = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49113", "--node", "pve-z", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY, "--dry-run"],
        site,
      );
      expect(unknown.ok).toBe(false);
      expect(unknown.result.message).toMatch(/pve-z/);

      const wrongHost = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49113", "--node", "pve-d", "--hostname", "other-name", "--vault-key", EXPLICIT_KEY, "--dry-run"],
        site,
      );
      expect(wrongHost.ok).toBe(false);
      expect(wrongHost.result.message).toMatch(/hostname mismatch/);
    });

    await withSite(guest, {
      clusterB: [{ vmid: 49113, node: "hypervisor-e", name: "postfix-relay-copy", running: false }],
    }, async (site) => {
      const moved = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49113", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY, "--dry-run"],
        site,
      );
      expect(moved.ok).toBe(false);
      expect(moved.result.message).toMatch(/live node is hypervisor-e, not pve-d/);
    });

    await withSite(guest, {
      clusterA: [],
      clusterB: [{ vmid: 49113, node: "pve-d", name: "postfix-relay-copy", running: false }],
      hostsB: [
        { id: "hypervisor-d", pve_node: "pve-d", ssh: "ssh://root@pve-d.example.invalid" },
        { id: "hypervisor-x", pve_node: "pve-d", ssh: "ssh://root@pve-x.example.invalid" },
      ],
    }, async (site) => {
      const ambiguous = await runRotate(
        ["--rotate-lxc-root", "--vmid", "49113", "--node", "pve-d", "--hostname", "postfix-relay-copy", "--vault-key", EXPLICIT_KEY, "--dry-run"],
        site,
      );
      expect(ambiguous.ok).toBe(false);
      expect(ambiguous.result.message).toMatch(/ambiguous/);
      expect(ambiguous.result.message).toMatch(/hypervisor-d/);
      expect(ambiguous.result.message).toMatch(/hypervisor-x/);
    });
  });
});
