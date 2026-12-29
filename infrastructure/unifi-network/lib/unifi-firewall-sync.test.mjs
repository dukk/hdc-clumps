import { describe, expect, it } from "vitest";

import { parseUnifiMaintainArgv } from "./unifi-argv.mjs";
import { normalizeFirewallConfig } from "./unifi-firewall.mjs";
import {
  applyFirewallSync,
  assertFirewallPolicyWriteBody,
  assertNatWritable,
  planFirewallSync,
  reorderPreservingUndeclared,
} from "./unifi-firewall.mjs";

const ZONE_INTERNAL = "11111111-1111-4111-8111-111111111111";
const ZONE_GATEWAY = "22222222-2222-4222-8222-222222222222";
const ZONE_LAB = "33333333-3333-4333-8333-333333333333";
const NET_CTRL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NET_LAB = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const POL_A = "44444444-4444-4444-8444-444444444444";
const POL_B = "55555555-5555-4555-8555-555555555555";
const POL_U = "66666666-6666-4666-8666-666666666666";
const POL_SYS = "77777777-7777-4777-8777-777777777777";

function zone(overrides = {}) {
  return {
    id: ZONE_INTERNAL,
    name: "Internal",
    networkIds: [NET_CTRL],
    metadata: { origin: "SYSTEM_DEFINED", configurable: true },
    ...overrides,
  };
}

function policy(overrides = {}) {
  return {
    id: POL_A,
    name: "allow-lab",
    enabled: true,
    index: 1,
    loggingEnabled: false,
    action: { type: "ALLOW", allowReturnTraffic: true },
    source: { zoneId: ZONE_LAB },
    destination: { zoneId: ZONE_GATEWAY },
    ipProtocolScope: { ipVersion: "IPV4" },
    metadata: { origin: "USER_DEFINED" },
    vendorMysteryField: "keep-me",
    ...overrides,
  };
}

function networks() {
  return [
    { id: NET_CTRL, name: "lan-controller" },
    { id: NET_LAB, name: "lan-example" },
  ];
}

function baseZones() {
  return [
    zone(),
    zone({ id: ZONE_GATEWAY, name: "Gateway", networkIds: [], metadata: { origin: "SYSTEM_DEFINED", configurable: false } }),
    zone({
      id: ZONE_LAB,
      name: "Lab",
      networkIds: [NET_LAB],
      metadata: { origin: "USER_DEFINED" },
    }),
  ];
}

function plan(overrides = {}) {
  return planFirewallSync({
    firewall: normalizeFirewallConfig(overrides.firewall ?? { zones: [], policies: [] }),
    zones: overrides.zones ?? baseZones(),
    policies: overrides.policies ?? [],
    networks: overrides.networks ?? networks(),
    ordering: overrides.ordering ?? {},
    controllerNetworkId: overrides.controllerNetworkId ?? NET_CTRL,
    controllerKnown: overrides.controllerKnown ?? true,
    localAddresses: ["192.0.2.10"],
    prune: overrides.prune ?? false,
    allowLockoutRisk: overrides.allowLockoutRisk ?? false,
  });
}

function createMockApi(initial) {
  const calls = [];
  const zones = new Map(initial.zones.map((row) => [row.id, structuredClone(row)]));
  const policies = new Map(initial.policies.map((row) => [row.id, structuredClone(row)]));
  const ordering = structuredClone(initial.ordering ?? {});
  let next = 1;
  return {
    calls,
    zones,
    policies,
    ordering,
    failOn: initial.failOn ?? "",
    async listZones() {
      calls.push({ method: "listZones" });
      return [...zones.values()].map((row) => structuredClone(row));
    },
    async listPolicies() {
      calls.push({ method: "listPolicies" });
      return [...policies.values()].map((row) => structuredClone(row));
    },
    async getPolicy(id) {
      calls.push({ method: "getPolicy", id });
      return structuredClone(policies.get(id));
    },
    async createZone(payload) {
      calls.push({ method: "createZone", payload: structuredClone(payload) });
      const id = `created-zone-${next++}`;
      zones.set(id, { ...structuredClone(payload), id, metadata: { origin: "USER_DEFINED" } });
      return zones.get(id);
    },
    async updateZone(id, payload) {
      calls.push({ method: "updateZone", id, payload: structuredClone(payload) });
      zones.set(id, { ...zones.get(id), ...structuredClone(payload), id });
    },
    async deleteZone(id) {
      calls.push({ method: "deleteZone", id });
      zones.delete(id);
    },
    async createPolicy(payload) {
      assertFirewallPolicyWriteBody(payload);
      calls.push({ method: "createPolicy", payload: structuredClone(payload) });
      if (this.failOn === "createPolicy" && calls.filter((c) => c.method === "createPolicy").length > 1) {
        throw new Error("create failed");
      }
      const id = `created-policy-${next++}`;
      policies.set(id, { ...structuredClone(payload), id, index: next, metadata: { origin: "USER_DEFINED" } });
      return policies.get(id);
    },
    async updatePolicy(id, payload) {
      assertFirewallPolicyWriteBody(payload);
      calls.push({ method: "updatePolicy", id, payload: structuredClone(payload) });
      policies.set(id, { ...policies.get(id), ...structuredClone(payload), id });
    },
    async deletePolicy(id) {
      calls.push({ method: "deletePolicy", id });
      policies.delete(id);
    },
    async putOrdering(source, destination, payload) {
      calls.push({ method: "putOrdering", source, destination, payload: structuredClone(payload) });
      ordering[`${source}|${destination}`] = structuredClone(payload.orderedFirewallPolicyIds);
    },
  };
}

