import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  generatePiHoleWebPassword,
  homepagePreflightScript,
  homepageUpdateScript,
  homepageVerifyScript,
  piHolePreflightScript,
  piHoleSetPasswordScript,
  rotatePiHoleWebPassword,
} from "./pi-hole-webpassword-rotate.mjs";
import { parsePiHoleMaintainArgv } from "./pi-hole-argv.mjs";

const OLD = "OldWebPasswordValue1";
const NEXT = "NextWebPasswordValue2";

/** @type {Array<() => Promise<void> | void>} */
const cleanups = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    await fn?.();
  }
  delete process.env.HDC_ROTATE_BIN;
});

function piholeCfg() {
  return {
    schema_version: 2,
    defaults: {
      mode: "proxmox-lxc",
      pihole: { webpassword: "unused-plain" },
    },
    deployments: [
      {
        system_id: "pi-hole-a",
        proxmox: { host_id: "pve-b", lxc: { vmid: 110, hostname: "pi-hole-a", ip_config: "192.0.2.4/24,gw=192.0.2.1" } },
      },
      {
        system_id: "pi-hole-b",
        proxmox: { host_id: "pve-c", lxc: { vmid: 112, hostname: "pi-hole-b", ip_config: "192.0.2.5/24,gw=192.0.2.1" } },
      },
    ],
  };
}

function homepageCfg() {
  return {
    schema_version: 2,
    defaults: {
      mode: "proxmox-lxc",
      homepage: {
        public_url: "https://hdc.example.invalid",
        allowed_hosts: ["hdc.example.invalid"],
        config_files: {
          services: "homepage/services.example.yaml",
          settings: "homepage/settings.example.yaml",
          bookmarks: "homepage/bookmarks.example.yaml",
        },
        pihole_widget: { enabled: true, version: 6, instances: ["a", "b"] },
      },
      install: { compose_dir: "/opt/homepage" },
    },
    deployments: [
      {
        system_id: "homepage-a",
        proxmox: { host_id: "pve-a", lxc: { vmid: 120, hostname: "homepage-a" } },
      },
    ],
  };
}

/**
 * @param {string} passwordFile
 */
function startApi(passwordFile) {
  const sessions = new Set();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/auth") {
        let password = "";
        try {
          password = JSON.parse(body).password ?? "";
        } catch {
          password = "";
        }
        const current = readFileSync(passwordFile, "utf8");
        if (password && password === current) {
          const sid = `sid-${sessions.size + 1}-${Math.random().toString(16).slice(2)}`;
          sessions.add(sid);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ session: { valid: true, sid } }));
          return;
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: { valid: false } }));
        return;
      }
      if (req.method === "DELETE" && req.url === "/api/auth") {
        const sid = String(req.headers["x-ftl-sid"] || "");
        sessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      cleanups.push(
        () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      );
      resolve({
        url: `http://127.0.0.1:${port}`,
        openSessions: () => sessions.size,
      });
    });
  });
}

function vaultWith(initial, overrides = {}) {
  const store = { ...initial };
  const writes = [];
  const vault = {
    store,
    writes,
    async getSecret(key, opts) {
      if (Object.prototype.hasOwnProperty.call(store, key)) return store[key];
      if (opts?.optional) return "";
      throw new Error(`missing ${key}`);
    },
    async setSecretConfirmed(key, value) {
      writes.push(key);
      if (overrides.saveFails === key) throw new Error(`setSecretConfirmed: ${key}: save failed`);
      store[key] = value;
      if (store[key] !== value) throw new Error("readback mismatch");
    },
    async deleteSecret(key, options) {
      writes.push(`delete:${key}`);
      const had = Object.prototype.hasOwnProperty.call(store, key);
      delete store[key];
      if (options?.includeLocal) return { vaultwarden: had, local: had };
      return had;
    },
  };
  if (overrides.noConfirmed) delete vault.setSecretConfirmed;
  return vault;
}

