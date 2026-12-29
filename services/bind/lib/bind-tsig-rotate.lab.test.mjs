import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { renderTsigKeyFile, runBindTsigRotate, secretForKey } from "./bind-tsig-rotate.mjs";

const namedBin = spawnSync("named", ["-v"], { encoding: "utf8" });
const haveBind = namedBin.status === 0;

const OLD = Buffer.from("old-lab-tsig-secret-old-lab-tsig").toString("base64");
const ZONE = "lab.example.invalid";

/**
 * @param {string} cmd
 */
function sh(cmd) {
  return spawnSync("bash", ["-lc", cmd], { encoding: "utf8" });
}

/**
 * @param {string} dir
 */
function localServer(dir, role, port, rndcPort) {
  const keyPath = join(dir, "tsig.key");
  const localPath = join(dir, "local.conf");
  return {
    label: role,
    role,
    keyPath,
    localPath,
    reloadCmd: `rndc -c ${join(dir, "rndc.conf")} reload`,
    checkCmd: `named-checkconf ${join(dir, "named.conf")}`,
    exec: {
      run(cmd) {
        const r = sh(cmd);
        return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    },
    upload(path, content) {
      writeFileSync(path, content, { mode: 0o600 });
    },
    port,
    rndcPort,
  };
}

function writeLab(dir, role, port, rndcPort, peerNotify) {
  mkdirSync(dir, { recursive: true });
  const rndcSecret = Buffer.from("rndc-lab-secret-rndc-lab-secret!!").toString("base64");
  writeFileSync(
    join(dir, "rndc.key"),
    `key "rndc-key" { algorithm hmac-sha256; secret "${rndcSecret}"; };\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    join(dir, "rndc.conf"),
    `key "rndc-key" { algorithm hmac-sha256; secret "${rndcSecret}"; };\noptions { default-key "rndc-key"; default-server 127.0.0.1; default-port ${rndcPort}; };\n`,
    { mode: 0o600 },
  );
  writeFileSync(join(dir, "tsig.key"), renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: OLD }]), {
    mode: 0o640,
  });
  const local =
    role === "primary"
      ? `zone "${ZONE}" {\n  type master;\n  file "${join(dir, "zone.db")}";\n  allow-transfer { key hdc-bind-xfer; };\n  allow-update { key hdc-bind-xfer; };\n  also-notify { 127.0.0.1 port ${peerNotify}; };\n};\n`
      : `zone "${ZONE}" {\n  type slave;\n  masters { 127.0.0.1 port 25453 key hdc-bind-xfer; };\n  file "${join(dir, "zone.db")}";\n};\n`;
  writeFileSync(join(dir, "local.conf"), local);
  if (role === "primary") {
    writeFileSync(
      join(dir, "zone.db"),
      `$TTL 60\n@ IN SOA ns.lab.example.invalid. hostmaster.lab.example.invalid. ( 1 60 60 60 60 )\n@ IN NS ns.lab.example.invalid.\nns IN A 127.0.0.1\n`,
    );
  }
  writeFileSync(
    join(dir, "named.conf"),
    `options {\n  directory "${dir}";\n  listen-on port ${port} { 127.0.0.1; };\n  listen-on-v6 { none; };\n  recursion no;\n  pid-file "${join(dir, "named.pid")}";\n  allow-query { any; };\n  dnssec-validation no;\n};\ninclude "${join(dir, "rndc.key")}";\ncontrols { inet 127.0.0.1 port ${rndcPort} allow { 127.0.0.1; } keys { "rndc-key"; }; };\ninclude "${join(dir, "tsig.key")}";\ninclude "${join(dir, "local.conf")}";\n`,
  );
}

describe.skipIf(!haveBind)("BIND TSIG rotation lab", () => {
  const root = mkdtempSync(join(tmpdir(), "bind-tsig-lab-"));
  const primaryDir = join(root, "primary");
  const secondaryDir = join(root, "secondary");

  afterAll(() => {
    sh(`rndc -c ${join(primaryDir, "rndc.conf")} stop || true`);
    sh(`rndc -c ${join(secondaryDir, "rndc.conf")} stop || true`);
    rmSync(root, { recursive: true, force: true });
  });

  it("rotates a real primary and secondary", async () => {
    writeLab(primaryDir, "primary", 25453, 29553, 25454);
    writeLab(secondaryDir, "secondary", 25454, 29554, 25453);
    chmodSync(join(primaryDir, "tsig.key"), 0o640);
    chmodSync(join(secondaryDir, "tsig.key"), 0o640);
    const pStart = sh(`named -c ${join(primaryDir, "named.conf")}`);
    const sStart = sh(`named -c ${join(secondaryDir, "named.conf")}`);
    expect(pStart.status, pStart.stderr).toBe(0);
    expect(sStart.status, sStart.stderr).toBe(0);

    const primary = localServer(primaryDir, "primary", 25453, 29553);
    const secondary = localServer(secondaryDir, "secondary", 25454, 29554);
    const vaultStore = { HDC_BIND_TSIG_KEY: OLD };
    const vault = {
      unlock: async () => "x",
      readSecrets: async () => ({ ...vaultStore }),
      setSecret: async (k, v) => {
        vaultStore[k] = v;
      },
      deleteSecret: async (k) => {
        delete vaultStore[k];
        return true;
      },
    };

    const transfer = (keyName, secret) => {
      const keyFile = join(root, "proof.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const r = sh(
        `dig +time=2 +tries=1 @127.0.0.1 -p 25453 -k ${keyFile} AXFR ${ZONE}`,
      );
      const text = `${r.stdout}\n${r.stderr}`;
      const failed = /Transfer failed|REFUSED|BADKEY|TSIG verify failure/i.test(text);
      return { ok: r.status === 0 && !failed && /\bSOA\b/.test(text), detail: "axfr" };
    };

    const nsupdate = (keyName, secret, label) => {
      const keyFile = join(root, "update.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const script = join(root, "update.txt");
      writeFileSync(
        script,
        `server 127.0.0.1 25453\nzone ${ZONE}\nupdate add ${label}.${ZONE} 60 A 127.0.0.9\nsend\n`,
      );
      return sh(`nsupdate -k ${keyFile} ${script}`);
    };

    await runBindTsigRotate({
      phase: "prepare",
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: { primary, secondary },
      waitMs: 8000,
      intervalMs: 250,
      transfer,
      log: () => {},
    });
    const pending = vaultStore.HDC_BIND_TSIG_KEY_NEXT;
    expect(pending).toBeTruthy();
    expect(secretForKey(readFileSync(primary.keyPath, "utf8"), "hdc-bind-xfer")).toBe(OLD);
    expect(nsupdate("hdc-bind-xfer", OLD, "oldphase").status).toBe(0);
    expect(nsupdate("hdc-bind-xfer-next", pending, "newphase").status).toBe(0);

    await runBindTsigRotate({
      phase: "prepare",
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: { primary, secondary },
      waitMs: 8000,
      intervalMs: 250,
      transfer,
      log: () => {},
    });
    expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);

    await runBindTsigRotate({
      phase: "retire",
      acmeUpdated: true,
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: { primary, secondary },
      waitMs: 8000,
      intervalMs: 250,
      transfer,
      log: () => {},
    });
    expect(vaultStore.HDC_BIND_TSIG_KEY).toBe(pending);
    expect(transfer("hdc-bind-xfer", OLD).ok).toBe(false);
    expect(nsupdate("hdc-bind-xfer", pending, "after").status).toBe(0);
    expect(nsupdate("hdc-bind-xfer", OLD, "oldafter").status).not.toBe(0);
    expect(sh(`stat -c %a ${primary.keyPath}`).stdout.trim()).toBe("640");
    expect(sh(`stat -c %a ${secondary.keyPath}`).stdout.trim()).toBe("640");
  }, 60000);

  it("rolls back a failed reload, a failed transfer, and a halfway stop", async () => {
    const failRoot = mkdtempSync(join(tmpdir(), "bind-tsig-fail-"));
    const pDir = join(failRoot, "primary");
    const sDir = join(failRoot, "secondary");
    writeLab(pDir, "primary", 25463, 29563, 25464);
    writeLab(sDir, "secondary", 25464, 29564, 25463);
    // writeLab hardcodes the primary port in the secondary masters line.
    writeFileSync(
      join(sDir, "local.conf"),
      readFileSync(join(sDir, "local.conf"), "utf8").replace("port 25453", "port 25463"),
    );
    expect(sh(`named -c ${join(pDir, "named.conf")}`).status).toBe(0);
    expect(sh(`named -c ${join(sDir, "named.conf")}`).status).toBe(0);
    const primary = localServer(pDir, "primary", 25463, 29563);
    const secondary = localServer(sDir, "secondary", 25464, 29564);
    const vaultStore = { HDC_BIND_TSIG_KEY: OLD };
    const vault = {
      unlock: async () => "x",
      readSecrets: async () => ({ ...vaultStore }),
      setSecret: async (k, v) => {
        vaultStore[k] = v;
      },
      deleteSecret: async (k) => {
        delete vaultStore[k];
        return true;
      },
    };
    const transfer = (keyName, secret) => {
      const keyFile = join(failRoot, "proof.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const r = sh(`dig +time=2 +tries=1 @127.0.0.1 -p 25463 -k ${keyFile} AXFR ${ZONE}`);
      const text = `${r.stdout}\n${r.stderr}`;
      const failed = /Transfer failed|REFUSED|BADKEY|TSIG verify failure/i.test(text);
      return { ok: r.status === 0 && !failed && /\bSOA\b/.test(text), detail: "axfr" };
    };
    const originalPrimary = readFileSync(primary.localPath, "utf8");
    const originalSecondary = readFileSync(secondary.localPath, "utf8");

    const failReloadOnce = (server) => {
      const flag = join(failRoot, `${server.label}-reload-fail`);
      writeFileSync(flag, "1");
      const real = server.reloadCmd;
      server.reloadCmd = `if [ -f ${flag} ]; then rm -f ${flag}; exit 1; fi; ${real}`;
    };

    try {
      failReloadOnce(primary);
      await expect(
        runBindTsigRotate({
          phase: "prepare",
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          waitMs: 2000,
          intervalMs: 200,
          transfer,
          log: () => {},
        }),
      ).rejects.toThrow(/rndc reload failed on primary/);
      expect(readFileSync(primary.localPath, "utf8")).toBe(originalPrimary);
      expect(transfer("hdc-bind-xfer", OLD).ok).toBe(true);
      const pending = vaultStore.HDC_BIND_TSIG_KEY_NEXT;

      failReloadOnce(secondary);
      await expect(
        runBindTsigRotate({
          phase: "prepare",
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          waitMs: 2000,
          intervalMs: 200,
          transfer,
          log: () => {},
        }),
      ).rejects.toThrow(/rndc reload failed on secondary/);
      expect(readFileSync(secondary.localPath, "utf8")).toBe(originalSecondary);
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);

      await expect(
        runBindTsigRotate({
          phase: "prepare",
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          waitMs: 400,
          intervalMs: 100,
          transfer: () => ({ ok: false, detail: "forced transfer failure" }),
          log: () => {},
        }),
      ).rejects.toThrow(/signed zone transfer with the new key failed/);
      expect(readFileSync(primary.localPath, "utf8")).toBe(originalPrimary);
      expect(transfer("hdc-bind-xfer", OLD).ok).toBe(true);

      const realUpload = secondary.upload;
      let uploads = 0;
      secondary.upload = (path, content) => {
        uploads += 1;
        if (uploads === 1) throw new Error("halfway stop");
        realUpload(path, content);
      };
      await expect(
        runBindTsigRotate({
          phase: "prepare",
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          waitMs: 2000,
          intervalMs: 200,
          transfer,
          log: () => {},
        }),
      ).rejects.toThrow(/halfway stop/);
      secondary.upload = realUpload;
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);

      await runBindTsigRotate({
        phase: "prepare",
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: { primary, secondary },
        waitMs: 8000,
        intervalMs: 250,
        transfer,
        log: () => {},
      });
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);
      expect(transfer("hdc-bind-xfer-next", pending).ok).toBe(true);
    } finally {
      sh(`rndc -c ${join(pDir, "rndc.conf")} stop || true`);
      sh(`rndc -c ${join(sDir, "rndc.conf")} stop || true`);
      rmSync(failRoot, { recursive: true, force: true });
    }
  }, 90000);
});
