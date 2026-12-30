import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  classifyPiHoleLogin,
  deletePendingSecret,
  generatePiHoleWebPassword,
  homepageKeyNames,
  homepagePreflightScript,
  homepageRecreateScript,
  homepageVerifyScript,
  homepageWriteScript,
  piHolePreflightScript,
  piHoleSetPasswordScript,
  probePiHolePassword,
  rotatePiHoleWebPassword,
  sshWithStdin,
} from "./pi-hole-webpassword-rotate.mjs";
import { parsePiHoleMaintainArgv } from "./pi-hole-argv.mjs";

const OLD = "OldWebPasswordValue1";
const NEXT = "NextWebPasswordValue2";
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

/** @type {Map<string, string | undefined>} */
const inheritedSecretEnv = new Map();
/** @type {Record<string, string>} */
let fixtureEnv = {};

function isInheritedSecretEnv(key) {
  return key.startsWith("HDC_") || key.startsWith("BW_") || key.startsWith("VAULTWARDEN_");
}

function isTestOwnedEnv(key) {
  return key === "HDC_ROTATE_BIN" || key === "HDC_ROTATE_API" || key === "HDC_PIHOLE_VERSIONS" || key.startsWith("HDC_FAKE_");
}

function hideInheritedSecretEnv() {
  inheritedSecretEnv.clear();
  for (const key of Object.keys(process.env)) {
    if (!isInheritedSecretEnv(key)) continue;
    inheritedSecretEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  fixtureEnv = {};
}

function restoreInheritedSecretEnv() {
  for (const key of Object.keys(process.env)) {
    if (isInheritedSecretEnv(key)) delete process.env[key];
  }
  for (const [key, value] of inheritedSecretEnv) {
    if (value !== undefined) process.env[key] = value;
  }
  inheritedSecretEnv.clear();
  fixtureEnv = {};
}

/** Child env keeps the test fixture variables and drops the caller's HDC_*, BW_*, and VAULTWARDEN_* values. */
function childEnv(extra = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, ...fixtureEnv, ...extra };
  for (const key of Object.keys(env)) {
    if (!isInheritedSecretEnv(key)) continue;
    if (key.startsWith("HDC_FAKE_") && Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    if (Object.prototype.hasOwnProperty.call(fixtureEnv, key)) continue;
    if (Object.prototype.hasOwnProperty.call(extra, key) && isTestOwnedEnv(key)) continue;
    delete env[key];
  }
  return env;
}

function packageHooksUrl() {
  const starts = [dirname(fileURLToPath(import.meta.url))];
  if (process.argv[1]) starts.push(dirname(process.argv[1]));
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 10; i++) {
      const candidate = join(dir, "apps/hdc-cli/lib/package/register-package-hooks.mjs");
      if (existsSync(candidate)) return pathToFileURL(candidate).href;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const require = createRequire(import.meta.url);
  for (const start of starts) {
    try {
      return pathToFileURL(require.resolve("hdc/package/register-package-hooks.mjs", { paths: [start] })).href;
    } catch {
      // The next start directory may sit beside the hdc checkout.
    }
  }
  throw new Error("hdc package hooks were not found beside this test");
}

/** Live `pihole -v` cache from both Pi-holes. Latest is newer than the installed core. */
const LIVE_VERSIONS = [
  "CORE_VERSION=v6.4.2",
  "CORE_BRANCH=master",
  "GITHUB_CORE_VERSION=v6.7",
  "WEB_VERSION=v6.5",
  "WEB_BRANCH=master",
  "GITHUB_WEB_VERSION=v6.6.2",
  "FTL_VERSION=v6.6.2",
  "FTL_BRANCH=master",
  "GITHUB_FTL_VERSION=v6.9.1",
  "",
].join("\n");

/** @type {Array<() => Promise<void> | void>} */
const cleanups = [];

beforeEach(() => {
  hideInheritedSecretEnv();
});

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    await fn?.();
  }
  restoreInheritedSecretEnv();
});

