import http from "node:http";
import { describe, expect, it } from "vitest";

import { integrationPaginatedGetComplete } from "./unifi-api.mjs";
import {
  applyFirewallSync,
  firewallPolicyWriteBody,
  normalizeFirewallConfig,
  planFirewallSync,
} from "./unifi-firewall.mjs";

const ZONE_INTERNAL = "11111111-1111-4111-8111-111111111111";
const ZONE_GATEWAY = "22222222-2222-4222-8222-222222222222";
const ZONE_VPN = "22222222-2222-4222-8222-222222222223";
const ZONE_EXTERNAL = "22222222-2222-4222-8222-222222222224";
const ZONE_DMZ = "22222222-2222-4222-8222-222222222225";
const ZONE_LAB = "33333333-3333-4333-8333-333333333333";
const NET_CTRL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NET_LAB = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const NET_HDC = "cccccccc-dddd-4eee-8fff-000000000001";
const POL_USER = "44444444-4444-4444-8444-444444444444";
const POL_USER_B = "55555555-5555-4555-8555-555555555555";
const POL_SYS = "77777777-7777-4777-8777-777777777777";
const POL_DERIVED = "88888888-8888-4888-8888-888888888888";

function zone(overrides = {}) {
  return {
    id: ZONE_INTERNAL,
    name: "Internal",
    networkIds: [NET_CTRL],
    metadata: { origin: "SYSTEM_DEFINED", configurable: true },
    ...overrides,
  };
}

function zones() {
  return [
    zone(),
    zone({ id: ZONE_GATEWAY, name: "Gateway", networkIds: [], metadata: { origin: "SYSTEM_DEFINED", configurable: false } }),
    zone({ id: ZONE_VPN, name: "Vpn", networkIds: [], metadata: { origin: "SYSTEM_DEFINED", configurable: false } }),
    zone({ id: ZONE_EXTERNAL, name: "External", networkIds: [], metadata: { origin: "SYSTEM_DEFINED", configurable: false } }),
    zone({ id: ZONE_DMZ, name: "Dmz", networkIds: [], metadata: { origin: "SYSTEM_DEFINED", configurable: true } }),
    zone({ id: ZONE_LAB, name: "Lab", networkIds: [NET_LAB, NET_HDC], metadata: { origin: "USER_DEFINED" } }),
  ];
}

function userPolicy(overrides = {}) {
  return {
    id: POL_USER,
    enabled: true,
    name: "lab-allow",
    description: "keep-description",
    index: 10000,
    action: { type: "ALLOW", allowReturnTraffic: true },
    source: {
      zoneId: ZONE_INTERNAL,
      trafficFilter: {
        type: "IP_ADDRESS",
        ipAddressFilter: { type: "IP_ADDRESSES", matchOpposite: false, items: [{ type: "SUBNET", value: "192.0.2.10" }] },
      },
    },
    destination: {
      zoneId: ZONE_INTERNAL,
      trafficFilter: {
        type: "IP_ADDRESS",
        ipAddressFilter: { type: "IP_ADDRESSES", matchOpposite: false, items: [{ type: "SUBNET", value: "192.0.2.20" }] },
        portFilter: { type: "PORTS", matchOpposite: false, items: [{ type: "PORT_NUMBER_RANGE", start: 14318, stop: 14323 }] },
      },
    },
    ipProtocolScope: {
      ipVersion: "IPV4",
      protocolFilter: { type: "NAMED_PROTOCOL", protocol: { name: "TCP" }, matchOpposite: false },
    },
    loggingEnabled: false,
    reportFlowEnabled: true,
    metadata: { origin: "USER_DEFINED" },
    ...overrides,
  };
}