async function makeLab(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), "pihole-rotate-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const state = {
    a: join(root, "pw-a"),
    b: join(root, "pw-b"),
    homepage: join(root, "homepage"),
    argvLog: join(root, "ssh-argv.log"),
    dockerLog: join(root, "docker.log"),
  };
  writeFileSync(state.a, OLD);
  writeFileSync(state.b, OLD);
  mkdirSync(state.homepage);
  writeFileSync(
    join(state.homepage, ".env"),
    [
      "HOMEPAGE_VAR_PIHOLE_A_URL=http://192.0.2.4",
      `HOMEPAGE_VAR_PIHOLE_A_KEY=${opts.homepageKey ?? OLD}`,
      "HOMEPAGE_VAR_PIHOLE_B_URL=http://192.0.2.5",
      `HOMEPAGE_VAR_PIHOLE_B_KEY=${opts.homepageKey ?? OLD}`,
      "OTHER=keep",
      "",
    ].join("\n"),
    { mode: 0o640 },
  );
  writeFileSync(join(state.homepage, "compose.yaml"), "services:\n  homepage:\n    image: homepage\n");

  writeFileSync(
    join(bin, "pihole"),
    `#!/bin/bash
# SetWebPassword stand-in for the v6 CLI check
set -euo pipefail
if [ "\${1:-}" = "-v" ]; then
  echo "Pi-hole version is v6.0"
  exit 0
fi
if [ "\${1:-}" = "setpassword" ]; then
  if [ "$#" -gt 1 ]; then
    echo "password was passed on argv" >&2
    exit 9
  fi
  if [ "\${HDC_FAKE_SET_FAIL:-}" = "1" ]; then
    exit 1
  fi
  if [ "\${HDC_FAKE_SET_SLEEP:-}" = "1" ]; then
    sleep 30
  fi
  IFS= read -r -s PW
  IFS= read -r -s CONFIRM
  if [ "$PW" != "$CONFIRM" ]; then
    exit 1
  fi
  printf "%s" "$PW" > "$HDC_FAKE_PW_FILE"
  exit 0
fi
echo "unexpected pihole args" >&2
exit 2
`,
  );
  chmodSync(join(bin, "pihole"), 0o755);

  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
echo "docker $*" >> "$HDC_FAKE_DOCKER_LOG"
if [ "\${HDC_FAKE_DOCKER_FAIL:-}" = "1" ]; then
  exit 1
