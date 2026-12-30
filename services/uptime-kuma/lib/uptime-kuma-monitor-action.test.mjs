import { describe, expect, it } from "vitest";

import { parseUptimeKumaMaintainArgv } from "./uptime-kuma-maintain-argv.mjs";
import { runUptimeKumaMaintain } from "./uptime-kuma-maintain-run.mjs";

function cfg() {
  return {
    schema_version: 5,
    uptime_kuma_auth: {
      api_url: "http://192.0.2.105:3001",
      username_env: "HDC_UPTIME_KUMA_USERNAME",
      password_vault_key: "HDC_UPTIME_KUMA_PASSWORD",
    },
    monitors: [
      {
        id: "pi-hole-a",
        name: "Pi-hole A",
        type: "http",
        url: "http://pi-hole-a.home.example.invalid/admin",
        managed: true,
      },
    ],
    deployments: [
      {
        system_id: "uptime-kuma-a",
        mode: "proxmox-lxc",
        proxmox: { host_id: "hypervisor-h", lxc: { vmid: 105 } },
      },
    ],
  };
}

function createClient(state) {
  return {
    async login() {
      state.calls.push({ mutating: false, detail: "login" });
    },
    async disconnect() {
      state.calls.push({ mutating: false, detail: "disconnect" });
    },
    async getMonitorList() {
      state.calls.push({ mutating: false, detail: "getMonitorList" });
      return structuredClone(state.monitors);
    },
    async getStatusPageList() {
      state.calls.push({ mutating: false, detail: "getStatusPageList" });
      return [];
    },
    async pauseMonitor(id) {
      state.calls.push({ mutating: true, detail: `pauseMonitor ${id}` });
      const row = state.monitors.find((m) => m.id === id);
      if (row) row.active = false;
    },
    async resumeMonitor(id) {
      state.calls.push({ mutating: true, detail: `resumeMonitor ${id}` });
      const row = state.monitors.find((m) => m.id === id);
      if (row) row.active = true;
    },
    async deleteMonitor(id) {
      state.calls.push({ mutating: true, detail: `deleteMonitor ${id}` });
      state.monitors = state.monitors.filter((m) => m.id !== id);
    },
    async editMonitor() {
      state.calls.push({ mutating: true, detail: "editMonitor" });
    },
  };
}

function liveState() {
  return {
    calls: [],
    guestCalls: 0,
    monitors: [
      { id: 67, name: "hdc-agents web", type: "http", active: true },
      { id: 96, name: "hdc-agents api", type: "http", active: false },
      { id: 14, name: "Pi-hole A", type: "http", active: true },
    ],
  };
}

async function runAction(argv, state = liveState()) {
  const logs = [];
  const result = await runUptimeKumaMaintain({
    clumpRoot: "/tmp/uptime-kuma",
    repoRoot: "/tmp",
    proxmoxRoot: "/tmp/proxmox",
    cfg: cfg(),
    argv,
    vaultAccess: { unlock: async () => {}, getSecret: async () => "x" },
    log: (line) => logs.push(line),
    deps: {
      maintainUptimeKumaInCt: async () => {
        state.guestCalls += 1;
        return { ok: true };
      },
      ensureGuestLinuxBaseline: async () => {
        state.guestCalls += 1;
        return { ok: true };
      },
      resolveCredentials: async () => ({
        username: "admin",
        password: "x",
        usernameEnv: "HDC_UPTIME_KUMA_USERNAME",
      }),
      withTunnel: async (opts, fn) => fn({ apiUrl: opts.apiUrl }),
      createClient: () => createClient(state),
      runUptimeKumaSync: async () => {
        state.calls.push({ mutating: true, detail: "sync" });
        return { ok: true };
      },
    },
  });
  return { result, state, logs };
}

