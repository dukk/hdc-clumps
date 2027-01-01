/**
 * UniFi switch port query and native-network maintain.
 *
 * Classic API shapes:
 * - GET stat/device: port_table (including mac_table), port_overrides, uplink, last_uplink, lldp_table
 * - GET rest/portconf: port profiles with native_networkconf_id, forward, tagged_vlan_mgmt, voice_networkconf_id
 * - PUT rest/device/<id> with the full port_overrides array
 * - stat/sta wired clients carry sw_mac and sw_port
 *
 * UniFi help: Allow All is the default trunk; Block All is an access port.
 * filipowm device docs: setting_preference manual is required for per-port VLAN overrides to persist;
 * tagged_vlan_mgmt is auto, block_all, or custom; forward native is an access port.
 * ubiquiti-community terraform-provider-unifi issue 593: the controller stores block_all with forward native.
 * filipowm port_profile: speed and full_duplex apply when auto-negotiation is disabled.
 */

import { normalizeMac, strField } from "./unifi-netaddr.mjs";
import { pollReadback, readbackPollOptions } from "./unifi-readback.mjs";

const CONTROLLER_TYPE = /^(udm|uxg|ucg|udr|ugw|console)/i;

/** Settings copied from port_table when a port has no override yet. Runtime counters stay out. */
const PORT_SETTING_KEYS = [
  "portconf_id",
  "name",
  "op_mode",
  "poe_mode",
  "setting_preference",
  "port_security_enabled",
  "port_security_mac_address",
  "native_networkconf_id",
  "excluded_networkconf_ids",
  "tagged_networkconf_ids",
  "tagged_vlan_mgmt",
  "show_traffic_restriction_as_allowlist",
  "forward",
  "lldpmed_enabled",
  "lldpmed_notify_enabled",
  "voice_networkconf_id",
  "stormctrl_bcast_enabled",
  "stormctrl_bcast_rate",
  "stormctrl_bcast_level",
  "stormctrl_mcast_enabled",
  "stormctrl_mcast_rate",
  "stormctrl_mcast_level",
  "stormctrl_ucast_enabled",
  "stormctrl_ucast_rate",
  "stormctrl_ucast_level",
  "stormctrl_type",
  "egress_rate_limit_kbps_enabled",
  "egress_rate_limit_kbps",
  "autoneg",
  "full_duplex",
  "speed",
  "isolation",
  "stp_port_mode",
  "port_keepalive_enabled",
  "dot1x_ctrl",
  "dot1x_idle_timeout",
  "flow_control_enabled",
];

/**
 * @param {unknown} raw
 * @returns {{ device: string; port: number; nativeNetwork: string; name: string; allowConvertTrunk: boolean; allowEmptyPort: boolean }[]}
 */
export function normalizeSwitchPortConfig(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("switch_ports must be an array");
  /** @type {{ device: string; port: number; nativeNetwork: string; name: string; allowConvertTrunk: boolean; allowEmptyPort: boolean }[]} */
  const rows = [];
  const seen = new Set();
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`switch_ports[${index}] must be an object`);
    }
    const row = /** @type {Record<string, unknown>} */ (item);
    const device = strField(row.device);
    const nativeNetwork = strField(row.native_network);
    const port = row.port;
    if (!device) throw new Error(`switch_ports[${index}].device is required`);
    if (!Number.isInteger(port) || port < 1) throw new Error(`switch_ports[${index}].port must be an integer >= 1`);
    if (!nativeNetwork) throw new Error(`switch_ports[${index}].native_network is required`);
    const name = row.name === undefined || row.name === null ? "" : strField(row.name);
    if (row.name !== undefined && row.name !== null && typeof row.name !== "string") {
      throw new Error(`switch_ports[${index}].name must be a string`);
    }
    if (row.allow_convert_trunk !== undefined && typeof row.allow_convert_trunk !== "boolean") {
      throw new Error(`switch_ports[${index}].allow_convert_trunk must be a boolean`);
    }
    if (row.allow_empty_port !== undefined && typeof row.allow_empty_port !== "boolean") {
      throw new Error(`switch_ports[${index}].allow_empty_port must be a boolean`);
    }
    const key = `${device.toLowerCase()}#${port}`;
    if (seen.has(key)) throw new Error(`switch_ports lists ${device} port ${port} more than once`);
    seen.add(key);
    rows.push({
      device,
      port,
      nativeNetwork,
      name,
      allowConvertTrunk: row.allow_convert_trunk === true,
      allowEmptyPort: row.allow_empty_port === true,
    });
  }
  return rows;
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeProtectedClients(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("protected_clients must be an array of MAC addresses");
  /** @type {string[]} */
  const macs = [];
  for (const [index, item] of raw.entries()) {
    const mac = normalizeMac(item);
    if (!mac) throw new Error(`protected_clients[${index}] must be a MAC address`);
    if (!macs.includes(mac)) macs.push(mac);
  }
  return macs;
}

