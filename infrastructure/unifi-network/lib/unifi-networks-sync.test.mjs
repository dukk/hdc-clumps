import { describe, expect, it } from "vitest";

import { parseUnifiMaintainArgv, parseUnifiQueryArgv } from "./unifi-argv.mjs";
import { classicSetClientName } from "./unifi-api.mjs";
import {
  applyNetworkSync,
  networkPruneBlocked,
  planNetworkSync,
} from "./unifi-networks.mjs";
import { validateDeclaredNetworks, normalizeNetworkConfigList } from "./unifi-networks.mjs";
import { resolveControllerAddress } from "./unifi-netaddr.mjs";

const NET_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NET_B = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const NET_DEFAULT = "cccccccc-dddd-4eee-8fff-000000000000";

function liveNetwork(overrides = {}) {
  return {
    id: NET_A,
    default: false,
    enabled: true,
    management: "GATEWAY",
    name: "lan-example",
    vlanId: 20,
    metadata: { origin: "USER_DEFINED" },
    cellularBackupEnabled: false,
    internetAccessEnabled: true,
    isolationEnabled: false,
    mdnsForwardingEnabled: true,
    zoneId: "dddddddd-eeee-4fff-8000-111111111111",
    vendorMysteryField: "keep-me",
    dhcpGuarding: { trustedDhcpServerIpAddresses: ["192.0.2.2"] },
    ipv4Configuration: {
      autoScaleEnabled: false,
      hostIpAddress: "192.0.2.1",
      prefixLength: 24,
      dhcpConfiguration: {
        mode: "SERVER",
        ipAddressRange: { start: "192.0.2.100", stop: "192.0.2.200" },
        leaseTimeSeconds: 86400,
        pingConflictDetectionEnabled: false,
        dnsServerIpAddressesOverride: ["192.0.2.53"],
      },
    },
    ipv6Configuration: null,
    ...overrides,
  };
}

function otherNetwork() {
  return liveNetwork({
    id: NET_B,
    name: "lan-other",
    vlanId: 30,
    mdnsForwardingEnabled: false,
    ipv4Configuration: {
      autoScaleEnabled: false,
      hostIpAddress: "198.51.100.1",
      prefixLength: 24,
      dhcpConfiguration: {
        mode: "SERVER",
        ipAddressRange: { start: "198.51.100.100", stop: "198.51.100.200" },
        leaseTimeSeconds: 86400,
        pingConflictDetectionEnabled: false,
      },
    },
  });
}

function defaultNetwork() {
  return liveNetwork({
    id: NET_DEFAULT,
    default: true,
    name: "Default",
    vlanId: 1,
    ipv4Configuration: {
      autoScaleEnabled: false,
      hostIpAddress: "203.0.113.1",
      prefixLength: 24,
      dhcpConfiguration: null,
    },
  });
}

function createMockApi(initial) {
  const calls = [];
  const store = new Map(initial.map((row) => [String(row.id), structuredClone(row)]));
  return {
    calls,
    store,
    async listNetworks() {
      calls.push({ method: "listNetworks" });
      return [...store.values()].map((r) => ({ id: r.id, name: r.name }));
    },
    async getNetwork(id) {
      calls.push({ method: "getNetwork", id });
      const row = store.get(id);
      if (!row) throw new Error(`missing ${id}`);
      return structuredClone(row);
    },
    async updateNetwork(id, payload) {
      calls.push({ method: "updateNetwork", id, payload: structuredClone(payload) });
      const prev = store.get(id) ?? {};
      store.set(id, { ...structuredClone(payload), id, default: prev.default, metadata: prev.metadata });
      return store.get(id);
    },
    async createNetwork(payload) {
      calls.push({ method: "createNetwork", payload: structuredClone(payload) });
      const id = "eeeeeeee-ffff-4000-8000-222222222222";
      store.set(id, { ...structuredClone(payload), id, default: false, metadata: { origin: "USER_DEFINED" } });
      return store.get(id);
    },
    async deleteNetwork(id) {
      calls.push({ method: "deleteNetwork", id });
      store.delete(id);
    },
  };
}

function writes(api) {
  return api.calls.filter((c) => c.method === "updateNetwork" || c.method === "createNetwork" || c.method === "deleteNetwork");
}

