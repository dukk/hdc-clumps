import { beforeEach, describe, expect, it, vi } from "vitest";

const guestIo = {
  /** @type {(cmd: string) => void} */
  onPct: () => {},
  installed: "2.5.0",
};

vi.mock("hdc/package/pve-pct-remote.mjs", () => ({
  pctExec: (_user, _host, _vmid, cmd) => {
    guestIo.onPct(String(cmd));
    if (String(cmd).includes(".hdc-release-tag")) {
      return { status: 0, stdout: `${guestIo.installed}\n`, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  },
}));

vi.mock("../../ollama/lib/ollama-install.mjs", () => ({
  waitForCt: async () => true,
  resolvePveSshForHost: () => ({ user: "root", host: "pve.example.invalid" }),
}));

vi.mock("./uptime-kuma-release.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveReleaseTarget: async () => ({
      tag: "2.5.13",
      tarballUrl: "https://example.invalid/uptime-kuma-2.5.13.tar.gz",
    }),
  };
});

const { runUptimeKumaMaintain } = await import("./uptime-kuma-maintain-run.mjs");
const {
  buildHealthCheckScript,
  buildUpgradeScript,
  maintainUptimeKumaInCt,
} = await import("./uptime-kuma-maintain.mjs");

const MUTATING_KUMA = new Set([
  "addTag",
  "addMonitorTag",
  "deleteMonitorTag",
  "addMonitor",
  "editMonitor",
  "deleteMonitor",
  "addStatusPage",
  "saveStatusPage",
  "deleteStatusPage",
  "addNotification",
  "editNotification",
  "deleteNotification",
  "testNotification",
]);

/**
 * @param {string} cmd
 */
function guestCommandIsMutating(cmd) {
  const text = String(cmd);
  if (text.includes("systemctl restart") || text.includes("systemctl stop") || text.includes("systemctl start")) {
    return true;
  }
  if (text.includes("npm install") || text.includes("apt-get") || text.includes("curl ")) return true;
  if (text.includes("rm -rf /opt/uptime-kuma")) return true;
  if (text === buildHealthCheckScript()) return true;
  if (text.includes("uptime-kuma-") && text.includes(".tar.gz")) return true;
  return false;
}

function createRecorder() {
  /** @type {{ kind: string; mutating: boolean; detail: string }[]} */
  const calls = [];
  return {
    calls,
    record(kind, mutating, detail) {
      calls.push({ kind, mutating, detail });
    },
    mutating() {
      return calls.filter((c) => c.mutating);
    },
  };
}

function createKumaClient(recorder, liveMonitors) {
  const monitors = structuredClone(liveMonitors);
  const client = {
    async login() {
      recorder.record("kuma", false, "login");
    },
    async disconnect() {
      recorder.record("kuma", false, "disconnect");
    },
    async getMonitorList() {
      recorder.record("kuma", false, "getMonitorList");
      return structuredClone(monitors);
    },
    async getTags() {
      recorder.record("kuma", false, "getTags");
      return [];
    },
    async getNotificationList() {
      recorder.record("kuma", false, "getNotificationList");
      return [];
    },
    async getStatusPageList() {
      recorder.record("kuma", false, "getStatusPageList");
      return [];
    },
    async getStatusPage() {
      recorder.record("kuma", false, "getStatusPage");
      return { config: {}, publicGroupList: [] };
    },
    async getHeartbeatList() {
      recorder.record("kuma", false, "getHeartbeatList");
      return {};
    },
  };
  for (const name of MUTATING_KUMA) {
    client[name] = async (...args) => {
      recorder.record("kuma", true, `${name} ${JSON.stringify(args[0] ?? null)}`);
      return { ok: true, monitorID: 99 };
    };
  }
  return client;
}

function sampleCfg() {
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
    notifications: [
      {
        id: "hdc-ops-discord",
        name: "HDC Ops Discord",
        type: "discord",
        managed: true,
        discord_webhook_vault_key: "HDC_OPS_DISCORD_WEBHOOK_URL",
        apply_to_monitors: true,
      },
    ],
    deployments: [
      {
        system_id: "uptime-kuma-a",
        mode: "proxmox-lxc",
        proxmox: { host_id: "hypervisor-h", lxc: { vmid: 105 } },
        uptime_kuma: { release: "2.5.13" },
      },
    ],
  };
}

