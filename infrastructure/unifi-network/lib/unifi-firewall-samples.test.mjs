import http from "node:http";
import { describe, expect, it } from "vitest";

import { integrationPaginatedGetComplete } from "./unifi-api.mjs";
import {
  applyFirewallSync,
  assertFirewallPolicyWriteBody,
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
const ZONE_HOTSPOT = "33333333-3333-4333-8333-333333333334";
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
    zone({ id: ZONE_HOTSPOT, name: "Hotspot", networkIds: [], metadata: { origin: "SYSTEM_DEFINED", configurable: true } }),
  ];
}

function probeFixture() {
  return {
    id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
    enabled: false,
    name: "hdc-firewall-probe",
    index: 10002,
    action: { type: "ALLOW", allowReturnTraffic: false },
    source: { zoneId: ZONE_INTERNAL },
    destination: {
      zoneId: ZONE_INTERNAL,
      trafficFilter: {
        type: "PORT",
        portFilter: {
          type: "PORTS",
          matchOpposite: false,
          items: [{ type: "PORT_NUMBER_RANGE", start: 14318, stop: 14323 }],
        },
      },
    },
    ipProtocolScope: {
      ipVersion: "IPV4",
      protocolFilter: { type: "NAMED_PROTOCOL", protocol: { name: "TCP" }, matchOpposite: false },
    },
    loggingEnabled: false,
    metadata: { origin: "USER_DEFINED" },
    collected_at: "2026-12-29T21:25:54.309Z",
  };
}

