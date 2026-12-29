import { describe, expect, it } from "vitest";
import { renderNamedLocal } from "./bind-render.mjs";
import {
  rewriteLocalKeyRefs,
  renderTsigKeyFile,
  runBindTsigRotate,
  secretForKey,
} from "./bind-tsig-rotate.mjs";
import { checkAcmeCredentialFiles, rewriteCredentialFile, runBindTsigAcme } from "./bind-tsig-acme.mjs";

const OLD = "b2xkLXNlY3JldC1vbGQtc2VjcmV0LW9sZC1zZWNyZXQ=";
const LIVE = "bGl2ZS1zZWNyZXQtbGl2ZS1zZWNyZXQtbGl2ZS1zZWM=";
const NEXT = "bmV4dC1zZWNyZXQtbmV4dC1zZWNyZXQtbmV4dC1zZWM=";

function primaryLocal() {
  return renderNamedLocal({
    role: "primary",
    zoneIds: ["example.invalid"],
    primaryIp: "192.0.2.2",
    secondaryIp: "192.0.2.3",
  });
}

function secondaryLocal() {
  return renderNamedLocal({
    role: "secondary",
    zoneIds: ["example.invalid"],
    primaryIp: "192.0.2.2",
    secondaryIp: "192.0.2.3",
  });
}

function fakeServer(role, files) {
  return {
    label: role,
    role,
    keyPath: `/lab/${role}/tsig.key`,
    localPath: `/lab/${role}/local.conf`,
    files,
    exec: {
      run(cmd) {
        const cat = cmd.match(/^cat '([^']+)'$/);
        if (cat) return { status: 0, stdout: files[cat[1]] ?? "", stderr: "" };
        const cp = cmd.match(/^cp -a '([^']+)' '([^']+)'$/);
        if (cp) {
          files[cp[2]] = files[cp[1]];
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd.startsWith("if [ -f ")) {
          const m = cmd.match(/cp -a '([^']+)' '([^']+)'/);
          if (!m || files[m[1]] === undefined) return { status: 1, stdout: "", stderr: "missing backup" };
          files[m[2]] = files[m[1]];
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("chown --reference=")) {
          const m = cmd.match(/mv -f '([^']+)' '([^']+)'/);
          if (m) {
            files[m[2]] = files[m[1]];
            delete files[m[1]];
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd.startsWith("rm -f ")) return { status: 0, stdout: "", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
    },
    upload(path, content) {
      files[path] = content;
    },
  };
}

function makeVault(initial) {
  const store = { ...initial };
  return {
    store,
    unlock: async () => "pass",
    getSecret: async (key) => store[key] ?? "",
    readSecrets: async () => ({ ...store }),
    setSecretConfirmed: async (key, value) => {
      store[key] = value;
    },
    deleteSecret: async (key) => {
      delete store[key];
      return { vaultwarden: true, local: true };
    },
  };
}

function lab(secret = OLD) {
  const pFiles = {
    "/lab/primary/tsig.key": renderTsigKeyFile([{ name: "hdc-bind-xfer", secret }]),
    "/lab/primary/local.conf": primaryLocal(),
  };
  const sFiles = {
    "/lab/secondary/tsig.key": renderTsigKeyFile([{ name: "hdc-bind-xfer", secret }]),
    "/lab/secondary/local.conf": secondaryLocal(),
  };
  return { primary: fakeServer("primary", pFiles), secondary: fakeServer("secondary", sFiles), pFiles, sFiles };
}

describe("rewriteLocalKeyRefs", () => {
  it("adds the overlap key on the primary and switches the secondary master key", () => {
    const primary = rewriteLocalKeyRefs(primaryLocal(), "primary", "overlap");
    expect(primary).toContain("allow-transfer { key hdc-bind-xfer; key hdc-bind-xfer-next; };");
    const secondary = rewriteLocalKeyRefs(secondaryLocal(), "secondary", "overlap");
    expect(secondary).toContain("masters { 192.0.2.2 key hdc-bind-xfer-next; };");
  });
});

describe("runBindTsigRotate", () => {
  it("dry-run writes nothing and mentions the DNS update test", async () => {
    const servers = lab();
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD });
    const logs = [];
    const result = await runBindTsigRotate({
      phase: "prepare",
      dryRun: true,
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers,
      transfer: () => ({ ok: true }),
      log: (line) => logs.push(line),
    });
    expect(result.vault_writes).toBe(false);
    expect(vault.store.HDC_BIND_TSIG_KEY_NEXT).toBeUndefined();
    expect(logs.join("\n")).toMatch(/hdc-tsig-test/);
  });

  it("refuses a live run when setSecretConfirmed is missing", async () => {
    const servers = lab();
    await expect(
      runBindTsigRotate({
        phase: "prepare",
        vault: { unlock: async () => {}, getSecret: async () => OLD, readSecrets: async () => ({}) },
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers,
        transfer: () => ({ ok: true }),
        log: () => {},
      }),
    ).rejects.toThrow(/setSecretConfirmed/);
  });

  it("keeps a live secret that differs from the vault", async () => {
    const servers = lab(LIVE);
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD });
    const logs = [];
    await runBindTsigRotate({
      phase: "prepare",
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers,
      waitMs: 10,
      intervalMs: 1,
      transfer: (name, secret) => ({ ok: secret === LIVE || secret === vault.store.HDC_BIND_TSIG_KEY_NEXT }),
      proveUpdate: () => {},
      retransfer: async () => ({ ok: true, serial: "1" }),
      log: (line) => logs.push(line),
    });
    expect(secretForKey(servers.pFiles["/lab/primary/tsig.key"], "hdc-bind-xfer")).toBe(LIVE);
    expect(logs.join("\n")).toMatch(/differs from the vault/);
    expect(logs.join("\n")).not.toContain(LIVE);
    expect(logs.join("\n")).not.toContain(OLD);
  });

  it("failed retire restores the overlap backups from that run", async () => {
    const servers = lab();
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD, HDC_BIND_TSIG_KEY_NEXT: NEXT });
    servers.pFiles["/lab/primary/tsig.key"] = renderTsigKeyFile([
      { name: "hdc-bind-xfer", secret: OLD },
      { name: "hdc-bind-xfer-next", secret: NEXT },
    ]);
    servers.sFiles["/lab/secondary/tsig.key"] = servers.pFiles["/lab/primary/tsig.key"];
    servers.pFiles["/lab/primary/local.conf"] = rewriteLocalKeyRefs(primaryLocal(), "primary", "overlap");
    servers.sFiles["/lab/secondary/local.conf"] = rewriteLocalKeyRefs(secondaryLocal(), "secondary", "overlap");
    servers.pFiles["/lab/primary/tsig.key.bak.tsig.old"] = "ancient";
    let reloads = 0;
    const inner = servers.secondary.exec.run.bind(servers.secondary.exec);
    servers.secondary.exec.run = (cmd) => {
      if (cmd === "rndc reload") {
        reloads += 1;
        if (reloads === 1) return { status: 1, stdout: "", stderr: "reload failed" };
      }
      return inner(cmd);
    };
    await expect(
      runBindTsigRotate({
        phase: "retire",
        acmeUpdated: true,
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers,
        waitMs: 10,
        intervalMs: 1,
        checkAcme: () => ({ ok: true, problems: [] }),
        transfer: (name, secret) => ({ ok: secret === NEXT || secret === OLD }),
        retransfer: async () => ({ ok: true, serial: "1" }),
        log: () => {},
      }),
    ).rejects.toThrow(/key hdc-bind-xfer-next works/);
    expect(secretForKey(servers.pFiles["/lab/primary/tsig.key"], "hdc-bind-xfer-next")).toBe(NEXT);
    expect(secretForKey(servers.pFiles["/lab/primary/tsig.key"], "hdc-bind-xfer")).toBe(OLD);
    expect(servers.pFiles["/lab/primary/tsig.key.bak.tsig.old"]).toBe("ancient");
  });
});

