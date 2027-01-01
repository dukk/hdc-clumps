import { describe, expect, it } from "vitest";

import { parseUnifiMaintainArgv, parseUnifiQueryArgv } from "./unifi-argv.mjs";
import { applySsidSync, planSsidSync, ssidQueryRecord } from "./unifi-ssid.mjs";
import { formatUniFiApiError } from "./unifi-api.mjs";
import { redactSecrets } from "./unifi-secrets.mjs";

const SENTINEL = "SENTINEL_PASSPHRASE_NEVER_LOG_9f3a";
const NET_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SSID_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_ID = "99999999-8888-4777-8666-555555555555";
const SYS_ID = "00000000-1111-4222-8333-444444444444";

function liveBroadcast(overrides = {}) {
  return {
    id: SSID_ID,
    type: "STANDARD",
    name: "example-wifi-a",
    enabled: true,
    hideName: false,
    clientIsolationEnabled: false,
    broadcastingFrequenciesGHz: [2.4, 5],
    network: { type: "SPECIFIC", networkId: NET_ID },
    advertiseDeviceName: false,
    arpProxyEnabled: false,
    bandSteeringEnabled: true,
    bssTransitionEnabled: true,
    channel2gLockedTo6: false,
    dtimPeriod2gLockedTo3: false,
    mloEnabled: false,
    multicastToUnicastConversionEnabled: false,
    uapsdEnabled: true,
    metadata: { origin: "USER_DEFINED" },
    vendorMysteryField: "keep-me",
    securityConfiguration: {
      type: "WPA2_PERSONAL",
      passphrase: SENTINEL,
      pmfMode: "OPTIONAL",
      fastRoamingEnabled: false,
    },
    ...overrides,
  };
}

function createMockApi(initial) {
  /** @type {{ method: string; id?: string; payload?: unknown }[]} */
  const calls = [];
  /** @type {Map<string, Record<string, unknown>>} */
  const store = new Map(initial.map((row) => [String(row.id), structuredClone(row)]));
  const api = {
    calls,
    store,
    async listBroadcasts() {
      calls.push({ method: "listBroadcasts" });
      return [...store.values()].map((r) => ({ id: r.id, name: r.name }));
    },
    async getBroadcast(id) {
      calls.push({ method: "getBroadcast", id });
      const row = store.get(id);
      if (!row) throw new Error(`missing ${id}`);
      return structuredClone(row);
    },
    async updateBroadcast(id, payload) {
      calls.push({ method: "updateBroadcast", id, payload: structuredClone(payload) });
      const prev = store.get(id) ?? {};
      store.set(id, { ...prev, ...structuredClone(payload), id, metadata: prev.metadata });
      return store.get(id);
    },
    async createBroadcast(payload) {
      calls.push({ method: "createBroadcast", payload: structuredClone(payload) });
      const id = "abcdefab-1111-4222-8333-444444444444";
      store.set(id, { ...structuredClone(payload), id, metadata: { origin: "USER_DEFINED" } });
      return store.get(id);
    },
    async deleteBroadcast(id) {
      calls.push({ method: "deleteBroadcast", id });
      store.delete(id);
    },
    async listNetworks() {
      calls.push({ method: "listNetworks" });
      return [{ id: NET_ID, name: "lan-example" }];
    },
  };
  return api;
}

function writeCalls(api) {
  return api.calls.filter((c) =>
    ["updateBroadcast", "createBroadcast", "deleteBroadcast"].includes(c.method),
  );
}

async function planAndApply(api, declared, opts = {}) {
  const liveDetails = [];
  for (const row of await api.listBroadcasts()) {
    liveDetails.push(await api.getBroadcast(String(row.id)));
  }
  const networks = await api.listNetworks();
  const logs = [];
  const plan = await planSsidSync({
    declared,
    liveDetails,
    networks,
    prune: Boolean(opts.prune),
    ssidFilters: opts.ssidFilters ?? [],
    readVaultKey: opts.readVaultKey ?? (async () => SENTINEL),
  });
  const result = await applySsidSync(api, plan, {
    dryRun: Boolean(opts.dryRun),
    log: (line) => logs.push(line),
    networks,
    readbackDelaysMs: opts.readbackDelaysMs,
  });
  return { plan, result, logs, liveDetails };
}

function assertNoSentinel(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  expect(text).not.toContain(SENTINEL);
  expect(text.toLowerCase()).not.toContain("passphrase_length");
}