function probeConfig() {
  return {
    name: "hdc-firewall-probe",
    enabled: false,
    action: "allow",
    allow_return_traffic: false,
    source: { zone: "Internal" },
    destination: { zone: "Internal", ports: [{ start: 14318, stop: 14323 }] },
    protocol: "tcp",
    ip_version: "ipv4",
    logging: false,
    create: true,
  };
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
    assertFirewallPolicyWriteBody(payload);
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

  it("plans nothing for the live probe fixture", async () => {
    const live = probeFixture();
    const planned = plan({
      firewall: { policies: [probeConfig()], policy_order: ["hdc-firewall-probe"] },
      policies: [live],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } },
    });
    expect(planned.policyCreates).toHaveLength(0);
    expect(planned.policyUpdates).toHaveLength(0);
    expect(planned.orderPlans.every((item) => !item.changed)).toBe(true);
    const api = createStrictApi({ zones: zones(), policies: [live], ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } } });
    await applyFirewallSync(api, planned, { dryRun: false, log: () => {} });
    expect(writes(api)).toEqual([]);
  });

  it("ignores port order, duplicate ports, and numeric port strings", () => {
    const live = probeFixture();
    live.destination.trafficFilter.portFilter.items = [
      { type: "PORT_NUMBER", value: "443" },
      { type: "PORT_NUMBER_RANGE", start: "14318", stop: "14323" },
      { type: "PORT_NUMBER", value: 443 },
    ];
    const planned = plan({
      firewall: {
        policies: [{
          ...probeConfig(),
          destination: { zone: "Internal", ports: [{ start: 14318, stop: 14323 }, 443] },
        }],
      },
      policies: [live],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } },
    });
    expect(planned.policyUpdates).toHaveLength(0);

    const ipLive = probeFixture();
    ipLive.destination.trafficFilter = {
      type: "IP_ADDRESS",
      ipAddressFilter: {
        type: "IP_ADDRESSES",
        matchOpposite: false,
        items: [
          { type: "IP_ADDRESS", value: "192.0.2.10" },
          { type: "IP_ADDRESS", value: "192.0.2.10" },
        ],
      },
    };
    const ipSame = plan({
      firewall: { policies: [{ ...probeConfig(), destination: { zone: "Internal", ip: "192.0.2.10" } }] },
      policies: [ipLive],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [ipLive.id], afterSystemDefined: [] } },
    });
    expect(ipSame.policyUpdates).toHaveLength(0);
  });

  it("detects port, IP, and protocol edits and shows old and new values", async () => {
    const live = probeFixture();
    const ordering = { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } };
    const portPlan = plan({
      firewall: { policies: [{ ...probeConfig(), destination: { zone: "Internal", ports: [{ start: 14318, stop: 14324 }] } }] },
      policies: [live],
      ordering,
    });
    expect(portPlan.policyUpdates).toHaveLength(1);
    expect(portPlan.policyUpdates[0].changes.some((change) => change.field === "destination_filter")).toBe(true);
    const lines = [];
    await applyFirewallSync(createStrictApi({ zones: zones(), policies: [live], ordering }), portPlan, {
      dryRun: true,
      log: (line) => lines.push(line),
    });
    expect(lines.join("\n")).toMatch(/destination_filter: .*14323.* → .*14324/);

    const ipPlan = plan({
      firewall: {
        policies: [{
          ...probeConfig(),
          destination: { zone: "Internal", ip: "192.0.2.20", ports: [{ start: 14318, stop: 14323 }] },
        }],
      },
      policies: [live],
      ordering,
    });
    expect(ipPlan.policyUpdates[0].body.destination.trafficFilter.type).toBe("IP_ADDRESS");
    const ipLines = [];
    await applyFirewallSync(createStrictApi({ zones: zones(), policies: [live], ordering }), ipPlan, {
      dryRun: true,
      log: (line) => ipLines.push(line),
    });
    expect(ipLines.join("\n")).toMatch(/destination_filter: .*14318.* → .*192\.0\.2\.20/);

    const protocolPlan = plan({
      firewall: { policies: [{ ...probeConfig(), protocol: "udp" }] },
      policies: [live],
      ordering,
    });
    expect(protocolPlan.policyUpdates[0].body.ipProtocolScope.protocolFilter.protocol.name).toBe("UDP");
    const protocolLines = [];
    await applyFirewallSync(createStrictApi({ zones: zones(), policies: [live], ordering }), protocolPlan, {
      dryRun: true,
      log: (line) => protocolLines.push(line),
    });
    expect(protocolLines.join("\n")).toMatch(/protocol: "tcp" → "udp"/);

    const widened = plan({
      firewall: { policies: [{ ...probeConfig(), enabled: true, destination: { zone: "Internal", ports: [{ start: 14318, stop: 14323 }, 443] } }] },
      policies: [{ ...live, enabled: true }],
      ordering,
    });
    expect(widened.policyUpdates[0].widen).toBe(true);
  });

  it("detects source, zone, action, and network edits", () => {
    const live = probeFixture();
    const ordering = { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } };
    const sourcePlan = plan({
      firewall: { policies: [{ ...probeConfig(), source: { zone: "Internal", ip: "192.0.2.10" } }] },
      policies: [live],
      ordering,
    });
    expect(sourcePlan.policyUpdates[0].changes.some((change) => change.field === "source_filter")).toBe(true);

    const zonePlan = plan({
      firewall: { policies: [{ ...probeConfig(), destination: { zone: "Lab", ports: [{ start: 14318, stop: 14323 }] } }] },
      policies: [live],
      ordering: {
        [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] },
        [`${ZONE_INTERNAL}|${ZONE_LAB}`]: { beforeSystemDefined: [], afterSystemDefined: [] },
      },
    });
    expect(zonePlan.policyUpdates[0].changes.some((change) => change.field === "destination_zone")).toBe(true);

    for (const patch of [
      { enabled: true },
      { action: "block", allow_return_traffic: undefined },
      { allow_return_traffic: true },
      { logging: true },
      { ip_version: "ipv6" },
      { match_opposite: true },
      { connection_states: ["NEW"] },
    ]) {
      const planned = plan({
        firewall: { policies: [{ ...probeConfig(), ...patch }] },
        policies: [live],
        ordering,
      });
      expect(planned.policyUpdates, JSON.stringify(patch)).toHaveLength(1);
    }

    const networkLive = probeFixture();
    networkLive.destination = {
      zoneId: ZONE_INTERNAL,
      trafficFilter: { type: "NETWORK", networkFilter: { matchOpposite: false, networkIds: [NET_LAB] } },
    };
    const networkPlan = plan({
      firewall: { policies: [{ ...probeConfig(), destination: { zone: "Internal", network: "lan-hdc" } }] },
      policies: [networkLive],
      ordering,
    });
    expect(networkPlan.policyUpdates[0].body.destination.trafficFilter.networkFilter.networkIds).toEqual([NET_HDC]);
  });

  it("refuses an unknown filter shape and a removed filter", () => {
    const live = probeFixture();
    const ordering = { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } };
    const unknown = probeFixture();
    unknown.destination.trafficFilter = { type: "DOMAIN", domainFilter: { domains: ["example.invalid"] } };
    expect(() =>
      plan({
        firewall: { policies: [probeConfig()] },
        policies: [unknown],
        ordering,
      }),
    ).toThrow(/does not understand/);
    expect(() =>
      plan({
        firewall: { policies: [{ ...probeConfig(), destination: { zone: "Internal" } }] },
        policies: [live],
        ordering,
      }),
    ).toThrow(/omitted/);
    const cleared = plan({
      firewall: { policies: [{ ...probeConfig(), enabled: true, destination: { zone: "Internal", ports: null } }] },
      policies: [{ ...live, enabled: true }],
      ordering,
    });
    expect(cleared.policyUpdates[0].body.destination.trafficFilter).toBeUndefined();
    expect(cleared.policyUpdates[0].widen).toBe(true);
  });

  it("keeps undeclared fields in the update body and fails a bad read-back", async () => {
    const live = { ...probeFixture(), description: "keep-description", reportFlowEnabled: false };
    const ordering = { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } };
    const planned = plan({
      firewall: { policies: [{ ...probeConfig(), logging: true }] },
      policies: [live],
      ordering,
    });
    expect(planned.policyUpdates[0].body.description).toBe("keep-description");
    expect(planned.policyUpdates[0].body.reportFlowEnabled).toBe(false);
    expect(planned.policyUpdates[0].body.collected_at).toBeUndefined();
    expect(planned.policyUpdates[0].body.destination.trafficFilter.portFilter.items).toEqual([
      { type: "PORT_NUMBER_RANGE", start: 14318, stop: 14323 },
    ]);

    const api = createStrictApi({ zones: zones(), policies: [live], ordering });
    api.getPolicy = async () => structuredClone(live);
    const result = await applyFirewallSync(api, planned, { dryRun: false, log: () => {}, readbackDelaysMs: [] });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/readback mismatch/);
    expect(result.error).toMatch(/applied, readback not confirmed/);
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

  it("plans nothing for the probe after the source IP and UDP edits", () => {
    const live = editedProbeFixture();
    const planned = plan({
      firewall: { policies: [editedProbeConfig()], policy_order: ["hdc-firewall-probe"] },
      policies: [live],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } },
    });
    expect(planned.policyUpdates).toHaveLength(0);
    expect(planned.policyCreates).toHaveLength(0);
  });

  it("writes a block body without allowReturnTraffic and refuses that field on block or reject", async () => {
    expect(() =>
      normalizeFirewallConfig({
        policies: [{
          name: "hdc-firewall-probe-block",
          action: "block",
          allow_return_traffic: false,
          source: { zone: "Internal" },
          destination: { zone: "Hotspot" },
        }],
      }),
    ).toThrow(/only valid on an allow rule/);
    const planned = plan({
      firewall: {
        policies: [{
          name: "hdc-firewall-probe-block",
          enabled: false,
          action: "block",
          source: { zone: "Internal" },
          destination: { zone: "Hotspot", ports: [{ start: 14330, stop: 14335 }] },
          protocol: "tcp",
          ip_version: "ipv4",
          logging: false,
          create: true,
        }],
      },
    });
    expect(planned.policyCreates[0].body.action).toEqual({ type: "BLOCK" });
    expect(planned.policyCreates[0].body.action.allowReturnTraffic).toBeUndefined();
    const api = createStrictApi({ zones: zones(), policies: [], ordering: {} });
    const dry = await applyFirewallSync(api, planned, { dryRun: true, log: () => {} });
    expect(dry.ok).toBe(true);
    expect(writes(api)).toEqual([]);

    const liveBlock = probeFixture();
    liveBlock.action = { type: "BLOCK" };
    expect(() =>
      plan({
        firewall: { policies: [{ name: "hdc-firewall-probe", allow_return_traffic: true }] },
        policies: [liveBlock],
        ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [liveBlock.id], afterSystemDefined: [] } },
      }),
    ).toThrow(/only valid on an allow rule/);
    expect(() =>
      plan({
        firewall: { policies: [{ name: "hdc-firewall-probe", action: "allow" }] },
        policies: [liveBlock],
        ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [liveBlock.id], afterSystemDefined: [] } },
      }),
    ).toThrow(/requires allow_return_traffic/);

    const toBlock = plan({
      firewall: { policies: [{ ...probeConfig(), action: "block", allow_return_traffic: undefined }] },
      policies: [probeFixture()],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [probeFixture().id], afterSystemDefined: [] } },
    });
    expect(toBlock.policyUpdates[0].body.action).toEqual({ type: "BLOCK" });

    const bad = structuredClone(planned);
    bad.policyCreates[0].body.action.allowReturnTraffic = false;
    const dryBad = await applyFirewallSync(createStrictApi({ zones: zones(), policies: [] }), bad, { dryRun: true, log: () => {} });
    expect(dryBad.ok).toBe(false);
    expect(dryBad.error).toMatch(/allowReturnTraffic/);
  });

  it("accepts every supported create and update shape and rejects read-only write fields", async () => {
    const shapes = [
      { name: "single-port", action: "allow", allow_return_traffic: false, source: { zone: "Lab" }, destination: { zone: "Internal", port: 443 }, protocol: "tcp", ip_version: "ipv4", create: true },
      { name: "single-ip", action: "allow", allow_return_traffic: false, source: { zone: "Lab", ip: "192.0.2.10" }, destination: { zone: "Internal" }, protocol: "udp", ip_version: "ipv4", create: true },
      { name: "subnet", action: "allow", allow_return_traffic: false, source: { zone: "Lab", subnet: "198.51.100.0/24" }, destination: { zone: "Internal" }, protocol: "tcp", create: true },
      { name: "network", action: "allow", allow_return_traffic: false, source: { zone: "Lab", network: "lan-example" }, destination: { zone: "Gateway" }, protocol: "tcp_udp", create: true },
      { name: "states", action: "reject", source: { zone: "Lab" }, destination: { zone: "Internal" }, connection_states: ["NEW", "RELATED"], protocol: "tcp", create: true },
      { name: "ipv6", action: "allow", allow_return_traffic: false, source: { zone: "Lab" }, destination: { zone: "Internal" }, protocol: "icmp", ip_version: "ipv6", create: true },
      { name: "dual", action: "allow", allow_return_traffic: false, source: { zone: "Lab" }, destination: { zone: "Internal" }, protocol: "tcp", ip_version: "ipv4_and_ipv6", create: true },
    ];
    for (const shape of shapes) {
      const planned = plan({ firewall: { policies: [shape] } });
      expect(() => assertFirewallPolicyWriteBody(planned.policyCreates[0].body), shape.name).not.toThrow();
      if (shape.name === "ipv6") {
        expect(planned.policyCreates[0].body.ipProtocolScope.protocolFilter.protocol.name).toBe("ICMPV6");
      }
    }
    expect(() =>
      plan({
        firewall: {
          policies: [{
            name: "dual-icmp",
            action: "allow",
            source: { zone: "Lab" },
            destination: { zone: "Internal" },
            protocol: "icmp",
            ip_version: "ipv4_and_ipv6",
            create: true,
          }],
        },
      }),
    ).toThrow(/ipv4_and_ipv6/);

    const live = probeFixture();
    const cleared = plan({
      firewall: { policies: [{ ...probeConfig(), protocol: null }] },
      policies: [live],
      ordering: { [`${ZONE_INTERNAL}|${ZONE_INTERNAL}`]: { beforeSystemDefined: [live.id], afterSystemDefined: [] } },
    });
    expect(cleared.policyUpdates[0].body.ipProtocolScope.protocolFilter).toBeUndefined();
    assertFirewallPolicyWriteBody(cleared.policyUpdates[0].body);
    expect(() => assertFirewallPolicyWriteBody({ ...cleared.policyUpdates[0].body, id: live.id })).toThrow(/Unknown request body property '\$\.id'/);
    expect(() => assertFirewallPolicyWriteBody({ ...cleared.policyUpdates[0].body, index: 1 })).toThrow(/index/);
    expect(() => assertFirewallPolicyWriteBody({ ...cleared.policyUpdates[0].body, metadata: { origin: "USER_DEFINED" } })).toThrow(/metadata/);

    const api = createStrictApi({
      zones: zones(),
      policies: [systemPolicy()],
      ordering: {},
    });
    for (const shape of shapes.filter((row) => row.action === "allow")) {
      const planned = plan({
        firewall: { policies: [shape] },
        policies: await api.listPolicies(),
        ordering: api.ordering,
        zones: await api.listZones(),
      });
      const result = await applyFirewallSync(api, planned, { dryRun: false, log: () => {} });
      expect(result.ok, shape.name + " " + result.error).toBe(true);
    }
  });
});

function editedProbeFixture() {
  const live = probeFixture();
  live.source = {
    zoneId: ZONE_INTERNAL,
    trafficFilter: {
      type: "IP_ADDRESS",
      ipAddressFilter: {
        type: "IP_ADDRESSES",
        matchOpposite: false,
        items: [{ type: "IP_ADDRESS", value: "192.0.2.10" }],
      },
    },
  };
  live.ipProtocolScope.protocolFilter.protocol.name = "UDP";
  return live;
}

function editedProbeConfig() {
  return {
    ...probeConfig(),
    source: { zone: "Internal", ip: "192.0.2.10" },
    protocol: "udp",
  };
}