describe("ACME credential files", () => {
  it("rewrites only the name and secret lines", () => {
    const text = "dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = old\ndns_rfc2136_algorithm = HMAC-SHA256\n";
    const next = rewriteCredentialFile(text, "hdc-bind-xfer-next", "newsecret");
    expect(next).toContain("dns_rfc2136_name = hdc-bind-xfer-next");
    expect(next).toContain("dns_rfc2136_algorithm = HMAC-SHA256");
  });

  it("updates a matching file and leaves another key name alone", async () => {
    const files = {
      "/etc/letsencrypt/hdc-dns-rfc2136.ini":
        "dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = oldsecret\n",
      "/etc/letsencrypt/hdc-dns-rfc2136-other.ini":
        "dns_rfc2136_name = other-key\ndns_rfc2136_secret = other\n",
    };
    const host = {
      label: "nginx:vm-nginx-a",
      exec: {
        run(cmd) {
          if (cmd.startsWith("sh -c ")) {
            return { status: 0, stdout: Object.keys(files).join("\n"), stderr: "" };
          }
          const cat = cmd.match(/^cat '([^']+)'$/);
          if (cat) return { status: 0, stdout: files[cat[1]] ?? "", stderr: "" };
          if (cmd.startsWith("mktemp ")) return { status: 0, stdout: "/tmp/cmp\n", stderr: "" };
          if (cmd.includes("dns_rfc2136_secret")) {
            const path = cmd.match(/'([^']*hdc-dns[^']*)'/)?.[1];
            const got = (files[path] ?? "").match(/dns_rfc2136_secret = (\S+)/)?.[1];
            return { status: got === files["/tmp/cmp"] ? 0 : 1, stdout: "", stderr: "" };
          }
          const cp = cmd.match(/^cp -a '([^']+)' '([^']+)'$/);
          if (cp) {
            files[cp[2]] = files[cp[1]];
            return { status: 0, stdout: "", stderr: "" };
          }
          if (cmd.includes("mv -f ")) {
            const m = cmd.match(/mv -f '([^']+)' '([^']+)'/);
            files[m[2]] = files[m[1]];
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      },
      upload(path, content) {
        files[path] = content;
      },
    };
    const result = await runBindTsigAcme({
      hosts: [host],
      secret: "pending-secret",
      log: () => {},
    });
    expect(result.files.some((f) => f.action === "updated")).toBe(true);
    expect(result.files.some((f) => f.action === "left-unchanged")).toBe(true);
    expect(files["/etc/letsencrypt/hdc-dns-rfc2136.ini"]).toContain("pending-secret");
    expect(files["/etc/letsencrypt/hdc-dns-rfc2136-other.ini"]).toContain("other-key");
    const stale = checkAcmeCredentialFiles({
      hosts: [host],
      rejectSecret: "pending-secret",
    });
    expect(stale.ok).toBe(false);
  });
});