describe("uptime-kuma scoped monitor argv", () => {
  it("parses --only monitors --monitor 67,96", () => {
    const parsed = parseUptimeKumaMaintainArgv([
      "--only",
      "monitors",
      "--monitor",
      "67,96",
      "--monitor-action",
      "pause",
      "--dry-run",
    ]);
    expect(parsed.monitorAction).toBe("pause");
    expect(parsed.actionMonitorIds).toEqual([67, 96]);
    expect(parsed.namedPrune).toBe(false);
  });

  it("refuses --monitor without --only monitors, and delete without --confirm-delete", () => {
    expect(() => parseUptimeKumaMaintainArgv(["--monitor", "67,96"])).toThrow(/--only monitors/);
    expect(() =>
      parseUptimeKumaMaintainArgv(["--only", "monitors", "--monitor", "67", "--monitor-action", "pause"]),
    ).not.toThrow();
    expect(() =>
      parseUptimeKumaMaintainArgv(["--only", "monitors", "--monitor", "67", "--monitor-action", "delete"]),
    ).toThrow(/--confirm-delete/);
    expect(() =>
      parseUptimeKumaMaintainArgv([
        "--only",
        "monitors",
        "--monitor",
        "67",
        "--monitor-action",
        "delete",
        "--dry-run",
      ]),
    ).not.toThrow();
  });
});

describe("uptime-kuma scoped monitor action", () => {
  it("prints id, name, and active state, then pauses only the listed monitors", async () => {
    const { result, state, logs } = await runAction([
      "--instance",
      "a",
      "--only",
      "monitors",
      "--monitor",
      "67,96",
      "--monitor-action",
      "pause",
    ]);
    expect(result.ok).toBe(true);
    expect(state.guestCalls).toBe(0);
    expect(logs.join("\n")).toMatch(/monitor 67 name="hdc-agents web" active=true/);
    expect(logs.join("\n")).toMatch(/monitor 96 name="hdc-agents api" active=false/);
    expect(logs.join("\n")).toMatch(/already paused/);
    expect(state.calls.filter((c) => c.mutating).map((c) => c.detail)).toEqual(["pauseMonitor 67"]);
    expect(state.calls.some((c) => c.detail === "getStatusPageList" || c.detail === "sync")).toBe(false);
    expect(state.monitors.find((m) => m.id === 14)?.active).toBe(true);
  });

  it("refuses an unknown id before any write", async () => {
    const { result, state, logs } = await runAction([
      "--instance",
      "a",
      "--only",
      "monitors",
      "--monitor",
      "67,404",
      "--monitor-action",
      "pause",
    ]);
    expect(result.ok).toBe(false);
    expect(logs.join("\n")).toMatch(/unknown monitor id 404/);
    expect(state.calls.filter((c) => c.mutating)).toEqual([]);
  });

  it("dry-run delete prints the monitors and writes nothing", async () => {
    const { result, state, logs } = await runAction([
      "--instance",
      "a",
      "--only",
      "monitors",
      "--monitor",
      "67,96",
      "--monitor-action",
      "delete",
      "--dry-run",
    ]);
    expect(result.ok).toBe(true);
    expect(logs.join("\n")).toMatch(/would delete id=67 name="hdc-agents web"/);
    expect(logs.join("\n")).toMatch(/would delete id=96 name="hdc-agents api"/);
    expect(state.calls.filter((c) => c.mutating)).toEqual([]);
    expect(state.monitors.map((m) => m.id)).toEqual([67, 96, 14]);
  });

  it("live delete with --confirm-delete removes only the listed ids", async () => {
    const { result, state } = await runAction([
      "--instance",
      "a",
      "--only",
      "monitors",
      "--monitor",
      "67,96",
      "--monitor-action",
      "delete",
      "--confirm-delete",
    ]);
    expect(result.ok).toBe(true);
    expect(state.calls.filter((c) => c.mutating).map((c) => c.detail)).toEqual([
      "deleteMonitor 67",
      "deleteMonitor 96",
    ]);
    expect(state.monitors.map((m) => m.id)).toEqual([14]);
  });
});
