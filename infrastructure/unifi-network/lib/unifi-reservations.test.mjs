import { describe, expect, it } from "vitest";

import { classicSetClientName, classicSetClientReservation } from "./unifi-api.mjs";
import { planNetworkSync } from "./unifi-networks.mjs";
import { fetchLiveSsidDetails } from "./unifi-ssid-live.mjs";
import {
  applyReservationSync,
  listReservations,
  mapClassicNetworks,
  orderReservationWrites,
  planReservationSync,
  reservationPutBody,
} from "./unifi-reservations.mjs";

const NET = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NET_B = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const LEGACY = "aaaaaaaaaaaaaaaaaaaaaaaa";
const LEGACY_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

function classicNetwork(overrides = {}) {
  return {
    _id: "cccccccccccccccccccccccc",
    name: "lan-example",
    external_id: NET,
    legacy_id: LEGACY,
    ip_subnet: "192.0.2.0/24",
    ...overrides,
  };
}

function user(overrides = {}) {
  return {
    _id: "user-a",
    mac: "02:00:00:00:00:01",
    use_fixedip: true,
    fixed_ip: "192.0.2.20",
    network_id: LEGACY,
    name: "Example",
    note: "keep-note",
    noted: true,
    blocked: false,
    local_dns_record: "example-host.example.invalid",
    local_dns_record_enabled: true,
    hostname: "example-host",
    ...overrides,
  };
}

function declared(reservations) {
  return [{ id: NET, name: "lan-example", subnet: "192.0.2.0/24", gateway: "192.0.2.1", reservations }];
}

function liveNetworks() {
  return [{ id: NET, name: "lan-example", subnet: "192.0.2.0/24", gateway: "192.0.2.1" }];
}

function createApi(users) {
  const calls = [];
  const store = new Map(users.map((row) => [row._id, structuredClone(row)]));
  return {
    calls,
    store,
    async putUser(body) {
      calls.push({ method: "putUser", body: structuredClone(body) });
      const prev = store.get(body._id);
      store.set(body._id, { ...prev, ...structuredClone(body) });
    },
    async listUsers() {
      calls.push({ method: "listUsers" });
      return [...store.values()].map((row) => structuredClone(row));
    },
  };
}

describe("reservation reads", () => {
  it("ignores a stale fixed_ip when use_fixedip is false", () => {
    const rows = listReservations(
      [user({ use_fixedip: false, fixed_ip: "192.0.2.20", local_dns_record: "", local_dns_record_enabled: false })],
      mapClassicNetworks([classicNetwork()]),
    );
    expect(rows).toEqual([]);
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:02", ip: "192.0.2.20" }]),
      users: [
        user({ use_fixedip: false }),
        user({ _id: "user-b", mac: "02:00:00:00:00:02", use_fixedip: false, fixed_ip: "192.0.2.99" }),
      ],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    });
    expect(plan.writes).toHaveLength(1);
  });

  it("maps a reservation by subnet and reports missing or mismatched network_id", () => {
    const networks = mapClassicNetworks([
      classicNetwork(),
      classicNetwork({ _id: "dddddddddddddddddddddddd", name: "lan-other", external_id: NET_B, legacy_id: LEGACY_B, ip_subnet: "198.51.100.0/24" }),
    ]);
    const missing = listReservations([user({ network_id: "" })], networks);
    expect(missing[0].officialNetworkId).toBe(NET);
    expect(missing[0].mismatch).toMatch(/missing/);
    const mismatched = listReservations([user({ network_id: LEGACY_B })], networks);
    expect(mismatched[0].officialNetworkId).toBe(NET);
    expect(mismatched[0].mismatch).toMatch(/does not match/);
  });

  it("fails when external_id or legacy_id is missing or ambiguous", () => {
    expect(() => mapClassicNetworks([classicNetwork({ legacy_id: "" })])).toThrow(/legacy_id/);
    expect(() => mapClassicNetworks([classicNetwork(), classicNetwork({ name: "dup", legacy_id: "eeeeeeeeeeeeeeeeeeeeeeee" })])).toThrow(/not unique/);
  });
});