describe("SSID argv", () => {
  it("prints help without treating it as an unknown flag", () => {
    expect(parseUnifiMaintainArgv(["--help"]).help).toBe(true);
    expect(parseUnifiQueryArgv(["-h"]).help).toBe(true);
  });

  it("rejects unknown flags", () => {
    const parsed = parseUnifiMaintainArgv(["--not-a-flag"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/unknown flag --not-a-flag/);
  });
});

describe("SSID sync", () => {
  const networks = [{ id: NET_ID, name: "lan-example" }];

  it("renames in place by id", async () => {
    const api = createMockApi([liveBroadcast()]);
    const { result } = await planAndApply(api, [{ id: SSID_ID, name: "example-wifi-renamed" }]);
    expect(result.ok).toBe(true);
    expect(api.store.has(SSID_ID)).toBe(true);
    expect(api.store.get(SSID_ID)?.name).toBe("example-wifi-renamed");
    expect(writeCalls(api).map((c) => c.method)).toEqual(["updateBroadcast"]);
    expect(writeCalls(api)[0].id).toBe(SSID_ID);
  });

  it("fails when declared id is missing live and does not create", async () => {
    const api = createMockApi([liveBroadcast()]);
    await expect(planAndApply(api, [{ id: OTHER_ID, name: "example-wifi-a" }])).rejects.toThrow(
      /does not exist live/,
    );
    expect(writeCalls(api)).toEqual([]);
  });

  it("preserves undeclared and unknown fields on update", async () => {
    const api = createMockApi([liveBroadcast()]);
    await planAndApply(api, [{ id: SSID_ID, hidden: true }]);
    const put = writeCalls(api)[0].payload;
    expect(put.hideName).toBe(true);
    expect(put.vendorMysteryField).toBe("keep-me");
    expect(put.bandSteeringEnabled).toBe(true);
    expect(put.securityConfiguration.pmfMode).toBe("OPTIONAL");
    expect(put.enabled).toBe(true);
    expect(put.name).toBe("example-wifi-a");
  });

  it("plans nothing when live bands are reordered numbers", async () => {
    const api = createMockApi([
      liveBroadcast({ broadcastingFrequenciesGHz: [5, 2.4], bandSteeringEnabled: false }),
    ]);
    const { plan, logs } = await planAndApply(api, [{ id: SSID_ID, bands: ["2.4", "5"] }]);
    expect(plan.summary.update).toBe(0);
    expect(plan.summary.unchanged).toBe(1);
    expect(writeCalls(api)).toEqual([]);
    expect(logs.join("\n")).not.toMatch(/disconnect/);
  });

  it("plans an update when the band set really changes", async () => {
    const api = createMockApi([liveBroadcast({ broadcastingFrequenciesGHz: [5, 2.4] })]);
    const { plan } = await planAndApply(api, [{ id: SSID_ID, bands: ["2.4"] }], { dryRun: true });
    expect(plan.update).toHaveLength(1);
    expect(plan.update[0].changes.some((change) => change.field === "bands")).toBe(true);
    expect(writeCalls(api)).toEqual([]);
  });

  it("keeps live bandSteeringEnabled on an unrelated update", async () => {
    const api = createMockApi([
      liveBroadcast({ broadcastingFrequenciesGHz: [5, 2.4], bandSteeringEnabled: false }),
    ]);
    const { plan } = await planAndApply(api, [{ id: SSID_ID, bands: ["2.4", 5], hidden: true }]);
    expect(plan.summary.update).toBe(1);
    expect(plan.update[0].changes.some((change) => change.field === "bands")).toBe(false);
    expect(writeCalls(api)[0].payload.bandSteeringEnabled).toBe(false);
    expect(api.store.get(SSID_ID)?.bandSteeringEnabled).toBe(false);
  });

  it("makes no write for a no-op SSID", async () => {
    const api = createMockApi([liveBroadcast()]);
    const { plan } = await planAndApply(api, [
      {
        id: SSID_ID,
        name: "example-wifi-a",
        hidden: false,
        enabled: true,
      },
    ]);
    expect(plan.summary.unchanged).toBe(1);
    expect(writeCalls(api)).toEqual([]);
  });

  it("leaves undeclared SSIDs in place without prune", async () => {
    const api = createMockApi([
      liveBroadcast(),
      liveBroadcast({ id: OTHER_ID, name: "example-wifi-b" }),
    ]);
    await planAndApply(api, [{ id: SSID_ID, hidden: true }]);
    expect(api.store.has(OTHER_ID)).toBe(true);
    expect(writeCalls(api).some((c) => c.method === "deleteBroadcast")).toBe(false);
  });

  it("lists prune targets in dry-run and refuses prune on an empty declared list", async () => {
    const api = createMockApi([
      liveBroadcast(),
      liveBroadcast({ id: OTHER_ID, name: "example-wifi-b" }),
      liveBroadcast({
        id: SYS_ID,
        name: "example-wifi-system",
        metadata: { origin: "ORCHESTRATED" },
      }),
    ]);
    const dry = await planAndApply(api, [{ id: SSID_ID }], { prune: true, dryRun: true });
    expect(dry.plan.delete.map((r) => r.id)).toEqual([OTHER_ID]);
    expect(dry.logs.join("\n")).toMatch(/would delete/);
    expect(writeCalls(api)).toEqual([]);

    await expect(planAndApply(api, [], { prune: true })).rejects.toThrow(/empty/);
  });

  it("fails before write when the vault key is missing", async () => {
    const api = createMockApi([liveBroadcast()]);
    await expect(
      planAndApply(api, [{ id: SSID_ID, passphrase_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A" }], {
        readVaultKey: async () => "",
      }),
    ).rejects.toThrow(/missing or empty/);
    expect(writeCalls(api)).toEqual([]);
  });

  it("never prints the sentinel passphrase in logs, diffs, errors, or query output", async () => {
    const api = createMockApi([liveBroadcast()]);
    const { logs, plan } = await planAndApply(
      api,
      [{ id: SSID_ID, passphrase_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A", hidden: true }],
      { readVaultKey: async () => SENTINEL },
    );
    assertNoSentinel(logs.join("\n"));
    assertNoSentinel(plan.summary);
    const query = ssidQueryRecord(liveBroadcast());
    expect(query.passphrase_set).toBe("yes");
    assertNoSentinel(query);

    const errText = formatUniFiApiError({
      message: "bad request",
      securityConfiguration: { passphrase: SENTINEL },
    });
    assertNoSentinel(errText);
    assertNoSentinel(redactSecrets({ passphrase: SENTINEL, nested: { x_passphrase: SENTINEL } }));

    api.updateBroadcast = async () => {
      throw new Error(`controller rejected passphrase ${SENTINEL}`);
    };
    const liveDetails = [liveBroadcast()];
    const failPlan = await planSsidSync({
      declared: [{ id: SSID_ID, hidden: true }],
      liveDetails,
      networks,
      prune: false,
      readVaultKey: async () => "",
    });
    const failLogs = [];
    const failResult = await applySsidSync(api, failPlan, {
      dryRun: false,
      log: (line) => failLogs.push(line),
      networks,
    });
    expect(failResult.ok).toBe(false);
    assertNoSentinel(failLogs.join("\n"));
    assertNoSentinel(failResult);
  });

  it("rejects invalid security/PMF/band combinations on the merged result", async () => {
    const api = createMockApi([liveBroadcast({ securityConfiguration: { type: "WPA2_PERSONAL", passphrase: SENTINEL, pmfMode: null } })]);
    await expect(
      planSsidSync({
        declared: [{ id: SSID_ID, security: "wpa3" }],
        liveDetails: [
          liveBroadcast({
            securityConfiguration: { type: "WPA2_PERSONAL", passphrase: SENTINEL, pmfMode: null },
          }),
        ],
        networks,
        prune: false,
        readVaultKey: async () => SENTINEL,
      }),
    ).rejects.toThrow(/PMF|pmf/);

    await expect(
      planSsidSync({
        declared: [{ id: SSID_ID, bands: ["6"] }],
        liveDetails: [liveBroadcast()],
        networks,
        prune: false,
        readVaultKey: async () => SENTINEL,
      }),
    ).rejects.toThrow(/6 GHz needs WPA3/);
  });

  it("fails readback when a declared field did not take effect", async () => {
    const api = createMockApi([liveBroadcast()]);
    api.updateBroadcast = async (id, payload) => {
      api.calls.push({ method: "updateBroadcast", id, payload });
    };
    const { result } = await planAndApply(api, [{ id: SSID_ID, name: "example-wifi-renamed" }], { readbackDelaysMs: [] });
    expect(result.ok).toBe(false);
    expect(result.results[0].error).toMatch(/readback mismatch/);
    expect(result.applied).toEqual([`update ${SSID_ID}`]);
  });

  it("stops at the first failure and reports what was applied", async () => {
    const api = createMockApi([
      liveBroadcast(),
      liveBroadcast({ id: OTHER_ID, name: "example-wifi-b" }),
    ]);
    const original = api.updateBroadcast.bind(api);
    api.updateBroadcast = async (id, payload) => {
      if (id === OTHER_ID) throw new Error("second write failed");
      return original(id, payload);
    };
    const { result } = await planAndApply(api, [
      { id: SSID_ID, hidden: true },
      { id: OTHER_ID, hidden: true },
    ]);
    expect(result.ok).toBe(false);
    expect(result.applied).toEqual([`update ${SSID_ID}`]);
    expect(api.store.get(OTHER_ID)?.hideName).toBe(false);
  });

  it("makes no write calls during dry-run", async () => {
    const api = createMockApi([liveBroadcast()]);
    await planAndApply(api, [{ id: SSID_ID, name: "example-wifi-renamed" }], { dryRun: true });
    expect(writeCalls(api)).toEqual([]);
  });

  it("fails create without an explicit create marker or passphrase key", async () => {
    const api = createMockApi([liveBroadcast()]);
    await expect(planAndApply(api, [{ name: "example-wifi-new" }])).rejects.toThrow(/create: true/);
    await expect(
      planAndApply(api, [
        {
          create: true,
          name: "example-wifi-new",
          network: "lan-example",
          bands: ["2.4"],
          security: "wpa2",
        },
      ]),
    ).rejects.toThrow(/passphrase_vault_key/);
  });
});