function piholeCfg(systemIds = ["pi-hole-a", "pi-hole-b"]) {
  const vmids = { "pi-hole-a": 110, "pi-hole-b": 112 };
  const ips = { "pi-hole-a": "192.0.2.4", "pi-hole-b": "192.0.2.5" };
  const hosts = { "pi-hole-a": "pve-b", "pi-hole-b": "pve-c" };
  return {
    schema_version: 2,
    defaults: {
      mode: "proxmox-lxc",
      pihole: { webpassword: "unused-plain" },
    },
    deployments: systemIds.map((systemId) => ({
      system_id: systemId,
      proxmox: {
        host_id: hosts[systemId] ?? "pve-b",
        lxc: { vmid: vmids[systemId] ?? 110, hostname: systemId, ip_config: `${ips[systemId] ?? "192.0.2.4"}/24,gw=192.0.2.1` },
      },
    })),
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
 * @param {{ totp?: boolean, envVar?: boolean, readOnly?: boolean, rateLimitOnce?: boolean, patchFail?: boolean }} [flags]
 */
function startApi(passwordFile, flags = {}) {
  const sessions = new Set();
  let rateLimited = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = req.url || "";
      if (req.method === "GET" && url === "/api/auth") {
        const password = readFileSync(passwordFile, "utf8");
        res.writeHead(password ? 401 : 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: { valid: !password, totp: Boolean(flags.totp), sid: null } }));
        return;
      }
      if (req.method === "POST" && url === "/api/auth") {
        if (flags.rateLimitOnce && !rateLimited) {
          rateLimited = true;
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { key: "rate_limiting", message: "Rate-limiting login attempts" } }));
          return;
        }
        let password = "";
        try {
          password = JSON.parse(body).password ?? "";
        } catch {
          password = "";
        }
        const current = readFileSync(passwordFile, "utf8");
        if (flags.totp && password && password === current) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { key: "bad_request", message: "No 2FA token found in JSON payload" } }));
          return;
        }
        if (password && password === current) {
          const sid = `sid-${sessions.size + 1}-${Math.random().toString(16).slice(2)}`;
          sessions.add(sid);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ session: { valid: true, totp: Boolean(flags.totp), sid, message: "password correct" } }));
          return;
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: { valid: false, totp: Boolean(flags.totp), sid: null } }));
        return;
      }
      if (req.method === "DELETE" && url === "/api/auth") {
        const sid = String(req.headers["x-ftl-sid"] || "");
        sessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      const sid = String(req.headers["x-ftl-sid"] || "");
      if (!sessions.has(sid)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { key: "unauthorized" } }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/api/config/webserver/api/password")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ config: { webserver: { api: { password: { flags: { env_var: Boolean(flags.envVar) } } } } } }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/api/config/misc/readOnly")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ config: { misc: { readOnly: { value: Boolean(flags.readOnly) } } } }));
        return;
      }
      if (req.method === "PATCH" && url === "/api/config") {
        if (flags.patchFail) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { key: "internal_error" } }));
          return;
        }
        if (flags.envVar) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Config items set via environment variables cannot be changed via the API" } }));
          return;
        }
        let next = "";
        try {
          next = JSON.parse(body).config.webserver.api.password ?? "";
        } catch {
          next = "";
        }
        if (!next) {
          res.writeHead(400);
          res.end();
          return;
        }
        writeFileSync(passwordFile, next);
        sessions.clear();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ config: {} }));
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
      if (overrides.readFails) throw new Error("vault read failed");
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
      if (overrides.deleteFails) return { vaultwarden: false, local: true };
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
  const real = join(root, "real");
  mkdirSync(bin);
  mkdirSync(real);
  const state = {
    a: join(root, "pw-a"),
    b: join(root, "pw-b"),
    homepage: join(root, "homepage"),
    containerEnv: join(root, "container.env"),
    argvLog: join(root, "ssh-argv.log"),
    procLog: join(root, "proc-argv.log"),
    dockerLog: join(root, "docker.log"),
    versions: join(root, "versions"),
    updatechecker: join(root, "updatechecker.log"),
  };
  writeFileSync(state.a, opts.passwordA ?? OLD);
  writeFileSync(state.b, opts.passwordB ?? OLD);
  mkdirSync(state.homepage);
  const keyA = opts.duplicateKey
    ? [`HOMEPAGE_VAR_PIHOLE_A_KEY=${opts.homepageKey ?? OLD}`, `HOMEPAGE_VAR_PIHOLE_A_KEY=${opts.homepageKey ?? OLD}`]
    : [`HOMEPAGE_VAR_PIHOLE_A_KEY=${opts.homepageKey ?? OLD}`];
  writeFileSync(
    join(state.homepage, ".env"),
    [
      "HOMEPAGE_VAR_PIHOLE_A_URL=http://192.0.2.4",
      ...keyA,
      "HOMEPAGE_VAR_PIHOLE_B_URL=http://192.0.2.5",
      `HOMEPAGE_VAR_PIHOLE_B_KEY=${opts.homepageKey ?? OLD}`,
      "OTHER=keep",
      "",
    ].join("\n"),
    { mode: 0o640 },
  );
  writeFileSync(
    state.containerEnv,
    [`HOMEPAGE_VAR_PIHOLE_A_KEY=${opts.containerKey ?? OLD}`, `HOMEPAGE_VAR_PIHOLE_B_KEY=${opts.containerKey ?? OLD}`, ""].join("\n"),
  );
  if (!opts.noCompose) {
    writeFileSync(join(state.homepage, "compose.yaml"), "services:\n  homepage:\n    image: homepage\n");
  }

  const recorder = (name, realPath) => `#!/bin/bash
resolved="$(readlink -f "$0")"
printf '%s %s' "${name}" "$resolved" >> "$HDC_FAKE_PROC_LOG"
for arg in "$@"; do printf ' %s' "$arg" >> "$HDC_FAKE_PROC_LOG"; done
printf '\\n' >> "$HDC_FAKE_PROC_LOG"
exec ${realPath} "$@"
`;
  writeFileSync(join(bin, "curl"), recorder("curl", "/usr/bin/curl"));
  chmodSync(join(bin, "curl"), 0o755);

  writeFileSync(state.versions, opts.versions ?? LIVE_VERSIONS);
  writeFileSync(
    join(real, "pihole"),
    `#!/bin/bash
if [ "\${1:-}" = "updatechecker" ]; then
  printf 'updatechecker\\n' >> "\${HDC_FAKE_UPDATECHECKER}"
  exit 0
fi
if [ "\${1:-}" = "-v" ]; then
  if [ "\${HDC_FAKE_PIHOLE_V5:-}" = "1" ]; then
    printf ' Pi-hole version is v5.18.4 (Latest: v5.18.4)\\n'
    printf ' web version is v5.21 (Latest: v5.21)\\n'
    printf ' FTL version is v5.25.2 (Latest: v5.25.2)\\n'
    exit 0
  fi
  script="$(mktemp)"
  sed -e "s|/opt/pihole/utils.sh|\${HDC_FAKE_UTILS}|g" -e "s|/etc/pihole/versions|\${HDC_PIHOLE_VERSIONS}|g" "\${HDC_FAKE_VERSION_SH}" > "$script"
  sh "$script"
  status=$?
  rm -f "$script"
  exit $status
fi
echo "unexpected pihole args" >&2
exit 2
`,
  );
  chmodSync(join(real, "pihole"), 0o755);
  writeFileSync(join(bin, "pihole"), recorder("pihole", join(real, "pihole")));
  chmodSync(join(bin, "pihole"), 0o755);

  writeFileSync(
    join(real, "docker"),
    `#!/bin/bash
echo "docker $*" >> "$HDC_FAKE_DOCKER_LOG"
if [ "\${HDC_FAKE_DOCKER_FAIL:-}" = "1" ] && [ "\${1:-}" = "compose" ]; then
  exit 1
fi
if [ "\${1:-}" = "compose" ]; then
  grep '^HOMEPAGE_VAR_PIHOLE_.*_KEY=' "$HDC_FAKE_HOMEPAGE/.env" > "$HDC_FAKE_CONTAINER_ENV"
  exit 0
fi
if [ "\${1:-}" = "inspect" ]; then
  fmt=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "-f" ]; then fmt="$arg"; fi
    prev="$arg"
  done
  case "$fmt" in
    *State.Running*) echo true ;;
    *Health*) echo healthy ;;
    *Config.Env*) cat "$HDC_FAKE_CONTAINER_ENV" ;;
    *) echo "" ;;
  esac
  exit 0
fi
exit 0
`,
  );
  chmodSync(join(real, "docker"), 0o755);
  writeFileSync(join(bin, "docker"), recorder("docker", join(real, "docker")));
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
const env = { ...process.env, HDC_ROTATE_BIN: process.env.HDC_ROTATE_BIN, PATH: process.env.HDC_ROTATE_BIN + ":" + process.env.PATH };
for (const key of Object.keys(env)) {
  if ((key.startsWith("HDC_") || key.startsWith("BW_") || key.startsWith("VAULTWARDEN_")) && key !== "HDC_ROTATE_BIN" && key !== "HDC_ROTATE_API" && key !== "HDC_PIHOLE_VERSIONS" && !key.startsWith("HDC_FAKE_")) delete env[key];
}
if (process.env.HDC_FAKE_VERSIONS) env.HDC_PIHOLE_VERSIONS = process.env.HDC_FAKE_VERSIONS;
if (vmid === "110") {
  env.HDC_FAKE_PW_FILE = process.env.HDC_FAKE_PW_A;
  env.HDC_ROTATE_API = process.env.HDC_FAKE_API_A;
}
if (vmid === "112") {
  env.HDC_FAKE_PW_FILE = process.env.HDC_FAKE_PW_B;
  env.HDC_ROTATE_API = process.env.HDC_FAKE_API_B;
  if (process.env.HDC_FAKE_SLEEP_B === "1") env.HDC_FAKE_SET_SLEEP = "1";
}
if (vmid === "120") {
  env.HDC_FAKE_DOCKER_LOG = process.env.HDC_FAKE_DOCKER_LOG;
  env.HDC_FAKE_HOMEPAGE = process.env.HDC_FAKE_HOMEPAGE;
  env.HDC_FAKE_CONTAINER_ENV = process.env.HDC_FAKE_CONTAINER_ENV;
  if (process.env.HDC_FAKE_DOCKER_FAIL === "1") env.HDC_FAKE_DOCKER_FAIL = "1";
}
const rewritten = script.replaceAll("/opt/homepage", process.env.HDC_FAKE_HOMEPAGE);
if (process.env.HDC_FAKE_BACKUP_DELETE_FAIL === "1" && rewritten.includes("backups_removed=")) {
  process.stderr.write("backup delete failed\\n");
  process.exit(1);
}
if (process.env.HDC_FAKE_SLEEP_B === "1" && vmid === "112" && rewritten.includes("PATCH")) {
  spawnSync("sleep", ["30"]);
}
const result = spawnSync("bash", ["-lc", rewritten], { input: stdin, env, encoding: "utf8" });
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
if (process.env.HDC_FAKE_SSH_255_B === "1" && vmid === "112" && rewritten.includes("PATCH")) process.exit(255);
process.exit(result.status ?? 1);
`,
  );
  chmodSync(join(bin, "ssh"), 0o755);

  const apiA = await startApi(state.a, opts.apiA ?? {});
  const apiB = await startApi(state.b, opts.apiB ?? {});

  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath}`;
  process.env.HDC_ROTATE_BIN = bin;
  process.env.HDC_FAKE_ARGV_LOG = state.argvLog;
  process.env.HDC_FAKE_PROC_LOG = state.procLog;
  process.env.HDC_FAKE_PW_A = state.a;
  process.env.HDC_FAKE_PW_B = state.b;
  process.env.HDC_FAKE_HOMEPAGE = state.homepage;
  process.env.HDC_FAKE_CONTAINER_ENV = state.containerEnv;
  process.env.HDC_FAKE_DOCKER_LOG = state.dockerLog;
  process.env.HDC_FAKE_API_A = apiA.url;
  process.env.HDC_FAKE_API_B = apiB.url;
  process.env.HDC_PIHOLE_VERSIONS = state.versions;
  process.env.HDC_FAKE_VERSIONS = state.versions;
  process.env.HDC_FAKE_VERSION_SH = join(FIXTURE_DIR, "pihole-v6.4.2-version.sh");
  process.env.HDC_FAKE_UTILS = join(FIXTURE_DIR, "pihole-v6.4.2-utils.sh");
  process.env.HDC_FAKE_UPDATECHECKER = state.updatechecker;
  fixtureEnv = {
    HDC_ROTATE_BIN: bin,
    HDC_FAKE_ARGV_LOG: state.argvLog,
    HDC_FAKE_PROC_LOG: state.procLog,
    HDC_FAKE_PW_A: state.a,
    HDC_FAKE_PW_B: state.b,
    HDC_FAKE_HOMEPAGE: state.homepage,
    HDC_FAKE_CONTAINER_ENV: state.containerEnv,
    HDC_FAKE_DOCKER_LOG: state.dockerLog,
    HDC_FAKE_API_A: apiA.url,
    HDC_FAKE_API_B: apiB.url,
    HDC_PIHOLE_VERSIONS: state.versions,
    HDC_FAKE_VERSIONS: state.versions,
    HDC_FAKE_VERSION_SH: join(FIXTURE_DIR, "pihole-v6.4.2-version.sh"),
    HDC_FAKE_UTILS: join(FIXTURE_DIR, "pihole-v6.4.2-utils.sh"),
    HDC_FAKE_UPDATECHECKER: state.updatechecker,
  };
  writeFileSync(state.argvLog, "");
  writeFileSync(state.procLog, "");
  cleanups.push(() => {
    process.env.PATH = prevPath;
    delete process.env.HDC_FAKE_SLEEP_B;
    delete process.env.HDC_FAKE_DOCKER_FAIL;
    delete process.env.HDC_FAKE_SSH_255_B;
    delete process.env.HDC_FAKE_BACKUP_DELETE_FAIL;
    delete process.env.HDC_FAKE_PIHOLE_V5;
    delete process.env.HDC_PIHOLE_VERSIONS;
    delete process.env.HDC_FAKE_VERSIONS;
    delete process.env.HDC_FAKE_VERSION_SH;
    delete process.env.HDC_FAKE_UTILS;
    delete process.env.HDC_FAKE_UPDATECHECKER;
  });

  return { root, bin, state, apiA, apiB };
}