describe("reservation writes", () => {
  it("builds a partial PUT with only reservation fields", () => {
    expect(reservationPutBody(user(), { useFixedIp: true, fixedIp: "192.0.2.21", legacyId: LEGACY })).toEqual({
      _id: "user-a",
      use_fixedip: true,
      fixed_ip: "192.0.2.21",
      network_id: LEGACY,
    });
    expect(Object.keys(reservationPutBody(user(), { useFixedIp: false }))).toEqual(["_id", "use_fixedip"]);
    expect(classicSetClientReservation.toString()).toMatch(/classicRestWrite/);
    expect(classicSetClientName.toString()).not.toMatch(/fixed_ip|use_fixedip|network_id/);
  });

  it("preserves local DNS, name, note, and blocked state on readback", async () => {
    const api = createApi([user({ use_fixedip: false, network_id: "" })]);
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
      users: [user({ use_fixedip: false, network_id: "" })],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    });
    const result = await applyReservationSync(api, plan, { dryRun: false, log: () => {} });
    expect(result.ok).toBe(true);
    expect(api.calls.find((call) => call.method === "putUser").body).toEqual({
      _id: "user-a",
      use_fixedip: true,
      fixed_ip: "192.0.2.20",
      network_id: LEGACY,
    });
    expect(api.store.get("user-a").local_dns_record).toBe("example-host.example.invalid");
    expect(api.store.get("user-a").name).toBe("Example");
    expect(api.store.get("user-a").note).toBe("keep-note");
    expect(api.store.get("user-a").blocked).toBe(false);
    const changed = createApi([user({ use_fixedip: false, network_id: "" })]);
    changed.listUsers = async () => {
      const row = structuredClone(changed.store.get("user-a"));
      row.local_dns_record = "";
      row.local_dns_record_enabled = false;
      return [row];
    };
    const failed = await applyReservationSync(changed, plan, { dryRun: false, log: () => {}, readbackDelaysMs: [] });
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/local_dns_record/);
    expect(failed.applied).toEqual(["set reservation 02:00:00:00:00:01"]);
  });

  it("polls reservation readback until the controller returns the written client", async () => {
    const api = createApi([user({ use_fixedip: false, network_id: "" })]);
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
      users: [user({ use_fixedip: false, network_id: "" })],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    });
    let reads = 0;
    const stale = structuredClone(api.store.get("user-a"));
    api.listUsers = async () => {
      reads += 1;
      if (reads < 3) return [structuredClone(stale)];
      return [structuredClone(api.store.get("user-a"))];
    };
    const result = await applyReservationSync(api, plan, {
      dryRun: false,
      log: () => {},
      readbackDelaysMs: [0, 0, 0],
      sleep: async () => {},
    });
    expect(result.ok).toBe(true);
    expect(reads).toBe(3);
    expect(result.applied).toEqual(["set reservation 02:00:00:00:00:01"]);
  });

  it("moves one MAC from a LAN reservation to an IoT reservation on the same client record", async () => {
    const lanUser = user({
      use_fixedip: true,
      fixed_ip: "192.0.2.20",
      network_id: LEGACY,
    });
    const api = createApi([lanUser]);
    const plan = planReservationSync({
      declared: [
        { id: NET, name: "lan-example", subnet: "192.0.2.0/24", gateway: "192.0.2.1", reservations: [] },
        {
          id: NET_B,
          name: "iot-example",
          subnet: "198.51.100.0/24",
          gateway: "198.51.100.1",
          reservations: [{ mac: "02:00:00:00:00:01", ip: "198.51.100.20" }],
        },
      ],
      users: [lanUser],
      classicNetworks: [
        classicNetwork(),
        classicNetwork({
          _id: "dddddddddddddddddddddddd",
          name: "iot-example",
          external_id: NET_B,
          legacy_id: LEGACY_B,
          ip_subnet: "198.51.100.0/24",
        }),
      ],
      liveNetworks: [
        { id: NET, name: "lan-example", subnet: "192.0.2.0/24", gateway: "192.0.2.1" },
        { id: NET_B, name: "iot-example", subnet: "198.51.100.0/24", gateway: "198.51.100.1" },
      ],
    });
    expect(plan.writes).toHaveLength(1);
    expect(plan.writes[0].body).toEqual({
      _id: "user-a",
      use_fixedip: true,
      fixed_ip: "198.51.100.20",
      network_id: LEGACY_B,
    });
    const result = await applyReservationSync(api, plan, { dryRun: false, log: () => {} });
    expect(result.ok).toBe(true);
    expect(api.calls.filter((call) => call.method === "putUser")).toHaveLength(1);
    expect(api.store.size).toBe(1);
    expect(api.store.get("user-a")).toMatchObject({
      _id: "user-a",
      mac: "02:00:00:00:00:01",
      use_fixedip: true,
      fixed_ip: "198.51.100.20",
      network_id: LEGACY_B,
    });
  });

  it("is a no-op when the reservation already matches", async () => {
    const api = createApi([user()]);
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
      users: [user()],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    });
    expect(plan.writes).toEqual([]);
    await applyReservationSync(api, plan, { dryRun: false, log: () => {} });
    expect(api.calls.filter((call) => call.method === "putUser")).toEqual([]);
  });

  it("refuses conflicts, an unknown MAC, and a swap with zero writes", async () => {
    const api = createApi([user(), user({ _id: "user-b", mac: "02:00:00:00:00:02", fixed_ip: "192.0.2.21" })]);
    const base = {
      users: [user(), user({ _id: "user-b", mac: "02:00:00:00:00:02", fixed_ip: "192.0.2.21" })],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    };
    expect(() => planReservationSync({ ...base, declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.21" }]) })).toThrow(/already reserved/);
    expect(() => planReservationSync({ ...base, declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.1" }]) })).toThrow(/gateway/);
    expect(() => planReservationSync({ ...base, declared: declared([{ mac: "02:00:00:00:00:01", ip: "198.51.100.20" }]) })).toThrow(/outside/);
    expect(() =>
      planReservationSync({ ...base, declared: declared([{ mac: "02:00:00:00:00:99", ip: "192.0.2.40" }]) }),
    ).toThrow(/02:00:00:00:00:99/);
    expect(() =>
      planReservationSync({
        ...base,
        declared: declared([
          { mac: "02:00:00:00:00:01", ip: "192.0.2.21" },
          { mac: "02:00:00:00:00:02", ip: "192.0.2.20" },
        ]),
      }),
    ).toThrow(/Cannot order reservation changes safely/);
    expect(api.calls).toEqual([]);
  });

  it("orders a chain so the freed IP is assigned second", () => {
    const ordered = orderReservationWrites(
      [
        { action: "set", mac: "02:00:00:00:00:01", desired: { fixedIp: "192.0.2.21" } },
        { action: "set", mac: "02:00:00:00:00:02", desired: { fixedIp: "192.0.2.30" } },
      ],
      [
        { mac: "02:00:00:00:00:01", ip: "192.0.2.20" },
        { mac: "02:00:00:00:00:02", ip: "192.0.2.21" },
      ],
    );
    expect(ordered.map((row) => row.mac)).toEqual(["02:00:00:00:00:02", "02:00:00:00:00:01"]);
  });

  it("removes a reservation only with the flag and does not delete the client", async () => {
    const users = [user(), user({ _id: "user-b", mac: "02:00:00:00:00:02", fixed_ip: "192.0.2.22", local_dns_record: "", local_dns_record_enabled: false })];
    expect(() =>
      planReservationSync({
        declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
        users,
        classicNetworks: [classicNetwork()],
        liveNetworks: liveNetworks(),
        pruneReservations: false,
      }),
    ).not.toThrow();
    const kept = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
      users,
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    });
    expect(kept.writes).toEqual([]);
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
      users,
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
      pruneReservations: true,
    });
    expect(plan.writes).toHaveLength(1);
    expect(plan.writes[0].body).toEqual({ _id: "user-b", use_fixedip: false });
    const api = createApi(users);
    const lines = [];
    await applyReservationSync(api, plan, { dryRun: true, log: (line) => lines.push(line) });
    expect(api.calls.filter((call) => call.method === "putUser")).toEqual([]);
    expect(lines.join("\n")).toMatch(/Remove reservation 02:00:00:00:00:02/);
    await applyReservationSync(api, plan, { dryRun: false, log: () => {} });
    expect(api.store.has("user-b")).toBe(true);
    expect(api.store.get("user-b").use_fixedip).toBe(false);
  });

  it("does not prune a MAC that is declared on another configured network", () => {
    const printer = user({
      use_fixedip: true,
      fixed_ip: "192.0.2.20",
      network_id: LEGACY,
    });
    const stale = user({
      _id: "user-b",
      mac: "02:00:00:00:00:02",
      fixed_ip: "192.0.2.22",
      local_dns_record: "",
      local_dns_record_enabled: false,
    });
    const plan = planReservationSync({
      declared: [
        {
          id: NET,
          name: "lan-example",
          subnet: "192.0.2.0/24",
          gateway: "192.0.2.1",
          reservations: [{ mac: "02:00:00:00:00:03", ip: "192.0.2.23" }],
        },
        {
          id: NET_B,
          name: "iot-example",
          subnet: "198.51.100.0/24",
          gateway: "198.51.100.1",
          reservations: [{ mac: "02:00:00:00:00:01", ip: "198.51.100.20" }],
        },
      ],
      users: [
        printer,
        stale,
        user({
          _id: "user-c",
          mac: "02:00:00:00:00:03",
          fixed_ip: "192.0.2.23",
          local_dns_record: "",
          local_dns_record_enabled: false,
        }),
      ],
      classicNetworks: [
        classicNetwork(),
        classicNetwork({
          _id: "dddddddddddddddddddddddd",
          name: "iot-example",
          external_id: NET_B,
          legacy_id: LEGACY_B,
          ip_subnet: "198.51.100.0/24",
        }),
      ],
      liveNetworks: [
        { id: NET, name: "lan-example", subnet: "192.0.2.0/24", gateway: "192.0.2.1" },
        { id: NET_B, name: "iot-example", subnet: "198.51.100.0/24", gateway: "198.51.100.1" },
      ],
      pruneReservations: true,
    });
    expect(plan.writes.filter((row) => row.action === "clear").map((row) => row.mac)).toEqual(["02:00:00:00:00:02"]);
    expect(plan.writes.some((row) => row.action === "set" && row.mac === "02:00:00:00:00:01")).toBe(true);
    expect(plan.notes.join(" ")).toMatch(/02:00:00:00:00:01/);
  });

  it("warns when a connected client holds the IP and notes a local DNS IP change", () => {
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.30" }]),
      users: [user()],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
      clients: [{ mac: "02:00:00:00:00:03", ip: "192.0.2.30", name: "other" }],
    });
    expect(plan.warnings.join(" ")).toMatch(/held now/);
    expect(plan.notes.join(" ")).toMatch(/local DNS/);
  });
});

