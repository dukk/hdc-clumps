import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  const crlfAssets = [
    "hdc-nginx-waf-certs.py",
    "hdc-nginx-waf-access-jwt.py",
    "auth_bearer_hash.pl",
    "default-404.html",
  ];
  return {
    ...actual,
    readFileSync(path, options) {
      const content = actual.readFileSync(path, options);
      const p = String(path);
      if (typeof content === "string" && crlfAssets.some((name) => p.endsWith(name))) {
        return content.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      }
      return content;
    },
  };
});

vi.mock("./nginx-waf-render.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    renderCertSyncScript(opts) {
      return actual.renderCertSyncScript(opts).replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
    },
  };
});

const {
  CERT_HA_TOOL_PATH,
  ACME_HTTP01_AUTH_HOOK_PATH,
  ACME_HTTP01_CLEANUP_HOOK_PATH,
  CERT_HA_HOOK_PATH,
  installCertHaOnNode,
  parseCertHaSettings,
  certHaNodes,
  renderCertHaUnits,
} = await import("./cert-ha.mjs");
const { ensureAccessJwtSupport, ensureAuthBearerHashSupport, configureDefaultCatchAllSite } = await import(
  "./nginx-waf-configure.mjs"
);
const { AUTH_BEARER_HASH_SCRIPT } = await import("./nginx-waf-policies.mjs");
const { CERT_SYNC_SCRIPT_PATH, installCertSyncOnPrimary } = await import("./cert-sync.mjs");
const { DEFAULT_SITE_ROOT } = await import("./nginx-waf-render.mjs");

const here = dirname(fileURLToPath(import.meta.url));
const log = { info() {} };

