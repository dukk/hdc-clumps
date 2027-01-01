import { describe, expect, it } from "vitest";

import { parseUnifiMaintainArgv, parseUnifiQueryArgv } from "./unifi-argv.mjs";
import { normalizeUnifiConfig } from "./unifi-config.mjs";
import {
  applySwitchPortSync,
  listSwitchPorts,
  mergePortOverride,
  planSwitchPortSync,
} from "./unifi-switch-ports.mjs";

const SWITCH_ID = "switchdevice000000000001";
const SWITCH_MAC = "02:00:00:00:00:10";
const LAN = "aaaaaaaaaaaaaaaaaaaaaaaa";
const IOT = "bbbbbbbbbbbbbbbbbbbbbbbb";
const PROFILE_LAN = "cccccccccccccccccccccccc";
const PROFILE_ALL = "dddddddddddddddddddddddd";
const PROFILE_OLD = "eeeeeeeeeeeeeeeeeeeeeeee";
const CONTROLLER_MAC = "02:00:00:00:00:01";
const LAP_MAC = "02:00:00:00:00:20";

function networks() {
  return [
    { _id: LAN, name: "lan-example", legacy_id: "legacy-lan", external_id: "net-lan", ip_subnet: "192.0.2.0/24" },
    { _id: IOT, name: "iot-example", legacy_id: "legacy-iot", external_id: "net-iot", ip_subnet: "198.51.100.0/24" },
  ];
}

function profiles() {
  return [
    {
      _id: PROFILE_LAN,
      name: "LAN access",
      forward: "native",
      native_networkconf_id: LAN,
      tagged_vlan_mgmt: "block_all",
      poe_mode: "auto",
    },
    {
      _id: PROFILE_ALL,
      name: "All",
      forward: "all",
      native_networkconf_id: LAN,
      tagged_vlan_mgmt: "auto",
    },
    {
      _id: PROFILE_OLD,
      name: "Legacy VLAN",
      forward: "customize",
    },
  ];
}

function switchDevice(overrides = {}) {
  return {
    _id: SWITCH_ID,
    mac: SWITCH_MAC,
    name: "switch-example-a",
    type: "usw",
    model: "USW24",
    ip: "192.0.2.10",
    uplink: { port_idx: 1, uplink_mac: CONTROLLER_MAC, uplink_remote_port: 2, type: "wire" },
    port_table: [
      {
        port_idx: 1,
        name: "Uplink",
        portconf_id: PROFILE_ALL,
        is_uplink: true,
        up: true,
        speed: 1000,
        op_mode: "switch",
        poe_mode: "off",
        port_poe: false,
        mac_table: [{ mac: CONTROLLER_MAC }],
        lldp_table: [{ lldp_chassis_id: CONTROLLER_MAC, lldp_port_id: "2", lldp_system_name: "console-example" }],
      },
      {
        port_idx: 2,
        name: "Desk",
        portconf_id: PROFILE_LAN,
        is_uplink: false,
        up: true,
        speed: 1000,
        op_mode: "switch",
        poe_mode: "auto",
        port_poe: true,
        poe_enable: true,
        lldp_table: [],
      },
      {
        port_idx: 3,
        name: "Trunk",
        portconf_id: PROFILE_ALL,
        is_uplink: false,
        up: true,
        speed: 1000,
        op_mode: "switch",
        aggregated_by: false,
      },
      {
        port_idx: 4,
        name: "Shared",
        portconf_id: PROFILE_LAN,
        is_uplink: false,
        up: true,
        speed: 100,
        op_mode: "switch",
      },
      {
        port_idx: 5,
        name: "Console",
        portconf_id: PROFILE_LAN,
        is_uplink: false,
        up: true,
        speed: 1000,
        op_mode: "switch",
      },
      {
        port_idx: 6,
        name: "Laptop",
        portconf_id: PROFILE_LAN,
        is_uplink: false,
        up: true,
        speed: 1000,
        op_mode: "switch",
      },
      {
        port_idx: 7,
        name: "Legacy",
        portconf_id: PROFILE_OLD,
        is_uplink: false,
        up: false,
        speed: 0,
        op_mode: "switch",
      },
      {
        port_idx: 8,
        name: "Camera",
        portconf_id: PROFILE_LAN,
        is_uplink: false,
        up: true,
        speed: 100,
        op_mode: "switch",
        poe_mode: "auto",
        port_poe: true,
      },
    ],
    port_overrides: [
      {
        port_idx: 8,
        name: "Camera",
        portconf_id: PROFILE_LAN,
        native_networkconf_id: LAN,
        poe_mode: "off",
        forward: "native",
        tagged_vlan_mgmt: "block_all",
      },
    ],
    lldp_table: [{ chassis_id: CONTROLLER_MAC, local_port_idx: 1, local_port_name: "Port 1", port_id: "2", is_wired: true }],
    ...overrides,
  };
}

