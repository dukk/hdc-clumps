import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLxcGuestResources } from "./proxmox-guest-resources.mjs";
import * as pveHttp from "./pve-http.mjs";

const apiOpts = {
  apiBase: "https://pve.test:8006",
  authorization: "PVEAPIToken=test",
  rejectUnauthorized: true,
  node: "hypervisor-a",
  vmid: 153,
  memoryMb: 2000,
  cores: 2,
  readbackAttempts: 3,
  readbackDelayMs: 0,
};

/**
 * @param {object} [init]
 */
function createMockPve(init = {}) {
  const state = {
    memory: init.memory ?? 1024,
    cores: init.cores ?? 2,
    status: init.status ?? "running",
    mem: init.mem ?? 400 * 1024 * 1024,
    maxmem: (init.memory ?? 1024) * 1024 * 1024,
    pendingMemory: init.pendingMemory,
    pendingCores: init.pendingCores,
    shutdownHangs: Boolean(init.shutdownHangs),
    putFails: Boolean(init.putFails),
    readbackMemory: init.readbackMemory,
    readbackMaxmem: init.readbackMaxmem,
  };
  /** @type {{ method: string, path: string, body?: string }[]} */
  const calls = [];

  const impl = async (method, _base, path, _auth, _reject, formBody) => {
    calls.push({ method, path, body: formBody });
    if (method === "GET" && path.endsWith("/config")) {
      const memory = state.readbackMemory !== undefined && calls.some((c) => c.method === "PUT")
        ? state.readbackMemory
        : state.memory;
      return { data: { memory, cores: state.cores } };
    }
    if (method === "GET" && path.endsWith("/pending")) {
      if (state.pendingMemory === undefined && state.pendingCores === undefined) {
        return { data: [] };
      }
      return {
        data: [
          { key: "memory", value: state.memory, pending: state.pendingMemory },
          { key: "cores", value: state.cores, pending: state.pendingCores },
        ],
      };
    }
    if (method === "GET" && path.endsWith("/status/current")) {
      const maxmem =
        state.readbackMaxmem !== undefined && calls.some((c) => c.method === "PUT")
          ? state.readbackMaxmem
          : state.maxmem;
      return {
        data: {
          status: state.status,
          mem: state.mem,
          maxmem,
        },
      };
    }
    if (method === "PUT" && path.endsWith("/config")) {
      if (state.putFails) throw new Error("config write failed");
      const params = new URLSearchParams(formBody ?? "");
      if (params.has("memory")) state.memory = Number(params.get("memory"));
      if (params.has("cores")) state.cores = Number(params.get("cores"));
      state.maxmem = state.memory * 1024 * 1024;
      return { data: null };
    }
    if (method === "POST" && path.endsWith("/status/shutdown")) {
      if (state.shutdownHangs) {
        return { data: "UPID:hypervisor-a:0001:shutdown" };
      }
      state.status = "stopped";
      return { data: "UPID:hypervisor-a:0001:shutdown" };
    }
    if (method === "POST" && path.endsWith("/status/start")) {
      state.status = "running";
      return { data: "UPID:hypervisor-a:0002:start" };
    }
    if (method === "POST" && path.endsWith("/status/stop")) {
      state.status = "stopped";
      return { data: "UPID:hypervisor-a:0003:stop" };
    }
    if (method === "GET" && path.includes("/tasks/")) {
      return { data: { status: "stopped", exitstatus: "OK" } };
    }
    return { data: null };
  };

  return { state, calls, impl };
}

function stateChangingStatusCalls(calls) {
  return calls.filter(
    (c) =>
      c.method === "POST" &&
      /\/status\/(stop|shutdown|start|reboot)$/.test(c.path),
  );
}

function stopCalls(calls) {
  return calls.filter((c) => c.path.endsWith("/status/stop"));
}

function configWrites(calls) {
  return calls.filter((c) => c.method === "PUT" && c.path.endsWith("/config"));
}

