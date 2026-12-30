import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertDeploySafeForLiveKeys,
  proveDnsUpdate,
  proveSecondaryRetransfer,
  renderTsigKeyFile,
  runBindTsigRotate,
  secretForKey,
} from "./bind-tsig-rotate.mjs";
import { checkAcmeCredentialFiles, runBindTsigAcme } from "./bind-tsig-acme.mjs";
import { mkdirSync as mkdirSyncFs } from "node:fs";

/** PATH without /usr/sbin, so the lab must call BIND tools by absolute path. */
const LAB_PATH = "/usr/bin:/bin";

/**
 * @param {string} name
 */
function bindTool(name) {
  for (const dir of ["/usr/sbin", "/usr/bin", "/sbin", "/bin"]) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  return "";
}

const NAMED = bindTool("named");
const RNDC = bindTool("rndc");
const NAMED_CHECKCONF = bindTool("named-checkconf");
const DIG = bindTool("dig");
const NSUPDATE = bindTool("nsupdate");
const missingBind = [
  ["named", NAMED],
  ["rndc", RNDC],
  ["named-checkconf", NAMED_CHECKCONF],
  ["dig", DIG],
  ["nsupdate", NSUPDATE],
]
  .filter(([, path]) => !path)
  .map(([name]) => name);
const namedBin = NAMED ? spawnSync(NAMED, ["-v"], { encoding: "utf8" }) : { status: 1, stderr: "named not found" };
const haveBind = missingBind.length === 0 && namedBin.status === 0;
if (!haveBind) {
  const why = missingBind.length
    ? `missing ${missingBind.join(", ")} under /usr/sbin, /usr/bin, /sbin, or /bin`
    : `${NAMED} -v failed: ${String(namedBin.stderr || namedBin.stdout || "no output").trim()}`;
  console.error(`BIND TSIG lab skipped: ${why}`);
}

const OLD = Buffer.from("old-lab-tsig-secret-old-lab-tsig").toString("base64");
const ZONE = "lab.example.invalid";

/**
 * @param {string} cmd
 */
function sh(cmd) {
  return spawnSync("bash", ["-lc", cmd], {
    encoding: "utf8",
    env: { ...process.env, PATH: LAB_PATH },
  });
}

/**
 * Point bare BIND tool names at absolute paths. The lab PATH omits /usr/sbin.
 * @param {string} cmd
 */