function runRotate(lab, vault, extra = {}) {
  const logs = [];
  return rotatePiHoleWebPassword({
    dryRun: false,
    flags: {},
    piholeCfg: extra.piholeCfg ?? piholeCfg(),
    homepageCfg: homepageCfg(),
    vault,
    log: (line) => logs.push(line),
    generatePassword: () => NEXT,
    resolveSsh: (hostId) => ({ user: "root", host: `${hostId}.example.invalid` }),
    apiBaseFor: (target) => (target.systemId === "pi-hole-a" ? lab.apiA.url : lab.apiB.url),
    timeoutMs: extra.timeoutMs ?? 20_000,
    probeGapMs: 0,
    uncertainPollMs: extra.uncertainPollMs ?? 2500,
    ...extra,
  }).then((result) => ({ result, logs }));
}

function assertNoSecret(text, secrets) {
  for (const secret of secrets) {
    expect(text.includes(secret)).toBe(false);
  }
}

function backups(lab) {
  return readdirSync(lab.state.homepage).filter((name) => name.startsWith(".env.hdc-pihole-webpassword-"));
}

function assertLabTools(lab) {
  const log = readFileSync(lab.state.procLog, "utf8");
  const lines = log.split("\n").filter((line) => /^(docker|curl) /.test(line));
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    const resolved = line.split(" ")[1] || "";
    expect(resolved.startsWith(`${lab.bin}/`), line).toBe(true);
  }
}