describe("applyLxcGuestResources", () => {
  beforeEach(() => {
    vi.spyOn(pveHttp, "pveJsonRequest");
    vi.spyOn(pveHttp, "waitForPveTask").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("live memory increase on a running CT writes config once and never changes power state", async () => {
    const mock = createMockPve({ memory: 1024, cores: 2, status: "running" });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    const result = await applyLxcGuestResources(apiOpts);

    expect(stopCalls(mock.calls)).toEqual([]);
    expect(stateChangingStatusCalls(mock.calls)).toEqual([]);
    expect(configWrites(mock.calls)).toHaveLength(1);
    expect(configWrites(mock.calls)[0].body).toContain("memory=2000");
    expect(result.changed).toBe(true);
    expect(result.live).toBe(true);
  });

  it("fails when live readback maxmem does not match the MiB config", async () => {
    const mock = createMockPve({
      memory: 1024,
      cores: 2,
      status: "running",
      readbackMaxmem: 1024 * 1024 * 1024,
    });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    await expect(applyLxcGuestResources(apiOpts)).rejects.toThrow(/readback mismatch/);
    expect(stopCalls(mock.calls)).toEqual([]);
  });

  it("uses shutdown with forceStop=0 when a restart is required", async () => {
    const mock = createMockPve({
      memory: 4096,
      cores: 2,
      status: "running",
      mem: 3000 * 1024 * 1024,
    });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    const result = await applyLxcGuestResources(apiOpts);

    expect(result.changed).toBe(true);
    expect(result.applyMode).toBe("restart");
    const shutdown = mock.calls.find((c) => c.path.endsWith("/status/shutdown"));
    expect(shutdown).toBeTruthy();
    expect(shutdown?.body).toContain("forceStop=0");
    expect(shutdown?.body).toContain("timeout=");
    expect(stopCalls(mock.calls)).toEqual([]);
    expect(mock.calls.some((c) => c.path.endsWith("/status/start"))).toBe(true);
  });

  it("fails a shutdown timeout with no stop call and no config write", async () => {
    const mock = createMockPve({
      memory: 4096,
      cores: 2,
      status: "running",
      mem: 3000 * 1024 * 1024,
      shutdownHangs: true,
    });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);
    vi.mocked(pveHttp.waitForPveTask).mockRejectedValue(new Error("Proxmox task timed out"));

    await expect(applyLxcGuestResources(apiOpts)).rejects.toThrow(/still running/);
    expect(configWrites(mock.calls)).toEqual([]);
    expect(stopCalls(mock.calls)).toEqual([]);
    expect(mock.state.status).toBe("running");
  });

  it("starts the container again when the change fails after a clean shutdown", async () => {
    const mock = createMockPve({
      memory: 4096,
      cores: 2,
      status: "running",
      mem: 3000 * 1024 * 1024,
      putFails: true,
    });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    await expect(applyLxcGuestResources(apiOpts)).rejects.toThrow(/config write failed/);
    expect(mock.calls.some((c) => c.path.endsWith("/status/shutdown"))).toBe(true);
    expect(mock.calls.some((c) => c.path.endsWith("/status/start"))).toBe(true);
    expect(mock.state.status).toBe("running");
    expect(stopCalls(mock.calls)).toEqual([]);
  });

  it("does nothing when memory and cores already match", async () => {
    const mock = createMockPve({ memory: 2000, cores: 2, status: "running" });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    const result = await applyLxcGuestResources(apiOpts);

    expect(result.changed).toBe(false);
    expect(configWrites(mock.calls)).toEqual([]);
    expect(stateChangingStatusCalls(mock.calls)).toEqual([]);
    expect(stopCalls(mock.calls)).toEqual([]);
  });

  it("updates config on an already stopped container and leaves it stopped", async () => {
    const mock = createMockPve({ memory: 1024, cores: 2, status: "stopped", mem: 0 });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    const result = await applyLxcGuestResources(apiOpts);

    expect(result.changed).toBe(true);
    expect(result.applyMode).toBe("stopped");
    expect(configWrites(mock.calls)).toHaveLength(1);
    expect(mock.calls.some((c) => c.path.endsWith("/status/start"))).toBe(false);
    expect(mock.state.status).toBe("stopped");
    expect(stopCalls(mock.calls)).toEqual([]);
  });

  it("applies sizing on a freshly created stopped container without a force-stop", async () => {
    const mock = createMockPve({ memory: 512, cores: 1, status: "stopped", mem: 0 });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);

    const result = await applyLxcGuestResources({
      ...apiOpts,
      memoryMb: 2000,
      cores: 2,
      rebootOnChange: true,
    });

    expect(result.changed).toBe(true);
    expect(configWrites(mock.calls)).toHaveLength(1);
    expect(stopCalls(mock.calls)).toEqual([]);
    expect(mock.calls.some((c) => c.path.endsWith("/status/start"))).toBe(false);
  });

  it("never calls /status/stop on the live, restart, stopped, or no-op paths", async () => {
    for (const init of [
      { memory: 1024, cores: 2, status: "running" },
      { memory: 4096, cores: 2, status: "running", mem: 3000 * 1024 * 1024 },
      { memory: 1024, cores: 2, status: "stopped", mem: 0 },
      { memory: 2000, cores: 2, status: "running" },
    ]) {
      const mock = createMockPve(init);
      vi.mocked(pveHttp.pveJsonRequest).mockImplementation(mock.impl);
      await applyLxcGuestResources(apiOpts);
      expect(stopCalls(mock.calls)).toEqual([]);
    }
  });

  it("dry-run reports whether the change is live or needs a restart", async () => {
    const live = createMockPve({ memory: 1024, cores: 2, status: "running" });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(live.impl);
    const liveLines = [];
    const liveResult = await applyLxcGuestResources({
      ...apiOpts,
      dryRun: true,
      log: (line) => liveLines.push(line),
    });
    expect(liveResult.dryRun).toBe(true);
    expect(liveResult.live).toBe(true);
    expect(liveLines.some((l) => /live/.test(l))).toBe(true);
    expect(configWrites(live.calls)).toEqual([]);

    const restart = createMockPve({
      memory: 4096,
      cores: 2,
      status: "running",
      mem: 3000 * 1024 * 1024,
    });
    vi.mocked(pveHttp.pveJsonRequest).mockImplementation(restart.impl);
    const restartLines = [];
    const restartResult = await applyLxcGuestResources({
      ...apiOpts,
      dryRun: true,
      log: (line) => restartLines.push(line),
    });
    expect(restartResult.live).toBe(false);
    expect(restartLines.some((l) => /restart/.test(l))).toBe(true);
    expect(configWrites(restart.calls)).toEqual([]);
    expect(stopCalls(restart.calls)).toEqual([]);
  });
});
