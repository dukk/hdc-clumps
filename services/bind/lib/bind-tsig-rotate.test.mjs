import { describe, expect, it } from "vitest";
import { renderNamedLocal } from "./bind-render.mjs";
import {
  rewriteLocalKeyRefs,
  renderTsigKeyFile,
  runBindTsigRotate,
  secretForKey,
} from "./bind-tsig-rotate.mjs";

const OLD = "b2xkLXNlY3JldC1vbGQtc2VjcmV0LW9sZC1zZWNyZXQ=";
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

/**
 * @param {string} role
 * @param {Record<string, string>} files
 */
function fakeServer(role, files) {
  const commands = [];
  return {
    label: role,
    role,
    keyPath: `/lab/${role}/tsig.key`,
    localPath: `/lab/${role}/local.conf`,
    files,
    commands,
    exec: {
      run(cmd) {
        commands.push(cmd);
        const cat = cmd.match(/^cat '([^']+)'$/);
        if (cat) return { status: 0, stdout: files[cat[1]] ?? "", stderr: "" };
        const ls = cmd.match(/^ls -1 '([^']+)'\.bak\.tsig\.\*/);
        if (ls) {
          const hits = Object.keys(files).filter((p) => p.startsWith(`${ls[1]}.bak.tsig.`));
          return { status: hits.length ? 0 : 1, stdout: hits.join("\n"), stderr: "" };
        }
        const cp = cmd.match(/^cp -a '([^']+)' '([^']+)'$/);
        if (cp) {
          files[cp[2]] = files[cp[1]];
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd.startsWith("if [ -f ")) {
          const m = cmd.match(/cp -a '([^']+)' '([^']+)'/);
          if (m && files[m[1]] !== undefined) files[m[2]] = files[m[1]];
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
        if (cmd === "named-checkconf" || cmd === "rndc reload") {
          return { status: 0, stdout: "", stderr: "" };
        }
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
  const writes = [];
  return {
    store,
    writes,
    unlock: async () => "pass",
    readSecrets: async () => ({ ...store }),
    setSecret: async (key, value) => {
      writes.push(key);
      store[key] = value;
    },
    deleteSecret: async (key) => {
      delete store[key];
      return true;
    },
  };
}

describe("rewriteLocalKeyRefs", () => {
  it("adds the overlap key on the primary and switches the secondary master key", () => {
    const primary = rewriteLocalKeyRefs(primaryLocal(), "primary", "overlap");
    expect(primary).toContain("allow-transfer { key hdc-bind-xfer; key hdc-bind-xfer-next; };");
    expect(primary).toContain("allow-update { key hdc-bind-xfer; key hdc-bind-xfer-next; };");
    expect(primary).toContain("also-notify { 192.0.2.3; };");
    const secondary = rewriteLocalKeyRefs(secondaryLocal(), "secondary", "overlap");
    expect(secondary).toContain("masters { 192.0.2.2 key hdc-bind-xfer-next; };");
  });

  it("refuses an allow-transfer clause that is not only the TSIG keys", () => {
    const text = primaryLocal().replace(
      "allow-transfer { key hdc-bind-xfer; };",
      "allow-transfer { key hdc-bind-xfer; 192.0.2.9; };",
    );
    expect(() => rewriteLocalKeyRefs(text, "primary", "overlap")).toThrow(/refusing/);
  });
});

describe("runBindTsigRotate", () => {
  function setup() {
    const pFiles = {
      "/lab/primary/tsig.key": renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: OLD }]),
      "/lab/primary/local.conf": primaryLocal(),
    };
    const sFiles = {
      "/lab/secondary/tsig.key": renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: OLD }]),
      "/lab/secondary/local.conf": secondaryLocal(),
    };
    return {
      primary: fakeServer("primary", pFiles),
      secondary: fakeServer("secondary", sFiles),
      pFiles,
      sFiles,
    };
  }

  it("dry-run lists files and writes neither hosts nor vault", async () => {
    const lab = setup();
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD });
    const before = lab.pFiles["/lab/primary/tsig.key"];
    const result = await runBindTsigRotate({
      phase: "prepare",
      dryRun: true,
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: lab,
      transfer: () => ({ ok: true }),
      log: () => {},
    });
    expect(result.dry_run).toBe(true);
    expect(result.files[0].files).toEqual(["/lab/primary/tsig.key", "/lab/primary/local.conf"]);
    expect(vault.writes).toEqual([]);
    expect(lab.pFiles["/lab/primary/tsig.key"]).toBe(before);
    expect(lab.primary.commands.some((c) => c.startsWith("cp -a"))).toBe(false);
  });

  it("prepare saves the pending secret before changing servers and reuses it on rerun", async () => {
    const lab = setup();
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD });
    const logs = [];
    await runBindTsigRotate({
      phase: "prepare",
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: lab,
      waitMs: 10,
      intervalMs: 1,
      transfer: (name, secret) => ({
        ok: name === "hdc-bind-xfer-next" && secret === vault.store.HDC_BIND_TSIG_KEY_NEXT,
      }),
      log: (line) => logs.push(line),
    });
    const pending = vault.store.HDC_BIND_TSIG_KEY_NEXT;
    expect(pending).toBeTruthy();
    expect(vault.store.HDC_BIND_TSIG_KEY).toBe(OLD);
    expect(secretForKey(lab.pFiles["/lab/primary/tsig.key"], "hdc-bind-xfer")).toBe(OLD);
    expect(secretForKey(lab.pFiles["/lab/primary/tsig.key"], "hdc-bind-xfer-next")).toBe(pending);
    expect(lab.sFiles["/lab/secondary/local.conf"]).toContain("key hdc-bind-xfer-next");
    expect(logs.join("\n")).not.toContain(OLD);
    expect(logs.join("\n")).not.toContain(pending);

    await runBindTsigRotate({
      phase: "prepare",
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: lab,
      waitMs: 10,
      intervalMs: 1,
      transfer: () => ({ ok: true }),
      log: () => {},
    });
    expect(vault.store.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);
  });

  it("retire refuses without the ACME flag and removes the old secret after it", async () => {
    const lab = setup();
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD, HDC_BIND_TSIG_KEY_NEXT: NEXT });
    await expect(
      runBindTsigRotate({
        phase: "retire",
        acmeUpdated: false,
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: lab,
        transfer: () => ({ ok: true }),
        log: () => {},
      }),
    ).rejects.toThrow(/--acme-updated/);

    await runBindTsigRotate({
      phase: "retire",
      acmeUpdated: true,
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: lab,
      waitMs: 20,
      intervalMs: 1,
      transfer: (name, secret) => ({ ok: secret === NEXT && (name === "hdc-bind-xfer" || name === "hdc-bind-xfer-next") }),
      log: () => {},
    });
    expect(vault.store.HDC_BIND_TSIG_KEY).toBe(NEXT);
    expect(vault.store.HDC_BIND_TSIG_KEY_NEXT).toBeUndefined();
    expect(secretForKey(lab.pFiles["/lab/primary/tsig.key"], "hdc-bind-xfer")).toBe(NEXT);
  });

  it("restores both servers when reload fails", async () => {
    const lab = setup();
    const original = lab.sFiles["/lab/secondary/local.conf"];
    let reloads = 0;
    lab.secondary.exec.run = ((inner) => {
      return (cmd) => {
        if (cmd === "rndc reload") {
          reloads += 1;
          if (reloads === 1) return { status: 1, stdout: "", stderr: "reload failed" };
        }
        return inner(cmd);
      };
    })(lab.secondary.exec.run.bind(lab.secondary.exec));
    const vault = makeVault({ HDC_BIND_TSIG_KEY: OLD, HDC_BIND_TSIG_KEY_NEXT: NEXT });
    await expect(
      runBindTsigRotate({
        phase: "prepare",
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: lab,
        waitMs: 10,
        intervalMs: 1,
        transfer: () => ({ ok: true }),
        log: () => {},
      }),
    ).rejects.toThrow(/secondary: restored previous key files/);
    expect(lab.sFiles["/lab/secondary/local.conf"]).toBe(original);
    expect(vault.store.HDC_BIND_TSIG_KEY).toBe(OLD);
  });
});