function controller() {
  return {
    _id: "consoledevice00000000001",
    mac: CONTROLLER_MAC,
    name: "console-example",
    type: "udm",
    ip: "192.0.2.1",
    uplink: { port_idx: 2, uplink_mac: SWITCH_MAC, uplink_remote_port: 5, type: "wire" },
  };
}

function stations() {
  return [
    {
      mac: "02:00:00:00:00:30",
      ip: "192.0.2.30",
      is_wired: true,
      sw_mac: SWITCH_MAC,
      sw_port: 2,
      hostname: "desk-example",
    },
    {
      mac: "02:00:00:00:00:31",
      ip: "192.0.2.31",
      is_wired: true,
      sw_mac: SWITCH_MAC,
      sw_port: 4,
    },
    {
      mac: "02:00:00:00:00:32",
      ip: "192.0.2.32",
      is_wired: true,
      sw_mac: SWITCH_MAC,
      sw_port: 4,
    },
    {
      mac: LAP_MAC,
      ip: "192.0.2.20",
      is_wired: true,
      sw_mac: SWITCH_MAC,
      sw_port: 6,
      hostname: "workstation-example",
    },
    {
      mac: "02:00:00:00:00:40",
      ip: "192.0.2.40",
      is_wired: false,
      sw_mac: "",
      sw_port: 0,
    },
  ];
}

function snapshot(device = switchDevice()) {
  return {
    devices: [device, controller()],
    profiles: profiles(),
    networks: networks(),
    stations: stations(),
  };
}

function planFor(port, extra = {}) {
  const live = snapshot(extra.device);
  return planSwitchPortSync({
    desired: [{ device: extra.deviceRef ?? SWITCH_MAC, port, nativeNetwork: IOT, name: extra.name ?? "" }],
    devices: live.devices,
    profiles: live.profiles,
    networks: live.networks,
    stations: live.stations,
    protectedClients: extra.protectedClients ?? [LAP_MAC],
    controllerAddress: "192.0.2.1",
  });
}

describe("switch port query", () => {
  it("lists profile, native network, tagged state, and wired clients from realistic fixtures", () => {
    const live = snapshot();
    expect(listSwitchPorts(live).map((row) => row.id)).toEqual([SWITCH_ID]);
    const rows = listSwitchPorts({ ...live, deviceFilter: SWITCH_ID });
    expect(rows).toHaveLength(1);
    const desk = rows[0].ports.find((port) => port.portIdx === 2);
    expect(desk.portconfId).toBe(PROFILE_LAN);
    expect(desk.profileName).toBe("LAN access");
    expect(desk.nativeNetworkId).toBe(LAN);
    expect(desk.nativeNetworkName).toBe("lan-example");
    expect(desk.taggedNetworks).toEqual([]);
    expect(desk.poeMode).toBe("auto");
    expect(desk.up).toBe(true);
    expect(desk.speed).toBe(1000);
    expect(desk.clients).toEqual([{ mac: "02:00:00:00:00:30", source: "client" }]);
    const uplink = rows[0].ports.find((port) => port.portIdx === 1);
    expect(uplink.isUplink).toBe(true);
    expect(uplink.taggedNetworks).toBe("all");
    expect(uplink.clients.map((row) => row.mac)).toContain(CONTROLLER_MAC);
    const camera = rows[0].ports.find((port) => port.portIdx === 8);
    expect(camera.name).toBe("Camera");
    expect(camera.poeMode).toBe("off");
  });

  it("accepts query flags and the config shape", () => {
    expect(parseUnifiQueryArgv(["--switch-ports", "--device", SWITCH_MAC]).ok).toBe(true);
    expect(parseUnifiMaintainArgv(["--only", "switch-ports", "--dry-run"]).only.has("switch-ports")).toBe(true);
    const cfg = normalizeUnifiConfig({
      schema_version: 1,
      controller_base_url: "https://unifi.example.invalid",
      switch_ports: [{ device: SWITCH_MAC, port: 2, native_network: IOT, name: "Desk IoT" }],
      protected_clients: [LAP_MAC],
    });
    expect(cfg.switchPorts).toEqual([
      { device: SWITCH_MAC, port: 2, nativeNetwork: IOT, name: "Desk IoT", allowConvertTrunk: false, allowEmptyPort: false },
    ]);
    expect(cfg.protectedClients).toEqual([LAP_MAC]);
  });
});