/**
 * @param {Record<string, unknown>} device
 */
export function isSwitchDevice(device) {
  return strField(device.type).toLowerCase() === "usw";
}

/**
 * Gateways expose switch ports, but they are listed or changed only when targeted by _id.
 * @param {Record<string, unknown>} device
 */
export function isGatewayWithSwitchPorts(device) {
  const type = strField(device.type);
  return CONTROLLER_TYPE.test(type) && Array.isArray(device.port_table) && device.port_table.length > 0;
}

/**
 * @param {Record<string, unknown>} device
 * @param {string} [controllerAddress]
 */
export function isControllerDevice(device, controllerAddress = "") {
  const type = strField(device.type);
  if (CONTROLLER_TYPE.test(type)) return true;
  const ip = strField(device.ip);
  return Boolean(controllerAddress && ip && ip === controllerAddress);
}

/**
 * @param {Record<string, unknown>[]} devices
 * @param {string} ref
 */
export function findDevice(devices, ref) {
  const want = strField(ref);
  if (!want) return null;
  const mac = normalizeMac(want);
  const hits = devices.filter((device) => {
    if (strField(device._id) === want) return true;
    return Boolean(mac && normalizeMac(strField(device.mac)) === mac);
  });
  if (hits.length > 1) throw new Error(`Device ${want} matched more than one controller device`);
  return hits[0] ?? null;
}

/**
 * @param {Record<string, unknown>} device
 * @param {string} ref
 */
export function deviceTargetAllowed(device, ref) {
  if (isSwitchDevice(device)) return true;
  return isGatewayWithSwitchPorts(device) && strField(device._id) === strField(ref);
}

/**
 * @param {Record<string, unknown>[]} networks
 * @param {string} ref
 */
export function resolveNativeNetwork(networks, ref) {
  const want = strField(ref);
  const hits = networks.filter((row) => {
    return strField(row._id) === want || strField(row.legacy_id) === want || strField(row.external_id) === want;
  });
  if (!hits.length) throw new Error(`native_network ${want} was not found in rest/networkconf`);
  if (hits.length > 1) throw new Error(`native_network ${want} matched more than one network`);
  const id = strField(hits[0]._id);
  if (!id) throw new Error(`native_network ${want} has no classic networkconf _id`);
  return { id, name: strField(hits[0].name) || id };
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
function objectRows(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((row) => row && typeof row === "object" && !Array.isArray(row)).map((row) => /** @type {Record<string, unknown>} */ (row));
}

/**
 * @param {unknown} value
 */
export function normalizeForCompare(value) {
  if (Array.isArray(value)) return value.map((item) => normalizeForCompare(item));
  if (!value || typeof value !== "object") return value ?? null;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = normalizeForCompare(/** @type {Record<string, unknown>} */ (value)[key]);
  }
  return out;
}

/**
 * @param {Record<string, unknown>} device
 * @param {number} portIdx
 */
export function portTableEntry(device, portIdx) {
  return objectRows(device.port_table).find((row) => Number(row.port_idx) === portIdx) ?? null;
}

/**
 * @param {Record<string, unknown>} device
 * @param {number} portIdx
 */
export function portOverrideEntry(device, portIdx) {
  return objectRows(device.port_overrides).find((row) => Number(row.port_idx) === portIdx) ?? null;
}

/**
 * @param {Record<string, unknown>[]} profiles
 * @param {string} id
 */
function profileById(profiles, id) {
  if (!id) return null;
  return profiles.find((row) => strField(row._id) === id) ?? null;
}

/**
 * @param {Record<string, unknown> | null} override
 * @param {Record<string, unknown> | null} profile
 * @param {Record<string, unknown> | null} table
 * @param {string} key
 */
function effectiveField(override, profile, table, key) {
  if (override && Object.prototype.hasOwnProperty.call(override, key) && override[key] !== undefined && override[key] !== "") {
    return override[key];
  }
  if (profile && profile[key] !== undefined && profile[key] !== "") return profile[key];
  if (table && table[key] !== undefined) return table[key];
  return undefined;
}