fi
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);

  writeFileSync(
    join(bin, "ssh"),
    `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");

const argv = process.argv.slice(2);
appendFileSync(process.env.HDC_FAKE_ARGV_LOG, argv.join("\\n") + "\\n--\\n");
const remote = argv[argv.length - 1] ?? "";
const match = /^pct exec (\\d+) -- bash -lc (.+)$/s.exec(remote);
if (!match) {
  process.stderr.write("unexpected remote command\\n");
  process.exit(2);
}
const vmid = match[1];
const quoted = match[2];
if (!quoted.startsWith("'") || !quoted.endsWith("'")) {
  process.stderr.write("remote script was not single-quoted\\n");
  process.exit(2);
}
const script = quoted.slice(1, -1).replace(/'\\\\''/g, "'");
const stdin = readFileSync(0);
const env = { ...process.env, HDC_ROTATE_BIN: process.env.HDC_ROTATE_BIN };
if (vmid === "110") env.HDC_FAKE_PW_FILE = process.env.HDC_FAKE_PW_A;
if (vmid === "112") {
  env.HDC_FAKE_PW_FILE = process.env.HDC_FAKE_PW_B;
  if (process.env.HDC_FAKE_FAIL_B === "1") env.HDC_FAKE_SET_FAIL = "1";
  if (process.env.HDC_FAKE_SLEEP_B === "1") env.HDC_FAKE_SET_SLEEP = "1";
}
if (vmid === "120") {
  env.HDC_FAKE_DOCKER_LOG = process.env.HDC_FAKE_DOCKER_LOG;
  if (process.env.HDC_FAKE_DOCKER_FAIL === "1") env.HDC_FAKE_DOCKER_FAIL = "1";
}
const rewritten = script.replaceAll("/opt/homepage", process.env.HDC_FAKE_HOMEPAGE);
const result = spawnSync("bash", ["-lc", rewritten], { input: stdin, env, encoding: "utf8" });
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
process.exit(result.status ?? 1);
`,
  );
  chmodSync(join(bin, "ssh"), 0o755);

  const apiA = await startApi(state.a);
  const apiB = await startApi(state.b);

  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath}`;
  process.env.HDC_ROTATE_BIN = bin;
  process.env.HDC_FAKE_ARGV_LOG = state.argvLog;
  process.env.HDC_FAKE_PW_A = state.a;
  process.env.HDC_FAKE_PW_B = state.b;
  process.env.HDC_FAKE_HOMEPAGE = state.homepage;
  process.env.HDC_FAKE_DOCKER_LOG = state.dockerLog;
  writeFileSync(state.argvLog, "");
  cleanups.push(() => {
    process.env.PATH = prevPath;
    delete process.env.HDC_FAKE_FAIL_B;
    delete process.env.HDC_FAKE_SLEEP_B;
    delete process.env.HDC_FAKE_DOCKER_FAIL;
  });

  return { root, bin, state, apiA, apiB };
}

function runRotate(lab, vault, extra = {}) {
  const logs = [];
  return rotatePiHoleWebPassword({
    dryRun: false,
    flags: {},
    piholeCfg: piholeCfg(),
    homepageCfg: homepageCfg(),
    vault,
    log: (line) => logs.push(line),
    generatePassword: () => NEXT,
    resolveSsh: (hostId) => ({ user: "root", host: `${hostId}.example.invalid` }),
    apiBaseFor: (target) => (target.systemId === "pi-hole-a" ? lab.apiA.url : lab.apiB.url),
    timeoutMs: extra.timeoutMs ?? 15_000,
    ...extra,
  }).then((result) => ({ result, logs }));
}

function assertNoSecret(text, secrets) {
  for (const secret of secrets) {
    expect(text.includes(secret)).toBe(false);
  }
}

describe("pi-hole webpassword rotation", () => {
  it("parses --only webpassword and refuses mixing it with group sections", () => {
    const parsed = parsePiHoleMaintainArgv(["--only", "webpassword", "--dry-run"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.only).toEqual(new Set(["webpassword"]));
    expect(parsed.dryRun).toBe(true);
    expect(parsePiHoleMaintainArgv(["--only", "webpassword,groups"]).ok).toBe(false);
  });

  it("generates a password that is safe in YAML, env files, and shell", () => {
    const password = generatePiHoleWebPassword();
    expect(password).toMatch(/^[A-Za-z0-9]+$/);
    expect(password.length).toBeGreaterThanOrEqual(24);
  });

  it("runs the generated guest scripts and rotates both Pi-holes", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result, logs } = await runRotate(lab, vault);
    expect(result.ok).toBe(true);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    expect(readFileSync(lab.state.b, "utf8")).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBeUndefined();
    const envText = readFileSync(join(lab.state.homepage, ".env"), "utf8");
    expect(envText).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${NEXT}`);
    expect(envText).toContain("OTHER=keep");
    expect(statSync(join(lab.state.homepage, ".env")).mode & 0o777).toBe(0o640);
    expect(readFileSync(lab.state.dockerLog, "utf8")).toMatch(/compose restart homepage|restart homepage/);
    expect(lab.apiA.openSessions()).toBe(0);
    expect(lab.apiB.openSessions()).toBe(0);
    const argv = readFileSync(lab.state.argvLog, "utf8");
    assertNoSecret(argv, [OLD, NEXT]);
    assertNoSecret(logs.join("\n"), [OLD, NEXT]);
    assertNoSecret(JSON.stringify(result), [OLD, NEXT]);
    expect(argv).toContain("UserKnownHostsFile=");
    expect(argv).toContain("BatchMode=yes");
  });

  it("reports the second Pi-hole failure without changing the vault main key", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_FAIL_B = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result, logs } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.rerun_safe).toBe(true);
    expect(result.hosts).toEqual([
      { system_id: "pi-hole-a", new_password: "works", old_password: "refused" },
      { system_id: "pi-hole-b", new_password: "refused", old_password: "works" },
    ]);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(OLD);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBe(NEXT);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    expect(readFileSync(lab.state.b, "utf8")).toBe(OLD);
    assertNoSecret(JSON.stringify(result) + logs.join("\n"), [OLD, NEXT]);
  });

  it("reruns after a partial failure and finishes the second Pi-hole", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_FAIL_B = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const first = await runRotate(lab, vault);
    expect(first.result.ok).toBe(false);
    delete process.env.HDC_FAKE_FAIL_B;
    const second = await runRotate(lab, vault);
    expect(second.result.ok).toBe(true);
    expect(readFileSync(lab.state.b, "utf8")).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBeUndefined();
  });

  it("stops before host changes when the pending vault save fails", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }, { saveFails: "HDC_PIHOLE_WEBPASSWORD_NEXT" });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.pending_saved).toBe(false);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
    expect(readFileSync(lab.state.b, "utf8")).toBe(OLD);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(OLD);
  });

  it("keeps the pending key when the main vault save fails after the hosts change", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }, { saveFails: "HDC_PIHOLE_WEBPASSWORD" });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.main_key_updated).toBe(false);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    expect(readFileSync(lab.state.b, "utf8")).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(OLD);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBe(NEXT);
    expect(result.rerun_safe).toBe(true);
  });

  it("keeps the pending key when the homepage update fails", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_DOCKER_FAIL = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result, logs } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.homepage_updated).toBe(false);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBe(NEXT);
    assertNoSecret(logs.join("\n") + JSON.stringify(result), [OLD, NEXT]);
  });

  it("dry-run writes nothing and names consumers", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const beforeEnv = readFileSync(join(lab.state.homepage, ".env"), "utf8");
    const { result, logs } = await runRotate(lab, vault, { dryRun: true });
    expect(result.ok).toBe(true);
    expect(result.dry_run).toBe(true);
    expect(result.would_change.length).toBeGreaterThan(3);
    expect(result.consumers.some((c) => c.id === "homepage-widget")).toBe(true);
    expect(vault.writes).toEqual([]);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
    expect(readFileSync(join(lab.state.homepage, ".env"), "utf8")).toBe(beforeEnv);
    expect(existsSync(lab.state.dockerLog) ? readFileSync(lab.state.dockerLog, "utf8") : "").not.toMatch(/restart/);
    expect(lab.apiA.openSessions()).toBe(0);
    expect(lab.apiB.openSessions()).toBe(0);
    assertNoSecret(logs.join("\n") + JSON.stringify(result), [OLD, NEXT]);
  });

  it("refuses a live run when setSecretConfirmed is missing", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }, { noConfirmed: true });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/setSecretConfirmed/);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
  });

  it("stops when the homepage widget key is not the web password", async () => {
    const lab = await makeLab({ homepageKey: "app-password-not-the-web-password" });
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/app password/);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
    expect(vault.writes).toEqual([]);
  });

  it("reports unknown when interrupted after a set command was sent", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_SLEEP_B = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const child = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,import { registerPackageHooks } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "apps/hdc-cli/lib/package/register-package-hooks.mjs")).href)}; registerPackageHooks();`,
        "--input-type=module",
        "-e",
        `
        import { rotatePiHoleWebPassword } from ${JSON.stringify(new URL("./pi-hole-webpassword-rotate.mjs", import.meta.url).href)};
        const result = await rotatePiHoleWebPassword({
          piholeCfg: ${JSON.stringify(piholeCfg())},
          homepageCfg: ${JSON.stringify(homepageCfg())},
          vault: {
            store: { HDC_PIHOLE_WEBPASSWORD: ${JSON.stringify(OLD)} },
            async getSecret(key, opts) { if (Object.prototype.hasOwnProperty.call(this.store, key)) return this.store[key]; if (opts?.optional) return ""; throw new Error("missing"); },
            async setSecretConfirmed(key, value) { this.store[key] = value; },
            async deleteSecret(key) { delete this.store[key]; return { vaultwarden: true, local: true }; },
          },
          generatePassword: () => ${JSON.stringify(NEXT)},
          resolveSsh: (hostId) => ({ user: "root", host: hostId }),
          apiBaseFor: (target) => target.systemId === "pi-hole-a" ? ${JSON.stringify(lab.apiA.url)} : ${JSON.stringify(lab.apiB.url)},
          timeoutMs: 20000,
          log: () => {},
        });
        process.stdout.write(JSON.stringify(result));
        `,
      ],
      {
        cwd: process.cwd(),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    const closed = new Promise((resolve) => child.on("close", resolve));
    const started = Date.now();
    while (Date.now() - started < 8000) {
      const argv = readFileSync(lab.state.argvLog, "utf8");
      if (argv.includes("pct exec 112") && argv.includes("setpassword")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill("SIGINT");
    const code = await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`interrupt child did not exit: ${stderr}`)), 8000)),
    ]);
    expect(code === 0 || code === null || typeof code === "number").toBe(true);
    expect(stdout, stderr).toMatch(/\{/);
    const result = JSON.parse(stdout);
    expect(result.ok).toBe(false);
    const hostB = result.hosts.find((h) => h.system_id === "pi-hole-b");
    expect(hostB.new_password === "unknown" || hostB.old_password === "unknown" || result.message.includes("interrupt")).toBe(true);
    assertNoSecret(stdout + stderr, [OLD, NEXT]);
  }, 15000);

  it("executes the generated scripts directly", async () => {
    const lab = await makeLab();
    const env = {
      ...process.env,
      HDC_ROTATE_BIN: lab.bin,
      HDC_FAKE_PW_FILE: lab.state.a,
      HDC_FAKE_DOCKER_LOG: lab.state.dockerLog,
      PATH: `${lab.bin}:${process.env.PATH}`,
    };
    const pre = await runBash(piHolePreflightScript(), "", env);
    expect(pre.status).toBe(0);
    const set = await runBash(piHoleSetPasswordScript(), `${NEXT}\n${NEXT}\n`, env);
    expect(set.status).toBe(0);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    assertNoSecret(set.stdout + set.stderr, [NEXT]);

    const homeEnv = { ...env };
    const preHome = homepagePreflightScript(lab.state.homepage, [
      "HOMEPAGE_VAR_PIHOLE_A_KEY",
      "HOMEPAGE_VAR_PIHOLE_B_KEY",
    ]);
    const preHomeResult = await runBash(preHome, `${OLD}\n\n`, homeEnv);
    expect(preHomeResult.status).toBe(0);
    const update = homepageUpdateScript(lab.state.homepage, ".env.hdc-test-backup", [
      "HOMEPAGE_VAR_PIHOLE_A_KEY",
      "HOMEPAGE_VAR_PIHOLE_B_KEY",
    ]);
    const updated = await runBash(update, `${NEXT}\n`, homeEnv);
    expect(updated.status).toBe(0);
    const verified = await runBash(
      homepageVerifyScript(lab.state.homepage, ["HOMEPAGE_VAR_PIHOLE_A_KEY", "HOMEPAGE_VAR_PIHOLE_B_KEY"]),
      `${NEXT}\n`,
      homeEnv,
    );
    expect(verified.status).toBe(0);
    expect(existsSync(join(lab.state.homepage, ".env.hdc-test-backup"))).toBe(true);
  });
});

function runBash(script, stdin, env) {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", script], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(stdin);
  });
}
