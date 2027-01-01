import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ensureSecondaryZoneDir } from "./bind-configure.mjs";
import { renderNamedLocal } from "./bind-render.mjs";
import { runBindZonesMaintain } from "./bind-zones-maintain.mjs";
import { READ_CHUNK } from "./bind-record-upload.mjs";

const ZONE = "0.2.10.in-addr.arpa";
const OTHER = "9.0.10.in-addr.arpa";

const ns = {
  primaryNs: "bind-a.hdc.example.invalid.",
  secondaryNs: "bind-b.hdc.example.invalid.",
  primaryIp: "192.0.2.2",
  secondaryIp: "192.0.2.3",
  hostmaster: "hostmaster.hdc.example.invalid",
};

const zoneDefinitions = {
  [ZONE]: {
    id: ZONE,
    zone_type: "reverse",
    subnet: "10.2.0.0/24",
    records: [{ type: "PTR", name: "80.0.2", data: "printer.example.invalid.", ttl: 3600 }],
  },
  [OTHER]: {
    id: OTHER,
    zone_type: "reverse",
    subnet: "10.0.9.0/24",
    records: [{ type: "PTR", name: "117", data: "host.example.invalid.", ttl: 3600 }],
  },
};

const LIVE_ZONE = `$TTL 3600
@ IN SOA bind-a.hdc.example.invalid. hostmaster.hdc.example.invalid. (
  2026010101 ; serial
  3600
  1800
  604800
  86400 )
80.0.2 3600 IN PTR printer.example.invalid.
`;

/**
 * @param {object} [opts]
 */
