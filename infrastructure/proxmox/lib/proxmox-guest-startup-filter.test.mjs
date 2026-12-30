import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("./proxmox-deploy-auth.mjs", () => ({
  authorizeProxmoxForClusterMembers: async () => ({
    host: { apiBase: "https://192.0.2.11:8006", pveNode: "pve-a" },
    authorization: "PVEAPIToken=test",
    rejectUnauthorized: false,
  }),
  proxmoxMaintainVerifyPaths: () => [],
}));

vi.mock("./proxmox-host-provisioner.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchClusterVmResources: async () => [
      { vmid: 507, node: "pve-a", name: "it-tools", type: "lxc", status: "running" },
      { vmid: 508, node: "pve-a", name: "bind", type: "lxc", status: "running" },
    ],
  };
});

const applied = [];

vi.mock("./proxmox-guest-startup.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    applyGuestBootOptions: async (opts) => {
      applied.push(opts.vmid);
      return { ok: true, changed: true };
    },
  };
});

const { runProxmoxGuestStartupMaintain } = await import("./proxmox-guest-startup-maintain.mjs");

function writeClump() {
  const root = mkdtempSync(join(tmpdir(), "hdc-startup-"));
  const clumpRoot = join(root, "infrastructure", "proxmox");
  const privateRoot = join(root, "private");
  const configDir = join(privateRoot, "clumps", "infrastructure", "proxmox");
  mkdirSync(clumpRoot, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  process.env.HDC_PRIVATE_ROOT = privateRoot;
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      schema_version: 1,
      clusters: [
        {
          id: "lab",
          hosts: [
            {
              id: "pve-a",
              pve_node: "pve-a",
              web_ui: "https://192.0.2.11:8006",
              ssh: "ssh://root@192.0.2.11",
            },
          ],
        },
      ],
      provision: { startup: { enabled: true, manage_from_deployments: true } },
    }),
  );
  return clumpRoot;
}

const targets = [
  {
    systemId: "it-tools",
    clumpId: "it-tools",
    hostId: "pve-a",
    guestType: "lxc",
    vmid: 507,
    lookupName: "it-tools",
    boot: { onboot: 1, startup: { order: 8 } },
  },
  {
    systemId: "bind",
    clumpId: "bind",
    hostId: "pve-a",
    guestType: "lxc",
    vmid: 508,
    lookupName: "bind",
    boot: { onboot: 1, startup: { order: 1 } },
  },
];

describe("startup vmid filter", () => {
  it("reconciles only the listed VMID and leaves the other guest alone", async () => {
    applied.length = 0;
    const logs = [];
    const result = await runProxmoxGuestStartupMaintain({
      clumpRoot: writeClump(),
      log: (line) => logs.push(line),
      warn: (line) => logs.push(line),
      dryRun: false,
      targets,
      vmids: new Set([507]),
    });
    expect(result.ok).toBe(true);
    expect(applied).toEqual([507]);
    expect(result.results.map((row) => row.vmid)).toEqual([507]);
    expect(logs.join("\n")).not.toMatch(/vmid 508/);
  });

  it("reconciles every startup target when no VMID filter is set", async () => {
    applied.length = 0;
    const result = await runProxmoxGuestStartupMaintain({
      clumpRoot: writeClump(),
      log: () => {},
      warn: () => {},
      dryRun: false,
      targets,
    });
    expect(result.ok).toBe(true);
    expect(applied).toEqual([507, 508]);
  });
});
