import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildMigrateCommand,
  planGuestMigrate,
  runGuestMigrate,
} from "./proxmox-guest-migrate.mjs";
import { buildPowerCommand, parseVmidList, runGuestPower } from "./proxmox-guest-power.mjs";
import { validateProxmoxMaintainArgv } from "./proxmox-maintain-argv.mjs";

const GIB = 1024 ** 3;

function nodes(extra = []) {
  return [
    { type: "node", node: "pve-a", status: "online" },
    { type: "node", node: "pve-b", status: "online" },
    { type: "node", node: "pve-c", status: "online" },
    { type: "node", node: "pve-h", status: "offline" },
    ...extra,
  ];
}

function localStorage(overrides = {}) {
  return {
    active: 1,
    enabled: 1,
    shared: 0,
    content: "images,rootdir",
    avail: 200 * GIB,
    ...overrides,
  };
}

function basePlan(overrides = {}) {
  return {
    vmid: 153,
    targetNode: "pve-a",
    resources: [
      ...nodes(),
      { type: "lxc", vmid: 153, node: "pve-c", status: "running", name: "tools" },
    ],
    config: { rootfs: "local-lvm:vm-153-disk-0,size=8G" },
    storageStatus: { "local-lvm": localStorage() },
    ...overrides,
  };
}

function vmPlan(overrides = {}) {
  return {
    vmid: 101,
    targetNode: "pve-b",
    online: true,
    resources: [
      ...nodes(),
      { type: "qemu", vmid: 101, node: "pve-c", status: "running", name: "app" },
    ],
    config: { scsi0: "local-lvm:vm-101-disk-0,size=32G" },
    storageStatus: { "local-lvm": localStorage() },
    ...overrides,
  };
}