describe("switch port maintain", () => {
  it("merges only the listed port and keeps every other override field", () => {
    const device = switchDevice();
    const merged = mergePortOverride(device, 2, IOT, "Desk IoT");
    expect(merged.find((row) => row.port_idx === 8)).toEqual(device.port_overrides[0]);
    const desk = merged.find((row) => row.port_idx === 2);
    expect(desk.native_networkconf_id).toBe(IOT);
    expect(desk.name).toBe("Desk IoT");
    expect(desk.portconf_id).toBe(PROFILE_LAN);
    expect(desk.poe_mode).toBe("auto");
    const plan = planFor(2, { name: "Desk IoT" });
    expect(plan.ok).toBe(true);
    expect(plan.writes).toHaveLength(1);
    expect(plan.writes[0].portOverrides.find((row) => row.port_idx === 8)).toEqual(device.port_overrides[0]);
    expect(plan.diffs[0]).toMatch(/before .* after /);
    expect(plan.writes[0].portOverrides.find((row) => row.port_idx === 2)).toMatchObject({
      setting_preference: "manual",
      native_networkconf_id: IOT,
      tagged_vlan_mgmt: "block_all",
      forward: "native",
    });
  });

  it("refuses unsafe ports and writes nothing", async () => {
    const cases = [
      [1, /uplink/],
      [4, /more than one client/],
      [5, /controller uplink/],
      [6, /protected client/],
      [7, /custom trunk/],
      [99, /out of range/],
    ];
    for (const [port, pattern] of cases) {
      const plan = planFor(port);
      expect(plan.ok).toBe(false);
      expect(plan.refusals.join(" ")).toMatch(pattern);
      expect(plan.writes).toEqual([]);
    }
    const missing = planFor(2, { deviceRef: "02:00:00:00:00:99" });
    expect(missing.ok).toBe(false);
    expect(missing.refusals.join(" ")).toMatch(/was not found/);

    const calls = [];
    const result = await applySwitchPortSync(
      {
        async putPortOverrides() {
          calls.push("put");
        },
        async listDevices() {
          return [];
        },
      },
      planFor(1),
      { dryRun: false, log: () => {} },
    );
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("dry-run prints the diff and does not PUT", async () => {
    const lines = [];
    const calls = [];
    const result = await applySwitchPortSync(
      {
        async putPortOverrides() {
          calls.push("put");
        },
        async listDevices() {
          calls.push("list");
          return [];
        },
      },
      planFor(2, { name: "Desk IoT" }),
      { dryRun: true, log: (line) => lines.push(line) },
    );
    expect(result.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(lines.some((line) => line.startsWith("dry-run:") && line.includes("port 2"))).toBe(true);
  });

  it("PUTs the full merged port_overrides and verifies readback", async () => {
    const device = switchDevice();
    const plan = planFor(2, { name: "Desk IoT" });
    const store = { device: structuredClone(device) };
    const puts = [];
    const result = await applySwitchPortSync(
      {
        async putPortOverrides(id, portOverrides) {
          puts.push({ id, portOverrides: structuredClone(portOverrides) });
          store.device = { ...store.device, port_overrides: structuredClone(portOverrides) };
        },
        async listDevices() {
          return [structuredClone(store.device), controller()];
        },
      },
      plan,
      { dryRun: false, log: () => {} },
    );
    expect(result.ok).toBe(true);
    expect(puts).toHaveLength(1);
    expect(puts[0].id).toBe(SWITCH_ID);
    expect(puts[0].portOverrides.find((row) => row.port_idx === 8).poe_mode).toBe("off");
    expect(puts[0].portOverrides.find((row) => row.port_idx === 2).native_networkconf_id).toBe(IOT);
  });

  it("converts a default All edge port with one printer MAC into an access port", () => {
    const printer = "02:00:00:00:00:50";
    const device = switchDevice();
    device.port_table = device.port_table.map((row) =>
      row.port_idx === 3
        ? {
            ...row,
            name: "Printer",
            forward: "all",
            excluded_networkconf_ids: [],
            stp_port_mode: true,
            stormctrl_bcast_enabled: false,
            stormctrl_bcast_rate: 100,
            lldpmed_enabled: true,
            autoneg: true,
            speed: 1000,
            full_duplex: true,
            isolation: false,
            tagged_networkconf_ids: [LAN],
            mac_table: [{ mac: printer }],
          }
        : row,
    );
    const live = snapshot(device);
    live.stations = [
      ...live.stations,
      { mac: printer, ip: "192.0.2.50", is_wired: true, sw_mac: SWITCH_MAC, sw_port: 3, hostname: "printer-example" },
    ];
    const plan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 3, nativeNetwork: IOT, name: "Printer IoT", allowConvertTrunk: false }],
      devices: live.devices,
      profiles: live.profiles,
      networks: live.networks,
      stations: live.stations,
      protectedClients: [LAP_MAC],
      controllerAddress: "192.0.2.1",
    });
    expect(plan.ok).toBe(true);
    const override = plan.writes[0].portOverrides.find((row) => row.port_idx === 3);
    expect(override).toMatchObject({
      port_idx: 3,
      setting_preference: "manual",
      native_networkconf_id: IOT,
      tagged_vlan_mgmt: "block_all",
      name: "Printer IoT",
      forward: "native",
      excluded_networkconf_ids: [],
      tagged_networkconf_ids: [],
      stp_port_mode: true,
      stormctrl_bcast_rate: 100,
      lldpmed_enabled: true,
      autoneg: true,
      isolation: false,
    });
    expect(override.speed).toBeUndefined();
    expect(override.full_duplex).toBeUndefined();
    expect(plan.diffs[0]).toContain("before null");
    expect(plan.diffs[0]).toContain('"tagged_vlan_mgmt":"block_all"');
  });

  it("refuses an All port with an LLDP neighbor, two MACs, a custom trunk, or a voice VLAN", () => {
    const printer = "02:00:00:00:00:50";
    const withLldp = switchDevice();
    withLldp.port_table = withLldp.port_table.map((row) =>
      row.port_idx === 3 ? { ...row, mac_table: [{ mac: printer }], lldp_table: [{ lldp_chassis_id: "02:00:00:00:00:60" }] } : row,
    );
    const lldpPlan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 3, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
      ...snapshot(withLldp),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(lldpPlan.ok).toBe(false);
    expect(lldpPlan.refusals.join(" ")).toMatch(/LLDP or UniFi device neighbor/);

    const twoMacs = switchDevice();
    twoMacs.port_table = twoMacs.port_table.map((row) =>
      row.port_idx === 3 ? { ...row, mac_table: [{ mac: printer }, { mac: "02:00:00:00:00:51" }] } : row,
    );
    const twoPlan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 3, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
      ...snapshot(twoMacs),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(twoPlan.ok).toBe(false);
    expect(twoPlan.refusals.join(" ")).toMatch(/more than one client/);

    const trunk = switchDevice();
    trunk.port_table = [
      ...trunk.port_table,
      {
        port_idx: 9,
        name: "Custom trunk",
        portconf_id: "ffffffffffffffffffffffff",
        is_uplink: false,
        up: true,
        speed: 1000,
        op_mode: "switch",
      },
    ];
    const trunkProfiles = [
      ...profiles(),
      {
        _id: "ffffffffffffffffffffffff",
        name: "IoT trunk",
        forward: "customize",
        native_networkconf_id: LAN,
        tagged_networkconf_ids: [IOT],
        tagged_vlan_mgmt: "custom",
      },
    ];
    const trunkPlan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 9, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
      devices: [trunk, controller()],
      profiles: trunkProfiles,
      networks: networks(),
      stations: stations(),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(trunkPlan.ok).toBe(false);
    expect(trunkPlan.refusals.join(" ")).toMatch(/custom trunk/);

    const voice = switchDevice();
    voice.port_table = voice.port_table.map((row) =>
      row.port_idx === 2 ? { ...row, voice_networkconf_id: IOT } : row,
    );
    const voicePlan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 2, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
      ...snapshot(voice),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(voicePlan.ok).toBe(false);
    expect(voicePlan.refusals.join(" ")).toMatch(/custom trunk/);
    const allowed = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 2, nativeNetwork: IOT, name: "", allowConvertTrunk: true }],
      ...snapshot(voice),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.writes[0].portOverrides.find((row) => row.port_idx === 2).voice_networkconf_id).toBe("");
  });

  it("uses forward native on an older controller payload and refuses when the access field is unknown", () => {
    const olderProfiles = profiles().map((row) => {
      const copy = { ...row };
      delete copy.tagged_vlan_mgmt;
      return copy;
    });
    const device = switchDevice();
    device.port_overrides = device.port_overrides.map((row) => {
      const copy = { ...row };
      delete copy.tagged_vlan_mgmt;
      return copy;
    });
    const plan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 2, nativeNetwork: IOT, name: "Desk IoT", allowConvertTrunk: false }],
      devices: [device, controller()],
      profiles: olderProfiles,
      networks: networks(),
      stations: stations(),
      protectedClients: [LAP_MAC],
      controllerAddress: "192.0.2.1",
    });
    expect(plan.ok).toBe(true);
    const override = plan.writes[0].portOverrides.find((row) => row.port_idx === 2);
    expect(override.forward).toBe("native");
    expect(override.setting_preference).toBe("manual");
    expect(override.tagged_vlan_mgmt).toBeUndefined();

    const unknown = switchDevice();
    unknown.port_overrides = [];
    unknown.port_table = unknown.port_table.map((row) => {
      const copy = { ...row };
      delete copy.forward;
      return copy;
    });
    const unknownPlan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 2, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
      devices: [unknown, controller()],
      profiles: olderProfiles.map((row) => {
        const copy = { ...row };
        delete copy.forward;
        return copy;
      }),
      networks: networks(),
      stations: stations(),
      protectedClients: [LAP_MAC],
      controllerAddress: "192.0.2.1",
    });
    expect(unknownPlan.ok).toBe(false);
    expect(unknownPlan.refusals.join(" ")).toMatch(/tagged_vlan_mgmt or forward/);
  });

  it("prints already and writes nothing when the port is already access on the target network", async () => {
    const device = switchDevice();
    device.port_overrides = [
      ...device.port_overrides,
      {
        port_idx: 2,
        name: "Desk",
        portconf_id: PROFILE_LAN,
        setting_preference: "manual",
        native_networkconf_id: IOT,
        tagged_vlan_mgmt: "block_all",
        forward: "native",
      },
    ];
    const plan = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 2, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
      ...snapshot(device),
      protectedClients: [LAP_MAC],
      controllerAddress: "192.0.2.1",
    });
    expect(plan.ok).toBe(true);
    expect(plan.writes).toEqual([]);
    expect(plan.diffs).toEqual(["switch-example-a port 2: already"]);
    const calls = [];
    const lines = [];
    const result = await applySwitchPortSync(
      {
        async putPortOverrides() {
          calls.push("put");
        },
        async listDevices() {
          calls.push("list");
          return [];
        },
      },
      plan,
      { dryRun: false, log: (line) => lines.push(line) },
    );
    expect(result.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(lines).toEqual(["switch-example-a port 2: already"]);
  });

  it("accepts readback when override keys come back in a different order", async () => {
    const device = switchDevice();
    const plan = planFor(2, { name: "Desk IoT" });
    const store = { device: structuredClone(device) };
    const result = await applySwitchPortSync(
      {
        async putPortOverrides(id, portOverrides) {
          store.device = {
            ...store.device,
            port_overrides: portOverrides.map((row) => Object.fromEntries(Object.entries(row).reverse())),
          };
        },
        async listDevices() {
          return [structuredClone(store.device), controller()];
        },
      },
      plan,
      { dryRun: false, log: () => {} },
    );
    expect(result.ok).toBe(true);
  });

  it("refuses an unprofiled port whose port_table shows a custom trunk", () => {
    const cases = [
      { forward: "customize" },
      { tagged_vlan_mgmt: "custom" },
      { tagged_networkconf_ids: [IOT] },
      { excluded_networkconf_ids: [LAN] },
    ];
    for (const fields of cases) {
      const device = switchDevice();
      device.port_table = [
        ...device.port_table,
        {
          port_idx: 10,
          name: "Bare custom",
          is_uplink: false,
          up: true,
          speed: 1000,
          op_mode: "switch",
          mac_table: [{ mac: "02:00:00:00:00:50" }],
          ...fields,
        },
      ];
      const plan = planSwitchPortSync({
        desired: [{ device: SWITCH_MAC, port: 10, nativeNetwork: IOT, name: "", allowConvertTrunk: false }],
        ...snapshot(device),
        protectedClients: [],
        controllerAddress: "192.0.2.1",
      });
      expect(plan.ok).toBe(false);
      expect(plan.refusals.join(" ")).toMatch(/custom trunk/);
      expect(plan.writes).toEqual([]);
    }
  });

  it("refuses a default All port with no client unless allow_empty_port is set", () => {
    const device = switchDevice();
    const empty = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 3, nativeNetwork: IOT, name: "", allowConvertTrunk: false, allowEmptyPort: false }],
      ...snapshot(device),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(empty.ok).toBe(false);
    expect(empty.refusals.join(" ")).toMatch(/no client seen; plug in the device or set allow_empty_port: true/);
    const allowed = planSwitchPortSync({
      desired: [{ device: SWITCH_MAC, port: 3, nativeNetwork: IOT, name: "", allowConvertTrunk: false, allowEmptyPort: true }],
      ...snapshot(device),
      protectedClients: [],
      controllerAddress: "192.0.2.1",
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.writes).toHaveLength(1);
  });

  it("copies fixed speed only when the stored profile disables autoneg", () => {
    const device = switchDevice();
    device.port_table = device.port_table.map((row) =>
      row.port_idx === 2 ? { ...row, portconf_id: "999999999999999999999999", autoneg: true, speed: 1000, full_duplex: true } : row,
    );
    const fixedProfiles = [
      ...profiles(),
      {
        _id: "999999999999999999999999",
        name: "Fixed 100",
        forward: "native",
        native_networkconf_id: LAN,
        tagged_vlan_mgmt: "block_all",
        autoneg: false,
        speed: 100,
        full_duplex: false,
      },
    ];
    const merged = mergePortOverride(device, 2, IOT, "", fixedProfiles);
    const desk = merged.find((row) => row.port_idx === 2);
    expect(desk.autoneg).toBe(false);
    expect(desk.speed).toBe(100);
    expect(desk.full_duplex).toBe(false);
  });

  it("fails readback when the port stays a trunk", async () => {
    const device = switchDevice();
    const plan = planFor(2, { name: "Desk IoT" });
    const result = await applySwitchPortSync(
      {
        async putPortOverrides() {},
        async listDevices() {
          return [
            {
              ...structuredClone(device),
              port_overrides: plan.writes[0].portOverrides.map((row) =>
                row.port_idx === 2 ? { ...row, tagged_vlan_mgmt: "block_all", forward: "all" } : row,
              ),
            },
            controller(),
          ];
        },
      },
      plan,
      { dryRun: false, log: () => {}, readbackDelaysMs: [] },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/forward/);
    expect(result.error).toMatch(/applied, readback not confirmed/);
    expect(result.applied).toEqual(["switch-example-a ports 2"]);
  });

  it("polls readback until the controller returns the written override", async () => {
    const device = switchDevice();
    const plan = planFor(2, { name: "Desk IoT" });
    let reads = 0;
    const result = await applySwitchPortSync(
      {
        async putPortOverrides() {},
        async listDevices() {
          reads += 1;
          if (reads < 3) return [structuredClone(device), controller()];
          return [
            {
              ...structuredClone(device),
              port_overrides: structuredClone(plan.writes[0].portOverrides),
            },
            controller(),
          ];
        },
      },
      plan,
      { dryRun: false, log: () => {}, readbackDelaysMs: [0, 0, 0], sleep: async () => {} },
    );
    expect(result.ok).toBe(true);
    expect(reads).toBe(3);
    expect(result.applied).toEqual(["switch-example-a ports 2"]);
  });
});