function fakeExec() {
  const commands = [];
  return {
    label: "test-waf",
    commands,
    run(cmd) {
      commands.push(String(cmd));
      if (String(cmd) === "nginx -V 2>&1") {
        return {
          status: 0,
          stdout: "nginx version: nginx/1.24.0\nconfigure arguments: --with-http_auth_request_module\n",
          stderr: "",
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
}

/** Reconstruct files written by nginx-waf uploadFile helpers (plain and chunked). */
function uploadedFiles(commands) {
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {Map<string, string>} */
  const chunkB64 = new Map();
  for (const cmd of commands) {
    const start = cmd.match(/: > '([^']+\.hdc-tmp\.b64)'/);
    if (start) chunkB64.set(start[1], "");
    const part = cmd.match(/^printf %s '([A-Za-z0-9+/=]*)' >> '([^']+\.hdc-tmp\.b64)'$/);
    if (part) chunkB64.set(part[2], `${chunkB64.get(part[2]) ?? ""}${part[1]}`);
    const simple = cmd.match(/echo '([A-Za-z0-9+/=]*)' \| base64 -d > '([^']+)'/);
    if (simple) files.set(simple[2], Buffer.from(simple[1], "base64").toString("utf8"));
    const chunked = cmd.match(/base64 -d '([^']+\.hdc-tmp\.b64)' > '([^']+)'/);
    if (chunked) {
      files.set(chunked[2], Buffer.from(chunkB64.get(chunked[1]) ?? "", "base64").toString("utf8"));
    }
  }
  /** @type {Map<string, string>} */
  const published = new Map();
  for (const [path, content] of files) {
    published.set(path.endsWith(".hdc-tmp") ? path.slice(0, -".hdc-tmp".length) : path, content);
  }
  return published;
}

function expectUnixScript(content, shebang) {
  expect(content, "uploaded content missing").toEqual(expect.any(String));
  expect(content.includes("\r"), "uploaded bytes must not contain CR").toBe(false);
  expect(content.split("\n")[0]).toBe(shebang);
}

function certHaInstallExec() {
  const exec = fakeExec();
  const deployment = {
    systemId: "nginx-waf-a",
    role: "cert-primary",
    configure: { ssh: { host: "192.0.2.10", user: "hdc" } },
  };
  const settings = parseCertHaSettings({
    cert_ha: {
      enabled: true,
      peer_ssh_public_key: "ssh-ed25519 AAAA hdc-nginx-waf-certs",
    },
  });
  const nodes = certHaNodes([deployment], settings, "nginx-waf-a");
  installCertHaOnNode({
    exec,
    log,
    deployment,
    nodes,
    settings,
    peerPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----\n",
    trustRoots: [],
  });
  return exec;
}

describe("nginx-waf uploads strip CRLF", () => {
  it("uploads hdc-nginx-waf-certs.py with LF shebang even when the asset is CRLF", () => {
    const source = readFileSync(join(here, "..", "assets", "hdc-nginx-waf-certs.py"), "utf8");
    expect(source.includes("\r\n"), "test feeds CRLF source through the real upload path").toBe(true);
    const files = uploadedFiles(certHaInstallExec().commands);
    const uploaded = files.get(CERT_HA_TOOL_PATH);
    expectUnixScript(uploaded, "#!/usr/bin/env python3");
    expect(uploaded).toBe(source.replace(/\r\n/g, "\n"));
  });

  it("uploads hdc-nginx-waf-access-jwt.py with LF shebang even when the asset is CRLF", () => {
    const source = readFileSync(join(here, "..", "assets", "hdc-nginx-waf-access-jwt.py"), "utf8");
    expect(source.includes("\r\n"), "test feeds CRLF source through the real upload path").toBe(true);
    const exec = fakeExec();
    ensureAccessJwtSupport({
      exec,
      log,
      apps: [{ aud: "example-aud", teamDomain: "example.cloudflareaccess.invalid" }],
    });
    const files = uploadedFiles(exec.commands);
    const uploaded = files.get("/usr/local/sbin/hdc-nginx-waf-access-jwt");
    expectUnixScript(uploaded, "#!/usr/bin/env python3");
    expect(uploaded).toBe(source.replace(/\r\n/g, "\n"));
    expect(files.get("/etc/systemd/system/hdc-nginx-waf-access-jwt.service")?.includes("\r")).toBe(false);
    expect(files.get("/etc/hdc/nginx-waf-access-jwt.json")?.includes("\r")).toBe(false);
  });

  it("uploads the other nginx-waf scripts with no CR", () => {
    const perlSource = readFileSync(join(here, "..", "assets", "auth_bearer_hash.pl"), "utf8");
    expect(perlSource.includes("\r\n")).toBe(true);

    const hashExec = fakeExec();
    ensureAuthBearerHashSupport({ exec: hashExec, log });
    const hashFiles = uploadedFiles(hashExec.commands);
    expect(hashFiles.get(AUTH_BEARER_HASH_SCRIPT)?.includes("\r")).toBe(false);
    expect(hashFiles.get(AUTH_BEARER_HASH_SCRIPT)).toBe(perlSource.replace(/\r\n/g, "\n"));

    const htmlExec = fakeExec();
    configureDefaultCatchAllSite({
      exec: htmlExec,
      log,
      global: { defaultSiteEnabled: true, challenge: "dns-01", webroot: "/var/www/letsencrypt" },
    });
    const htmlFiles = uploadedFiles(htmlExec.commands);
    expect(htmlFiles.get(`${DEFAULT_SITE_ROOT}/index.html`)?.includes("\r")).toBe(false);

    const haFiles = uploadedFiles(certHaInstallExec().commands);
    for (const path of [
      ACME_HTTP01_AUTH_HOOK_PATH,
      ACME_HTTP01_CLEANUP_HOOK_PATH,
      CERT_HA_HOOK_PATH,
      ...Object.keys(renderCertHaUnits(0)).map((name) => `/etc/systemd/system/${name}`),
    ]) {
      const uploaded = haFiles.get(path);
      expect(uploaded, path).toEqual(expect.any(String));
      expect(uploaded.includes("\r"), `${path} must not contain CR`).toBe(false);
    }
    expectUnixScript(haFiles.get(ACME_HTTP01_AUTH_HOOK_PATH), "#!/bin/bash");
    expectUnixScript(haFiles.get(ACME_HTTP01_CLEANUP_HOOK_PATH), "#!/bin/bash");
    expectUnixScript(haFiles.get(CERT_HA_HOOK_PATH), "#!/bin/sh");

    const syncExec = fakeExec();
    installCertSyncOnPrimary({
      primary: { systemId: "nginx-waf-a" },
      peer: {
        systemId: "nginx-waf-b",
        configure: { ssh: { host: "192.0.2.11", user: "hdc" } },
      },
      primaryExec: syncExec,
      log,
    });
    const syncFiles = uploadedFiles(syncExec.commands);
    expectUnixScript(syncFiles.get(CERT_SYNC_SCRIPT_PATH), "#!/bin/bash");
  });
});