describe("migrate command shape", () => {
  it("uses pct restart migration for a running container", () => {
    expect(
      buildMigrateCommand({
        type: "lxc",
        vmid: 153,
        targetNode: "pve-a",
        running: true,
        online: false,
        hasLocalDisks: true,
        targetStorage: "local-lvm-data",
        timeoutSec: 180,
      }),
    ).toBe("pct migrate 153 pve-a --restart --timeout 180 --target-storage local-lvm-data");
  });

  it("migrates a stopped container offline", () => {
    expect(
      buildMigrateCommand({
        type: "lxc",
        vmid: 153,
        targetNode: "pve-a",
        running: false,
        online: false,
        hasLocalDisks: true,
        targetStorage: null,
        timeoutSec: 180,
      }),
    ).toBe("pct migrate 153 pve-a");
  });

  it("uses qm --targetstorage and online local-disk flags", () => {
    expect(
      buildMigrateCommand({
        type: "qemu",
        vmid: 101,
        targetNode: "pve-b",
        running: true,
        online: true,
        hasLocalDisks: true,
        targetStorage: "local-lvm-data",
        timeoutSec: 180,
      }),
    ).toBe("qm migrate 101 pve-b --online --with-local-disks --targetstorage local-lvm-data");
  });

  it("uses a plain offline qm migrate when the VM is stopped", () => {
    const plan = planGuestMigrate(
      vmPlan({
        online: true,
        resources: [
          ...nodes(),
          { type: "qemu", vmid: 101, node: "pve-c", status: "stopped", name: "app" },
        ],
      }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.command).toBe("qm migrate 101 pve-b");
  });
});

describe("migrate preflight refusals", () => {
  it("refuses an unknown target node", () => {
    const plan = planGuestMigrate(basePlan({ targetNode: "pve-z" }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/unknown/);
  });

  it("refuses an offline target node", () => {
    const plan = planGuestMigrate(basePlan({ targetNode: "pve-h" }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/offline/);
  });

  it("refuses a target that is the source", () => {
    const plan = planGuestMigrate(basePlan({ targetNode: "pve-c" }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/same as the source/);
  });

  it("refuses an HA-managed guest", () => {
    const plan = planGuestMigrate(
      basePlan({
        resources: [
          ...nodes(),
          { type: "lxc", vmid: 153, node: "pve-c", status: "running", hastate: "started" },
        ],
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/ha-manager/);
  });

  it("refuses a locked guest", () => {
    const plan = planGuestMigrate(basePlan({ config: { rootfs: "local-lvm:vm-153-disk-0,size=8G", lock: "migrate" } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/locked/);
  });

  it("refuses missing target storage", () => {
    const plan = planGuestMigrate(basePlan({ targetStorage: "local-lvm-data", storageStatus: { "local-lvm": localStorage(), "local-lvm-data": null } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/missing/);
  });

  it("refuses inactive target storage", () => {
    const plan = planGuestMigrate(basePlan({ storageStatus: { "local-lvm": localStorage({ active: 0 }) } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/inactive/);
  });

  it("refuses storage that lacks the content type", () => {
    const plan = planGuestMigrate(basePlan({ storageStatus: { "local-lvm": localStorage({ content: "iso,vztmpl" }) } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/rootdir/);
  });

  it("refuses storage with less free space than local disks plus 10%", () => {
    const need = Math.ceil(8 * GIB * 1.1);
    const plan = planGuestMigrate(basePlan({ storageStatus: { "local-lvm": localStorage({ avail: need - 1 }) } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/free/);
  });

  it("refuses a CT bind mount", () => {
    const plan = planGuestMigrate(
      basePlan({
        config: {
          rootfs: "local-lvm:vm-153-disk-0,size=8G",
          mp0: "/mnt/data,mp=/data",
        },
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/bind mounts/);
  });

  it("refuses CT device passthrough", () => {
    const plan = planGuestMigrate(
      basePlan({
        config: {
          rootfs: "local-lvm:vm-153-disk-0,size=8G",
          dev0: "/dev/ttyUSB0",
        },
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/device passthrough/);
  });

  it("refuses VM hostpci passthrough", () => {
    const plan = planGuestMigrate(vmPlan({ config: { scsi0: "local-lvm:vm-101-disk-0,size=32G", hostpci0: "01:00" } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/hostpci0/);
  });

  it("refuses VM scsi-generic optical passthrough in args", () => {
    const plan = planGuestMigrate(
      vmPlan({
        config: {
          scsi0: "local-lvm:vm-101-disk-0,size=32G",
          args: "-blockdev driver=host_device,filename=/dev/hdc-optical-DRIVE1,node-name=hdc-optical0 -device virtio-scsi-pci,id=hdcscsi0 -device scsi-generic,drive=hdc-optical0,bus=hdcscsi0.0,id=hdcoptical0",
        },
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/scsi-generic/);
  });

  it("refuses VM USB host passthrough", () => {
    const plan = planGuestMigrate(
      vmPlan({ config: { scsi0: "local-lvm:vm-101-disk-0,size=32G", usb0: "host=1234:5678" } }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/usb0/);
  });

  it("refuses local disks whose storage is absent on the target when --target-storage is missing", () => {
    const plan = planGuestMigrate(basePlan({ storageStatus: { "local-lvm": null } }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/does not exist on pve-a/);
    expect(plan.errors.join(" ")).toMatch(/--target-storage/);
  });

  it("refuses a running VM without --online", () => {
    const plan = planGuestMigrate(vmPlan({ online: false }));
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/--online/);
  });

  it("refuses a local ISO mounted as a CD-ROM", () => {
    const plan = planGuestMigrate(
      vmPlan({
        config: {
          scsi0: "local-lvm:vm-101-disk-0,size=32G",
          ide2: "local:iso/foo.iso,media=cdrom",
        },
        storageStatus: {
          "local-lvm": localStorage(),
          local: localStorage({ shared: 0, content: "iso,vztmpl" }),
        },
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.errors.join(" ")).toMatch(/qm set 101 --ide2 none,media=cdrom/);
  });

  it("allows an ISO mounted from shared storage", () => {
    const plan = planGuestMigrate(
      vmPlan({
        config: {
          scsi0: "local-lvm:vm-101-disk-0,size=32G",
          ide2: "nas-iso:iso/foo.iso,media=cdrom",
        },
        storageStatus: {
          "local-lvm": localStorage(),
          "nas-iso": localStorage({ shared: 1, content: "iso" }),
        },
      }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.command).toBe("qm migrate 101 pve-b --online --with-local-disks");
  });

  it("allows a cloud-init CD-ROM on local-lvm when --target-storage is set", () => {
    const plan = planGuestMigrate(
      vmPlan({
        targetStorage: "local-lvm-data",
        config: {
          scsi0: "local-lvm:vm-101-disk-0,size=32G",
          ide2: "local-lvm:vm-101-cloudinit,media=cdrom",
        },
        storageStatus: {
          "local-lvm": localStorage(),
          "local-lvm-data": localStorage(),
        },
      }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.command).toBe("qm migrate 101 pve-b --online --with-local-disks --targetstorage local-lvm-data");
  });

  it("plans the running container restart command", () => {
    const plan = planGuestMigrate(basePlan({ targetStorage: "local-lvm-data", storageStatus: {
      "local-lvm": localStorage(),
      "local-lvm-data": localStorage(),
    } }));
    expect(plan.ok).toBe(true);
    expect(plan.command).toBe("pct migrate 153 pve-a --restart --timeout 180 --target-storage local-lvm-data");
  });
});

function memoryExec(handler) {
  const calls = [];
  return {
    calls,
    run(node, cmd) {
      calls.push({ node, cmd });
      return handler(node, cmd);
    },
  };
}

function jsonOk(value) {
  return { status: 0, stdout: JSON.stringify(value), stderr: "" };
}

describe("migrate dry-run and verify", () => {
  it("fails dry-run on a CT preflight problem and prints no migrate command", async () => {
    const logs = [];
    const exec = memoryExec((node, cmd) => {
      if (cmd === "pvesh get /cluster/resources --output-format json") {
        return jsonOk([
          ...nodes(),
          { type: "lxc", vmid: 153, node: "pve-c", status: "running" },
        ]);
      }
      if (cmd.includes("/lxc/153/config")) {
        return jsonOk({ rootfs: "local-lvm:vm-153-disk-0,size=8G", mp0: "/srv/data,mp=/data" });
      }
      if (cmd.includes("/storage/local-lvm/status")) return jsonOk(localStorage());
      return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
    });
    const result = await runGuestMigrate({
      exec,
      vmid: 153,
      targetNode: "pve-a",
      readNode: "pve-c",
      dryRun: true,
      log: (line) => logs.push(line),
      warn: (line) => logs.push(line),
    });
    expect(result.ok).toBe(false);
    expect(result.command).toBeNull();
    expect(logs.join("\n")).toMatch(/bind mounts/);
    expect(exec.calls.some((call) => call.cmd.startsWith("pct migrate"))).toBe(false);
  });

  it("prints the exact pct command on a clean dry-run", async () => {
    const logs = [];
    const exec = memoryExec((node, cmd) => {
      if (cmd === "pvesh get /cluster/resources --output-format json") {
        return jsonOk([
          ...nodes(),
          { type: "lxc", vmid: 153, node: "pve-c", status: "running" },
        ]);
      }
      if (cmd.includes("/lxc/153/config")) return jsonOk({ rootfs: "local-lvm:vm-153-disk-0,size=8G" });
      if (cmd.includes("/storage/")) return jsonOk(localStorage());
      return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
    });
    const result = await runGuestMigrate({
      exec,
      vmid: 153,
      targetNode: "pve-a",
      readNode: "pve-c",
      targetStorage: "local-lvm-data",
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(result.command).toBe("pct migrate 153 pve-a --restart --timeout 180 --target-storage local-lvm-data");
    expect(logs.join("\n")).toContain(result.command);
    expect(exec.calls.some((call) => call.cmd.startsWith("pct "))).toBe(false);
  });

  it("fails a live migrate when the guest is not on the target afterward", async () => {
    let migrated = false;
    const exec = memoryExec((node, cmd) => {
      if (cmd.startsWith("pct migrate")) {
        migrated = true;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "pvesh get /cluster/resources --output-format json") {
        return jsonOk([
          ...nodes(),
          { type: "lxc", vmid: 153, node: migrated ? "pve-c" : "pve-c", status: "running" },
        ]);
      }
      if (cmd.includes("/config")) return jsonOk({ rootfs: "local-lvm:vm-153-disk-0,size=8G" });
      if (cmd.includes("/storage/")) return jsonOk(localStorage());
      return { status: 1, stdout: "", stderr: cmd };
    });
    const result = await runGuestMigrate({
      exec,
      vmid: 153,
      targetNode: "pve-a",
      readNode: "pve-c",
      log: () => {},
      warn: () => {},
    });
    expect(migrated).toBe(true);
    expect(result.ok).toBe(false);
  });
});

describe("power", () => {
  it("rejects an empty vmid list", () => {
    expect(parseVmidList("").ok).toBe(false);
    expect(parseVmidList(" , ").ok).toBe(false);
  });

  it("builds graceful shutdown and start commands", () => {
    expect(buildPowerCommand("qemu", 507, "shutdown", 120, false)).toBe("qm shutdown 507 --timeout 120");
    expect(buildPowerCommand("lxc", 513, "shutdown", 120, true)).toBe("pct shutdown 513 --timeout 120 --forceStop 1");
    expect(buildPowerCommand("qemu", 516, "start", 120, false)).toBe("qm start 516");
  });

  it("skips guests already in the target state", async () => {
    const logs = [];
    const exec = memoryExec(() =>
      jsonOk([
        { type: "qemu", vmid: 507, node: "pve-a", status: "stopped" },
        { type: "lxc", vmid: 513, node: "pve-a", status: "running" },
      ]),
    );
    const result = await runGuestPower({
      exec,
      node: "pve-a",
      vmids: [507, 513],
      action: "shutdown",
      dryRun: true,
      log: (line) => logs.push(line),
      warn: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(result.results[0]).toMatchObject({ vmid: 507, action: "unchanged" });
    expect(result.results[1].command).toBe("pct shutdown 513 --timeout 120");
    expect(logs.join("\n")).toMatch(/unchanged/);
    expect(exec.calls.every((call) => call.cmd.startsWith("pvesh "))).toBe(true);
  });

  it("refuses a missing vmid and an HA-managed vmid", async () => {
    const missing = await runGuestPower({
      exec: memoryExec(() => jsonOk([{ type: "qemu", vmid: 100, node: "pve-a", status: "running" }])),
      node: "pve-a",
      vmids: [507],
      action: "shutdown",
      log: () => {},
      warn: () => {},
    });
    expect(missing.ok).toBe(false);

    const ha = await runGuestPower({
      exec: memoryExec(() =>
        jsonOk([{ type: "qemu", vmid: 507, node: "pve-a", status: "running", hastate: "started" }]),
      ),
      node: "pve-a",
      vmids: [507],
      action: "shutdown",
      log: () => {},
      warn: () => {},
    });
    expect(ha.ok).toBe(false);
    expect(ha.results[0].action).toBe("ha");
  });

  it("stops at the first power failure", async () => {
    const writes = [];
    const exec = memoryExec((node, cmd) => {
      if (cmd.startsWith("pvesh ")) {
        return jsonOk([
          { type: "qemu", vmid: 507, node: "pve-a", status: "running" },
          { type: "qemu", vmid: 513, node: "pve-a", status: "running" },
        ]);
      }
      writes.push(cmd);
      return { status: 1, stdout: "", stderr: "shutdown timed out" };
    });
    const result = await runGuestPower({
      exec,
      node: "pve-a",
      vmids: [507, 513],
      action: "shutdown",
      log: () => {},
      warn: () => {},
    });
    expect(result.ok).toBe(false);
    expect(writes).toEqual(["qm shutdown 507 --timeout 120"]);
  });
});

describe("scope and vmid validation", () => {
  it("refuses --vmid on scopes that do not support it", () => {
    expect(validateProxmoxMaintainArgv(["--only", "ha", "--vmid", "101"]).ok).toBe(false);
    expect(validateProxmoxMaintainArgv(["--only", "storage", "--vmid", "101"]).errors.join(" ")).toMatch(/--vmid/);
    expect(validateProxmoxMaintainArgv(["--only", "power", "--power", "shutdown"]).ok).toBe(false);
    expect(validateProxmoxMaintainArgv(["--only", "startup"]).ok).toBe(true);
  });
});

describe("fake ssh PATH", () => {
  it("reads migrate preflight through bash -lc with PATH set inside the command", async () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-migrate-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const pvesh = `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
if (args === "get /cluster/resources --output-format json") {
  process.stdout.write(JSON.stringify([
    { type: "node", node: "pve-a", status: "online" },
    { type: "node", node: "pve-c", status: "online" },
    { type: "lxc", vmid: 153, node: "pve-c", status: "running" }
  ]));
  process.exit(0);
}
if (args.includes("/lxc/153/config")) {
  process.stdout.write(JSON.stringify({ rootfs: "local-lvm:vm-153-disk-0,size=8G" }));
  process.exit(0);
}
if (args.includes("/storage/")) {
  process.stdout.write(JSON.stringify({ active: 1, enabled: 1, shared: 0, content: "rootdir,images", avail: ${200 * GIB} }));
  process.exit(0);
}
process.stderr.write("unexpected pvesh " + args);
process.exit(2);
`;
    writeFileSync(join(bin, "pvesh"), pvesh);
    chmodSync(join(bin, "pvesh"), 0o755);

    const exec = {
      run(node, cmd) {
        const remote = `bash -lc '${String(cmd).replace(/'/g, `'\\''`)}'`;
        const match = remote.match(/^bash -lc '(.*)'$/s);
        const inner = match ? match[1].replace(/'\\''/g, "'") : remote;
        const script = `export PATH=${JSON.stringify(bin)}:"$PATH"; ${inner}`;
        const result = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: process.env,
        });
        return { status: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" };
      },
    };

    const result = await runGuestMigrate({
      exec,
      vmid: 153,
      targetNode: "pve-a",
      readNode: "pve-c",
      dryRun: true,
      log: () => {},
      warn: () => {},
    });
    expect(result.ok).toBe(true);
    expect(result.command).toBe("pct migrate 153 pve-a --restart --timeout 180");
  });
});