function writes(api) {
  return api.calls.filter((call) =>
    ["createZone", "updateZone", "deleteZone", "createPolicy", "updatePolicy", "deletePolicy", "putOrdering"].includes(call.method),
  );
}

describe("firewall argv and config", () => {
  it("accepts --only firewall and --allow-lockout-risk", () => {
    const parsed = parseUnifiMaintainArgv(["--only", "networks,firewall,ssids", "--allow-lockout-risk", "--dry-run"]);
    expect(parsed.ok).toBe(true);
    expect([...parsed.only]).toEqual(["networks", "firewall", "ssids"]);
    expect(parsed.flags["allow-lockout-risk"]).toBe("1");
  });

  it("validates NAT config and then refuses the write", () => {
    const firewall = normalizeFirewallConfig({
      nat_dns_redirect: { source_networks: ["lan-example"], dns_servers: ["192.0.2.53"] },
    });
    expect(firewall.natDnsRedirect.dns_servers).toEqual(["192.0.2.53"]);
    expect(() => assertNatWritable(firewall)).toThrow(/no NAT rule endpoint/);
    expect(() =>
      plan({
        firewall: { nat_dns_redirect: { source_networks: ["lan-example"], dns_servers: ["192.0.2.53", "192.0.2.54"] } },
      }),
    ).toThrow(/Sample needed/);
  });
});