describe("network argv", () => {
  it("accepts --only ssids,networks and repeatable --network", () => {
    const parsed = parseUnifiMaintainArgv(["--only", "ssids,networks", "--network", NET_A, "--network", "lan-other", "--dry-run"]);
    expect(parsed.ok).toBe(true);
    expect([...parsed.only]).toEqual(["ssids", "networks"]);
    expect(parsed.networks).toEqual([NET_A, "lan-other"]);
  });

  it("rejects unknown flags before any controller call", () => {
    const parsed = parseUnifiMaintainArgv(["--only", "networks", "--wat"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/unknown flag --wat/);
    const query = parseUnifiQueryArgv(["--network", NET_A, "--nope"]);
    expect(query.ok).toBe(false);
  });
});

describe("declared network validation", () => {
  it("rejects overlap, bad range, and bad reservations with no writes", async () => {
    const api = createMockApi([liveNetwork(), otherNetwork()]);
    expect(() =>
      validateDeclaredNetworks(
        normalizeNetworkConfigList([
          { name: "a", subnet: "192.0.2.0/24", gateway: "192.0.2.1" },
          { name: "b", subnet: "192.0.2.128/25", gateway: "192.0.2.129" },
        ]),
      ),
    ).toThrow(/overlaps/);
    expect(() =>
      validateDeclaredNetworks(
        normalizeNetworkConfigList([
          {
            name: "a",
            subnet: "192.0.2.0/24",
            gateway: "192.0.2.1",
            dhcp: { mode: "server", start: "192.0.2.200", end: "192.0.2.100" },
          },
        ]),
      ),
    ).toThrow(/start must be before end/);
    expect(() =>
      validateDeclaredNetworks(
        normalizeNetworkConfigList([
          {
            name: "a",
            subnet: "192.0.2.0/24",
            gateway: "192.0.2.1",
            reservations: [{ mac: "not-a-mac", ip: "192.0.2.10" }],
          },
        ]),
      ),
    ).toThrow(/MAC/);
    expect(writes(api)).toEqual([]);
  });

  it("rejects a live subnet overlap before any write", () => {
    const api = createMockApi([liveNetwork(), otherNetwork()]);
    expect(() =>
      planNetworkSync({
        declared: [
          {
            id: NET_A,
            subnet: "198.51.100.0/24",
            gateway: "198.51.100.1",
            dhcp: { start: "198.51.100.10", end: "198.51.100.20" },
          },
        ],
        liveDetails: [liveNetwork(), otherNetwork(), defaultNetwork()],
        prune: false,
        allowReaddress: true,
        reservationsReadable: true,
        reservations: [],
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/overlaps live network/);
    expect(writes(api)).toEqual([]);
  });
});

describe("network plan and apply", () => {
  it("matches by id, renames in place, and keeps unknown fields", async () => {
    const api = createMockApi([liveNetwork()]);
    const plan = planNetworkSync({
      declared: [{ id: NET_A, name: "lan-renamed" }],
      liveDetails: [liveNetwork()],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(plan.update).toHaveLength(1);
    const result = await applyNetworkSync(api, plan, { dryRun: false, log: () => {} });
    expect(result.ok).toBe(true);
    const put = api.calls.find((c) => c.method === "updateNetwork");
    expect(put.payload.name).toBe("lan-renamed");
    expect(put.payload.vendorMysteryField).toBe("keep-me");
    expect(put.payload.dhcpGuarding).toEqual({ trustedDhcpServerIpAddresses: ["192.0.2.2"] });
    expect(put.payload.id).toBeUndefined();
  });

  it("does not write when nothing changed", async () => {
    const api = createMockApi([liveNetwork()]);
    const plan = planNetworkSync({
      declared: [{ id: NET_A, name: "lan-example", vlan_id: 20 }],
      liveDetails: [liveNetwork()],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(plan.unchanged).toHaveLength(1);
    await applyNetworkSync(api, plan, { dryRun: false, log: () => {} });
    expect(writes(api)).toEqual([]);
  });

  it("requires create: true and --prune to delete", () => {
    expect(() =>
      planNetworkSync({
        declared: [{ name: "lan-new", vlan_id: 40, subnet: "203.0.113.0/25", gateway: "203.0.113.1" }],
        liveDetails: [liveNetwork()],
        prune: false,
        controllerAddress: "192.0.2.9",
      }),
    ).toThrow(/create: true/);

    const plan = planNetworkSync({
      declared: [{ id: NET_A, name: "lan-example" }],
      liveDetails: [liveNetwork(), otherNetwork()],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(plan.delete).toEqual([]);
  });

  it("detects DHCP relay server changes and keeps order strict", () => {
    const live = liveNetwork({
      ipv4Configuration: {
        autoScaleEnabled: false,
        hostIpAddress: "192.0.2.1",
        prefixLength: 24,
        dhcpConfiguration: {
          mode: "RELAY",
          dhcpServerIpAddresses: ["192.0.2.10", "192.0.2.11"],
          vendorRelayField: "keep-me",
        },
      },
    });
    const same = planNetworkSync({
      declared: [{ id: NET_A, dhcp: { mode: "relay", relay_servers: ["192.0.2.10", "192.0.2.11"] } }],
      liveDetails: [live],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(same.update).toHaveLength(0);
    const reordered = planNetworkSync({
      declared: [{ id: NET_A, dhcp: { relay_servers: ["192.0.2.11", "192.0.2.10"] } }],
      liveDetails: [live],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(reordered.update).toHaveLength(1);
    expect(reordered.update[0].changes.some((change) => change.field === "dhcp_relay_servers")).toBe(true);
    expect(reordered.update[0].body.ipv4Configuration.dhcpConfiguration.vendorRelayField).toBe("keep-me");
    const changed = planNetworkSync({
      declared: [{ id: NET_A, dhcp: { relay_servers: ["198.51.100.10"] } }],
      liveDetails: [live],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(changed.update[0].body.ipv4Configuration.dhcpConfiguration.dhcpServerIpAddresses).toEqual(["198.51.100.10"]);
    const undeclared = planNetworkSync({
      declared: [{ id: NET_A, name: "lan-example" }],
      liveDetails: [live],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(undeclared.update).toHaveLength(0);
  });

  it("treats a DHCP DNS server reorder as a change", () => {
    const live = liveNetwork({
      ipv4Configuration: {
        autoScaleEnabled: false,
        hostIpAddress: "192.0.2.1",
        prefixLength: 24,
        dhcpConfiguration: {
          mode: "SERVER",
          ipAddressRange: { start: "192.0.2.100", stop: "192.0.2.200" },
          leaseTimeSeconds: 86400,
          pingConflictDetectionEnabled: false,
          dnsServerIpAddressesOverride: ["192.0.2.53", "198.51.100.53"],
        },
      },
    });
    const plan = planNetworkSync({
      declared: [{ id: NET_A, dhcp: { dns: ["198.51.100.53", "192.0.2.53"] } }],
      liveDetails: [live],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(plan.update).toHaveLength(1);
    expect(plan.update[0].changes.some((change) => change.field === "dhcp_dns")).toBe(true);
  });

  it("dry-run writes nothing and reports field diffs", async () => {
    const api = createMockApi([liveNetwork()]);
    const lines = [];
    const plan = planNetworkSync({
      declared: [{ id: NET_A, dhcp: { dns: "automatic" } }],
      liveDetails: [liveNetwork()],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(plan.update[0].changes.some((c) => c.field === "dhcp_dns")).toBe(true);
    expect(plan.update[0].leaseRenew).toBe(true);
    await applyNetworkSync(api, plan, { dryRun: true, log: (line) => lines.push(line) });
    expect(writes(api)).toEqual([]);
    expect(lines.join("\n")).toMatch(/dhcp_dns/);
    expect(lines.join("\n")).toMatch(/renew their DHCP lease/);
  });

  it("refuses readdress without the flag and always refuses the controller network", () => {
    expect(() =>
      planNetworkSync({
        declared: [
          {
            id: NET_A,
            subnet: "192.0.2.0/25",
            gateway: "192.0.2.1",
            dhcp: { start: "192.0.2.10", end: "192.0.2.20" },
          },
        ],
        liveDetails: [liveNetwork(), defaultNetwork()],
        prune: false,
        reservationsReadable: true,
        reservations: [],
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/--allow-readdress/);

    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_A, vlan_id: 21 }],
        liveDetails: [liveNetwork()],
        prune: false,
        allowReaddress: true,
        controllerAddress: "192.0.2.9",
      }),
    ).toThrow(/controller address/);

    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_A, subnet: "192.0.2.0/24", gateway: "192.0.2.2" }],
        liveDetails: [liveNetwork()],
        prune: false,
        allowReaddress: true,
        controllerAddress: "192.0.2.9",
      }),
    ).toThrow(/controller address/);
  });

  it("refuses subnet, gateway, or VLAN changes when the controller cannot be matched", () => {
    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_A, vlan_id: 21 }],
        liveDetails: [liveNetwork()],
        prune: false,
        allowReaddress: true,
        controllerAddress: "",
        controllerResolveError: "hostname unifi.example.com could not be resolved",
      }),
    ).toThrow(/could not be resolved/);

    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_A, vlan_id: 21 }],
        liveDetails: [liveNetwork()],
        prune: false,
        allowReaddress: true,
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/matched 0 live networks/);
  });

  it("resolves a controller hostname and prefers the config override", async () => {
    const resolved = await resolveControllerAddress({
      baseUrl: "https://unifi.example.com:8443",
      lookup: async () => "192.0.2.9",
    });
    expect(resolved).toEqual({ address: "192.0.2.9", source: "dns", error: "" });
    const override = await resolveControllerAddress({
      override: "198.51.100.9",
      baseUrl: "https://unifi.example.com:8443",
      lookup: async () => {
        throw new Error("lookup should not run");
      },
    });
    expect(override.address).toBe("198.51.100.9");
    const failed = await resolveControllerAddress({
      baseUrl: "https://unifi.example.com:8443",
      lookup: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(failed.address).toBe("");
    expect(failed.error).toMatch(/could not be resolved/);
  });

  it("allows DHCP DNS changes without --allow-readdress", () => {
    const plan = planNetworkSync({
      declared: [{ id: NET_A, dhcp: { dns: ["198.51.100.53"] } }],
      liveDetails: [liveNetwork()],
      prune: false,
      controllerAddress: "192.0.2.9",
    });
    expect(plan.update).toHaveLength(1);
  });

  it("changes only the declared network mDNS flag", async () => {
    const api = createMockApi([liveNetwork(), otherNetwork()]);
    const plan = planNetworkSync({
      declared: [{ id: NET_A, mdns: false }],
      liveDetails: [liveNetwork(), otherNetwork()],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    await applyNetworkSync(api, plan, { dryRun: false, log: () => {} });
    expect(api.store.get(NET_A).mdnsForwardingEnabled).toBe(false);
    expect(api.store.get(NET_B).mdnsForwardingEnabled).toBe(false);
    expect(writes(api)).toHaveLength(1);
  });

  it("refuses network prune until reservations can be read", () => {
    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_A, name: "lan-example" }],
        liveDetails: [liveNetwork(), otherNetwork()],
        prune: true,
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/reservations cannot be read/);
  });

  it("still treats the default network, an SSID network, and a client network as protected", () => {
    expect(networkPruneBlocked(defaultNetwork(), { controllerAddress: "203.0.113.9" }).reason).toMatch(/default/);
    expect(
      networkPruneBlocked(otherNetwork(), {
        controllerAddress: "203.0.113.9",
        ssids: [{ id: "ssid", name: "wifi", networkId: NET_B }],
      }).reason,
    ).toMatch(/SSID/);
    expect(
      networkPruneBlocked(otherNetwork(), {
        controllerAddress: "203.0.113.9",
        clients: [{ mac: "02:00:00:00:00:02", ip: "198.51.100.20", name: "host-b" }],
      }).reason,
    ).toMatch(/connected client/);
  });

  it("does not write reservations during network field sync", () => {
    const plan = planNetworkSync({
      declared: [
        {
          id: NET_A,
          name: "lan-example",
          reservations: [{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }],
        },
      ],
      liveDetails: [liveNetwork()],
      prune: false,
      controllerAddress: "203.0.113.9",
    });
    expect(plan.unchanged).toHaveLength(1);
  });

  it("keeps alias writes limited to _id and name", async () => {
    const src = classicSetClientName.toString();
    expect(src).toMatch(/name: alias/);
    expect(src).not.toMatch(/fixed_ip|use_fixedip|network_id/);
  });

  it("fails a --network filter that matches nothing", () => {
    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_A, name: "lan-example" }],
        liveDetails: [liveNetwork()],
        prune: false,
        networkFilters: ["no-such-network"],
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/matched nothing/);
  });
});
