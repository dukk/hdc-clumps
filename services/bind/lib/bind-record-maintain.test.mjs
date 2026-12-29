import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runBindRecordMaintain } from "./bind-record-maintain.mjs";
import { READ_CHUNK, UPLOAD_CHUNK, WINDOWS_COMMAND_LINE_LIMIT } from "./bind-record-upload.mjs";
import { parseZoneFile } from "./bind-zonefile.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ZONE = "example.invalid";
const LIVE = `$TTL 3600
@ IN SOA ns.example.invalid. hostmaster.example.invalid. (
  2026010101 ; serial
  3600
  1800
  604800
  86400 )
@ IN NS ns.example.invalid.
ns IN A 192.0.2.2
intranet 3600 IN A 192.0.2.50
projects 3600 IN CNAME waf.example.invalid.
other 3600 IN A 192.0.2.9
`;

/**
 * Stand-in for remote named-checkzone when the unit-test runner has no BIND.
 * @param {string} text
 * @param {boolean} dump
 */
function fakeNamedCheckzone(text, dump) {
  try {
    const parsed = parseZoneFile(text, ZONE);
    if (!parsed.soa) {
      return { status: 1, stdout: "", stderr: "zone has no SOA" };
    }
    if (!dump) return { status: 0, stdout: "OK\n", stderr: "" };
    const lines = parsed.records.map((rec) => {
      const owner = rec.ownerAbs ? `${rec.ownerAbs}.` : ".";
      const ttl = rec.ttl ?? 0;
      return `${owner} ${ttl} IN ${rec.type} ${rec.rdata}`;
    });
    return { status: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { status: 1, stdout: "", stderr: detail };
  }
}

const ns = {
  primaryNs: "bind-a.hdc.example.invalid.",
  secondaryNs: "bind-b.hdc.example.invalid.",
  primaryIp: "192.0.2.2",
  secondaryIp: "192.0.2.3",
  hostmaster: "hostmaster.hdc.example.invalid",
};

const zoneDefinitions = {
  [ZONE]: {
    zone_type: "forward",
    records: [
      { type: "NS", name: "projects", data: "elly.ns.cloudflare.com.", ttl: 3600 },
      { type: "NS", name: "projects", data: "rodrigo.ns.cloudflare.com.", ttl: 3600 },
    ],
  },
};

/**
 * In-memory SSH stand-in. Records every command so tests can prove skipped steps.
 * @param {object} [opts]
 */
function fakeHost(opts = {}) {
  /** @type {Record<string, string>} */
  const files = {
    "/var/lib/bind/zones/example_invalid.zone": opts.zoneText ?? LIVE,
  };
  if (opts.journal) files["/var/lib/bind/zones/example_invalid.zone.jnl"] = "journal";
  /** @type {string[]} */
  const commands = [];
  let serial = opts.serial ?? "2026010101";
  let frozen = false;
  let reloadAttempts = 0;
  let soaQueriesAfterReload = 0;
  let pendingSerial = null;
  const records = opts.records ?? ["waf.example.invalid."];
  const host = {
    label: opts.label ?? "fake",
    commands,
    files,
    get serial() {
      return serial;
    },
    get frozen() {
      return frozen;
    },
    setSerial(v) {
      serial = v;
    },
    run(cmd) {
      commands.push(cmd);
      if (opts.throwOnUpload && (/base64 -d/.test(cmd) || /printf %s /.test(cmd))) {
        throw new Error("ssh helper failed during upload");
      }
      if (opts.failUpload && (/base64 -d/.test(cmd) || /printf %s /.test(cmd))) {
        return { status: 1, stdout: "", stderr: "upload failed" };
      }
      if (opts.failReload && /rndc (reload|thaw)/.test(cmd) && !cmd.includes("freeze")) {
        reloadAttempts += 1;
        if (reloadAttempts === 1) {
          return { status: 1, stdout: "", stderr: "reload failed" };
        }
      }
      if (cmd.includes("FILE_OK") || cmd.includes("JNL_")) {
        const path = "/var/lib/bind/zones/example_invalid.zone";
        const jnl = `${path}.jnl`;
        const out = [
          files[path] != null ? "FILE_OK" : "FILE_MISSING",
          files[jnl] != null ? "JNL_YES" : "JNL_NO",
          "bind:bind 644",
        ].join("\n");
        return { status: 0, stdout: out, stderr: "" };
      }
      if (cmd.startsWith("rndc zonestatus")) {
        return {
          status: 0,
          stdout: opts.dynamic ? "type: master\ndynamic: yes\n" : "type: master\n",
          stderr: "",
        };
      }
      if (cmd.startsWith("sha256sum ")) {
        const path = cmd.match(/sha256sum '([^']+)'/)?.[1];
        const text = path ? files[path] ?? "" : "";
        const hex = opts.badChecksum && path?.includes(".hdc-new.")
          ? "0".repeat(64)
          : createHash("sha256").update(text, "utf8").digest("hex");
        return { status: 0, stdout: `${hex}  ${path}\n`, stderr: "" };
      }
      if (cmd.startsWith("wc -c ")) {
        const path = cmd.match(/wc -c < '([^']+)'/)?.[1];
        const text = path ? files[path] ?? "" : "";
        return { status: 0, stdout: `${Buffer.byteLength(text, "utf8")}\n`, stderr: "" };
      }
      if (cmd.startsWith("dd ")) {
        const path = cmd.match(/dd if='([^']+)'/)?.[1];
        const bs = Number(cmd.match(/bs=(\d+)/)?.[1] ?? READ_CHUNK);
        const skip = Number(cmd.match(/skip=(\d+)/)?.[1] ?? 0);
        const buf = Buffer.from(path ? files[path] ?? "" : "", "utf8");
        const slice = buf.subarray(skip * bs, skip * bs + bs);
        const b64 = slice.toString("base64");
        const stdout = opts.crlfRead ? b64.replace(/(.{16})/g, "$1\r\n") : b64;
        return { status: 0, stdout, stderr: "" };
      }
      if (cmd.startsWith("named-journalprint")) {
        return { status: 0, stdout: opts.journalPending ? "pending update\n" : "", stderr: "" };
      }
      if (cmd.startsWith("rndc freeze")) {
        frozen = true;
        delete files["/var/lib/bind/zones/example_invalid.zone.jnl"];
        return { status: 0, stdout: "frozen\n", stderr: "" };
      }
      if (cmd.startsWith("rndc thaw") || cmd.startsWith("rndc reload")) {
        frozen = false;
        const text = files["/var/lib/bind/zones/example_invalid.zone"] ?? "";
        const m =
          text.match(/SOA[\s\S]*?\(\s*(\d+)/i) ||
          text.match(/SOA\s+\S+\s+\S+\s+(\d+)/i);
        if (opts.neverReload) {
          return { status: 0, stdout: "zone reload queued\n", stderr: "" };
        }
        if (opts.delayReload && m) {
          pendingSerial = m[1];
          soaQueriesAfterReload = 0;
          return { status: 0, stdout: "zone reload queued\n", stderr: "" };
        }
        if (m) serial = m[1];
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
      if (cmd.includes(": > ") && cmd.includes(".b64")) {
        const path = cmd.match(/: > '([^']+)'/)?.[1];
        if (path) files[path] = "";
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("printf %s ")) {
        const m = cmd.match(/printf %s '([A-Za-z0-9+/=]*)' >> '([^']+)'/);
        if (m) files[m[2]] = `${files[m[2]] ?? ""}${m[1]}`;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("base64 -d ") && cmd.includes(".b64")) {
        const src = cmd.match(/base64 -d '([^']+)'/)?.[1];
        const dest = cmd.match(/> '([^']+)'/)?.[1];
        if (src && dest) files[dest] = Buffer.from(files[src] ?? "", "base64").toString("utf8");
        if (src) delete files[src];
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("base64 -d >") || (cmd.includes("echo ") && cmd.includes("base64 -d"))) {
        const b64 = cmd.match(/echo '([^']+)'/)?.[1] ?? "";
        const path = cmd.match(/> '([^']+)'/)?.[1];
        files[path] = Buffer.from(b64, "base64").toString("utf8");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("named-checkzone")) {
        const dump = cmd.includes(" -D ");
        const path = cmd.match(/'([^']+)'\s*$/)?.[1];
        const text = path ? files[path] ?? "" : "";
        const r = spawnSync("named-checkzone", dump ? ["-D", ZONE, "-"] : [ZONE, "-"], {
          input: text,
          encoding: "utf8",
        });
        // GitHub's test runner has no BIND tools. The fake host still has to
        // answer the remote named-checkzone the maintain path runs over SSH.
        if (r.error && /** @type {NodeJS.ErrnoException} */ (r.error).code === "ENOENT") {
          return fakeNamedCheckzone(text, dump);
        }
        return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      }
      if (cmd.startsWith("cp -a ")) {
        const m = cmd.match(/cp -a '([^']+)' '([^']+)'/);
        if (m) files[m[2]] = files[m[1]];
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("mv -f ")) {
        const m = cmd.match(/mv -f '([^']+)' '([^']+)'/);
        if (m) {
          files[m[2]] = files[m[1]];
          delete files[m[1]];
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("rm -f ")) {
        for (const path of [...cmd.matchAll(/'([^']+)'/g)].map((m) => m[1])) {
          delete files[path];
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("dig +short SOA")) {
        if (pendingSerial != null) {
          soaQueriesAfterReload += 1;
          if (soaQueriesAfterReload >= 3) {
            serial = pendingSerial;
            pendingSerial = null;
          }
        }
        return {
          status: 0,
          stdout: `ns.example.invalid. hostmaster.example.invalid. ${serial} 3600 1800 604800 86400\n`,
          stderr: "",
        };
      }
      if (cmd.includes("dig +short") && cmd.includes(" NS ")) {
        const current = files["/var/lib/bind/zones/example_invalid.zone"] ?? "";
        const nsLines = [...current.matchAll(/projects\s+\d+\s+IN\s+NS\s+(\S+)/g)].map((m) => m[1]);
        return { status: 0, stdout: `${(nsLines.length ? nsLines : records).join("\n")}\n`, stderr: "" };
      }
      if (cmd.includes("if [ -f ")) {
        const m = cmd.match(/if \[ -f '([^']+)' \]/);
        if (m && files[m[1]] != null) {
          const dest = cmd.match(/cp -a '([^']+)' '([^']+)'/);
          if (dest) files[dest[2]] = files[dest[1]];
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 1, stdout: "missing-backup", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  return host;
}

function baseOpts(primary, secondary) {
  return {
    primaryExec: primary,
    secondaryExec: secondary,
    zone: ZONE,
    name: "projects",
    zoneIds: [ZONE],
    zoneDefinitions,
    ns,
    dateSerial: "2026122901",
    secondaryWaitMs: 20,
    secondaryIntervalMs: 5,
    primaryWaitMs: 80,
    primaryIntervalMs: 10,
    nowStamp: () => "TESTSTAMP",
    log: () => {},
  };
}

describe("bind-record-maintain", () => {
  it("dry-run writes nothing and prints before/after", async () => {
    const primary = fakeHost({ dynamic: true });
    const logs = [];
    const result = await runBindRecordMaintain({
      ...baseOpts(primary, fakeHost({ label: "sec" })),
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(result.dry_run).toBe(true);
    expect(result.changed).toBe(true);
    expect(logs.join("\n")).toMatch(/before:/);
    expect(logs.join("\n")).toMatch(/after:/);
    expect(logs.join("\n")).toMatch(/wrote nothing/);
    const writes = primary.commands.filter((c) =>
      /rndc freeze|rndc thaw|rndc reload|base64 -d|printf %s |mv -f|cp -a|rm -f|> /.test(c),
    );
    expect(writes).toEqual([]);
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toBe(LIVE);
  });

  it("updates only the owner, bumps serial, and waits for the secondary", async () => {
    const primary = fakeHost({ dynamic: true, journal: true });
    const secondary = fakeHost({ label: "secondary", serial: "2026010101" });
    const origRun = secondary.run.bind(secondary);
    secondary.run = (cmd) => {
      if (cmd.includes("dig +short")) {
        secondary.setSerial(primary.serial);
        secondary.files["/var/lib/bind/zones/example_invalid.zone"] =
          primary.files["/var/lib/bind/zones/example_invalid.zone"];
      }
      return origRun(cmd);
    };
    const result = await runBindRecordMaintain(baseOpts(primary, secondary));
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.new_serial).toBe("2026122901");
    const text = primary.files["/var/lib/bind/zones/example_invalid.zone"];
    expect(text).toContain("elly.ns.cloudflare.com.");
    expect(text).toContain("intranet 3600 IN A 192.0.2.50");
    expect(text).toContain("other 3600 IN A 192.0.2.9");
    expect(text).not.toContain("CNAME waf.example.invalid.");
    expect(primary.commands.some((c) => c.startsWith("rndc freeze"))).toBe(true);
    expect(primary.commands.some((c) => c.startsWith("rndc thaw"))).toBe(true);
    expect(primary.commands.some((c) => /guest|dnscrypt|apt-get|clamav|passwd|resize/.test(c))).toBe(false);
  });

  it("leaves the serial unchanged when live records already match", async () => {
    const matching = LIVE.replace(
      "projects 3600 IN CNAME waf.example.invalid.",
      "projects 3600 IN NS elly.ns.cloudflare.com.\nprojects 3600 IN NS rodrigo.ns.cloudflare.com.",
    );
    const primary = fakeHost({ zoneText: matching, dynamic: true });
    const result = await runBindRecordMaintain(baseOpts(primary, null));
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.new_serial).toBe("2026010101");
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toBe(matching);
    expect(primary.commands.some((c) => /base64 -d|printf %s |mv -f/.test(c))).toBe(false);
  });

  it("refuses dry-run when the journal has pending updates", async () => {
    const primary = fakeHost({ journal: true, journalPending: true, dynamic: true });
    await expect(
      runBindRecordMaintain({ ...baseOpts(primary, null), dryRun: true }),
    ).rejects.toThrow(/journal with pending updates/);
    expect(primary.commands.some((c) => /rndc freeze|base64 -d|printf %s |mv -f/.test(c))).toBe(false);
  });

  it("rolls back when reload fails and reports whether rollback worked", async () => {
    const primary = fakeHost({ failReload: true });
    await expect(runBindRecordMaintain(baseOpts(primary, null))).rejects.toThrow(/rollback succeeded/);
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("2026010101");
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("CNAME waf.example.invalid.");
  });

  it("fails when the secondary lags and does not roll back the primary", async () => {
    const primary = fakeHost();
    const secondary = fakeHost({ label: "secondary", serial: "2026010101" });
    await expect(runBindRecordMaintain(baseOpts(primary, secondary))).rejects.toThrow(
      /primary is already updated/,
    );
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("2026122901");
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("elly.ns.cloudflare.com.");
  });

  it("waits through a delayed reload instead of rolling back", async () => {
    const primary = fakeHost({ delayReload: true, dynamic: true });
    const result = await runBindRecordMaintain(baseOpts(primary, null));
    expect(result.ok).toBe(true);
    expect(result.new_serial).toBe("2026122901");
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("2026122901");
    expect(primary.commands.filter((c) => c.includes("dig +short SOA")).length).toBeGreaterThan(1);
  });

  it("rolls back when the new serial never appears", async () => {
    const primary = fakeHost({ neverReload: true });
    await expect(runBindRecordMaintain(baseOpts(primary, null))).rejects.toThrow(/rollback/);
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("2026010101");
  });

  it("uploads a zone file larger than 100 KB in chunks under the Windows command limit", async () => {
    const pad = `; ${"x".repeat(120)}\n`.repeat(900);
    const big = `${LIVE}${pad}`;
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(100 * 1024);
    const primary = fakeHost({ zoneText: big, dynamic: true });
    const result = await runBindRecordMaintain(baseOpts(primary, null));
    expect(result.ok).toBe(true);
    expect(primary.commands.some((c) => c.startsWith("printf %s "))).toBe(true);
    expect(primary.commands.every((c) => c.length < WINDOWS_COMMAND_LINE_LIMIT)).toBe(true);
    expect(primary.commands.some((c) => c.length > UPLOAD_CHUNK)).toBe(true);
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain("elly.ns.cloudflare.com.");
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toContain(pad.slice(0, 40));
    expect(primary.commands.some((c) => c.startsWith("cat "))).toBe(false);
    expect(primary.commands.some((c) => c.startsWith("dd "))).toBe(true);
  });

  it("reads the live zone through chunked base64 even when stdout has CRLF", async () => {
    const primary = fakeHost({ crlfRead: true, dynamic: true });
    const result = await runBindRecordMaintain({ ...baseOpts(primary, null), dryRun: true });
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(primary.commands.some((c) => c.startsWith("cat "))).toBe(false);
  });

  it("aborts and removes the temp file when the upload checksum does not match", async () => {
    const primary = fakeHost({ badChecksum: true, dynamic: true });
    await expect(runBindRecordMaintain(baseOpts(primary, null))).rejects.toThrow(/checksum mismatch/);
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toBe(LIVE);
    expect(Object.keys(primary.files).some((p) => p.includes(".hdc-new."))).toBe(false);
    expect(primary.frozen).toBe(false);
    expect(primary.commands.some((c) => c.startsWith("rndc thaw"))).toBe(true);
  });

  it("thaws the zone after an upload failure", async () => {
    const primary = fakeHost({ failUpload: true, dynamic: true });
    await expect(runBindRecordMaintain(baseOpts(primary, null))).rejects.toThrow(/upload failed/);
    expect(primary.frozen).toBe(false);
    expect(primary.commands.some((c) => c.startsWith("rndc thaw"))).toBe(true);
    expect(primary.files["/var/lib/bind/zones/example_invalid.zone"]).toBe(LIVE);
  });

  it("thaws the zone when the SSH helper throws during upload", async () => {
    const primary = fakeHost({ throwOnUpload: true, dynamic: true });
    await expect(runBindRecordMaintain(baseOpts(primary, null))).rejects.toThrow(/ssh helper failed/);
    expect(primary.frozen).toBe(false);
    expect(primary.commands.some((c) => c.startsWith("rndc thaw"))).toBe(true);
  });

  it("record mode source skips full-maintain steps", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, "../maintain/run.mjs"), "utf8");
    const recordFn = src.slice(src.indexOf("async function runRecordOnlyMaintain"));
    expect(recordFn).toContain("runBindRecordMaintain");
    expect(recordFn).not.toContain("ensureGuestLinuxBaseline");
    expect(recordFn).not.toContain("syncNamedOptions");
    expect(recordFn).not.toContain("syncPrimaryZoneFiles");
    expect(recordFn).not.toContain("syncDnscryptProxyOdoh");
    expect(recordFn).not.toContain("ensureBindLogPurgeSchedule");
    expect(recordFn).not.toContain("syncQemuRootfsOnMaintain");
    expect(recordFn).not.toContain("ensureQemuGuestAgentForDeploymentMaintain");
    expect(recordFn).not.toContain("vaultAccess.unlock");
  });
});