describe("firewall plan and apply", () => {
  it("requires create true and keeps unknown fields on update", async () => {
    expect(() =>
      plan({
        firewall: { policies: [{ name: "missing", action: "allow", source: { zone: "Lab" }, destination: { zone: "Gateway" } }] },
      }),
    ).toThrow(/create: true/);

    const live = policy();
    const planned = plan({
      firewall: { policies: [{ id: POL_A, logging: true }] },
      policies: [live],
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A], afterSystemDefined: [] } },
      allowLockoutRisk: true,
    });
    expect(planned.policyUpdates).toHaveLength(1);
    expect(planned.policyUpdates[0].body.vendorMysteryField).toBeUndefined();
    expect(planned.policyUpdates[0].body.id).toBeUndefined();
    expect(planned.policyUpdates[0].body.index).toBeUndefined();
    expect(planned.policyUpdates[0].body.metadata).toBeUndefined();
    const api = createMockApi({ zones: baseZones(), policies: [live] });
    const result = await applyFirewallSync(api, planned, { dryRun: false, log: () => {} });
    expect(result.ok).toBe(true);
    expect(api.policies.get(POL_A).loggingEnabled).toBe(true);
    expect(api.policies.get(POL_A).vendorMysteryField).toBe("keep-me");
  });

  it("is a no-op when declared fields and order already match", async () => {
    const live = policy();
    const planned = plan({
      firewall: {
        policies: [{ id: POL_A, name: "allow-lab", enabled: true, action: "allow", allow_return_traffic: true }],
        policy_order: [POL_A],
      },
      policies: [live],
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A], afterSystemDefined: [] } },
    });
    expect(planned.policyUpdates).toHaveLength(0);
    expect(planned.orderPlans.every((item) => !item.changed)).toBe(true);
    const api = createMockApi({ zones: baseZones(), policies: [live] });
    const lines = [];
    await applyFirewallSync(api, planned, { dryRun: false, log: (line) => lines.push(line) });
    expect(writes(api)).toEqual([]);
    expect(lines.join("\n")).toMatch(/order already matches/);
  });

  it("dry-run writes nothing and shows a zone leave", async () => {
    const planned = plan({
      firewall: { zones: [{ id: ZONE_LAB, networks: [] }, { id: ZONE_INTERNAL, networks: [NET_CTRL, NET_LAB] }] },
      allowLockoutRisk: true,
    });
    expect(planned.zoneMoves.some((move) => move.left.includes(NET_LAB))).toBe(true);
    const api = createMockApi({ zones: baseZones(), policies: [] });
    const lines = [];
    await applyFirewallSync(api, planned, { dryRun: true, log: (line) => lines.push(line) });
    expect(writes(api)).toEqual([]);
    expect(lines.join("\n")).toMatch(/leaves zone Lab/);
  });

  it("ignores zone network order and connection-state order", () => {
    const extra = "cccccccc-dddd-4eee-8fff-000000000001";
    const zones = baseZones().map((row) =>
      row.id === ZONE_LAB ? { ...row, networkIds: [NET_LAB, extra] } : row,
    );
    const planned = plan({
      firewall: {
        zones: [{ id: ZONE_LAB, networks: [extra, NET_LAB] }],
        policies: [{ id: POL_A, connection_states: ["ESTABLISHED", "NEW"] }],
      },
      zones,
      networks: [...networks(), { id: extra, name: "lan-extra" }],
      policies: [policy({ connectionStateFilter: ["NEW", "ESTABLISHED"] })],
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A], afterSystemDefined: [] } },
      allowLockoutRisk: true,
    });
    expect(planned.zoneMoves).toEqual([]);
    expect(planned.policyUpdates).toHaveLength(0);

    const moved = plan({
      firewall: { zones: [{ id: ZONE_LAB, networks: [NET_LAB] }, { id: ZONE_INTERNAL, networks: [NET_CTRL, extra] }] },
      zones,
      networks: [...networks(), { id: extra, name: "lan-extra" }],
      allowLockoutRisk: true,
    });
    expect(moved.zoneMoves.length).toBeGreaterThan(0);

    const changed = plan({
      firewall: { policies: [{ id: POL_A, connection_states: ["NEW"] }] },
      policies: [policy({ connectionStateFilter: ["NEW", "ESTABLISHED"] })],
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A], afterSystemDefined: [] } },
    });
    expect(changed.policyUpdates).toHaveLength(1);
    expect(changed.policyUpdates[0].body.connectionStateFilter).toEqual(["NEW"]);
  });

  it("keeps policy_order strict", () => {
    const planned = plan({
      firewall: {
        policies: [
          { id: POL_A, name: "allow-lab" },
          { id: POL_B, name: "allow-other" },
        ],
        policy_order: [POL_B, POL_A],
      },
      policies: [policy(), policy({ id: POL_B, name: "allow-other", index: 2 })],
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A, POL_B], afterSystemDefined: [] } },
    });
    const order = planned.orderPlans.find((item) => item.source === ZONE_LAB);
    expect(order.changed).toBe(true);
    expect(order.before).toEqual([POL_B, POL_A]);
  });

  it("preserves undeclared policy order and refuses an impossible reorder", () => {
    expect(reorderPreservingUndeclared([POL_A, POL_U, POL_B], [POL_B, POL_A])).toEqual([POL_B, POL_U, POL_A]);
    const planned = plan({
      firewall: {
        policies: [
          { id: POL_A, name: "allow-lab" },
          { id: POL_B, name: "allow-other" },
        ],
        policy_order: [POL_B, POL_A],
      },
      policies: [policy(), policy({ id: POL_B, name: "allow-other", index: 3 }), policy({ id: POL_U, name: "keep-me", index: 2 })],
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A, POL_U, POL_B], afterSystemDefined: [] } },
    });
    const order = planned.orderPlans.find((item) => item.source === ZONE_LAB);
    expect(order.before).toEqual([POL_B, POL_U, POL_A]);
    expect(order.fullOrder).toContain(POL_U);
  });

  it("does not change or prune system policies, and refuses a built-in rename", () => {
    const system = policy({
      id: POL_SYS,
      name: "Allow Return Traffic",
      metadata: { origin: "SYSTEM_DEFINED" },
    });
    expect(() =>
      plan({
        firewall: { policies: [{ id: POL_SYS, enabled: false }] },
        policies: [system],
      }),
    ).toThrow(/not a user-defined policy/);
    const planned = plan({
      firewall: { zones: [{ id: ZONE_LAB }], policies: [{ id: POL_A, name: "allow-lab" }] },
      policies: [policy(), system],
      prune: true,
      ordering: { [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A], afterSystemDefined: [] } },
    });
    expect(planned.policyDeletes.map((row) => row.id)).toEqual([]);
    expect(planned.zoneDeletes).toEqual([]);
    const pruned = plan({
      firewall: { zones: [{ id: ZONE_LAB }], policies: [{ id: POL_A, name: "allow-lab" }] },
      policies: [policy(), policy({ id: POL_B, name: "extra-user" }), system],
      prune: true,
      ordering: {
        [`${ZONE_LAB}|${ZONE_GATEWAY}`]: { beforeSystemDefined: [POL_A, POL_B], afterSystemDefined: [] },
      },
    });
    expect(pruned.policyDeletes.map((row) => row.id)).toEqual([POL_B]);
    expect(() =>
      plan({
        firewall: { zones: [{ id: ZONE_INTERNAL, name: "Renamed" }] },
      }),
    ).toThrow(/built-in/);
  });

  it("creates allow policies before disabled blocks, then enables them after reorder", async () => {
    const planned = plan({
      firewall: {
        policies: [
          {
            name: "block-lab",
            action: "block",
            source: { zone: "Lab" },
            destination: { zone: "Internal" },
            create: true,
          },
          {
            name: "allow-lab-new",
            action: "allow",
            source: { zone: "Lab" },
            destination: { zone: "Gateway" },
            create: true,
          },
        ],
        policy_order: ["allow-lab-new", "block-lab"],
      },
      allowLockoutRisk: true,
    });
    const api = createMockApi({ zones: baseZones(), policies: [] });
    const result = await applyFirewallSync(api, planned, { dryRun: false, log: () => {} });
    expect(result.ok).toBe(true);
    const methods = writes(api).map((call) => `${call.method}:${call.payload?.name ?? call.source ?? ""}:${call.payload?.enabled ?? ""}`);
    expect(methods[0]).toMatch(/createPolicy:allow-lab-new:true/);
    expect(methods[1]).toMatch(/createPolicy:block-lab:false/);
    expect(writes(api).some((call) => call.method === "putOrdering")).toBe(true);
    expect(writes(api).at(-1).method).toBe("updatePolicy");
    expect([...api.policies.values()].find((row) => row.name === "block-lab").enabled).toBe(true);
  });

  it("reports what was applied when a later create fails", async () => {
    const planned = plan({
      firewall: {
        policies: [
          {
            name: "allow-one",
            action: "allow",
            source: { zone: "Lab" },
            destination: { zone: "Gateway" },
            create: true,
          },
          {
            name: "allow-two",
            action: "allow",
            source: { zone: "Lab" },
            destination: { zone: "Gateway" },
            create: true,
          },
        ],
      },
    });
    const api = createMockApi({ zones: baseZones(), policies: [], failOn: "createPolicy" });
    const result = await applyFirewallSync(api, planned, { dryRun: false, log: () => {} });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/applied: create allow policy allow-one/);
    expect(result.error).toMatch(/create allow policy allow-two/);
  });
});