/**
 * @param {unknown} value
 */
function idList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => strField(item)).filter(Boolean);
}

/**
 * @param {Record<string, unknown> | null} profile
 */
function isDefaultProfile(profile) {
  if (!profile) return false;
  return strField(profile.name).toLowerCase() === "all";
}

/**
 * @param {Record<string, unknown>} device
 * @param {Record<string, unknown>[]} profiles
 */
export function detectAccessWriteMode(device, profiles) {
  const rows = [...objectRows(device.port_overrides), ...objectRows(device.port_table), ...profiles];
  if (rows.some((row) => Object.prototype.hasOwnProperty.call(row, "tagged_vlan_mgmt"))) return "tagged_vlan_mgmt";
  if (rows.some((row) => Object.prototype.hasOwnProperty.call(row, "forward"))) return "forward";
  return "";
}

/**
 * @param {Record<string, unknown>} device
 * @param {number} portIdx
 * @param {Record<string, unknown>[]} profiles
 * @param {Record<string, unknown>[]} networks
 */
export function describeSwitchPort(device, portIdx, profiles, networks) {
  const table = portTableEntry(device, portIdx);
  if (!table) return null;
  const override = portOverrideEntry(device, portIdx);
  const portconfId = strField(override?.portconf_id) || strField(table.portconf_id);
  const profile = profileById(profiles, portconfId);
  const nativeId = strField(effectiveField(override, profile, table, "native_networkconf_id"));
  const native = networks.find((row) => strField(row._id) === nativeId || strField(row.legacy_id) === nativeId);
  const forward = strField(effectiveField(override, profile, table, "forward"));
  const taggedMgmt = strField(effectiveField(override, profile, table, "tagged_vlan_mgmt"));
  const taggedIds = idList(effectiveField(override, profile, table, "tagged_networkconf_ids"));
  const excludedIds = idList(effectiveField(override, profile, table, "excluded_networkconf_ids"));
  const voiceId = strField(effectiveField(override, profile, table, "voice_networkconf_id"));
  const profileName = profile ? strField(profile.name) : "";
  const unprofiledCustom =
    !profile &&
    !override &&
    (taggedMgmt === "custom" || forward === "customize" || taggedIds.length > 0 || excludedIds.length > 0);
  const defaultProfile =
    isDefaultProfile(profile) ||
    (!profile && !override && !unprofiledCustom && (forward === "all" || taggedMgmt === "auto" || !portconfId));
  const taggedAll =
    forward === "all" ||
    profileName.toLowerCase() === "all" ||
    taggedMgmt === "auto" ||
    (!override && !profile && !unprofiledCustom && (forward === "all" || taggedMgmt === "auto"));
  /** @type {string[] | "all"} */
  let tagged = [];
  if (taggedAll) tagged = "all";
  else if (taggedIds.length) {
    tagged = taggedIds.map((id) => {
      const net = networks.find((row) => strField(row._id) === id);
      return net ? `${strField(net.name) || id} (${id})` : id;
    });
  } else if (taggedMgmt === "custom" || forward === "customize") {
    tagged = networks
      .filter((row) => {
        const id = strField(row._id);
        return id && id !== nativeId && !excludedIds.includes(id);
      })
      .map((row) => `${strField(row.name) || strField(row._id)} (${strField(row._id)})`);
    if (!tagged.length && (taggedMgmt === "custom" || forward === "customize")) tagged = ["custom"];
  }
  const hasTagged = tagged === "all" || (Array.isArray(tagged) && tagged.length > 0) || Boolean(voiceId);
  const settingPreference = strField(override?.setting_preference);
  const customTrunk =
    Boolean(voiceId) ||
    unprofiledCustom ||
    (!defaultProfile && hasTagged) ||
    (settingPreference === "manual" && forward === "customize" && hasTagged);
  const access =
    (taggedMgmt === "block_all" && (forward === "" || forward === "native") && !voiceId) ||
    (taggedMgmt === "" && forward === "native" && !voiceId);
  const opMode = strField(effectiveField(override, profile, table, "op_mode")) || strField(table.op_mode) || "switch";
  const aggregateMembers = Array.isArray(override?.aggregate_members)
    ? override.aggregate_members
    : Array.isArray(table.aggregate_members)
      ? table.aggregate_members
      : [];
  return {
    portIdx,
    name: strField(override?.name) || strField(table.name) || `Port ${portIdx}`,
    portconfId,
    profileName,
    defaultProfile,
    nativeNetworkId: nativeId,
    nativeNetworkName: native ? strField(native.name) : "",
    taggedNetworks: tagged,
    taggedVlanMgmt: taggedMgmt,
    forward,
    voiceNetworkId: voiceId,
    hasTagged,
    customTrunk,
    access,
    settingPreference,
    isUplink: table.is_uplink === true,
    opMode,
    aggregated: table.aggregated_by === true || opMode === "aggregate" || aggregateMembers.length > 0,
    poeMode: strField(effectiveField(override, profile, table, "poe_mode")) || strField(table.poe_mode),
    poe: table.port_poe === true || table.poe_enable === true,
    up: table.up === true,
    speed: typeof table.speed === "number" ? table.speed : null,
  };
}