function labCmd(cmd) {
  return String(cmd)
    .replace(/(^|[\s"'=])rndc\b/g, `$1${RNDC}`)
    .replace(/(^|[\s"'=])named-checkconf\b/g, `$1${NAMED_CHECKCONF}`)
    .replace(/(^|[\s"'=])named\b/g, `$1${NAMED}`)
    .replace(/(^|[\s"'=])nsupdate\b/g, `$1${NSUPDATE}`)
    .replace(/(^|[\s"'=])dig\b/g, `$1${DIG}`);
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
    reloadCmd: `${RNDC} -c ${join(dir, "rndc.conf")} reload`,
    checkCmd: `${NAMED_CHECKCONF} ${join(dir, "named.conf")}`,
    exec: {
      run(cmd) {
        const r = sh(labCmd(cmd));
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
    sh(`${RNDC} -c ${join(primaryDir, "rndc.conf")} stop || true`);
    sh(`${RNDC} -c ${join(secondaryDir, "rndc.conf")} stop || true`);
    rmSync(root, { recursive: true, force: true });
  });

  it("rotates a real primary and secondary", async () => {
    writeLab(primaryDir, "primary", 25453, 29553, 25454);
    writeLab(secondaryDir, "secondary", 25454, 29554, 25453);
    chmodSync(join(primaryDir, "tsig.key"), 0o640);
    chmodSync(join(secondaryDir, "tsig.key"), 0o640);
    const pStart = sh(`${NAMED} -c ${join(primaryDir, "named.conf")}`);
    const sStart = sh(`${NAMED} -c ${join(secondaryDir, "named.conf")}`);
    expect(pStart.status, pStart.stderr).toBe(0);
    expect(sStart.status, sStart.stderr).toBe(0);

    const primary = localServer(primaryDir, "primary", 25453, 29553);
    const secondary = localServer(secondaryDir, "secondary", 25454, 29554);
    const vaultStore = { HDC_BIND_TSIG_KEY: OLD };
    const vault = {
      unlock: async () => "x",
      readSecrets: async () => ({ ...vaultStore }),
      getSecret: async (k) => vaultStore[k] ?? "",
      setSecretConfirmed: async (k, v) => {
        vaultStore[k] = v;
      },
      deleteSecret: async (k) => {
        delete vaultStore[k];
        return { vaultwarden: true, local: true };
      },
    };

    const transfer = (keyName, secret) => {
      const keyFile = join(root, "proof.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const r = sh(
        `${DIG} +time=2 +tries=1 @127.0.0.1 -p 25453 -k ${keyFile} AXFR ${ZONE}`,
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
      return sh(`${NSUPDATE} -k ${keyFile} ${script}`);
    };
    const proveUpdate = (keyName, secret) =>
      proveDnsUpdate({
        exec: primary.exec,
        upload: primary.upload,
        server: "127.0.0.1",
        port: 25453,
        zone: ZONE,
        keyName,
        secret,
      });
    const retransfer = async () => {
      const realNow = Date.now;
      Date.now = () => realNow() + 30_000;
      try {
        return await proveSecondaryRetransfer({
          primaryExec: primary.exec,
          secondaryExec: secondary.exec,
          primaryHost: "127.0.0.1",
          primaryPort: 25453,
          zone: ZONE,
          retransferCmd: `${RNDC} -c ${join(secondaryDir, "rndc.conf")} retransfer`,
          zonestatusCmd: `${RNDC} -c ${join(secondaryDir, "rndc.conf")} zonestatus`,
          waitMs: 8000,
          intervalMs: 200,
        });
      } finally {
        Date.now = realNow;
      }
    };

    await runBindTsigRotate({
      phase: "prepare",
      vault,
      vaultKey: "HDC_BIND_TSIG_KEY",
      servers: { primary, secondary },
      waitMs: 8000,
      intervalMs: 250,
      transfer,
      proveUpdate,
      retransfer,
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
      proveUpdate,
      retransfer,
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
      retransfer,
      checkAcme: () => ({ ok: true, problems: [] }),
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
    expect(sh(`${NAMED} -c ${join(pDir, "named.conf")}`).status).toBe(0);
    expect(sh(`${NAMED} -c ${join(sDir, "named.conf")}`).status).toBe(0);
    const primary = localServer(pDir, "primary", 25463, 29563);
    const secondary = localServer(sDir, "secondary", 25464, 29564);
    const vaultStore = { HDC_BIND_TSIG_KEY: OLD };
    const vault = {
      unlock: async () => "x",
      readSecrets: async () => ({ ...vaultStore }),
      getSecret: async (k) => vaultStore[k] ?? "",
      setSecretConfirmed: async (k, v) => {
        vaultStore[k] = v;
      },
      deleteSecret: async (k) => {
        delete vaultStore[k];
        return { vaultwarden: true, local: true };
      },
    };
    const transfer = (keyName, secret) => {
      const keyFile = join(failRoot, "proof.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const r = sh(`${DIG} +time=2 +tries=1 @127.0.0.1 -p 25463 -k ${keyFile} AXFR ${ZONE}`);
      const text = `${r.stdout}\n${r.stderr}`;
      const failed = /Transfer failed|REFUSED|BADKEY|TSIG verify failure/i.test(text);
      return { ok: r.status === 0 && !failed && /\bSOA\b/.test(text), detail: "axfr" };
    };
    const originalPrimary = readFileSync(primary.localPath, "utf8");
    const originalSecondary = readFileSync(secondary.localPath, "utf8");
    const proveUpdate = (keyName, secret) =>
      proveDnsUpdate({
        exec: primary.exec,
        upload: primary.upload,
        server: "127.0.0.1",
        port: 25463,
        zone: ZONE,
        keyName,
        secret,
      });
    const retransfer = () =>
      proveSecondaryRetransfer({
        primaryExec: primary.exec,
        secondaryExec: secondary.exec,
        primaryHost: "127.0.0.1",
        primaryPort: 25463,
        zone: ZONE,
        retransferCmd: `${RNDC} -c ${join(sDir, "rndc.conf")} retransfer`,
        zonestatusCmd: `${RNDC} -c ${join(sDir, "rndc.conf")} zonestatus`,
        waitMs: 8000,
        intervalMs: 200,
      });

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
          proveUpdate: () => {},
          retransfer,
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
          proveUpdate: () => {},
          retransfer,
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
          proveUpdate: () => {},
          retransfer,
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
          proveUpdate: () => {},
          retransfer,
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
        proveUpdate,
        retransfer,
        log: () => {},
      });
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);
      expect(transfer("hdc-bind-xfer-next", pending).ok).toBe(true);
    } finally {
      sh(`${RNDC} -c ${join(pDir, "rndc.conf")} stop || true`);
      sh(`${RNDC} -c ${join(sDir, "rndc.conf")} stop || true`);
      rmSync(failRoot, { recursive: true, force: true });
    }
  }, 90000);

  it("covers retire rollback, vault failure, live mismatch, ACME files, and a second rotation", async () => {
    const root2 = mkdtempSync(join(tmpdir(), "bind-tsig-more-"));
    const pDir = join(root2, "primary");
    const sDir = join(root2, "secondary");
    const credRoot = join(root2, "letsencrypt");
    writeLab(pDir, "primary", 25473, 29573, 25474);
    writeLab(sDir, "secondary", 25474, 29574, 25473);
    writeFileSync(
      join(sDir, "local.conf"),
      readFileSync(join(sDir, "local.conf"), "utf8").replace("port 25453", "port 25473"),
    );
    expect(sh(`${NAMED} -c ${join(pDir, "named.conf")}`).status).toBe(0);
    expect(sh(`${NAMED} -c ${join(sDir, "named.conf")}`).status).toBe(0);
    const primary = localServer(pDir, "primary", 25473, 29573);
    const secondary = localServer(sDir, "secondary", 25474, 29574);
    const vaultStore = { HDC_BIND_TSIG_KEY: OLD };
    let failSave = "";
    const vault = {
      unlock: async () => "x",
      getSecret: async (k) => vaultStore[k] ?? "",
      readSecrets: async () => ({ ...vaultStore }),
      setSecretConfirmed: async (k, v) => {
        if (failSave && k === failSave) throw new Error(`vault save failed for ${k}`);
        vaultStore[k] = v;
      },
      deleteSecret: async (k) => {
        delete vaultStore[k];
        return { vaultwarden: true, local: true };
      },
    };
    const transfer = (keyName, secret) => {
      const keyFile = join(root2, "proof.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const r = sh(`${DIG} +time=2 +tries=1 @127.0.0.1 -p 25473 -k ${keyFile} AXFR ${ZONE}`);
      const text = `${r.stdout}\n${r.stderr}`;
      const failed = /Transfer failed|REFUSED|BADKEY|TSIG verify failure/i.test(text);
      return { ok: r.status === 0 && !failed && /\bSOA\b/.test(text), detail: "axfr" };
    };
    const nsupdate = (keyName, secret, label) => {
      const keyFile = join(root2, "update.key");
      writeFileSync(keyFile, renderTsigKeyFile([{ name: keyName, secret }]), { mode: 0o600 });
      const script = join(root2, "update.txt");
      writeFileSync(script, `server 127.0.0.1 25473\nzone ${ZONE}\nupdate add ${label}.${ZONE} 60 A 127.0.0.8\nsend\n`);
      return sh(`${NSUPDATE} -k ${keyFile} ${script}`);
    };
    const retransfer = () =>
      proveSecondaryRetransfer({
        primaryExec: primary.exec,
        secondaryExec: secondary.exec,
        primaryHost: "127.0.0.1",
        primaryPort: 25473,
        zone: ZONE,
        retransferCmd: `${RNDC} -c ${join(sDir, "rndc.conf")} retransfer`,
        zonestatusCmd: `${RNDC} -c ${join(sDir, "rndc.conf")} zonestatus`,
        waitMs: 8000,
        intervalMs: 200,
      });
    const proveUpdate = (keyName, secret) =>
      proveDnsUpdate({
        exec: primary.exec,
        upload: primary.upload,
        server: "127.0.0.1",
        port: 25473,
        zone: ZONE,
        keyName,
        secret,
      });
    const localHost = (label) => ({
      label,
      exec: {
        run(cmd) {
          const r = sh(cmd);
          return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        },
      },
      upload(path, content) {
        writeFileSync(path, content, { mode: 0o600 });
      },
    });

    try {
      const liveOnly = Buffer.from("live-only-tsig-secret-live-only!!").toString("base64");
      writeFileSync(primary.keyPath, renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: liveOnly }]), { mode: 0o640 });
      writeFileSync(secondary.keyPath, renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: liveOnly }]), { mode: 0o640 });
      expect(sh(`${RNDC} -c ${join(pDir, "rndc.conf")} reload`).status).toBe(0);
      expect(sh(`${RNDC} -c ${join(sDir, "rndc.conf")} reload`).status).toBe(0);
      await runBindTsigRotate({
        phase: "prepare",
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: { primary, secondary },
        waitMs: 8000,
        intervalMs: 250,
        transfer,
        proveUpdate,
        retransfer,
        log: () => {},
      });
      expect(secretForKey(readFileSync(primary.keyPath, "utf8"), "hdc-bind-xfer")).toBe(liveOnly);
      expect(transfer("hdc-bind-xfer", liveOnly).ok).toBe(true);
      // Return to the original secret so the rest of the rotation starts from a known key.
      writeFileSync(
        primary.keyPath,
        renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: OLD }]),
        { mode: 0o640 },
      );
      writeFileSync(
        secondary.keyPath,
        renderTsigKeyFile([{ name: "hdc-bind-xfer", secret: OLD }]),
        { mode: 0o640 },
      );
      writeFileSync(
        primary.localPath,
        readFileSync(primary.localPath, "utf8").replaceAll("hdc-bind-xfer-next", "hdc-bind-xfer"),
      );
      writeFileSync(
        secondary.localPath,
        readFileSync(secondary.localPath, "utf8").replace("key hdc-bind-xfer-next", "key hdc-bind-xfer"),
      );
      delete vaultStore.HDC_BIND_TSIG_KEY_NEXT;
      expect(sh(`${RNDC} -c ${join(pDir, "rndc.conf")} reload`).status).toBe(0);
      expect(sh(`${RNDC} -c ${join(sDir, "rndc.conf")} reload`).status).toBe(0);

      failSave = "HDC_BIND_TSIG_KEY_NEXT";
      await expect(
        runBindTsigRotate({
          phase: "prepare",
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          transfer,
          proveUpdate: () => {},
          log: () => {},
        }),
      ).rejects.toThrow(/vault save failed/);
      expect(secretForKey(readFileSync(primary.keyPath, "utf8"), "hdc-bind-xfer-next")).toBe("");
      failSave = "";

      await runBindTsigRotate({
        phase: "prepare",
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: { primary, secondary },
        waitMs: 8000,
        intervalMs: 250,
        transfer,
        proveUpdate,
        retransfer,
        log: () => {},
      });
      const pending = vaultStore.HDC_BIND_TSIG_KEY_NEXT;

      mkdirSyncFs(join(credRoot, "renewal"), { recursive: true });
      const credA = join(credRoot, "hdc-dns-rfc2136.ini");
      const credB = join(credRoot, "hdc-dns-rfc2136-lab.ini");
      writeFileSync(credA, `dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = ${OLD}\n`, { mode: 0o600 });
      writeFileSync(credB, `dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = ${OLD}\n`, { mode: 0o600 });
      writeFileSync(join(credRoot, "renewal", "lab.conf"), `dns_rfc2136_credentials = ${credB}\n`);
      const hosts = [localHost("standin-a")];
      await runBindTsigAcme({ hosts, secret: pending, credRoot, log: () => {} });
      expect(readFileSync(credA, "utf8")).toContain("hdc-bind-xfer-next");
      expect(readFileSync(credA, "utf8")).not.toContain(OLD);

      writeFileSync(credB, `dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = ${OLD}\n`, { mode: 0o600 });
      await expect(
        runBindTsigRotate({
          phase: "retire",
          acmeUpdated: true,
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          transfer,
          checkAcme: (expect) => checkAcmeCredentialFiles({ hosts, credRoot, ...expect }),
          log: () => {},
        }),
      ).rejects.toThrow(/old TSIG secret|does not/);

      await runBindTsigAcme({ hosts, secret: pending, credRoot, log: () => {} });
      const realReload = secondary.reloadCmd;
      const flag = join(root2, "retire-fail");
      writeFileSync(flag, "1");
      secondary.reloadCmd = `if [ -f ${flag} ]; then rm -f ${flag}; exit 1; fi; ${realReload}`;
      await expect(
        runBindTsigRotate({
          phase: "retire",
          acmeUpdated: true,
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          waitMs: 4000,
          intervalMs: 200,
          transfer,
          checkAcme: (expect) => checkAcmeCredentialFiles({ hosts, credRoot, ...expect }),
          log: () => {},
        }),
      ).rejects.toThrow(/rndc reload failed on secondary/);
      secondary.reloadCmd = realReload;
      expect(nsupdate("hdc-bind-xfer-next", pending, "afterfail").status).toBe(0);
      expect(secretForKey(readFileSync(primary.keyPath, "utf8"), "hdc-bind-xfer")).toBe(OLD);

      failSave = "HDC_BIND_TSIG_KEY";
      await expect(
        runBindTsigRotate({
          phase: "retire",
          acmeUpdated: true,
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          waitMs: 8000,
          intervalMs: 250,
          transfer,
          retransfer,
          checkAcme: (expect) => checkAcmeCredentialFiles({ hosts, credRoot, ...expect }),
          log: () => {},
        }),
      ).rejects.toThrow(/vault save failed/);
      expect(vaultStore.HDC_BIND_TSIG_KEY).toBe(OLD);
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBe(pending);
      expect(nsupdate("hdc-bind-xfer-next", pending, "aftervault").status).toBe(0);
      failSave = "";

      await runBindTsigRotate({
        phase: "retire",
        acmeUpdated: true,
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: { primary, secondary },
        waitMs: 8000,
        intervalMs: 250,
        transfer,
        retransfer,
        checkAcme: (expect) => checkAcmeCredentialFiles({ hosts, credRoot, ...expect }),
        log: () => {},
      });
      expect(vaultStore.HDC_BIND_TSIG_KEY).toBe(pending);
      expect(readFileSync(credA, "utf8")).toContain("hdc-bind-xfer-next");
      const stillNext = checkAcmeCredentialFiles({ hosts, credRoot, expectName: "hdc-bind-xfer" });
      expect(stillNext.ok).toBe(false);
      expect(() =>
        assertDeploySafeForLiveKeys({
          servers: [
            { label: "primary", exec: primary.exec, keyPath: primary.keyPath },
            { label: "secondary", exec: secondary.exec, keyPath: secondary.keyPath },
          ],
          acmeCanonical: stillNext.ok,
        }),
      ).toThrow(/hdc-bind-xfer-next/);

      await expect(
        runBindTsigRotate({
          phase: "prepare",
          vault,
          vaultKey: "HDC_BIND_TSIG_KEY",
          servers: { primary, secondary },
          transfer,
          proveUpdate: () => {},
          log: () => {},
        }),
      ).rejects.toThrow(/refusing prepare/);

      writeFileSync(credA, `dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = ${pending}\n`, { mode: 0o600 });
      writeFileSync(credB, `dns_rfc2136_name = hdc-bind-xfer\ndns_rfc2136_secret = ${pending}\n`, { mode: 0o600 });
      const canonical = checkAcmeCredentialFiles({ hosts, credRoot, expectName: "hdc-bind-xfer" });
      expect(canonical.ok).toBe(true);
      expect(() =>
        assertDeploySafeForLiveKeys({
          servers: [
            { label: "primary", exec: primary.exec, keyPath: primary.keyPath },
            { label: "secondary", exec: secondary.exec, keyPath: secondary.keyPath },
          ],
          acmeCanonical: canonical.ok,
        }),
      ).not.toThrow();
      await runBindTsigRotate({
        phase: "prepare",
        acmeCanonical: canonical.ok,
        vault,
        vaultKey: "HDC_BIND_TSIG_KEY",
        servers: { primary, secondary },
        waitMs: 8000,
        intervalMs: 250,
        transfer,
        proveUpdate,
        retransfer,
        log: () => {},
      });
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).toBeTruthy();
      expect(vaultStore.HDC_BIND_TSIG_KEY_NEXT).not.toBe(pending);
    } finally {
      sh(`${RNDC} -c ${join(pDir, "rndc.conf")} stop || true`);
      sh(`${RNDC} -c ${join(sDir, "rndc.conf")} stop || true`);
      rmSync(root2, { recursive: true, force: true });
    }
  }, 120000);
});