describe("firewall lockout checks", () => {
  const blockController = {
    policies: [
      {
        name: "block-controller",
        action: "block",
        source: { zone: "Lab" },
        destination: { zone: "Internal" },
        create: true,
      },
    ],
  };

  it("requires the flag for a block toward the controller zone", () => {
    expect(() => plan({ firewall: blockController })).toThrow(/allow-lockout-risk/);
    expect(plan({ firewall: blockController, allowLockoutRisk: true }).policyCreates).toHaveLength(1);
  });

  it("requires the flag for a block toward Gateway", () => {
    const firewall = {
      policies: [
        {
          name: "block-gateway",
          action: "reject",
          source: { zone: "Lab" },
          destination: { zone: "Gateway" },
          create: true,
        },
      ],
    };
    expect(() => plan({ firewall })).toThrow(/Gateway/);
    expect(plan({ firewall, allowLockoutRisk: true }).lockout.required).toBe(true);
  });

  it("requires the flag for DNS or DHCP ports", () => {
    const firewall = {
      policies: [
        {
          name: "block-dns",
          action: "block",
          source: { zone: "Lab" },
          destination: { zone: "Lab", port: 53 },
          create: true,
        },
      ],
    };
    expect(() => plan({ firewall })).toThrow(/DNS or DHCP/);
    expect(plan({ firewall, allowLockoutRisk: true }).policyCreates).toHaveLength(1);
  });

  it("requires the flag when the controller network moves zones", () => {
    const firewall = {
      zones: [
        { id: ZONE_INTERNAL, networks: [] },
        { id: ZONE_LAB, networks: [NET_LAB, NET_CTRL] },
      ],
    };
    expect(() => plan({ firewall })).toThrow(/controller network/);
    expect(plan({ firewall, allowLockoutRisk: true }).zoneMoves.length).toBeGreaterThan(0);
  });

  it("requires the flag when the controller zone is unknown", () => {
    expect(() => plan({ firewall: blockController, controllerKnown: false, controllerNetworkId: "" })).toThrow(
      /could not be identified/,
    );
    expect(
      plan({
        firewall: blockController,
        controllerKnown: false,
        controllerNetworkId: "",
        allowLockoutRisk: true,
      }).policyCreates,
    ).toHaveLength(1);
  });
});
