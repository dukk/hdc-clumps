import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { maybeRunLxcRootRotate, APPLY_SCRIPT } from "./proxmox-lxc-root-rotate.mjs";

const FIXTURE = "fixture-rotate-secret-not-real";
const HASH = "$6$fixturehashnotrealsecret";

function baseDeps(overrides = {}) {
  const store = { ...(overrides.store ?? {}) };
  const calls = [];
  const logs = [];
  const vault = {
    store,
    async getSecret(key) {
      if (overrides.vaultMode === "locked") throw new Error("Vault is locked");
      if (overrides.vaultMode === "failed") throw new Error("vault read failed");
      return store[key] ?? "";
    },
    async setSecret(key, value) {
      calls.push(`set:${key}`);
      if (overrides.saveFails) throw new Error("save failed");
      store[key] = value;
    },
    async deleteSecret(key) {
      delete store[key];
    },
  };
  const deps = {
    vault,
    log: (line) => logs.push(line),
    findGuestConfig: () => ({
      clump: "pi-hole",
      deployment: {
        system_id: "pi-hole-a",
        proxmox: {
          host_id: "pve-d",
          lxc: { vmid: overrides.vmid ?? 490, hostname: "pi-hole-a", password: "exposed-fixture-not-real" },
        },
      },
      defaults: {},
    }),
    authorize: async () => ({}),
    fetchResources: async () => [
      {
        vmid: overrides.vmid ?? 490,
        node: overrides.node ?? "pve-a",
        name: overrides.liveName ?? "pi-hole-a",
        type: overrides.type ?? "lxc",
        status: overrides.running === false ? "stopped" : "running",
        template: overrides.template ? 1 : 0,
      },
    ],
    readConfig: async () => ({ lock: overrides.lock ?? "", template: overrides.template ? 1 : 0 }),
    readStatus: async () => ({ status: overrides.running === false ? "stopped" : "running" }),
    listSnapshots: async () => (overrides.snapshot ? [{ name: "snap1" }] : []),
    backupRunning: async () => Boolean(overrides.backup),
    readLockState: async () => ({ state: overrides.lockState ?? "locked" }),
    guestMatchesPassword: async (password) => {
      if (typeof overrides.guestMatches === "function") return overrides.guestMatches(password, store);
      return overrides.guestMatches ?? false;
    },
    generatePassword: () => FIXTURE,
    applyPassword: async (opts) => {
      calls.push("apply");
      calls.push(`apply-node:${opts.node}`);
      if (overrides.applyFails) return { ok: false, message: "apply failed" };
      return { ok: true, lockState: overrides.lockState ?? "locked" };
    },
    sshForNode: () => ({ user: "root", host: "pve.example.invalid" }),
    calls,
    logs,
  };
  return deps;
}

async function run(argv, deps) {
  const result = await maybeRunLxcRootRotate(argv, "/tmp/proxmox", deps);
  const blob = JSON.stringify(result) + deps.logs.join("\n") + deps.calls.join("\n") + APPLY_SCRIPT;
  expect(blob).not.toContain(FIXTURE);
  expect(blob).not.toContain(HASH);
  expect(blob).not.toContain("exposed-fixture-not-real");
  return result;
}

describe("rotate-lxc-root", () => {
  it("dry-run reports the live node and writes nothing", async () => {
    const deps = baseDeps({ store: { HDC_LXC_ROOT_PASSWORD_PI_HOLE_A: "vault-fixture-not-real" }, guestMatches: true });
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], deps);
    expect(result.ok).toBe(true);
    expect(result.result.node).toBe("pve-a");
    expect(result.result.dry_run).toBe(true);
    expect(result.result.vault_key).toBe("HDC_LXC_ROOT_PASSWORD_PI_HOLE_A");
    expect(deps.calls).toEqual([]);
  });

  it("refuses CT 488, a hostname mismatch, a QEMU VM, a lock, a snapshot, and a backup", async () => {
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps({ vmid: 488 }))).ok).toBe(false);
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps({ liveName: "other" }))).ok).toBe(false);
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps({ type: "qemu" }))).ok).toBe(false);
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps({ lock: "snapshot" }))).ok).toBe(false);
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps({ snapshot: true }))).ok).toBe(false);
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], baseDeps({ backup: true }))).ok).toBe(false);
  });

  it("refuses a wrong --node", async () => {
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--node", "pve-d", "--dry-run"], baseDeps());
    expect(result.ok).toBe(false);
    expect(result.result.message).toMatch(/live node is pve-a/);
  });

  it("stops before the guest when the vault is locked or the save fails", async () => {
    const locked = baseDeps({ vaultMode: "locked" });
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], locked)).ok).toBe(false);
    expect(locked.calls).toEqual([]);
    const save = baseDeps({ saveFails: true });
    expect((await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], save)).ok).toBe(false);
    expect(save.calls.includes("apply")).toBe(false);
  });

  it("saves the vault before touching the guest and resumes an interrupted run", async () => {
    const deps = baseDeps({ guestMatches: false });
    const first = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], deps);
    expect(first.ok).toBe(true);
    expect(deps.calls[0]).toBe("set:HDC_LXC_ROOT_PASSWORD_PI_HOLE_A");
    expect(deps.calls).toContain("apply");
    expect(deps.calls).toContain("apply-node:pve-a");

    const interrupted = baseDeps({
      store: { HDC_LXC_ROOT_PASSWORD_PI_HOLE_A: "saved-fixture-not-real" },
      guestMatches: false,
    });
    const resumed = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a"], interrupted);
    expect(resumed.ok).toBe(true);
    expect(resumed.result.generated).toBe(false);
    expect(interrupted.calls.some((c) => c.startsWith("set:"))).toBe(false);
  });

  it("reports an empty root hash", async () => {
    const result = await run(["--rotate-lxc-root", "--system-id", "pi-hole-a", "--dry-run"], baseDeps({ lockState: "empty" }));
    expect(result.ok).toBe(false);
    expect(result.result.message).toMatch(/empty/);
  });
});

describe("every LXC deploy caller uses resolveLxcRootPassword", () => {
  it("finds no deploy script that sets an LXC password without the helper", () => {
    const root = join(process.cwd(), "..", "hdc-clumps", "services");
    const offenders = [];
    for (const name of readdirSync(root)) {
      const file = join(root, name, "deploy", "run.mjs");
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!text.includes("createContainer")) continue;
      if (!text.includes("resolveLxcRootPassword")) offenders.push(name);
      if (text.includes("HDC_PROXMOX_LXC_ROOT_PASSWORD")) offenders.push(`${name}:env-bypass`);
    }
    expect(offenders).toEqual([]);
  });
});