describe("network prune and readdress with reservations", () => {
  const live = {
    id: NET,
    name: "lan-example",
    vlanId: 20,
    default: false,
    metadata: { origin: "USER_DEFINED" },
    ipv4Configuration: { hostIpAddress: "192.0.2.1", prefixLength: 24, dhcpConfiguration: null },
  };

  it("refuses network prune when an active reservation uses the network", () => {
    expect(() =>
      planNetworkSync({
        declared: [{ id: NET_B, name: "other" }],
        liveDetails: [
          live,
          {
            ...live,
            id: NET_B,
            name: "other",
            default: false,
            ipv4Configuration: { hostIpAddress: "198.51.100.1", prefixLength: 24, dhcpConfiguration: null },
          },
          {
            ...live,
            id: "cccccccc-dddd-4eee-8fff-000000000000",
            name: "Default",
            default: true,
            ipv4Configuration: { hostIpAddress: "203.0.113.1", prefixLength: 24, dhcpConfiguration: null },
          },
        ],
        prune: true,
        reservationsReadable: true,
        reservations: [{ officialNetworkId: NET, mac: "02:00:00:00:00:01", ip: "192.0.2.20" }],
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/active fixed-IP reservation/);
  });

  it("refuses a subnet change that strands a reservation unless it is redeclared inside", () => {
    expect(() =>
      planNetworkSync({
        declared: [{ id: NET, subnet: "192.0.2.0/25", gateway: "192.0.2.1" }],
        liveDetails: [
          live,
          {
            ...live,
            id: "cccccccc-dddd-4eee-8fff-000000000000",
            name: "Default",
            default: true,
            ipv4Configuration: { hostIpAddress: "203.0.113.1", prefixLength: 24, dhcpConfiguration: null },
          },
        ],
        prune: false,
        allowReaddress: true,
        reservationsReadable: true,
        reservations: [{ officialNetworkId: NET, mac: "02:00:00:00:00:01", ip: "192.0.2.200" }],
        controllerAddress: "203.0.113.9",
      }),
    ).toThrow(/redeclared inside/);
  });
});

describe("SSID write base", () => {
  it("uses the single-SSID read and not the list row", async () => {
    const api = {
      async listBroadcasts() {
        return [{ id: "ssid-a", name: "list-name" }];
      },
      async getBroadcast() {
        return { id: "ssid-a", name: "detail-name", securityConfiguration: { passphrase: "detail-secret" } };
      },
    };
    const details = await fetchLiveSsidDetails(api);
    expect(details).toEqual([{ id: "ssid-a", name: "detail-name", securityConfiguration: { passphrase: "detail-secret" } }]);
  });
});

describe("alias and reservation together", () => {
  it("keeps alias writes and reservation writes on separate field sets", async () => {
    expect(classicSetClientName.toString()).toMatch(/name: alias/);
    expect(classicSetClientReservation.toString()).toMatch(/classicRestWrite/);
    expect(classicSetClientName.toString()).not.toMatch(/use_fixedip/);
    const api = createApi([user({ use_fixedip: false, name: "old-name" })]);
    const plan = planReservationSync({
      declared: declared([{ mac: "02:00:00:00:00:01", ip: "192.0.2.20" }]),
      users: [user({ use_fixedip: false, name: "old-name" })],
      classicNetworks: [classicNetwork()],
      liveNetworks: liveNetworks(),
    });
    await applyReservationSync(api, plan, { dryRun: false, log: () => {} });
    await api.putUser({ _id: "user-a", name: "vm-example-a" });
    expect(api.store.get("user-a").name).toBe("vm-example-a");
    expect(api.store.get("user-a").use_fixedip).toBe(true);
    expect(api.store.get("user-a").fixed_ip).toBe("192.0.2.20");
    expect(api.store.get("user-a").network_id).toBe(LEGACY);
  });
});
