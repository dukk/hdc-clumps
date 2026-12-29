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
      {
        system_id: "uptime-kuma-ext-a",
        mode: "oci-vm",
        oci: { instance_id: "ocid1.instance.oc1.example" },
        configure: { ssh: { host: "203.0.113.10", user: "ubuntu" } },
        uptime_kuma_auth: { api_url: "http://127.0.0.1:3001", api_via_ssh: true },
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
      return structuredClone(state.pages);
    },
    async getStatusPage(slug) {
      state.calls.push({ mutating: false, detail: `getStatusPage ${slug}` });
      const page = state.pages.find((p) => p.slug === slug);
      return { publicGroupList: page?.publicGroupList ?? [] };
    },
    async deleteMonitor(id) {
      state.calls.push({ mutating: true, detail: `deleteMonitor ${id}` });
      state.monitors = state.monitors.filter((m) => m.id !== id);
      return { ok: true };
    },
    async addMonitor() {
      state.calls.push({ mutating: true, detail: "addMonitor" });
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
      {
        id: 10,
        name: "typotests.com",
        type: "http",
        url: "https://typotests.com",
        parent: 1,
        tags: [{ name: "edge" }],
      },
      {
        id: 11,
        name: "mail.typotests.com",
        type: "http",
        url: "https://mail.typotests.com",
        tags: [],
      },
      {
        id: 12,
        name: "dup",
        type: "ping",
        hostname: "a.example.invalid",
        tags: [],
      },
      {
        id: 13,
        name: "dup",
        type: "ping",
        hostname: "b.example.invalid",
        tags: [],
      },
      {
        id: 1,
        name: "Public",
        type: "group",
        tags: [],
      },
      {
        id: 14,
        name: "Pi-hole A",
        type: "http",
        url: "http://pi-hole-a.home.example.invalid/admin",
        tags: [],
      },
      {
        id: 20,
        name: "typotests.example",
        type: "http",
        url: "https://typotests.example",
        tags: [],
      },
      {
        id: 21,
        name: "mail.typotests.example",
        type: "http",
        url: "https://mail.typotests.example",
        tags: [],
      },
    ],
    pages: [
      {
        slug: "public",
        title: "Public",
        publicGroupList: [{ name: "Edge", monitorList: [{ id: 10 }] }],
      },
    ],
  };
}

async function runNamed(argv, state = liveState()) {
  state.proxmoxCalls = state.proxmoxCalls ?? 0;
  const result = await runUptimeKumaMaintain({
    clumpRoot: "/tmp/uptime-kuma",
    repoRoot: "/tmp",
    proxmoxRoot: "/tmp/proxmox",
    cfg: cfg(),
    argv,
    vaultAccess: { unlock: async () => {}, getSecret: async () => "x" },
    log: () => {},
    deps: {
      maintainUptimeKumaInCt: async () => {
        state.guestCalls += 1;
        return { ok: true };
      },
      maintainUptimeKumaOverSsh: async () => {
        state.guestCalls += 1;
        return { ok: true };
      },
      ensureGuestLinuxBaseline: async () => {
        state.guestCalls += 1;
        return { ok: true };
      },
      resolvePveSshForHost: () => {
        state.proxmoxCalls += 1;
        return { user: "root", host: "pve.example.invalid" };
      },
      resolveCredentials: async () => ({
        username: "admin",
        password: "x",
        usernameEnv: "HDC_UPTIME_KUMA_USERNAME",
      }),
      withTunnel: async (opts, fn) => fn({ apiUrl: opts.apiUrl }),
      createClient: () => createClient(state),
    },
  });
  return { result, state };
}

const LISTING_AND_SESSION = new Set([
  "login",
  "disconnect",
  "getMonitorList",
  "getStatusPageList",
  "getStatusPage public",
]);

describe("uptime-kuma named monitor prune argv", () => {
  it("rejects unknown flags, --only prune without monitors, and --monitor without --only prune", () => {
    expect(() => parseUptimeKumaMaintainArgv(["--wat"])).toThrow(/unknown flag --wat/);
    expect(() => parseUptimeKumaMaintainArgv(["--only", "prune"])).toThrow(/requires --monitor/);
    expect(() => parseUptimeKumaMaintainArgv(["--monitor", "typotests.com"])).toThrow(/require --only prune/);
  });

  it("collects repeatable --monitor names", () => {
    const parsed = parseUptimeKumaMaintainArgv([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "typotests.com",
      "--monitor",
      "mail.typotests.com",
    ]);
    expect(parsed.monitors).toEqual(["typotests.com", "mail.typotests.com"]);
    expect(parsed.namedPrune).toBe(true);
  });
});

