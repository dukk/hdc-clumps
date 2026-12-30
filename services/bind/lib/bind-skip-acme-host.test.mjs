/**
 * Drive the real bind maintain script with a fake ssh and bw.
 * One nginx-waf host times out. Secrets stay in temp files, not in argv.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const maintainScript = join(here, "..", "maintain", "run.mjs");
const hdcRoot = process.cwd();
const hooks = join(hdcRoot, "apps/hdc-cli/lib/package/register-package-hooks.mjs");

const OLD = "b2xkLXNlY3JldC1vbGQtc2VjcmV0LW9sZC1zZWNyZXQ=";
const NEXT = "bmV4dC1zZWNyZXQtbmV4dC1zZWNyZXQtbmV4dC1zZWM=";
const OFF_ID = "vm-nginx-waf-b";
const OFF_HOST = "192.0.2.21";

const FAKE_SSH = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync, cpSync } from "node:fs";
import { dirname, join } from "node:path";

const statePath = process.env.HDC_FAKE_SSH_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
const target = args.find((a) => a.includes("@")) || "";
const host = target.split("@")[1] || "";
const remote = args[args.length - 1] || "";
let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch { stdin = ""; }
appendFileSync(state.log, JSON.stringify({ host, remote, stdinBytes: Buffer.byteLength(stdin) }) + "\\n");

const mode = state.hosts[host]?.mode || "up";
if (mode === "timeout") {
  process.stderr.write("ssh: connect to host " + host + " port 22: Connection timed out\\n");
  process.exit(255);
}
if (mode === "denied") {
  process.stderr.write("Permission denied (publickey).\\n");
  process.exit(255);
}

function unquote(s) {
  const t = s.trim();
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/'\\\\''/g, "'");
  return t;
}
function unwrap(cmd) {
  let s = cmd.trim();
  for (let i = 0; i < 4; i++) {
    if (s.startsWith("bash -lc ")) s = unquote(s.slice("bash -lc ".length));
    else if (s.startsWith("sudo -n bash -lc ")) s = unquote(s.slice("sudo -n bash -lc ".length));
    else break;
  }
  return s;
}
const root = state.hosts[host].root;
const local = (p) => join(root, p.replace(/^\\//, ""));
function read(p) { return readFileSync(local(p), "utf8"); }
function write(p, body) {
  mkdirSync(dirname(local(p)), { recursive: true });
  writeFileSync(local(p), body);
}
const cmd = unwrap(remote);
const dns = JSON.parse(readFileSync(state.dns, "utf8"));
function saveDns() { writeFileSync(state.dns, JSON.stringify(dns)); }
function secretOf(text, name) {
  const re = new RegExp('key "' + name + '" \\\\{[^}]*secret "([^"]+)"');
  const m = String(text).match(re);
  return m ? m[1] : "";
}
function refreshDns() {
  const primary = state.hosts[state.primaryHost];
  if (!primary || primary.mode !== "up") return;
  const text = readFileSync(join(primary.root, "etc/bind/hdc/tsig.key"), "utf8");
  dns.keys = {
    "hdc-bind-xfer": secretOf(text, "hdc-bind-xfer"),
    "hdc-bind-xfer-next": secretOf(text, "hdc-bind-xfer-next"),
  };
  saveDns();
}

if (cmd === "true") process.exit(0);
if (cmd.startsWith("mktemp ")) {
  const prefix = cmd.slice("mktemp ".length).trim();
  const path = prefix.replace("XXXXXX", "test01");
  write(path, "");
  process.stdout.write(path + "\\n");
  process.exit(0);
}
if (cmd.includes("cat > ")) {
  const path = unquote(cmd.slice(cmd.indexOf("cat > ") + "cat > ".length).trim());
  write(path, stdin);
  if (path.endsWith("tsig.key") || path.includes("tsig.key")) refreshDns();
  process.exit(0);
}
if (cmd.startsWith("cat ")) {
  const path = unquote(cmd.slice(4).trim());
  if (!existsSync(local(path))) process.exit(1);
  process.stdout.write(read(path));
  process.exit(0);
}
if (cmd.startsWith("rm -f ")) {
  for (const part of cmd.slice(6).trim().split(/\\s+/)) {
    const path = unquote(part);
    if (path.includes("*")) {
      const dir = dirname(local(path));
      const base = path.split("/").pop().replace("*", "");
      if (existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          if (name.startsWith(base.replace(/\\*$/, "")) || name.includes(".bak.tsig.")) rmSync(join(dir, name), { force: true });
        }
      }
    } else rmSync(local(path), { force: true });
  }
  process.exit(0);
}
if (cmd.includes("for f in") && cmd.includes("hdc-dns-rfc2136")) {
  const dir = local("/etc/letsencrypt");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (name === "hdc-dns-rfc2136.ini" || /^hdc-dns-rfc2136-.*\\.ini$/.test(name)) {
        process.stdout.write("/etc/letsencrypt/" + name + "\\n");
      }
    }
  }
  process.exit(0);
}
if (cmd.includes("dns_rfc2136_secret") && cmd.includes("exp=$(cat")) {
  const quoted = [...cmd.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const path = quoted.find((p) => p.includes("hdc-dns-rfc2136"));
  const tmp = quoted.find((p) => p.includes("hdc-tsig-acme"));
  const got = (read(path).match(/^dns_rfc2136_secret\\s*=\\s*(\\S+)/m) || [])[1] || "";
  const exp = read(tmp).trim();
  process.exit(got === exp ? 0 : 1);
}
if (cmd.startsWith("cp -a ")) {
  const m = cmd.match(/^cp -a '([^']+)' '([^']+)'$/);
  cpSync(local(m[1]), local(m[2]));
  process.exit(0);
}
if (cmd.includes("mv -f ")) {
  const m = cmd.match(/mv -f '([^']+)' '([^']+)'/);
  renameSync(local(m[1]), local(m[2]));
  if (m[2].endsWith("tsig.key")) refreshDns();
  process.exit(0);
}
if (cmd === "named-checkconf" || cmd === "rndc reload" || cmd.startsWith("chmod ")) process.exit(0);
if (cmd === "date +%s") {
  process.stdout.write(String(Math.floor(Date.now() / 1000)) + "\\n");
  process.exit(0);
}
if (cmd.startsWith("rndc retransfer ")) {
  dns.transferAt = new Date().toUTCString();
  saveDns();
  process.exit(0);
}
if (cmd.startsWith("rndc zonestatus ")) {
  process.stdout.write("serial: " + dns.serial + "\\nlast transfer: " + dns.transferAt + "\\n");
  process.exit(0);
}
if (cmd.includes(" AXFR ")) {
  const keyPath = (cmd.match(/-k '([^']+)'/) || [])[1];
  const keyText = read(keyPath);
  const name = (keyText.match(/key "([^"]+)"/) || [])[1] || "";
  const secret = (keyText.match(/secret "([^"]+)"/) || [])[1] || "";
  if (dns.keys[name] && dns.keys[name] === secret) {
    process.stdout.write("example.invalid. 3600 IN SOA ns.example.invalid. hostmaster.example.invalid. " + dns.serial + " 1 1 1 1\\n");
    process.exit(0);
  }
  process.stdout.write("Transfer failed: REFUSED\\n");
  process.exit(1);
}
if (cmd.includes(" SOA ")) {
  process.stdout.write("ns.example.invalid. hostmaster.example.invalid. " + dns.serial + " 1 1 1 1\\n");
  process.exit(0);
}
process.stderr.write("fake ssh unsupported: " + cmd + "\\n");
process.exit(1);
`;

const FAKE_BW = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const storePath = process.env.HDC_FAKE_BW_STORE;
const store = JSON.parse(readFileSync(storePath, "utf8"));
const args = process.argv.slice(2);
const save = () => writeFileSync(storePath, JSON.stringify(store));
if (args[0] === "--version") {
  process.stdout.write("2024.12.0\\n");
  process.exit(0);
}
if (args[0] === "config") process.exit(0);
if (args[0] === "login" && args[1] === "--check") process.exit(0);
if (args[0] === "encode") {
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => {
    process.stdout.write(Buffer.concat(chunks).toString("base64"));
  });
} else if (args[0] === "list" && args[1] === "organizations") {
  process.stdout.write(JSON.stringify([{ id: store.org, name: "HDC" }]));
} else if (args[0] === "list" && args[1] === "items") {
  process.stdout.write(JSON.stringify(store.items));
} else if (args[0] === "get" && args[1] === "password") {
  const item = store.items.find((it) => it.id === args[2]);
  if (!item) process.exit(1);
  process.stdout.write(item.login.password);
} else if (args[0] === "get" && args[1] === "item") {
  const item = store.items.find((it) => it.id === args[2]);
  if (!item) process.exit(1);
  process.stdout.write(JSON.stringify(item));
} else if (args[0] === "edit" && args[1] === "item") {
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => {
    const decoded = JSON.parse(Buffer.from(Buffer.concat(chunks).toString("utf8"), "base64").toString("utf8"));
    const item = store.items.find((it) => it.id === args[2]);
    if (item && decoded.login?.password) item.login.password = decoded.login.password;
    save();
  });
} else if (args[0] === "delete" && args[1] === "item") {
  store.items = store.items.filter((it) => it.id !== args[2]);
  save();
} else {
  process.stderr.write("fake bw unsupported\\n");
  process.exit(1);
}
`;

function keyFile(mainSecret, nextSecret) {
  const block = (name, secret) => `key "${name}" {\n  algorithm hmac-sha256;\n  secret "${secret}";\n};\n`;
  return block("hdc-bind-xfer", mainSecret) + (nextSecret ? block("hdc-bind-xfer-next", nextSecret) : "");
}

function cred(name, secret) {
  return `dns_rfc2136_server = 192.0.2.2\ndns_rfc2136_name = ${name}\ndns_rfc2136_secret = ${secret}\n`;
}

function writeHost(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}

async function makeWorld(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hdc-bind-skip-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const priv = join(dir, "private");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".hdc"), { recursive: true });
  writeFileSync(join(bin, "ssh"), FAKE_SSH);
  writeFileSync(join(bin, "bw"), FAKE_BW);
  chmodSync(join(bin, "ssh"), 0o755);
  chmodSync(join(bin, "bw"), 0o755);

  const bindCfg = {
    schema_version: 2,
    zones: [{ id: "example.invalid", zone_type: "forward", records: [] }],
    bind: {
      primary_ip: "192.0.2.2",
      secondary_ip: "192.0.2.3",
      hostmaster: "hostmaster.example.invalid",
      tsig_vault_key: "HDC_BIND_TSIG_KEY",
    },
    deployments: [
      { system_id: "vm-bind-a", role: "primary", configure: { ssh: { host: "192.0.2.2", user: "hdc" } } },
      { system_id: "vm-bind-b", role: "secondary", configure: { ssh: { host: "192.0.2.3", user: "hdc" } } },
    ],
  };
  const nginxCfg = {
    schema_version: 2,
    deployments: [{ system_id: "vm-nginx-a", configure: { ssh: { host: "192.0.2.30", user: "hdc" } } }],
  };
  const wafCfg = {
    schema_version: 4,
    defaults: { mode: "configure-only" },
    deployment_groups: [
      {
        id: "edge",
        acme: { provider: "lets_encrypt", challenge: "http-01" },
        sites: [],
        deployments: [
          { system_id: "vm-nginx-waf-a", role: "cert-primary", configure: { ssh: { host: "192.0.2.20", user: "hdc" } } },
          { system_id: OFF_ID, role: "peer", configure: { ssh: { host: OFF_HOST, user: "hdc" } } },
        ],
      },
    ],
  };
  for (const [rel, data] of [
    ["clumps/services/bind/config.json", bindCfg],
    ["clumps/services/nginx/config.json", nginxCfg],
    ["clumps/services/nginx-waf/config.json", wafCfg],
  ]) {
    const path = join(priv, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data));
  }

  const phase = opts.phase === "retire" ? "retire" : "acme";
  const hosts = {
    "192.0.2.2": { mode: "up", root: join(dir, "hosts", "primary") },
    "192.0.2.3": { mode: "up", root: join(dir, "hosts", "secondary") },
    "192.0.2.30": { mode: opts.nginxMode || "up", root: join(dir, "hosts", "nginx") },
    "192.0.2.20": { mode: "up", root: join(dir, "hosts", "waf-a") },
    [OFF_HOST]: { mode: opts.offMode || "timeout", root: join(dir, "hosts", "waf-b") },
  };
  const acmeName = phase === "retire" ? "hdc-bind-xfer-next" : "hdc-bind-xfer";
  const acmeSecret = phase === "retire" ? NEXT : OLD;
  for (const host of ["192.0.2.30", "192.0.2.20", OFF_HOST]) {
    writeHost(hosts[host].root, { "etc/letsencrypt/hdc-dns-rfc2136.ini": cred(acmeName, acmeSecret) });
  }
  const serverKeys = phase === "retire" ? keyFile(OLD, NEXT) : keyFile(OLD, NEXT);
  const localPrimary =
    'allow-transfer { key hdc-bind-xfer; key hdc-bind-xfer-next; };\nallow-update { key hdc-bind-xfer; key hdc-bind-xfer-next; };\n';
  const localSecondary = 'masters { 192.0.2.2 key hdc-bind-xfer-next; };\n';
  writeHost(hosts["192.0.2.2"].root, {
    "etc/bind/hdc/tsig.key": serverKeys,
    "etc/bind/hdc/local.conf": localPrimary,
  });
  writeHost(hosts["192.0.2.3"].root, {
    "etc/bind/hdc/tsig.key": serverKeys,
    "etc/bind/hdc/local.conf": localSecondary,
  });

  const dnsPath = join(dir, "dns.json");
  writeFileSync(
    dnsPath,
    JSON.stringify({
      serial: 7,
      transferAt: new Date(0).toUTCString(),
      keys: { "hdc-bind-xfer": OLD, "hdc-bind-xfer-next": NEXT },
    }),
  );
  const log = join(dir, "ssh.log");
  writeFileSync(log, "");
  const statePath = join(dir, "ssh-state.json");
  writeFileSync(statePath, JSON.stringify({ log, dns: dnsPath, primaryHost: "192.0.2.2", hosts }));

  const bwStore = join(dir, "bw.json");
  writeFileSync(
    bwStore,
    JSON.stringify({
      org: "org-1",
      items: [
        item("item-main", "HDC_BIND_TSIG_KEY", phase === "retire" ? OLD : OLD),
        item("item-next", "HDC_BIND_TSIG_KEY_NEXT", NEXT),
      ],
    }),
  );

  const vaultMod = await import(pathToFileURL(join(hdcRoot, "apps/hdc-cli/vault.mjs")).href);
  vaultMod.writeVault(join(home, ".hdc", "vault.enc"), "test-passphrase", {
    HDC_BIND_TSIG_KEY: OLD,
    HDC_BIND_TSIG_KEY_NEXT: NEXT,
  });

  return { dir, bin, home, priv, log, statePath, bwStore };
}

function item(id, name, password) {
  return {
    id,
    name,
    organizationId: "org-1",
    collectionIds: ["col-1"],
    login: { password },
  };
}

function childEnv(world) {
  const allow = [
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "SYSTEMROOT",
    "windir",
    "WINDIR",
    "ComSpec",
    "COMSPEC",
    "PATHEXT",
  ];
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of allow) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = `${world.bin}${delimiter}${env.PATH || ""}`;
  env.HOME = world.home;
  env.HDC_ROOT = hdcRoot;
  env.HDC_PRIVATE_ROOT = world.priv;
  env.HDC_FAKE_SSH_STATE = world.statePath;
  env.HDC_FAKE_BW_STORE = world.bwStore;
  env.HDC_SECRET_BACKEND = "vaultwarden";
  env.HDC_VAULTWARDEN_URL = "https://vault.example.invalid";
  env.HDC_VAULTWARDEN_ORGANIZATION_ID = "org-1";
  env.HDC_VAULTWARDEN_COLLECTION_ID = "col-1";
  env.HDC_VAULT_PASSPHRASE = "test-passphrase";
  env.BW_SESSION = "test-session";
  return env;
}

function runMaintain(world, args) {
  const launcher = join(world.dir, "launch.mjs");
  writeFileSync(
    launcher,
    `import { registerPackageHooks } from ${JSON.stringify(pathToFileURL(hooks).href)};\n` +
      `registerPackageHooks(${JSON.stringify(pathToFileURL(hooks).href)});\n` +
      `process.argv = [process.argv[0], ${JSON.stringify(maintainScript)}, ...${JSON.stringify(args)}];\n` +
      `await import(${JSON.stringify(pathToFileURL(maintainScript).href)});\n`,
  );
  return spawnSync(process.execPath, [launcher], {
    encoding: "utf8",
    env: childEnv(world),
    timeout: 60000,
  });
}

function sshLog(world) {
  const text = readFileSync(world.log, "utf8").trim();
  if (!text) return [];
  return text.split("\n").map((line) => JSON.parse(line));
}

function writesTo(world, host) {
  return sshLog(world).filter((row) => row.host === host && /cat >|mv -f|cp -a/.test(row.remote));
}

function parseStdout(result) {
  const text = result.stdout.trim();
  const start = text.indexOf("{");
  return JSON.parse(text.slice(start));
}

describe("bind skip acme host", () => {
  it("fails acme without the flag when the nginx-waf host times out", async () => {
    const world = await makeWorld();
    const result = runMaintain(world, ["--", "--only", "tsig", "--phase", "acme", "--dry-run", "--no-report"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`upload SSH check failed on nginx-waf:${OFF_ID}`);
    expect(result.stderr).toContain("--skip-acme-host");
  });

  it("skips the off host on acme dry-run and live, and writes no SSH to it", async () => {
    for (const dry of [true, false]) {
      const world = await makeWorld();
      const args = ["--", "--only", "tsig", "--phase", "acme", "--skip-acme-host", OFF_ID];
      // Default report path is HDC_PRIVATE_ROOT joined with the relative path from
      // the hdc root to this package. That can land in the repo or outside the temp
      // world, so the live run names a report file under the temp directory.
      const reportPath = join(world.dir, "acme-report.md");
      if (dry) args.push("--dry-run", "--no-report");
      else args.push("--report", reportPath);
      const result = runMaintain(world, args);
      expect(result.stderr).not.toContain(OLD);
      expect(result.stdout).not.toContain(NEXT);
      expect(result.status, result.stderr).toBe(0);
      const payload = parseStdout(result);
      expect(payload.skipped_acme_hosts).toEqual([OFF_ID]);
      expect(result.stderr).toContain(OFF_ID);
      expect(result.stderr).toContain("certificate renewals can fail");
      expect(writesTo(world, OFF_HOST)).toEqual([]);
      expect(sshLog(world).filter((row) => row.host === OFF_HOST).every((row) => row.remote === "true")).toBe(true);
      if (!dry) {
        expect(reportPath.startsWith(world.dir)).toBe(true);
        expect(result.stderr).toContain(`report ${reportPath}`);
        const report = readFileSync(reportPath, "utf8");
        expect(report).toContain("skipped_acme_hosts");
        expect(report).toContain(OFF_ID);
        expect(report).not.toContain(NEXT);
      }
    }
  });

  it("fails retire without the flag and succeeds with the skip on dry-run and live", async () => {
    const blocked = await makeWorld({ phase: "retire" });
    const failed = runMaintain(blocked, [
      "--",
      "--only",
      "tsig",
      "--phase",
      "retire",
      "--acme-updated",
      "--dry-run",
      "--no-report",
    ]);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain(`upload SSH check failed on nginx-waf:${OFF_ID}`);
    expect(failed.stderr).toContain("--skip-acme-host");

    for (const dry of [true, false]) {
      const world = await makeWorld({ phase: "retire" });
      const args = ["--", "--only", "tsig", "--phase", "retire", "--acme-updated", "--skip-acme-host", OFF_ID];
      const reportPath = join(world.dir, "retire-report.md");
      if (dry) args.push("--dry-run", "--no-report");
      else args.push("--report", reportPath);
      const result = runMaintain(world, args);
      expect(result.status, result.stderr).toBe(0);
      expect(parseStdout(result).skipped_acme_hosts).toEqual([OFF_ID]);
      expect(writesTo(world, OFF_HOST)).toEqual([]);
      expect(result.stdout).not.toContain(NEXT);
      if (!dry) {
        expect(reportPath.startsWith(world.dir)).toBe(true);
        expect(result.stderr).toContain(`report ${reportPath}`);
        const report = readFileSync(reportPath, "utf8");
        expect(report).toContain("skipped_acme_hosts");
        expect(report).toContain(OFF_ID);
        expect(report).not.toContain(NEXT);
      }
    }
  }, 30000);

  it("still stops when a second ACME host is unreachable", async () => {
    const world = await makeWorld({ nginxMode: "timeout" });
    const result = runMaintain(world, [
      "--",
      "--only",
      "tsig",
      "--phase",
      "acme",
      "--dry-run",
      "--no-report",
      "--skip-acme-host",
      OFF_ID,
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("upload SSH check failed on nginx:vm-nginx-a");
  });

  it("refuses to skip a host that answers SSH", async () => {
    const world = await makeWorld({ offMode: "denied" });
    const result = runMaintain(world, [
      "--",
      "--only",
      "tsig",
      "--phase",
      "acme",
      "--dry-run",
      "--no-report",
      "--skip-acme-host",
      OFF_ID,
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("reachable and must be updated");
    expect(writesTo(world, OFF_HOST)).toEqual([]);
  });

  it("rejects an unknown id before SSH or vault access", async () => {
    const world = await makeWorld();
    const result = runMaintain(world, [
      "--",
      "--only",
      "tsig",
      "--phase",
      "acme",
      "--dry-run",
      "--no-report",
      "--skip-acme-host",
      "vm-nginx-waf-z",
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not match a system id");
    expect(sshLog(world)).toEqual([]);
  });
});