/**
 * @param {Record<string, unknown>} other
 * @param {string} switchMac
 * @param {number} portIdx
 */
function devicePointsAtPort(other, switchMac, portIdx) {
  for (const key of ["uplink", "last_uplink"]) {
    const uplink = other[key] && typeof other[key] === "object" && !Array.isArray(other[key]) ? other[key] : null;
    if (!uplink) continue;
    if (normalizeMac(strField(uplink.uplink_mac)) !== switchMac) continue;
    if (Number(uplink.uplink_remote_port) === portIdx) return true;
  }
  return false;
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.device
 * @param {number} opts.portIdx
 * @param {Record<string, unknown>[]} opts.stations
 * @param {Record<string, unknown>[]} opts.devices
 */
export function connectedMacsForPort(opts) {
  const switchMac = normalizeMac(strField(opts.device.mac));
  /** @type {Map<string, string>} */
  const macs = new Map();
  const add = (mac, source) => {
    const norm = normalizeMac(mac);
    if (!norm || norm === switchMac) return;
    if (!macs.has(norm)) macs.set(norm, source);
  };
  for (const sta of opts.stations) {
    if (sta.is_wired !== true) continue;
    if (normalizeMac(strField(sta.sw_mac)) !== switchMac) continue;
    if (Number(sta.sw_port) !== opts.portIdx) continue;
    add(strField(sta.mac), "client");
  }
  const table = portTableEntry(opts.device, opts.portIdx);
  for (const row of objectRows(table?.mac_table)) add(strField(row.mac), "mac_table");
  for (const other of opts.devices) {
    if (devicePointsAtPort(other, switchMac, opts.portIdx)) add(strField(other.mac), "uplink");
  }
  return [...macs.entries()].map(([mac, source]) => ({ mac, source }));
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.device
 * @param {number} opts.portIdx
 * @param {Record<string, unknown>[]} opts.devices
 */
export function portNeighbors(opts) {
  const switchMac = normalizeMac(strField(opts.device.mac));
  /** @type {{ mac: string; source: string }[]} */
  const neighbors = [];
  const add = (mac, source) => {
    const norm = normalizeMac(mac);
    if (!norm) {
      neighbors.push({ mac: strField(mac) || "(unknown)", source });
      return;
    }
    if (!neighbors.some((row) => row.mac === norm && row.source === source)) neighbors.push({ mac: norm, source });
  };
  const table = portTableEntry(opts.device, opts.portIdx);
  for (const lldp of objectRows(table?.lldp_table)) {
    add(strField(lldp.lldp_chassis_id) || strField(lldp.chassis_id), "lldp");
  }
  for (const lldp of objectRows(opts.device.lldp_table)) {
    if (Number(lldp.local_port_idx) !== opts.portIdx) continue;
    add(strField(lldp.chassis_id), "lldp");
  }
  for (const other of opts.devices) {
    if (normalizeMac(strField(other.mac)) === switchMac) continue;
    if (devicePointsAtPort(other, switchMac, opts.portIdx)) add(strField(other.mac), "uplink");
  }
  return neighbors;
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>[]} opts.devices
 * @param {Record<string, unknown>[]} opts.profiles
 * @param {Record<string, unknown>[]} opts.networks
 * @param {Record<string, unknown>[]} opts.stations
 * @param {string} [opts.deviceFilter]
 */
export function listSwitchPorts(opts) {
  const switches = opts.devices.filter((device) => {
    if (isSwitchDevice(device)) return true;
    return Boolean(opts.deviceFilter && isGatewayWithSwitchPorts(device) && strField(device._id) === strField(opts.deviceFilter));
  });
  const selected = opts.deviceFilter ? switches.filter((device) => findDevice([device], opts.deviceFilter)) : switches;
  if (opts.deviceFilter && !selected.length) {
    throw new Error(`Switch ${opts.deviceFilter} was not found`);
  }
  return selected.map((device) => {
    const ports = objectRows(device.port_table)
      .map((row) => Number(row.port_idx))
      .filter((idx) => Number.isInteger(idx) && idx > 0)
      .sort((a, b) => a - b)
      .map((portIdx) => {
        const view = describeSwitchPort(device, portIdx, opts.profiles, opts.networks);
        return {
          ...view,
          clients: connectedMacsForPort({
            device,
            portIdx,
            stations: opts.stations,
            devices: opts.devices,
          }),
        };
      });
    return {
      id: strField(device._id),
      mac: normalizeMac(strField(device.mac)),
      name: strField(device.name) || strField(device.mac),
      model: strField(device.model),
      ports,
    };
  });
}

/**
 * @param {ReturnType<typeof listSwitchPorts>} switches
 */
export function formatSwitchPortQuery(switches) {
  const lines = [];
  for (const sw of switches) {
    lines.push(`— ${sw.name} (${sw.mac || sw.id})${sw.model ? ` · ${sw.model}` : ""}`);
    for (const port of sw.ports) {
      const tagged = port.taggedNetworks === "all" ? "all" : port.taggedNetworks.length ? port.taggedNetworks.join(", ") : "none";
      const clients = port.clients.length ? port.clients.map((row) => `${row.mac} (${row.source})`).join(", ") : "none";
      lines.push(
        `  port ${port.portIdx} ${port.name}: profile ${port.profileName || port.portconfId || "(none)"} · native ${port.nativeNetworkName || "(unset)"}${port.nativeNetworkId ? ` (${port.nativeNetworkId})` : ""} · tagged ${tagged}`,
      );
      lines.push(
        `    uplink=${port.isUplink} op_mode=${port.opMode} aggregated=${port.aggregated} poe=${port.poeMode || (port.poe ? "on" : "off")} up=${port.up} speed=${port.speed ?? "?"} clients=${clients}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.device
 * @param {number} opts.portIdx
 * @param {NonNullable<ReturnType<typeof describeSwitchPort>>} opts.view
 * @param {{ mac: string; source: string }[]} opts.clients
 * @param {{ mac: string; source: string }[]} opts.neighbors
 * @param {Record<string, unknown>[]} opts.devices
 * @param {Record<string, unknown>[]} opts.stations
 * @param {string[]} opts.protectedClients
 * @param {string} [opts.controllerAddress]
 * @param {boolean} [opts.allowConvertTrunk]
 * @param {boolean} [opts.allowEmptyPort]
 */
export function switchPortRefusal(opts) {
  const view = opts.view;
  if (!view) return `port ${opts.portIdx} is out of range`;
  const uplink = opts.device.uplink && typeof opts.device.uplink === "object" && !Array.isArray(opts.device.uplink)
    ? /** @type {Record<string, unknown>} */ (opts.device.uplink)
    : null;
  if (view.isUplink || (uplink && Number(uplink.port_idx) === opts.portIdx)) {
    return `port ${opts.portIdx} is the device uplink`;
  }
  if (view.aggregated || view.opMode === "aggregate" || view.opMode === "mirror") {
    return `port ${opts.portIdx} is an aggregate or mirror port`;
  }
  for (const device of opts.devices) {
    if (!isControllerDevice(device, opts.controllerAddress ?? "")) continue;
    if (devicePointsAtPort(device, normalizeMac(strField(opts.device.mac)), opts.portIdx)) {
      return `port ${opts.portIdx} carries the UniFi controller uplink`;
    }
  }
  if (opts.neighbors.length) {
    return `port ${opts.portIdx} has an LLDP or UniFi device neighbor`;
  }
  if (opts.clients.length > 1) {
    return `port ${opts.portIdx} has more than one client MAC`;
  }
  const protectedMacs = new Set(opts.protectedClients.map((mac) => normalizeMac(mac)).filter(Boolean));
  for (const device of opts.devices) {
    if (!isControllerDevice(device, opts.controllerAddress ?? "")) continue;
    const mac = normalizeMac(strField(device.mac));
    if (mac) protectedMacs.add(mac);
  }
  for (const sta of opts.stations) {
    const mac = normalizeMac(strField(sta.mac));
    const ip = strField(sta.ip) || strField(sta.last_ip);
    if (opts.controllerAddress && ip === opts.controllerAddress && mac) protectedMacs.add(mac);
  }
  for (const client of opts.clients) {
    if (protectedMacs.has(client.mac)) {
      return `port ${opts.portIdx} carries protected client ${client.mac}`;
    }
  }
  if (view.customTrunk && !opts.allowConvertTrunk) {
    return `port ${opts.portIdx} is a custom trunk; set allow_convert_trunk to convert it`;
  }
  if ((view.defaultProfile || view.hasTagged) && !view.customTrunk) {
    const edge = !view.isUplink && !view.aggregated && opts.neighbors.length === 0 && opts.clients.length <= 1;
    if (!edge) return `port ${opts.portIdx} is not an edge port`;
    if (view.defaultProfile && opts.clients.length === 0 && !opts.allowEmptyPort) {
      return `port ${opts.portIdx} has no client seen; plug in the device or set allow_empty_port: true`;
    }
  }
  return "";
}

/**
 * @param {Record<string, unknown> | null} table
 * @param {Record<string, unknown> | null} profile
 */
function settingsFromPort(table, profile) {
  /** @type {Record<string, unknown>} */
  const next = {};
  const storedAutoneg = profile && Object.prototype.hasOwnProperty.call(profile, "autoneg") ? profile.autoneg : undefined;
  for (const key of PORT_SETTING_KEYS) {
    if (key === "speed" || key === "full_duplex") {
      if (storedAutoneg !== false) continue;
      if (profile && Object.prototype.hasOwnProperty.call(profile, key) && profile[key] !== undefined) next[key] = profile[key];
      else if (table && Object.prototype.hasOwnProperty.call(table, key) && table[key] !== undefined) next[key] = table[key];
      continue;
    }
    if (key === "autoneg") {
      if (profile && Object.prototype.hasOwnProperty.call(profile, "autoneg") && profile.autoneg !== undefined) next.autoneg = profile.autoneg;
      else if (table && Object.prototype.hasOwnProperty.call(table, "autoneg") && table.autoneg !== undefined) next.autoneg = table.autoneg;
      continue;
    }
    if (table && Object.prototype.hasOwnProperty.call(table, key) && table[key] !== undefined) next[key] = table[key];
    else if (profile && Object.prototype.hasOwnProperty.call(profile, key) && profile[key] !== undefined) next[key] = profile[key];
  }
  return next;
}

/**
 * Merge one port into the device port_overrides list and make it an access port.
 * @param {Record<string, unknown>} device
 * @param {number} portIdx
 * @param {string} nativeNetworkId
 * @param {string} name
 * @param {Record<string, unknown>[]} profiles
 */
export function mergePortOverride(device, portIdx, nativeNetworkId, name, profiles = []) {
  const mode = detectAccessWriteMode(device, profiles);
  if (!mode) {
    throw new Error("Cannot tell whether this controller blocks tagged VLANs with tagged_vlan_mgmt or forward");
  }
  const current = objectRows(device.port_overrides).map((row) => ({ ...row }));
  const table = portTableEntry(device, portIdx);
  const index = current.findIndex((row) => Number(row.port_idx) === portIdx);
  const portconfId = strField(current[index]?.portconf_id) || strField(table?.portconf_id);
  const profile = profileById(profiles, portconfId);
  /** @type {Record<string, unknown>} */
  let next;
  if (index >= 0) next = { ...current[index] };
  else next = { port_idx: portIdx, ...settingsFromPort(table, profile) };
  next.port_idx = portIdx;
  next.setting_preference = "manual";
  next.native_networkconf_id = nativeNetworkId;
  if (mode === "tagged_vlan_mgmt") {
    next.tagged_vlan_mgmt = "block_all";
    next.forward = "native";
    next.tagged_networkconf_ids = [];
    next.excluded_networkconf_ids = [];
  } else next.forward = "native";
  if (name) next.name = name;
  if (next.voice_networkconf_id) next.voice_networkconf_id = "";
  if (index >= 0) current[index] = next;
  else current.push(next);
  return current;
}

/**
 * @param {Record<string, unknown>} override
 * @param {{ port: number; nativeNetworkId: string; name: string; accessMode: string }} expected
 */
export function overrideReadbackErrors(override, expected) {
  /** @type {string[]} */
  const errors = [];
  if (strField(override.native_networkconf_id) !== expected.nativeNetworkId) errors.push("native_networkconf_id");
  if (strField(override.setting_preference) !== "manual") errors.push("setting_preference");
  if (expected.accessMode === "tagged_vlan_mgmt") {
    if (strField(override.tagged_vlan_mgmt) !== "block_all") errors.push("tagged_vlan_mgmt");
    if (strField(override.forward) !== "native") errors.push("forward");
    if (idList(override.tagged_networkconf_ids).length) errors.push("tagged_networkconf_ids");
    if (idList(override.excluded_networkconf_ids).length) errors.push("excluded_networkconf_ids");
  }
  if (expected.accessMode === "forward" && strField(override.forward) !== "native") errors.push("forward");
  if (expected.name && strField(override.name) !== expected.name) errors.push("name");
  return errors;
}

/**
 * @param {Record<string, unknown>[]} before
 * @param {Record<string, unknown>[]} after
 * @param {number[]} changedPorts
 */
export function unchangedOverrideErrors(before, after, changedPorts) {
  const changed = new Set(changedPorts);
  /** @type {string[]} */
  const errors = [];
  const beforeByPort = new Map(objectRows(before).map((row) => [Number(row.port_idx), row]));
  const afterByPort = new Map(objectRows(after).map((row) => [Number(row.port_idx), row]));
  for (const [portIdx, row] of beforeByPort) {
    if (changed.has(portIdx)) continue;
    const next = afterByPort.get(portIdx);
    if (!next) {
      errors.push(`port ${portIdx} override changed`);
      continue;
    }
    for (const key of Object.keys(row)) {
      if (JSON.stringify(normalizeForCompare(next[key])) !== JSON.stringify(normalizeForCompare(row[key]))) {
        errors.push(`port ${portIdx} override changed`);
        break;
      }
    }
  }
  for (const portIdx of afterByPort.keys()) {
    if (!changed.has(portIdx) && !beforeByPort.has(portIdx)) errors.push(`unexpected override for port ${portIdx}`);
  }
  return errors;
}

/**
 * @param {Record<string, unknown> | null} override
 */
function overrideJson(override) {
  return JSON.stringify(override ?? null);
}

/**
 * @param {object} opts
 * @param {{ device: string; port: number; nativeNetwork: string; name: string; allowConvertTrunk?: boolean; allowEmptyPort?: boolean }[]} opts.desired
 * @param {Record<string, unknown>[]} opts.devices
 * @param {Record<string, unknown>[]} opts.profiles
 * @param {Record<string, unknown>[]} opts.networks
 * @param {Record<string, unknown>[]} opts.stations
 * @param {string[]} opts.protectedClients
 * @param {string} [opts.controllerAddress]
 */
export function planSwitchPortSync(opts) {
  /** @type {object[]} */
  const writes = [];
  /** @type {string[]} */
  const refusals = [];
  /** @type {string[]} */
  const already = [];
  /** @type {Map<string, { device: Record<string, unknown>; ports: object[] }>} */
  const byDevice = new Map();

  for (const item of opts.desired) {
    let device;
    try {
      device = findDevice(opts.devices, item.device);
    } catch (e) {
      refusals.push(e instanceof Error ? e.message : String(e));
      continue;
    }
    if (!device || !deviceTargetAllowed(device, item.device)) {
      refusals.push(`Device ${item.device} was not found`);
      continue;
    }
    const view = describeSwitchPort(device, item.port, opts.profiles, opts.networks);
    if (!view) {
      refusals.push(`Device ${item.device} port ${item.port} is out of range`);
      continue;
    }
    let network;
    try {
      network = resolveNativeNetwork(opts.networks, item.nativeNetwork);
    } catch (e) {
      refusals.push(e instanceof Error ? e.message : String(e));
      continue;
    }
    const clients = connectedMacsForPort({
      device,
      portIdx: item.port,
      stations: opts.stations,
      devices: opts.devices,
    });
    const neighbors = portNeighbors({ device, portIdx: item.port, devices: opts.devices });
    const refusal = switchPortRefusal({
      device,
      portIdx: item.port,
      view,
      clients,
      neighbors,
      devices: opts.devices,
      stations: opts.stations,
      protectedClients: opts.protectedClients,
      controllerAddress: opts.controllerAddress,
      allowConvertTrunk: item.allowConvertTrunk === true,
      allowEmptyPort: item.allowEmptyPort === true,
    });
    if (refusal) {
      refusals.push(`${strField(device.name) || item.device}: ${refusal}`);
      continue;
    }
    const mode = detectAccessWriteMode(device, opts.profiles);
    if (!mode) {
      refusals.push(
        `${strField(device.name) || item.device}: cannot tell whether tagged VLANs are blocked with tagged_vlan_mgmt or forward`,
      );
      continue;
    }
    const nameOk = !item.name || view.name === item.name;
    if (view.nativeNetworkId === network.id && view.access && nameOk) {
      already.push(`${strField(device.name) || strField(device.mac)} port ${item.port}: already`);
      continue;
    }
    const id = strField(device._id);
    if (!byDevice.has(id)) byDevice.set(id, { device, ports: [] });
    byDevice.get(id).ports.push({ item, view, network, mode });
  }

  if (refusals.length) {
    return { ok: false, refusals, writes: [], diffs: [], already };
  }

  /** @type {string[]} */
  const diffs = [...already];
  for (const group of byDevice.values()) {
    let merged = objectRows(group.device.port_overrides).map((row) => ({ ...row }));
    const beforePorts = [];
    for (const change of group.ports) {
      const before = portOverrideEntry({ port_overrides: merged }, change.item.port);
      try {
        merged = mergePortOverride(
          { ...group.device, port_overrides: merged },
          change.item.port,
          change.network.id,
          change.item.name,
          opts.profiles,
        );
      } catch (e) {
        return {
          ok: false,
          refusals: [e instanceof Error ? e.message : String(e)],
          writes: [],
          diffs: [],
          already,
        };
      }
      const after = merged.find((row) => Number(row.port_idx) === change.item.port) ?? null;
      diffs.push(
        `${strField(group.device.name) || strField(group.device.mac)} port ${change.item.port} before ${overrideJson(before)} after ${overrideJson(after)}`,
      );
      beforePorts.push(change.item.port);
    }
    writes.push({
      deviceId: strField(group.device._id),
      deviceMac: normalizeMac(strField(group.device.mac)),
      deviceName: strField(group.device.name),
      before: objectRows(group.device.port_overrides).map((row) => ({ ...row })),
      portOverrides: merged,
      ports: beforePorts,
      expected: group.ports.map((change) => ({
        port: change.item.port,
        nativeNetworkId: change.network.id,
        name: change.item.name,
        accessMode: change.mode,
      })),
    });
  }
  return { ok: true, refusals: [], writes, diffs, already };
}

/**
 * @param {object} api
 * @param {ReturnType<typeof planSwitchPortSync>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void; readbackDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> }} opts
 */
export async function applySwitchPortSync(api, plan, opts) {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  if (!plan.ok) {
    for (const refusal of plan.refusals) log(`REFUSE: ${refusal}`);
    return { ok: false, applied: [], error: `switch-ports refused: ${plan.refusals.join("; ")}` };
  }
  for (const diff of plan.diffs) log(dryRun ? `dry-run: ${diff}` : diff);
  if (dryRun) return { ok: true, applied: [], error: "" };
  /** @type {string[]} */
  const applied = [];
  for (const write of plan.writes) {
    const label = `${write.deviceName || write.deviceMac} ports ${write.ports.join(",")}`;
    try {
      await api.putPortOverrides(write.deviceId, write.portOverrides);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, applied, error: `${message}; applied: ${applied.join(", ") || "(none)"}; failed at ${label}` };
    }
    applied.push(label);
    const polled = await pollReadback({
      ...readbackPollOptions(opts),
      async read() {
        const devices = await api.listDevices();
        return devices.find((row) => strField(row._id) === write.deviceId) ?? null;
      },
      problem(after) {
        if (!after) return "readback missing device";
        const afterOverrides = objectRows(after.port_overrides);
        const untouched = unchangedOverrideErrors(write.before, afterOverrides, write.ports);
        if (untouched.length) return `readback changed an unlisted port: ${untouched.join(", ")}`;
        for (const expected of write.expected) {
          const override = afterOverrides.find((row) => Number(row.port_idx) === expected.port);
          if (!override) return `readback missing port ${expected.port} override`;
          const errors = overrideReadbackErrors(override, expected);
          if (errors.length) return `readback mismatch on port ${expected.port}: ${errors.join(", ")}`;
        }
        return "";
      },
    });
    if (!polled.ok) {
      log(`applied, readback not confirmed: ${label}`);
      return {
        ok: false,
        applied,
        error: `${polled.error}; applied, readback not confirmed: ${label}; applied: ${applied.join(", ")}`,
      };
    }
    log(`Applied ${label}`);
  }
  return { ok: true, applied, error: "" };
}