function systemPolicy(overrides = {}) {
  return {
    id: POL_SYS,
    enabled: true,
    name: "Allow Internal",
    index: 2147483647,
    action: { type: "ALLOW", allowReturnTraffic: true },
    source: { zoneId: ZONE_INTERNAL },
    destination: { zoneId: ZONE_INTERNAL },
    ipProtocolScope: { ipVersion: "IPV4_AND_IPV6" },
    loggingEnabled: false,
    reportFlowEnabled: true,
    metadata: { origin: "SYSTEM_DEFINED", configurable: true },
    ...overrides,
  };
}

function derivedPolicy(overrides = {}) {
  return {
    id: POL_DERIVED,
    enabled: true,
    name: "lab-allow",
    index: 30000,
    action: { type: "ALLOW", allowReturnTraffic: false },
    source: { zoneId: ZONE_INTERNAL },
    destination: { zoneId: ZONE_INTERNAL },
    ipProtocolScope: { ipVersion: "IPV4" },
    connectionStateFilter: ["RELATED", "ESTABLISHED"],
    loggingEnabled: false,
    reportFlowEnabled: false,
    metadata: { origin: "DERIVED" },
    ...overrides,
  };
}

function networks() {
  return [
    { id: NET_CTRL, name: "lan-controller", subnet: "192.0.2.0/24" },
    { id: NET_LAB, name: "lan-example", subnet: "198.51.100.0/24" },
    { id: NET_HDC, name: "lan-hdc", subnet: "203.0.113.0/24" },
  ];
}

function plan(overrides = {}) {
  return planFirewallSync({
    firewall: normalizeFirewallConfig(overrides.firewall ?? { zones: [], policies: [] }),
    zones: overrides.zones ?? zones(),
    policies: overrides.policies ?? [],
    networks: networks(),
    ordering: overrides.ordering ?? {},
    controllerNetworkId: overrides.controllerNetworkId ?? NET_CTRL,
    controllerKnown: overrides.controllerKnown ?? true,
    localAddresses: overrides.localAddresses ?? [],
    prune: overrides.prune ?? false,
    allowLockoutRisk: overrides.allowLockoutRisk ?? true,
  });
}

const WRITE_KEYS = new Set([
  "action",
  "connectionStateFilter",
  "description",
  "destination",
  "enabled",
  "ipProtocolScope",
  "ipsecFilter",
  "loggingEnabled",
  "name",
  "reportFlowEnabled",
  "schedule",
  "source",
]);

