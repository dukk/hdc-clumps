import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deploymentStartupRow } from "./proxmox-guest-startup-maintain.mjs";
import { applyGuestBootOptions } from "./proxmox-guest-startup.mjs";
import * as pveHttp from "./pve-http.mjs";
import * as guestResources from "./proxmox-guest-resources.mjs";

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
      { vmid: 514, node: "pve-a", name: "hdc-agents-a", type: "lxc", status: "stopped" },
      { vmid: 508, node: "pve-a", name: "bind", type: "lxc", status: "running" },
    ],
  };
});

const { runProxmoxGuestStartupMaintain } = await import("./proxmox-guest-startup-maintain.mjs");

const proxmoxCfg = {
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
  provision: { startup: { enabled: true, manage_from_deployments: true, default_up: 30 } },
};

function writeClump() {
  const root = mkdtempSync(join(tmpdir(), "hdc-startup-onboot-"));
  const clumpRoot = join(root, "infrastructure", "proxmox");
  const privateRoot = join(root, "private");
  const configDir = join(privateRoot, "clumps", "infrastructure", "proxmox");
  mkdirSync(clumpRoot, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  process.env.HDC_PRIVATE_ROOT = privateRoot;
  writeFileSync(join(configDir, "config.json"), JSON.stringify(proxmoxCfg));
  return clumpRoot;
}

const onbootOnly = {
  systemId: "hdc-agents-a",
  clumpId: "hdc-agents",
  hostId: "pve-a",
  guestType: "lxc",
  vmid: 514,
  lookupName: "hdc-agents-a",
  boot: { onboot: 0, startup: null },
};

const startupTarget = {
  systemId: "bind",
  clumpId: "bind",
  hostId: "pve-a",
  guestType: "lxc",
  vmid: 508,
  lookupName: "bind",
  boot: { onboot: 1, startup: { order: 1, up: 30 } },
};

describe("onboot-only startup targets", () => {
  it("keeps a deployment that sets onboot and no startup order", () => {
    const row = deploymentStartupRow(
      {
        system_id: "hdc-agents-a",
        mode: "proxmox-lxc",
        proxmox: { host_id: "pve-a", lxc: { vmid: 514, hostname: "hdc-agents-a" } },
      },
      { mode: "proxmox-lxc", proxmox: { lxc: { onboot: 0 } } },
      "hdc-agents",
      proxmoxCfg,
    );
    expect(row?.vmid).toBe(514);
    expect(row?.boot).toEqual({ onboot: 0, startup: null });
  });

  it("still drops a deployment that sets neither onboot nor startup", () => {
    const row = deploymentStartupRow(
      {
        system_id: "plain-a",
        mode: "proxmox-lxc",
        proxmox: { host_id: "pve-a", lxc: { vmid: 600 } },
      },
      { mode: "proxmox-lxc", proxmox: { lxc: { memory_mb: 512 } } },
      "plain",
      proxmoxCfg,
    );
    expect(row).toBeNull();
  });
});

describe("applyGuestBootOptions onboot only", () => {
  beforeEach(() => {
    vi.spyOn(pveHttp, "pveJsonRequest").mockResolvedValue({});
    vi.spyOn(guestResources, "getLxcConfig");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const opts = {
    guestType: /** @type {const} */ ("lxc"),
    apiBase: "https://192.0.2.11:8006",
    authorization: "PVEAPIToken=test",
    rejectUnauthorized: false,
    node: "pve-a",
    vmid: 514,
    boot: { onboot: 0, startup: null },
    log: () => {},
  };

  it("applies onboot 0 and does not send a startup field", async () => {
    vi.mocked(guestResources.getLxcConfig).mockResolvedValue({
      onboot: 1,
      startup: "order=4,up=30",
    });
    const result = await applyGuestBootOptions(opts);
    expect(result.changed).toBe(true);
    expect(pveHttp.pveJsonRequest).toHaveBeenCalledTimes(1);
    const body = vi.mocked(pveHttp.pveJsonRequest).mock.calls[0][5];
    expect(String(body)).toContain("onboot=0");
    expect(String(body)).not.toContain("startup=");
  });

  it("reports unchanged when onboot is already 0 and leaves the startup order alone", async () => {
    vi.mocked(guestResources.getLxcConfig).mockResolvedValue({
      onboot: 0,
      startup: "order=4,up=30",
    });
    const result = await applyGuestBootOptions(opts);
    expect(result.changed).toBe(false);
    expect(pveHttp.pveJsonRequest).not.toHaveBeenCalled();
  });
});

describe("startup maintain onboot-only filter", () => {
  beforeEach(() => {
    vi.spyOn(pveHttp, "pveJsonRequest").mockResolvedValue({});
    vi.spyOn(guestResources, "getLxcConfig").mockResolvedValue({ onboot: 1, startup: "order=9" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reconciles vmid 514 when the filter asks for it", async () => {
    const logs = [];
    const result = await runProxmoxGuestStartupMaintain({
      clumpRoot: writeClump(),
      log: (line) => logs.push(line),
      warn: (line) => logs.push(line),
      dryRun: false,
      targets: [onbootOnly, startupTarget],
      vmids: new Set([514]),
    });
    expect(result.ok).toBe(true);
    expect(result.results.map((row) => row.vmid)).toEqual([514]);
    expect(logs.join("\n")).not.toMatch(/vmid 514 was not reconciled/);
    expect(logs.join("\n")).not.toMatch(/vmid 508/);
    const bodies = vi.mocked(pveHttp.pveJsonRequest).mock.calls.map((call) => String(call[5]));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("onboot=0");
    expect(bodies[0]).not.toContain("startup=");
  });

  it("without --vmid, reconciles the onboot-only guest and the startup guest", async () => {
    const result = await runProxmoxGuestStartupMaintain({
      clumpRoot: writeClump(),
      log: () => {},
      warn: () => {},
      dryRun: true,
      targets: [onbootOnly, startupTarget],
    });
    expect(result.ok).toBe(true);
    expect(result.results.map((row) => row.vmid).sort()).toEqual([508, 514]);
    expect(result.results.find((row) => row.vmid === 514)?.desired).toEqual({
      onboot: 0,
      startup: null,
    });
  });
});