function fakeHost(opts = {}) {
  /** @type {Record<string, string>} */
  const files = { ...(opts.files ?? {}) };
  /** @type {string[]} */
  const commands = [];
  const serialState = opts.serialState ?? { serial: opts.serial ?? "2026010101" };
  const freezeState = opts.freezeState ?? { frozen: Boolean(opts.alreadyFrozen) };
  /** @type {Record<string, string>} */
  const modes = { ...(opts.modes ?? {}) };
  return {
    label: opts.label ?? "fake",
    commands,
    files,
    modes,
    freezeState,
    get serial() {
      return serialState.serial;
    },
    run(cmd) {
      commands.push(cmd);
      const bare = cmd.startsWith("sudo -u bind ") ? cmd.slice("sudo -u bind ".length) : cmd;
      if (cmd.includes("echo YES") && cmd.includes("echo NO")) {
        const path = cmd.match(/-f '([^']+)'/)?.[1];
        return { status: 0, stdout: path && files[path] != null ? "YES\n" : "NO\n", stderr: "" };
      }
      if (cmd.startsWith("sha256sum ")) {
        const path = cmd.match(/sha256sum '([^']+)'/)?.[1];
        const text = path ? files[path] ?? "" : "";
        const hex = createHash("sha256").update(text, "utf8").digest("hex");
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
        return { status: 0, stdout: buf.subarray(skip * bs, skip * bs + bs).toString("base64"), stderr: "" };
      }
      if (cmd.includes("echo ") && cmd.includes("base64 -d")) {
        const b64 = cmd.match(/echo '([^']+)'/)?.[1] ?? "";
        const path = cmd.match(/> '([^']+)'/)?.[1];
        if (path) files[path] = Buffer.from(b64, "base64").toString("utf8");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (bare.startsWith("named-checkzone")) {
        if (opts.failCheckzone) return { status: 1, stdout: "", stderr: "named-checkzone failed" };
        const path = bare.match(/named-checkzone '[^']+' '([^']+)'/)?.[1];
        if (opts.requireReadable && path && modes[path] === "root:root 600") {
          return { status: 1, stdout: "", stderr: "permission denied" };
        }
        return { status: 0, stdout: "OK\n", stderr: "" };
      }
      if (bare.startsWith("named-checkconf")) {
        if (opts.failCheckconf) return { status: 1, stdout: "", stderr: "named-checkconf failed" };
        if (opts.failLiveCheckconf && bare === "named-checkconf") {
          return { status: 1, stdout: "", stderr: "named-checkconf failed" };
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("stat -c ")) {
        const path = cmd.match(/stat -c '%U:%G %a' '([^']+)'/)?.[1];
        if (path && modes[path]) return { status: 0, stdout: `${modes[path]}\n`, stderr: "" };
        if (path && files[path] != null) return { status: 0, stdout: "root:root 600\n", stderr: "" };
        return { status: 0, stdout: "missing\n", stderr: "" };
      }
      if (cmd.startsWith("chown ")) {
        const m = cmd.match(/chown ([^ ]+) '([^']+)' && chmod (\d+) '([^']+)'/);
        if (m) modes[m[2]] = `${m[1]} ${m[3].replace(/^0/, "")}`;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("install -d ")) {
        const path = cmd.match(/install -d -o bind -g bind -m 0775 '([^']+)'/)?.[1]
          ?? (cmd.includes("/var/lib/bind/zones") ? "/var/lib/bind/zones" : "");
        if (path) modes[path] = "bind:bind 775";
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("mv -f ")) {
        const m = cmd.match(/mv -f '([^']+)' '([^']+)'/);
        if (m) {
          files[m[2]] = files[m[1]] ?? "";
          delete files[m[1]];
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("rm -f ")) {
        for (const path of [...cmd.matchAll(/'([^']+)'/g)].map((m) => m[1])) delete files[path];
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("mkdir ")) return { status: 0, stdout: "", stderr: "" };
      if (cmd.startsWith("rndc zonestatus")) {
        const frozen = freezeState.frozen ? "yes" : "no";
        const dynamic = opts.dynamic || freezeState.frozen ? "yes" : "no";
        return { status: 0, stdout: `type: master\ndynamic: ${dynamic}\nfrozen: ${frozen}\n`, stderr: "" };
      }
      if (cmd.startsWith("rndc freeze ")) {
        if (freezeState.frozen) {
          return { status: 1, stdout: "", stderr: "rndc: 'freeze' failed: already frozen\n" };
        }
        freezeState.frozen = true;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("rndc thaw ")) {
        freezeState.frozen = false;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("rndc reconfig") && opts.failReconfig) {
        return { status: 1, stdout: "", stderr: "rndc reconfig failed" };
      }
      if (cmd.startsWith("rndc ")) {
        const zoneText = files["/var/lib/bind/zones/0_2_10_in-addr_arpa.zone"] ?? "";
        const m = zoneText.match(/\(\s*(\d+)/);
        if (m) serialState.serial = m[1];
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
      if (cmd.startsWith("dig ")) {
        return {
          status: 0,
          stdout: `bind-a.hdc.example.invalid. hostmaster.hdc.example.invalid. ${serialState.serial} 3600 1800 604800 86400\n`,
          stderr: "",
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
}

function servers(primary, secondary) {
  return [
    { systemId: "vm-bind-a", role: "primary", exec: primary },
    { systemId: "vm-bind-b", role: "secondary", exec: secondary },
  ];
}

describe("bind zones maintain", () => {
  it("prints zone and local.conf diffs plus rndc commands on dry-run", async () => {
    const primaryLocal = renderNamedLocal({
      role: "primary",
      zoneIds: [ZONE],
      primaryIp: ns.primaryIp,
      secondaryIp: ns.secondaryIp,
    });
    const secondaryLocal = renderNamedLocal({
      role: "secondary",
      zoneIds: [ZONE],
      primaryIp: ns.primaryIp,
      secondaryIp: ns.secondaryIp,
    });
    const primary = fakeHost({
      label: "primary",
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": primaryLocal,
      },
    });
    const secondary = fakeHost({
      label: "secondary",
      files: { "/etc/bind/hdc/local.conf": secondaryLocal },
    });
    /** @type {string[]} */
    const lines = [];
    const beforePrimary = { ...primary.files };
    const result = await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE, OTHER],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dryRun: true,
      dateSerial: "2026010102",
      log: (line) => lines.push(line),
    });
    const text = lines.join("\n");
    expect(result.dry_run).toBe(true);
    expect(text).toContain("--- vm-bind-a:/var/lib/bind/zones/0_2_10_in-addr_arpa.zone");
    expect(text).toContain("+++ vm-bind-a:/etc/bind/hdc/local.conf");
    expect(text).toContain("--- vm-bind-b:/etc/bind/hdc/local.conf");
    expect(text).toContain("rndc reconfig");
    expect(text).toContain(`rndc reload '${ZONE}'`);
    expect(text).toContain("mode /var/lib/bind/zones/0_2_10_in-addr_arpa.zone");
    expect(text).toContain("-> bind:bind 644");
    expect(text).toContain("mode /etc/bind/hdc/local.conf");
    expect(text).toContain("-> root:bind 640");
    expect(text).toContain("mode /var/lib/bind/secondary");
    expect(text).toContain("-> bind:bind 775");
    expect(text).toContain("80.0.2");
    expect(text).toMatch(/^\+80\t/m);
    expect(primary.files).toEqual(beforePrimary);
    expect(primary.commands.some((cmd) => cmd.startsWith("mv ") || cmd.includes("base64 -d"))).toBe(false);
  });

  it("leaves live files untouched when named-checkzone fails", async () => {
    const primaryLocal = "primary-local\n";
    const primary = fakeHost({
      failCheckzone: true,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": primaryLocal,
      },
    });
    const secondary = fakeHost({
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    await expect(
      runBindZonesMaintain({
        servers: servers(primary, secondary),
        zoneIds: [ZONE],
        selectedZones: [ZONE],
        zoneDefinitions,
        ns,
        dateSerial: "2026010102",
        soaWaitMs: 20,
        soaIntervalMs: 1,
      }),
    ).rejects.toThrow(/live files were not replaced/);
    expect(primary.files["/var/lib/bind/zones/0_2_10_in-addr_arpa.zone"]).toBe(LIVE_ZONE);
    expect(primary.files["/etc/bind/hdc/local.conf"]).toBe(primaryLocal);
    expect(secondary.files["/etc/bind/hdc/local.conf"]).toBe("secondary-local\n");
    expect(primary.commands.some((cmd) => cmd.startsWith("mv -f "))).toBe(false);
  });

  it("thaws a zone that was already frozen when staged named-checkzone fails", async () => {
    const primaryLocal = "primary-local\n";
    const primary = fakeHost({
      alreadyFrozen: true,
      failCheckzone: true,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": primaryLocal,
      },
    });
    const secondary = fakeHost({
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    await expect(
      runBindZonesMaintain({
        servers: servers(primary, secondary),
        zoneIds: [ZONE],
        selectedZones: [ZONE],
        zoneDefinitions,
        ns,
        dateSerial: "2026010102",
        soaWaitMs: 20,
        soaIntervalMs: 1,
      }),
    ).rejects.toThrow(/live files were not replaced/);
    expect(primary.files["/var/lib/bind/zones/0_2_10_in-addr_arpa.zone"]).toBe(LIVE_ZONE);
    expect(primary.files["/etc/bind/hdc/local.conf"]).toBe(primaryLocal);
    expect(primary.commands.some((cmd) => cmd.startsWith("rndc thaw "))).toBe(true);
    expect(primary.freezeState.frozen).toBe(false);
    expect(primary.commands.some((cmd) => cmd.startsWith("mv -f "))).toBe(false);
  });

  it("writes the new zone list to the secondary and keeps a TSIG overlap key", async () => {
    const overlapPrimary = `${renderNamedLocal({
      role: "primary",
      zoneIds: [ZONE],
      primaryIp: ns.primaryIp,
      secondaryIp: ns.secondaryIp,
    })}`.replaceAll("key hdc-bind-xfer;", "key hdc-bind-xfer; key hdc-bind-xfer-next;");
    const overlapSecondary = renderNamedLocal({
      role: "secondary",
      zoneIds: [ZONE],
      primaryIp: ns.primaryIp,
      secondaryIp: ns.secondaryIp,
    }).replace("key hdc-bind-xfer;", "key hdc-bind-xfer-next;");
    const serialState = { serial: "2026010101" };
    const primary = fakeHost({
      serialState,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": overlapPrimary,
      },
    });
    const secondary = fakeHost({
      serialState,
      files: { "/etc/bind/hdc/local.conf": overlapSecondary },
    });
    const result = await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE, OTHER],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dateSerial: "2026010102",
      soaWaitMs: 50,
      soaIntervalMs: 1,
    });
    expect(result.ok).toBe(true);
    expect(secondary.files["/etc/bind/hdc/local.conf"]).toContain(`zone "${OTHER}"`);
    expect(secondary.files["/etc/bind/hdc/local.conf"]).toContain("key hdc-bind-xfer-next;");
    expect(primary.files["/etc/bind/hdc/local.conf"]).toContain("key hdc-bind-xfer-next;");
    expect(primary.files["/var/lib/bind/zones/0_2_10_in-addr_arpa.zone"]).toContain("\n80\t");
    expect(primary.files["/var/lib/bind/zones/0_2_10_in-addr_arpa.zone"]).not.toContain("80.0.2");
  });

  it("freezes a dynamic zone once and thaws it after reload", async () => {
    const serialState = { serial: "2026010101" };
    const primary = fakeHost({
      dynamic: true,
      serialState,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": "primary-local\n",
      },
    });
    const secondary = fakeHost({
      serialState,
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    const result = await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dateSerial: "2026010102",
      soaWaitMs: 50,
      soaIntervalMs: 1,
    });
    expect(result.ok).toBe(true);
    expect(primary.commands.filter((cmd) => cmd.startsWith("rndc freeze "))).toHaveLength(1);
    expect(primary.commands.filter((cmd) => cmd.startsWith("rndc thaw "))).toHaveLength(1);
    expect(primary.freezeState.frozen).toBe(false);
    expect(primary.commands.some((cmd) => cmd.startsWith("rndc reconfig"))).toBe(true);
  });

  it("accepts a zone left frozen by an earlier run and thaws it", async () => {
    const serialState = { serial: "2026010101" };
    const primary = fakeHost({
      alreadyFrozen: true,
      serialState,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": "primary-local\n",
      },
    });
    const secondary = fakeHost({
      serialState,
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    /** @type {string[]} */
    const lines = [];
    const result = await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dateSerial: "2026010102",
      soaWaitMs: 50,
      soaIntervalMs: 1,
      log: (line) => lines.push(line),
    });
    expect(result.ok).toBe(true);
    expect(lines.join("\n")).toContain(`rndc freeze ${ZONE} (already frozen)`);
    expect(primary.commands.some((cmd) => cmd.startsWith("rndc thaw "))).toBe(true);
    expect(primary.freezeState.frozen).toBe(false);
  });

  it("thaws a frozen zone when publish fails after the freeze", async () => {
    const primary = fakeHost({
      dynamic: true,
      failReconfig: true,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": "primary-local\n",
      },
    });
    const secondary = fakeHost({
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    await expect(
      runBindZonesMaintain({
        servers: servers(primary, secondary),
        zoneIds: [ZONE],
        selectedZones: [ZONE],
        zoneDefinitions,
        ns,
        dateSerial: "2026010102",
        soaWaitMs: 20,
        soaIntervalMs: 1,
      }),
    ).rejects.toThrow(/rndc reconfig failed/);
    expect(primary.commands.some((cmd) => cmd.startsWith("rndc freeze "))).toBe(true);
    expect(primary.commands.some((cmd) => cmd.startsWith("rndc thaw "))).toBe(true);
    expect(primary.freezeState.frozen).toBe(false);
  });

  it("sets named file modes and checks them as the bind user", async () => {
    const serialState = { serial: "2026010101" };
    const zonePath = "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone";
    const primary = fakeHost({
      serialState,
      requireReadable: true,
      modes: {
        [zonePath]: "root:root 600",
        "/etc/bind/hdc/local.conf": "root:bind 600",
      },
      files: {
        [zonePath]: LIVE_ZONE,
        "/etc/bind/hdc/local.conf": "primary-local\n",
      },
    });
    const secondary = fakeHost({
      serialState,
      modes: { "/etc/bind/hdc/local.conf": "root:bind 600" },
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    const result = await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dateSerial: "2026010102",
      soaWaitMs: 50,
      soaIntervalMs: 1,
    });
    expect(result.ok).toBe(true);
    expect(primary.modes[zonePath]).toBe("bind:bind 644");
    expect(primary.modes["/etc/bind/hdc/local.conf"]).toBe("root:bind 640");
    expect(secondary.modes["/etc/bind/hdc/local.conf"]).toBe("root:bind 640");
    expect(primary.commands.some((cmd) => cmd.startsWith("sudo -u bind named-checkzone"))).toBe(true);
    expect(primary.commands.some((cmd) => cmd === "sudo -u bind named-checkconf")).toBe(true);
    expect(secondary.commands.some((cmd) => cmd === "sudo -u bind named-checkconf")).toBe(true);
  });

  it("repairs the secondary transfer directory", async () => {
    const serialState = { serial: "2026010101" };
    const primary = fakeHost({
      serialState,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": "primary-local\n",
      },
    });
    const secondary = fakeHost({
      serialState,
      modes: { "/var/lib/bind/secondary": "root:root 755" },
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    const result = await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dateSerial: "2026010102",
      soaWaitMs: 50,
      soaIntervalMs: 1,
    });
    expect(result.ok).toBe(true);
    expect(secondary.modes["/var/lib/bind/secondary"]).toBe("bind:bind 775");
    expect(secondary.commands.some((cmd) => cmd.includes("install -d -o bind -g bind -m 0775"))).toBe(true);

    const commands = [];
    ensureSecondaryZoneDir(
      {
        label: "secondary",
        run(cmd) {
          commands.push(cmd);
          return { status: 0, stdout: "", stderr: "" };
        },
      },
      { info() {} },
    );
    expect(commands[0]).toContain("/var/lib/bind/secondary");
    expect(commands[0]).toContain("-o bind -g bind -m 0775");
  });

  it("prints the freeze and thaw plan for a dynamic zone on dry-run", async () => {
    const primary = fakeHost({
      dynamic: true,
      alreadyFrozen: true,
      files: {
        "/var/lib/bind/zones/0_2_10_in-addr_arpa.zone": LIVE_ZONE,
        "/etc/bind/hdc/local.conf": "primary-local\n",
      },
    });
    const secondary = fakeHost({
      files: { "/etc/bind/hdc/local.conf": "secondary-local\n" },
    });
    /** @type {string[]} */
    const lines = [];
    await runBindZonesMaintain({
      servers: servers(primary, secondary),
      zoneIds: [ZONE],
      selectedZones: [ZONE],
      zoneDefinitions,
      ns,
      dryRun: true,
      dateSerial: "2026010102",
      log: (line) => lines.push(line),
    });
    const text = lines.join("\n");
    expect(text).toContain(`rndc freeze ${ZONE} (already frozen)`);
    expect(text).toContain(`rndc thaw ${ZONE}`);
    expect(primary.commands.some((cmd) => cmd.startsWith("rndc freeze ") || cmd.includes("base64 -d"))).toBe(false);
  });
});