describe("pi-hole webpassword rotation", { timeout: 30_000 }, () => {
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

  it("treats only 401 with session.valid false as a refused password", () => {
    expect(classifyPiHoleLogin(401, { session: { valid: false } })).toBe("refused");
    expect(classifyPiHoleLogin(400, { error: { message: "No 2FA token found in JSON payload" } })).toBe("unknown");
    expect(classifyPiHoleLogin(429, { error: { key: "rate_limiting" } })).toBe("rate_limited");
    expect(classifyPiHoleLogin(200, { session: { valid: true, sid: "abc" } })).toBe("works");
  });

  it("fails when a system id cannot be mapped to a homepage widget key", () => {
    expect(() => homepageKeyNames([{ systemId: "pi-hole-a" }, { systemId: "dns-b" }])).toThrow(/pi-hole-<letter>/);
    expect(() => homepageKeyNames([])).toThrow(/no Pi-hole/);
  });

  it("retries a 429 login and then accepts the password", async () => {
    const lab = await makeLab({ apiA: { rateLimitOnce: true } });
    const state = await probePiHolePassword(lab.apiA.url, OLD, fetch, { gapMs: 0, retries: 2 });
    expect(state).toBe("works");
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
    expect(readFileSync(lab.state.containerEnv, "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${NEXT}`);
    const dockerLog = readFileSync(lab.state.dockerLog, "utf8");
    expect(dockerLog).toMatch(/compose up -d --no-deps --force-recreate homepage/);
    expect(dockerLog).not.toMatch(/compose restart|docker restart/);
    expect(backups(lab)).toEqual([]);
    expect(lab.apiA.openSessions()).toBe(0);
    expect(lab.apiB.openSessions()).toBe(0);
    const argv = readFileSync(lab.state.argvLog, "utf8") + readFileSync(lab.state.procLog, "utf8");
    assertNoSecret(argv, [OLD, NEXT]);
    assertNoSecret(logs.join("\n"), [OLD, NEXT]);
    assertNoSecret(JSON.stringify(result), [OLD, NEXT]);
    expect(readFileSync(lab.state.procLog, "utf8")).toMatch(/^curl \S+ -K -$/m);
    expect(readFileSync(lab.state.procLog, "utf8")).not.toMatch(/setpassword/);
    assertLabTools(lab);
    expect(homepagePreflightScript("/opt/homepage", ["HOMEPAGE_VAR_PIHOLE_A_KEY"])).toContain("HDC_ROTATE_BIN");
    expect(homepageWriteScript("/opt/homepage", ".env.hdc-pihole-webpassword-1", ["HOMEPAGE_VAR_PIHOLE_A_KEY"])).toContain("HDC_ROTATE_BIN");
    expect(homepageRecreateScript("/opt/homepage")).toContain("HDC_ROTATE_BIN");
    expect(homepageVerifyScript("/opt/homepage", ["HOMEPAGE_VAR_PIHOLE_A_KEY"])).toContain("HDC_ROTATE_BIN");
    expect(argv).toContain("UserKnownHostsFile=");
    expect(argv).toContain("BatchMode=yes");
  });

  it("reports the second Pi-hole failure without changing the vault main key", async () => {
    const lab = await makeLab({ apiB: { patchFail: true } });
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

  it("stops in preflight when the password is locked by an environment variable", async () => {
    const lab = await makeLab({ apiB: { envVar: true } });
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/environment variable/);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
    expect(vault.writes).toEqual([]);
  });

  it("reruns after a partial failure and finishes the second Pi-hole", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const first = await runRotate(lab, vault, { crashAfter: "pihole-a" });
    expect(first.result.ok).toBe(false);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    expect(readFileSync(lab.state.b, "utf8")).toBe(OLD);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(OLD);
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

  it("keeps the pending key when the main vault save fails after homepage", async () => {
    const lab = await makeLab();
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }, { saveFails: "HDC_PIHOLE_WEBPASSWORD" });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.main_key_updated).toBe(false);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    expect(readFileSync(lab.state.b, "utf8")).toBe(NEXT);
    expect(readFileSync(join(lab.state.homepage, ".env"), "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${NEXT}`);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(OLD);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBe(NEXT);
    expect(result.rerun_safe).toBe(true);
    expect(result.message).toMatch(/backup/);
  });

  it("keeps the new homepage file when recreate fails, and a rerun recreates the container", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_DOCKER_FAIL = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result, logs } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.main_key_updated).toBe(false);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(OLD);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBe(NEXT);
    expect(readFileSync(join(lab.state.homepage, ".env"), "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${NEXT}`);
    expect(readFileSync(lab.state.containerEnv, "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${OLD}`);
    expect(result.homepage_backup).toMatch(/\.env\.hdc-pihole-webpassword-/);
    expect(backups(lab).length).toBe(1);
    expect(statSync(join(lab.state.homepage, backups(lab)[0])).mode & 0o777).toBe(0o600);
    assertNoSecret(logs.join("\n") + JSON.stringify(result), [OLD, NEXT]);
    delete process.env.HDC_FAKE_DOCKER_FAIL;
    const rerun = await runRotate(lab, vault);
    expect(rerun.result.ok).toBe(true);
    expect(readFileSync(lab.state.containerEnv, "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${NEXT}`);
    expect(readFileSync(lab.state.dockerLog, "utf8")).toMatch(/force-recreate/);
  });

  it("reruns cleanly from each crash point", async () => {
    const points = ["pending", "pihole-a", "pihole-b", "homepage-env", "homepage", "main", "pending-delete"];
    for (const point of points) {
      const lab = await makeLab();
      const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
      const first = await runRotate(lab, vault, { crashAfter: point });
      expect(first.result.ok, point).toBe(false);
      if (point === "homepage-env") {
        expect(readFileSync(join(lab.state.homepage, ".env"), "utf8")).toContain(`=${NEXT}`);
        expect(readFileSync(lab.state.containerEnv, "utf8")).toContain(`=${OLD}`);
      }
      if (point === "main") {
        expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
        expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBe(NEXT);
        expect(first.result.main_key_updated).toBe(true);
      }
      if (point === "pending-delete") {
        expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
        expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBeUndefined();
        expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
        expect(readFileSync(lab.state.containerEnv, "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_A_KEY=${NEXT}`);
        continue;
      }
      const second = await runRotate(lab, vault);
      expect(second.result.ok, `${point}: ${second.result.message}`).toBe(true);
      expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
      expect(readFileSync(lab.state.b, "utf8")).toBe(NEXT);
      expect(readFileSync(lab.state.containerEnv, "utf8")).toContain(`HOMEPAGE_VAR_PIHOLE_B_KEY=${NEXT}`);
      expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
      expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBeUndefined();
    }
  }, 60_000);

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
    expect(existsSync(lab.state.dockerLog) ? readFileSync(lab.state.dockerLog, "utf8") : "").not.toMatch(/force-recreate|restart/);
    expect(lab.apiA.openSessions()).toBe(0);
    expect(lab.apiB.openSessions()).toBe(0);
    expect(result.homepage.backups).toEqual([]);
    assertNoSecret(logs.join("\n") + JSON.stringify(result), [OLD, NEXT]);
  });

  it("reports leftover homepage backups in dry-run and removes every backup after success", async () => {
    const lab = await makeLab();
    const leftover = ".env.hdc-pihole-webpassword-111";
    writeFileSync(join(lab.state.homepage, leftover), "OLD-BACKUP-CONTENT\n", { mode: 0o600 });
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const dry = await runRotate(lab, vault, { dryRun: true });
    expect(dry.result.ok).toBe(true);
    expect(dry.result.homepage.backups).toEqual([leftover]);
    expect(dry.logs.join("\n")).toContain(leftover);
    expect(existsSync(join(lab.state.homepage, leftover))).toBe(true);
    assertNoSecret(dry.logs.join("\n") + JSON.stringify(dry.result), [OLD, NEXT, "OLD-BACKUP-CONTENT"]);

    const live = await runRotate(lab, vault);
    expect(live.result.ok).toBe(true);
    expect(backups(lab)).toEqual([]);
    expect(live.logs.join("\n")).toMatch(/removed 2 homepage password backups/);
  });

  it("reports rerun_safe false when backup delete fails after the rotation finished", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_BACKUP_DELETE_FAIL = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result, logs } = await runRotate(lab, vault);
    expect(result.ok).toBe(false);
    expect(result.rerun_safe).toBe(false);
    expect(result.rotation_finished).toBe(true);
    expect(result.pending_key_deleted).toBe(true);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD).toBe(NEXT);
    expect(vault.store.HDC_PIHOLE_WEBPASSWORD_NEXT).toBeUndefined();
    expect(result.message).toMatch(/rotation itself is finished/);
    expect(result.message).toMatch(/\.env\.hdc-pihole-webpassword-/);
    expect(backups(lab).length).toBe(1);
    expect(result.message).toContain(backups(lab)[0]);
    assertNoSecret(logs.join("\n") + JSON.stringify(result), [OLD, NEXT]);
  });

  it("does not crash when SSH exits before reading stdin", async () => {
    const result = await sshWithStdin(
      { user: "root", host: "example.invalid" },
      "true",
      `${"x".repeat(1024 * 1024)}\n`,
      {
        spawnImpl: () =>
          spawn("bash", ["-lc", "exec 0<&-; exit 255"], {
            stdio: ["pipe", "pipe", "pipe"],
            env: childEnv(),
          }),
      },
    );
    expect(result.status).toBe(255);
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

  it("stops when a homepage key is missing or duplicated, or the compose file is absent", async () => {
    const missingCompose = await makeLab({ noCompose: true });
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const noCompose = await runRotate(missingCompose, vault);
    expect(noCompose.result.ok).toBe(false);
    expect(noCompose.result.message).toMatch(/compose file is missing/);

    const dup = await makeLab({ duplicateKey: true });
    const duplicated = await runRotate(dup, vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }));
    expect(duplicated.result.ok).toBe(false);
    expect(duplicated.result.message).toMatch(/exactly once/);
  });

  it("stops in preflight when two-factor login is on or no password is set", async () => {
    const totp = await makeLab({ apiA: { totp: true } });
    const totpResult = await runRotate(totp, vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }));
    expect(totpResult.result.ok).toBe(false);
    expect(totpResult.result.message).toMatch(/two-factor/);
    expect(readFileSync(totp.state.a, "utf8")).toBe(OLD);

    const open = await makeLab({ passwordA: "" });
    const openResult = await runRotate(open, vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }));
    expect(openResult.result.ok).toBe(false);
    expect(openResult.result.message).toMatch(/no admin password/);
  });

  it("refuses Pi-hole v5 before any change", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_PIHOLE_V5 = "1";
    const { result } = await runRotate(lab, vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/v5/);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
  });

  it("does not inherit caller HDC, BW, or Vaultwarden variables", async () => {
    const lab = await makeLab();
    process.env.HDC_PIHOLE_VERSIONS = join(lab.root, "caller-versions-missing");
    process.env.HDC_PRIVATE_ROOT = join(lab.root, "caller-private");
    process.env.BW_SESSION = "caller-bw-session";
    process.env.VAULTWARDEN_URL = "https://vault.example.invalid";
    const pre = await runBash(piHolePreflightScript(), "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(pre.status, pre.stderr).toBe(0);
    expect(pre.stdout.trim()).toBe("core=v6.4.2");
    const { result } = await runRotate(lab, vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }), { dryRun: true });
    expect(result.ok, result.message).toBe(true);
  });

  it("reads core v6.4.2 from the live pihole -v text and ignores Latest", async () => {
    const lab = await makeLab();
    const printed = await runBash(
      'PATH="$HDC_ROTATE_BIN:$PATH"; pihole -v',
      "",
      childEnv({ PATH: `${lab.bin}:${process.env.PATH}`, HDC_ROTATE_BIN: lab.bin }),
    );
    expect(printed.status, printed.stderr).toBe(0);
    expect(printed.stdout).toBe(
      [
        "Core version is v6.4.2 (Latest: v6.7)",
        "Web version is v6.5 (Latest: v6.6.2)",
        "FTL version is v6.6.2 (Latest: v6.9.1)",
        "",
      ].join("\n"),
    );
    const pre = await runBash(piHolePreflightScript(), "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(pre.status, pre.stderr).toBe(0);
    expect(pre.stdout.trim()).toBe("core=v6.4.2");
    expect(pre.stdout).not.toContain("v6.7");
  });

  it("ignores a Latest core value that is not the live v6.7", async () => {
    const lab = await makeLab({
      versions: LIVE_VERSIONS.replace("GITHUB_CORE_VERSION=v6.7", "GITHUB_CORE_VERSION=v6.8.1"),
    });
    const printed = await runBash('PATH="$HDC_ROTATE_BIN:$PATH"; pihole -v', "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(printed.status, printed.stderr).toBe(0);
    expect(printed.stdout).toContain("Core version is v6.4.2 (Latest: v6.8.1)");
    const pre = await runBash(piHolePreflightScript(), "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(pre.status, pre.stderr).toBe(0);
    expect(pre.stdout.trim()).toBe("core=v6.4.2");
    expect(pre.stdout).not.toContain("v6.8.1");
  });

  it("reads the core version from the detailed pihole -v format", async () => {
    const lab = await makeLab({
      versions: LIVE_VERSIONS.replace("WEB_BRANCH=master", "WEB_BRANCH=development"),
    });
    const printed = await runBash('PATH="$HDC_ROTATE_BIN:$PATH"; pihole -v', "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(printed.stdout).toContain("Core\n");
    expect(printed.stdout).toContain("    Version is v6.4.2 (Latest: v6.7)");
    expect(printed.stdout).toContain("    Version is v6.5 (Latest: v6.6.2)");
    const pre = await runBash(piHolePreflightScript(), "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(pre.status, pre.stderr).toBe(0);
    expect(pre.stdout.trim()).toBe("core=v6.4.2");
  });

  it("refuses an unreadable or N/A core version", async () => {
    const lab = await makeLab({ versions: LIVE_VERSIONS.replace("CORE_VERSION=v6.4.2", "CORE_VERSION=null") });
    const pre = await runBash(piHolePreflightScript(), "", childEnv({
      PATH: `${lab.bin}:${process.env.PATH}`,
      HDC_ROTATE_BIN: lab.bin,
    }));
    expect(pre.status).not.toBe(0);
    expect(pre.stderr).toMatch(/unsupported Pi-hole core N\/A/);
  });

  it("does not run pihole -v when the versions file is missing", async () => {
    const lab = await makeLab();
    rmSync(lab.state.versions);
    const { result } = await runRotate(lab, vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD }), { dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/versions file is missing/);
    expect(existsSync(lab.state.versions)).toBe(false);
    expect(existsSync(lab.state.updatechecker)).toBe(false);
    expect(readFileSync(lab.state.a, "utf8")).toBe(OLD);
  });

  it("does not treat a failed Vaultwarden delete as success when the read still finds the key", async () => {
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD_NEXT: NEXT }, { deleteFails: true });
    await expect(deletePendingSecret(vault, "HDC_PIHOLE_WEBPASSWORD_NEXT")).rejects.toThrow(/still readable|not confirmed/);
    const gone = vaultWith({});
    await deletePendingSecret(gone, "HDC_PIHOLE_WEBPASSWORD_NEXT");
  });

  it("polls after SSH exit 255 and accepts the password if the guest finished", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_SSH_255_B = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const { result } = await runRotate(lab, vault);
    expect(result.ok).toBe(true);
    expect(readFileSync(lab.state.b, "utf8")).toBe(NEXT);
  });

  it("reports unknown when interrupted after a set command was sent", async () => {
    const lab = await makeLab();
    process.env.HDC_FAKE_SLEEP_B = "1";
    const vault = vaultWith({ HDC_PIHOLE_WEBPASSWORD: OLD });
    const child = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,import { registerPackageHooks } from ${JSON.stringify(packageHooksUrl())}; registerPackageHooks();`,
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
          probeGapMs: 0,
          uncertainPollMs: 1500,
          log: () => {},
        });
        process.stdout.write(JSON.stringify(result));
        `,
      ],
      {
        cwd: lab.root,
        env: childEnv(),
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
      const last = argv.trim().split("--").pop() || "";
      if (last.includes("pct exec 112") && last.includes("PATCH")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill("SIGINT");
    const code = await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`interrupt child did not exit: ${stderr}`)), 12000)),
    ]);
    expect(code === 0 || code === null || typeof code === "number").toBe(true);
    expect(stdout, stderr).toMatch(/\{/);
    const result = JSON.parse(stdout);
    expect(result.ok, stdout + stderr).toBe(false);
    expect(result.message, stdout).toMatch(/unknown, may still change; rerun|interrupt/);
    const hostB = result.hosts.find((h) => h.system_id === "pi-hole-b");
    expect(hostB.new_password === "unknown" || hostB.old_password === "unknown" || result.message.includes("interrupt"), stdout).toBe(true);
    expect(result.main_key_updated).toBe(false);
    assertNoSecret(stdout + stderr, [OLD, NEXT]);
  }, 20000);

  it("executes the generated scripts directly", async () => {
    const lab = await makeLab();
    const env = childEnv({
      HDC_ROTATE_BIN: lab.bin,
      HDC_ROTATE_API: lab.apiA.url,
      HDC_FAKE_PW_FILE: lab.state.a,
      HDC_FAKE_DOCKER_LOG: lab.state.dockerLog,
      HDC_FAKE_HOMEPAGE: lab.state.homepage,
      HDC_FAKE_CONTAINER_ENV: lab.state.containerEnv,
      HDC_FAKE_PROC_LOG: lab.state.procLog,
      PATH: `${lab.bin}:${process.env.PATH}`,
    });
    const pre = await runBash(piHolePreflightScript(), "", env);
    expect(pre.status, pre.stderr).toBe(0);
    expect(pre.stdout.trim()).toBe("core=v6.4.2");
    const set = await runBash(piHoleSetPasswordScript(), `${OLD}\n${NEXT}\n`, env);
    expect(set.status, set.stderr).toBe(0);
    expect(readFileSync(lab.state.a, "utf8")).toBe(NEXT);
    assertNoSecret(set.stdout + set.stderr + readFileSync(lab.state.procLog, "utf8"), [OLD, NEXT]);

    const keys = ["HOMEPAGE_VAR_PIHOLE_A_KEY", "HOMEPAGE_VAR_PIHOLE_B_KEY"];
    const preHomeResult = await runBash(homepagePreflightScript(lab.state.homepage, keys), `${OLD}\n\n`, env);
    expect(preHomeResult.status, preHomeResult.stderr).toBe(0);
    const written = await runBash(homepageWriteScript(lab.state.homepage, ".env.hdc-test-backup", keys), `${NEXT}\n`, env);
    expect(written.status, written.stderr).toBe(0);
    expect(statSync(join(lab.state.homepage, ".env.hdc-test-backup")).mode & 0o777).toBe(0o600);
    const recreated = await runBash(homepageRecreateScript(lab.state.homepage), "", env);
    expect(recreated.status, recreated.stderr).toBe(0);
    const verified = await runBash(homepageVerifyScript(lab.state.homepage, keys), `${NEXT}\n`, env);
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout.trim()).toBe("match");
    assertNoSecret(verified.stdout + verified.stderr, [NEXT]);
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
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