/**
 * @param {ReturnType<typeof createRecorder>} recorder
 * @param {string[]} argv
 */
async function runDry(recorder, argv) {
  const liveMonitors = [
    {
      id: 1,
      name: "Pi-hole A",
      type: "http",
      url: "http://old.example.invalid",
      interval: 60,
    },
    {
      id: 2,
      name: "typotests.com",
      type: "http",
      url: "https://typotests.com",
      interval: 60,
    },
  ];

  return runUptimeKumaMaintain({
    clumpRoot: "/tmp/uptime-kuma",
    repoRoot: "/tmp",
    proxmoxRoot: "/tmp/proxmox",
    cfg: sampleCfg(),
    argv,
    vaultAccess: {
      unlock: async () => {},
      getSecret: async () => "unused",
    },
    log: () => {},
    deps: {
      resolvePveSshForHost: () => ({ user: "root", host: "pve.example.invalid" }),
      io: {
        waitForCt: async () => {
          recorder.record("exec", false, "waitForCt");
          return true;
        },
        pctExec: (_user, _host, _vmid, cmd) => {
          const mutating = guestCommandIsMutating(cmd);
          recorder.record("exec", mutating, String(cmd).slice(0, 120));
          if (String(cmd).includes(".hdc-release-tag")) {
            return { status: 0, stdout: "2.5.0\n", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        resolveReleaseTarget: async () => {
          recorder.record("http", false, "resolveReleaseTarget");
          return {
            tag: "2.5.13",
            tarballUrl: "https://example.invalid/uptime-kuma-2.5.13.tar.gz",
          };
        },
      },
      ensureGuestLinuxBaseline: async () => {
        recorder.record("exec", true, "ensureGuestLinuxBaseline");
        recorder.record("proxmox", true, "PUT guest resources");
        return { ok: true };
      },
      createConfigureExec: () => ({
        label: "pct",
        run: (cmd) => {
          recorder.record("exec", true, `baseline ${String(cmd).slice(0, 80)}`);
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
      resolveCredentials: async () => ({
        username: "admin",
        password: "unused",
        usernameEnv: "HDC_UPTIME_KUMA_USERNAME",
      }),
      withTunnel: async (tunnelOpts, fn) => fn({ apiUrl: tunnelOpts.apiUrl }),
      createClient: () => createKumaClient(recorder, liveMonitors),
    },
  });
}

describe("uptime-kuma maintain --dry-run", () => {
  beforeEach(() => {
    guestIo.installed = "2.5.0";
    guestIo.onPct = () => {};
  });

  const cases = [
    ["--instance", "a", "--dry-run"],
    ["--instance", "a", "--prune", "--dry-run"],
    ["--instance", "a", "--skip-upgrade", "--dry-run"],
    ["--instance", "a", "--prune", "--skip-upgrade", "--dry-run"],
  ];

  for (const argv of cases) {
    it(`makes no mutating exec, Proxmox, or Kuma call (${argv.join(" ")})`, async () => {
      const recorder = createRecorder();
      const result = await runDry(recorder, argv);
      expect(result.dry_run).toBe(true);
      expect(recorder.mutating(), JSON.stringify(recorder.mutating(), null, 2)).toEqual([]);
      expect(recorder.calls.some((c) => c.kind === "kuma" && c.detail === "getMonitorList")).toBe(true);
    });
  }

  it("maintainUptimeKumaInCt dry-run does not upgrade or restart a 2.5.0 guest", async () => {
    const recorder = createRecorder();
    guestIo.onPct = (cmd) => {
      recorder.record("exec", guestCommandIsMutating(cmd), cmd.slice(0, 160));
    };
    const result = await maintainUptimeKumaInCt(
      "root",
      "pve.example.invalid",
      105,
      { release: "2.5.13" },
      { dryRun: true },
    );
    expect(result.ok).toBe(true);
    expect(result.upgraded).toBe(false);
    expect(recorder.mutating(), JSON.stringify(recorder.mutating(), null, 2)).toEqual([]);
    expect(recorder.calls.some((c) => String(c.detail).includes("systemctl stop"))).toBe(false);
    expect(buildUpgradeScript("2.5.13", "https://example.invalid/uptime-kuma-2.5.13.tar.gz")).toContain(
      "systemctl stop uptime-kuma",
    );
  });
});