describe("uptime-kuma named monitor prune", () => {
  it("dry-run lists exact matches and writes nothing", async () => {
    const { result, state } = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "typotests.com",
      "--dry-run",
    ]);
    expect(result.ok).toBe(true);
    expect(state.guestCalls).toBe(0);
    expect(state.calls.filter((c) => c.mutating)).toEqual([]);
    const found = result.named_prune.results[0].found;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: 10,
      name: "typotests.com",
      type: "http",
      url: "https://typotests.com",
      group: "Public",
      tags: ["edge"],
      status_pages: ["public"],
    });
    expect(state.monitors.some((m) => m.name === "typotests.com")).toBe(true);
  });

  it("does not treat mail.typotests.com as a match for typotests.com", async () => {
    const { result } = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "typotests.com",
      "--dry-run",
    ]);
    expect(result.named_prune.results[0].found.map((m) => m.name)).toEqual(["typotests.com"]);
  });

  it("does not treat mail.typotests.example as a match for typotests.example", async () => {
    const { result, state } = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "typotests.example",
      "--dry-run",
    ]);
    expect(result.ok).toBe(true);
    expect(result.named_prune.results[0].found.map((m) => m.name)).toEqual(["typotests.example"]);
    expect(state.monitors.some((m) => m.name === "mail.typotests.example")).toBe(true);
  });

  it("refuses duplicate names unless --monitor-id is given", async () => {
    const refused = await runNamed(["--instance", "a", "--only", "prune", "--monitor", "dup"]);
    expect(refused.result.ok).toBe(false);
    expect(refused.state.calls.filter((c) => c.mutating)).toEqual([]);

    const byId = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor-id",
      "12",
    ]);
    expect(byId.result.ok).toBe(true);
    expect(byId.state.monitors.some((m) => m.id === 12)).toBe(false);
    expect(byId.state.monitors.some((m) => m.id === 13)).toBe(true);
  });

  it("refuses a monitor still declared in config and a group with children", async () => {
    const declared = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "Pi-hole A",
    ]);
    expect(declared.result.ok).toBe(false);
    expect(declared.result.named_prune.results[0].errors.join("\n")).toMatch(
      /still declared in config/,
    );
    expect(declared.state.calls.filter((c) => c.mutating)).toEqual([]);
    expect(declared.state.monitors.some((m) => m.name === "Pi-hole A")).toBe(true);

    const group = await runNamed(["--instance", "a", "--only", "prune", "--monitor", "Public"]);
    expect(group.result.ok).toBe(false);
    expect(group.state.calls.filter((c) => c.mutating)).toEqual([]);
  });

  it("reports a missing name as already gone and deletes the others with readback", async () => {
    const { result, state } = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "typotests.com",
      "--monitor",
      "already-gone.example",
    ]);
    expect(result.ok).toBe(true);
    expect(result.named_prune.results[0].already_gone).toEqual(["already-gone.example"]);
    expect(result.named_prune.results[0].found[0].name).toBe("typotests.com");
    expect(state.monitors.some((m) => m.id === 10)).toBe(false);
    expect(state.calls.some((c) => c.detail === "deleteMonitor 10")).toBe(true);
    expect(state.guestCalls).toBe(0);
  });

  it("live --only prune calls only listing and delete of the named monitor", async () => {
    const { result, state } = await runNamed([
      "--instance",
      "a",
      "--only",
      "prune",
      "--monitor",
      "typotests.example",
    ]);
    expect(result.ok).toBe(true);
    expect(state.guestCalls).toBe(0);
    expect(state.proxmoxCalls).toBe(0);
    expect(state.calls.filter((c) => c.mutating).map((c) => c.detail)).toEqual(["deleteMonitor 20"]);
    expect(
      state.calls.every(
        (c) => LISTING_AND_SESSION.has(c.detail) || c.detail === "deleteMonitor 20",
      ),
    ).toBe(true);
    expect(state.calls.map((c) => c.detail)).toEqual([
      "login",
      "getMonitorList",
      "getStatusPageList",
      "getStatusPage public",
      "deleteMonitor 20",
      "getMonitorList",
      "disconnect",
    ]);
    expect(state.monitors.some((m) => m.id === 20)).toBe(false);
    expect(state.monitors.some((m) => m.id === 21)).toBe(true);
  });

  it("selects ext-a without a Proxmox container", async () => {
    const { result, state } = await runNamed([
      "--instance",
      "ext-a",
      "--only",
      "prune",
      "--monitor",
      "mail.typotests.com",
      "--dry-run",
    ]);
    expect(result.ok).toBe(true);
    expect(result.named_prune.results[0].system_id).toBe("uptime-kuma-ext-a");
    expect(state.guestCalls).toBe(0);
    expect(state.proxmoxCalls).toBe(0);
    expect(state.calls.filter((c) => c.mutating)).toEqual([]);
  });

  it("live --only prune deletes a named monitor on ext-a with no Proxmox container", async () => {
    const { result, state } = await runNamed([
      "--instance",
      "ext-a",
      "--only",
      "prune",
      "--monitor",
      "mail.typotests.example",
    ]);
    expect(result.ok).toBe(true);
    expect(result.named_prune.results[0].system_id).toBe("uptime-kuma-ext-a");
    expect(state.guestCalls).toBe(0);
    expect(state.proxmoxCalls).toBe(0);
    expect(state.calls.filter((c) => c.mutating).map((c) => c.detail)).toEqual(["deleteMonitor 21"]);
    expect(state.monitors.some((m) => m.id === 21)).toBe(false);
    expect(state.monitors.some((m) => m.id === 20)).toBe(true);
  });
});