function createStrictApi(initial) {
  const calls = [];
  const zonesMap = new Map(initial.zones.map((row) => [row.id, structuredClone(row)]));
  const policies = new Map(initial.policies.map((row) => [row.id, structuredClone(row)]));
  const ordering = structuredClone(initial.ordering ?? {});
  let next = 1;
  const rejectBody = (payload) => {
    for (const key of Object.keys(payload)) {
      if (!WRITE_KEYS.has(key)) throw new Error(`unknown or read-only field ${key}`);
    }
  };
  return {
    calls,
    policies,
    ordering,
    async listZones() {
      calls.push({ method: "listZones" });
      return [...zonesMap.values()].map((row) => structuredClone(row));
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
      zonesMap.set(id, { ...structuredClone(payload), id, metadata: { origin: "USER_DEFINED" } });
      return zonesMap.get(id);
    },
    async updateZone(id, payload) {
      calls.push({ method: "updateZone", id, payload: structuredClone(payload) });
      if (payload.id || payload.metadata) throw new Error("zone write included a read-only field");
      zonesMap.set(id, { ...zonesMap.get(id), ...structuredClone(payload), id });
    },
    async deleteZone(id) {
      calls.push({ method: "deleteZone", id });
      zonesMap.delete(id);
    },
    async createPolicy(payload) {
      calls.push({ method: "createPolicy", payload: structuredClone(payload) });
      rejectBody(payload);
      const id = `created-policy-${next++}`;
      const row = { ...structuredClone(payload), id, index: 10000, metadata: { origin: "USER_DEFINED" } };
      policies.set(id, row);
      const key = `${payload.source.zoneId}|${payload.destination.zoneId}`;
      if (!ordering[key]) ordering[key] = { beforeSystemDefined: [], afterSystemDefined: [] };
      ordering[key].beforeSystemDefined.push(id);
      if (payload.action?.allowReturnTraffic) {
        const derivedId = `derived-${next++}`;
        policies.set(derivedId, {
          id: derivedId,
          name: payload.name,
          enabled: true,
          index: 30000,
          action: { type: "ALLOW", allowReturnTraffic: false },
          source: { zoneId: payload.destination.zoneId },
          destination: { zoneId: payload.source.zoneId },
          ipProtocolScope: structuredClone(payload.ipProtocolScope),
          connectionStateFilter: ["RELATED", "ESTABLISHED"],
          loggingEnabled: false,
          reportFlowEnabled: false,
          metadata: { origin: "DERIVED" },
        });
      }
      return structuredClone(row);
    },
    async updatePolicy(id, payload) {
      calls.push({ method: "updatePolicy", id, payload: structuredClone(payload) });
      rejectBody(payload);
      const prev = policies.get(id);
      policies.set(id, { ...prev, ...structuredClone(payload), id, index: prev.index, metadata: prev.metadata });
    },
    async deletePolicy(id) {
      calls.push({ method: "deletePolicy", id });
      policies.delete(id);
    },
    async getOrdering(source, destination) {
      return structuredClone(ordering[`${source}|${destination}`] ?? { beforeSystemDefined: [], afterSystemDefined: [] });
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

describe("firewall samples", () => {
  it("pages through a multi-page policy list and refuses a short list", async () => {
    const rows = [];
    for (let i = 0; i < 183; i++) {
      const origin = i < 8 ? "USER_DEFINED" : i < 178 ? "SYSTEM_DEFINED" : "DERIVED";
      rows.push({ id: `policy-${i}`, name: `policy-${i}`, metadata: { origin } });
    }
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const page = rows.slice(offset, offset + 25);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ offset, limit: 25, count: page.length, totalCount: rows.length, data: page }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const listed = await integrationPaginatedGetComplete(`http://127.0.0.1:${port}`, "test-key", "sites/site/firewall/policies", false);
      expect(listed).toHaveLength(183);
      expect(new Set(listed.map((row) => row.metadata.origin))).toEqual(new Set(["USER_DEFINED", "SYSTEM_DEFINED", "DERIVED"]));
    } finally {
      server.close();
    }

    const short = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const data = offset === 0 ? [rows[0]] : [];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ offset, limit: 25, count: data.length, totalCount: 183, data }));
    });
    await new Promise((resolve) => short.listen(0, "127.0.0.1", resolve));
    const shortPort = short.address().port;
    try {
      await expect(
        integrationPaginatedGetComplete(`http://127.0.0.1:${shortPort}`, "test-key", "sites/site/firewall/policies", false),
      ).rejects.toThrow(/stopped|totalCount/);
    } finally {
      short.close();
    }
  });

  it("does not match, update, prune, or reorder a derived policy", () => {
    const policies = [userPolicy(), derivedPolicy(), systemPolicy()];
    const ordering = { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [POL_USER], afterSystemDefined: [] } };
    expect(() =>
      plan({
        firewall: { policies: [{ name: "lab-allow", enabled: false }] },
        policies: [derivedPolicy()],
        ordering: {},
      }),
    ).toThrow(/non-user policy/);
    const planned = plan({
      firewall: { policies: [{ name: "lab-allow", enabled: true, action: "allow", allow_return_traffic: true }] },
      policies,
      ordering,
      prune: true,
    });
    expect(planned.policyUpdates).toHaveLength(0);
    expect(planned.policyDeletes).toEqual([]);
    expect(planned.orderPlans[0].before).toEqual([POL_USER]);
    expect(planned.orderPlans[0].before).not.toContain(POL_DERIVED);
  });

  it("matches a user policy by name when a derived policy shares that name", () => {
    const planned = plan({
      firewall: { policies: [{ name: "lab-allow", logging: true }] },
      policies: [userPolicy(), derivedPolicy()],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [POL_USER], afterSystemDefined: [] } },
    });
    expect(planned.policyUpdates).toHaveLength(1);
    expect(planned.policyUpdates[0].live.id).toBe(POL_USER);
    expect(() =>
      plan({
        firewall: { policies: [{ name: "lab-allow", logging: true }] },
        policies: [userPolicy(), userPolicy({ id: POL_USER_B })],
        ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [POL_USER, POL_USER_B], afterSystemDefined: [] } },
      }),
    ).toThrow(/not unique/);
  });

  it("builds port, address, and protocol bodies from the sample or the OpenAPI", () => {
    const refs = { zones: zones().map((row) => ({ id: row.id, name: row.name })), networks: networks() };
    const created = plan({
      firewall: {
        policies: [
          {
            name: "shape-check",
            action: "allow",
            source: { zone: "Internal", subnet: "192.0.2.0/24", ports: [443, { start: 14318, stop: 14323 }] },
            destination: { zone: "Lab", ip: "198.51.100.20", port: 53 },
            protocol: "tcp",
            ip_version: "ipv4",
            create: true,
          },
        ],
      },
    }).policyCreates[0].body;
    expect(created.source.trafficFilter.ipAddressFilter.items).toEqual([{ type: "SUBNET", value: "192.0.2.0/24" }]);
    expect(created.source.trafficFilter.portFilter.items).toEqual([
      { type: "PORT_NUMBER", value: 443 },
      { type: "PORT_NUMBER_RANGE", start: 14318, stop: 14323 },
    ]);
    expect(created.destination.trafficFilter.ipAddressFilter.items).toEqual([{ type: "IP_ADDRESS", value: "198.51.100.20" }]);
    expect(created.destination.trafficFilter.portFilter.items).toEqual([{ type: "PORT_NUMBER", value: 53 }]);
    expect(created.ipProtocolScope.protocolFilter).toEqual({
      type: "NAMED_PROTOCOL",
      matchOpposite: false,
      protocol: { name: "TCP" },
    });

    const networkBody = plan({
      firewall: {
        policies: [
          {
            name: "network-shape",
            action: "allow",
            source: { zone: "Lab", network: "lan-example" },
            destination: { zone: "Gateway" },
            protocol: "tcp_udp",
            create: true,
          },
        ],
      },
    }).policyCreates[0].body;
    expect(networkBody.source.trafficFilter).toEqual({
      type: "NETWORK",
      networkFilter: { matchOpposite: false, networkIds: [NET_LAB] },
    });
    expect(networkBody.ipProtocolScope.protocolFilter).toEqual({ type: "PRESET", preset: { name: "TCP_UDP" } });

    const icmp = plan({
      firewall: {
        policies: [
          {
            name: "icmp-shape",
            action: "allow",
            source: { zone: "Lab" },
            destination: { zone: "Internal" },
            protocol: "icmp",
            create: true,
          },
        ],
      },
    }).policyCreates[0].body;
    expect(icmp.ipProtocolScope).toEqual({
      ipVersion: "IPV4",
      protocolFilter: { type: "NAMED_PROTOCOL", matchOpposite: false, protocol: { name: "ICMP" } },
    });
    expect(icmp.source).toEqual({ zoneId: ZONE_LAB });
    expect(refs.zones.length).toBeGreaterThan(0);
  });

  it("omits read-only fields and keeps description, report flow, and missing filters", () => {
    const live = userPolicy();
    delete live.connectionStateFilter;
    const body = firewallPolicyWriteBody(live);
    expect(body.id).toBeUndefined();
    expect(body.index).toBeUndefined();
    expect(body.metadata).toBeUndefined();
    expect(body.description).toBe("keep-description");
    expect(body.reportFlowEnabled).toBe(true);
    expect(body.connectionStateFilter).toBeUndefined();
    expect(Object.keys(body.source).sort()).toEqual(["trafficFilter", "zoneId"]);

    const noProtocol = systemPolicy();
    const planned = plan({
      firewall: { policies: [{ id: POL_USER, logging: true }] },
      policies: [userPolicy({ ipProtocolScope: { ipVersion: "IPV4" } }), noProtocol],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [POL_USER], afterSystemDefined: [] } },
    });
    expect(planned.policyUpdates[0].body.ipProtocolScope.protocolFilter).toBeUndefined();
    expect(planned.policyUpdates[0].body.description).toBe("keep-description");
    expect(planned.policyUpdates[0].body.reportFlowEnabled).toBe(true);
    expect(planned.policyUpdates[0].body.connectionStateFilter).toBeUndefined();
  });

  it("fails when ordering and the user policy list disagree, and puts new policies before system rules", () => {
    expect(() =>
      plan({
        policies: [userPolicy()],
        ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [], afterSystemDefined: [] } },
      }),
    ).toThrow(/not in ordering/);
    expect(() =>
      plan({
        policies: [userPolicy()],
        ordering: {
          [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [POL_USER, POL_USER_B], afterSystemDefined: [] },
        },
      }),
    ).toThrow(/not a user policy/);
    const planned = plan({
      firewall: {
        policies: [
          { id: POL_USER, name: "lab-allow" },
          {
            name: "lab-new",
            action: "allow",
            source: { zone: "Internal" },
            destination: { zone: "Internal" },
            create: true,
          },
        ],
        policy_order: ["lab-allow", "lab-new"],
      },
      policies: [userPolicy(), systemPolicy()],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [POL_USER], afterSystemDefined: [] } },
    });
    const order = planned.orderPlans.find((item) => item.source === ZONE_INTERNAL);
    expect(order.before).toEqual([POL_USER, "pending:lab-new"]);
    expect(order.after).toEqual([]);
  });

  it("allows Internal membership changes and refuses Gateway, Vpn, and External before any write", () => {
    const moved = plan({
      firewall: {
        zones: [
          { id: ZONE_INTERNAL, networks: [NET_CTRL] },
          { id: ZONE_LAB, networks: [NET_LAB, NET_HDC] },
        ],
      },
    });
    expect(moved.zoneMoves).toEqual([]);
    const out = plan({
      firewall: {
        zones: [
          { id: ZONE_INTERNAL, networks: [] },
          { id: ZONE_LAB, networks: [NET_CTRL, NET_LAB, NET_HDC] },
        ],
      },
      controllerNetworkId: "",
      controllerKnown: false,
    });
    expect(out.zoneMoves.some((move) => move.left.includes(NET_CTRL))).toBe(true);
    expect(() =>
      plan({
        firewall: { zones: [{ id: ZONE_GATEWAY, networks: [NET_LAB] }] },
      }),
    ).toThrow(/cannot change network membership/);
    expect(() => plan({ firewall: { zones: [{ name: "gateway", networks: [] }] } })).toThrow(/was not found/);
    expect(() => plan({ firewall: { zones: [{ id: ZONE_VPN, networks: [NET_LAB] }] } })).toThrow(/cannot change network membership/);
    expect(() => plan({ firewall: { zones: [{ id: ZONE_EXTERNAL, networks: [NET_LAB] }] } })).toThrow(/cannot change network membership/);
  });

  it("requires the lockout flag for Gateway, Internal with the controller, and the hdc host", () => {
    expect(() =>
      plan({
        allowLockoutRisk: false,
        firewall: {
          policies: [
            {
              name: "block-gateway",
              action: "block",
              source: { zone: "Lab" },
              destination: { zone: "Gateway" },
              create: true,
            },
          ],
        },
      }),
    ).toThrow(/Gateway/);
    expect(() =>
      plan({
        allowLockoutRisk: false,
        firewall: {
          policies: [
            {
              name: "block-internal",
              action: "block",
              source: { zone: "Lab" },
              destination: { zone: "Internal" },
              create: true,
            },
          ],
        },
      }),
    ).toThrow(/Internal/);
    expect(() =>
      plan({
        allowLockoutRisk: false,
        localAddresses: ["203.0.113.10"],
        firewall: { zones: [{ id: ZONE_LAB, networks: [NET_LAB] }, { id: ZONE_DMZ, networks: [NET_HDC] }] },
      }),
    ).toThrow(/machine running hdc/);
  });

  it("shows default actions for an existing zone move and says a new zone's defaults are unknown", async () => {
    const planned = plan({
      firewall: {
        zones: [
          { name: "Lab", networks: [NET_LAB] },
          { name: "Guest", networks: [NET_HDC], create: true },
        ],
      },
      policies: [
        systemPolicy({
          id: POL_SYS,
          name: "Block Lab to Internal",
          action: { type: "BLOCK" },
          source: { zoneId: ZONE_LAB },
          destination: { zoneId: ZONE_INTERNAL },
        }),
      ],
    });
    const notes = planned.zoneMoveNotes.join("\n");
    expect(notes).toMatch(/could lose access/);
    expect(notes).toMatch(/cannot be known until the zone exists/);
    const existing = plan({
      firewall: { zones: [{ id: ZONE_LAB, networks: [NET_HDC] }, { id: ZONE_INTERNAL, networks: [NET_CTRL, NET_LAB] }] },
      policies: [
        systemPolicy({
          name: "Block Lab to Internal",
          action: { type: "BLOCK" },
          source: { zoneId: ZONE_LAB },
          destination: { zoneId: ZONE_INTERNAL },
        }),
      ],
    });
    expect(existing.zoneMoveNotes.join("\n")).toMatch(/Default Lab -> Internal: block/);
    const api = createStrictApi({ zones: zones(), policies: [] });
    const lines = [];
    await applyFirewallSync(api, planned, { dryRun: true, log: (line) => lines.push(line) });
    expect(writes(api)).toEqual([]);
    expect(lines.join("\n")).toMatch(/cannot be known until the zone exists/);
  });

  it("creates an allow policy, accepts the derived twin, and makes no writes on the second run", async () => {
    const firewall = {
      policies: [
        {
          name: "lab-allow",
          enabled: false,
          action: "allow",
          allow_return_traffic: true,
          source: { zone: "Lab", subnet: "198.51.100.0/24" },
          destination: { zone: "Internal", ip: "192.0.2.20", ports: [{ start: 14318, stop: 14323 }] },
          protocol: "tcp",
          ip_version: "ipv4",
          logging: false,
          create: true,
        },
      ],
      policy_order: ["lab-allow"],
    };
    const api = createStrictApi({
      zones: zones(),
      policies: [systemPolicy()],
      ordering: {},
    });
    const first = plan({ firewall, policies: await api.listPolicies(), ordering: api.ordering, zones: await api.listZones() });
    const firstResult = await applyFirewallSync(api, first, { dryRun: false, log: () => {} });
    expect(firstResult.ok).toBe(true);
    expect([...api.policies.values()].some((row) => row.metadata.origin === "DERIVED" && row.name === "lab-allow")).toBe(true);
    const writesAfterFirst = writes(api).length;
    expect(writesAfterFirst).toBeGreaterThan(0);

    const secondPolicies = await api.listPolicies();
    const second = plan({
      firewall: {
        policies: [{ name: "lab-allow", enabled: false, action: "allow", allow_return_traffic: true, logging: false }],
        policy_order: ["lab-allow"],
      },
      policies: secondPolicies,
      ordering: api.ordering,
      zones: await api.listZones(),
    });
    expect(second.policyCreates).toHaveLength(0);
    expect(second.policyUpdates).toHaveLength(0);
    await applyFirewallSync(api, second, { dryRun: false, log: () => {} });
    expect(writes(api)).toHaveLength(writesAfterFirst);
  });
});
