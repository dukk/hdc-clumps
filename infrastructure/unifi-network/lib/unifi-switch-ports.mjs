/**
 * UniFi switch port query and native-network maintain.
 *
 * Classic API shapes:
 * - GET stat/device: port_table, port_overrides, uplink, lldp_table (aiounifi device model)
 * - GET rest/portconf: port profiles with native_networkconf_id, forward, tagged_vlan_mgmt
 * - PUT rest/device/<id> with the full port_overrides array (aiounifi, Art-of-WiFi, terraform-provider-unifi)
 * - stat/sta wired clients carry sw_mac and sw_port (aiounifi client model)
 */

import { normalizeMac, strField } from "./unifi-netaddr.mjs";

const CONTROLLER_TYPE = /^(udm|uxg|ucg|udr|ugw|console)/i;

/**
 * @param {unknown} raw
 * @returns {{ device: string; port: number; nativeNetwork: string; name: string }[]}
 */
export function normalizeSwitchPortConfig(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("switch_ports must be an array");
  /** @type {{ device: string; port: number; nativeNetwork: string; name: string }[]} */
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
    const key = `${device.toLowerCase()}#${port}`;
    if (seen.has(key)) throw new Error(`switch_ports lists ${device} port ${port} more than once`);
    seen.add(key);
    rows.push({ device, port, nativeNetwork, name });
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
  const type = strField(device.type).toLowerCase();
  if (type === "usw") return true;
  return Array.isArray(device.port_table) && device.port_table.length > 0 && type !== "uap";
}

/**
 * @param {Record<string, unknown>} device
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
 * @param {string} key
 */
function effectiveField(override, profile, key) {
  if (override && Object.prototype.hasOwnProperty.call(override, key) && override[key] !== undefined && override[key] !== "") {
    return override[key];
  }
  if (profile && profile[key] !== undefined) return profile[key];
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
  const nativeId = strField(effectiveField(override, profile, "native_networkconf_id"));
  const native = networks.find((row) => strField(row._id) === nativeId || strField(row.legacy_id) === nativeId);
  const forward = strField(effectiveField(override, profile, "forward"));
  const taggedMgmt = strField(effectiveField(override, profile, "tagged_vlan_mgmt"));
  const taggedIds = idList(effectiveField(override, profile, "tagged_networkconf_ids"));
  const excludedIds = idList(effectiveField(override, profile, "excluded_networkconf_ids"));
  const profileName = profile ? strField(profile.name) : "";
  const taggedAll =
    forward === "all" ||
    profileName.toLowerCase() === "all" ||
    taggedMgmt === "auto" ||
    (taggedMgmt === "custom" && taggedIds.length === 0 && excludedIds.length === 0);
  /** @type {string[] | "all"} */
  let tagged = [];
  if (taggedAll) tagged = "all";
  else if (taggedIds.length) {
    tagged = taggedIds.map((id) => {
      const net = networks.find((row) => strField(row._id) === id);
      return net ? `${strField(net.name) || id} (${id})` : id;
    });
  } else if (taggedMgmt === "custom") {
    tagged = networks
      .filter((row) => {
        const id = strField(row._id);
        return id && id !== nativeId && !excludedIds.includes(id);
      })
      .map((row) => `${strField(row.name) || strField(row._id)} (${strField(row._id)})`);
  }
  const opMode = strField(effectiveField(override, profile, "op_mode")) || strField(table.op_mode) || "switch";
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
    nativeNetworkId: nativeId,
    nativeNetworkName: native ? strField(native.name) : "",
    taggedNetworks: tagged,
    taggedVlanMgmt: taggedMgmt,
    forward,
    isUplink: table.is_uplink === true,
    opMode,
    aggregated: table.aggregated_by === true || opMode === "aggregate" || aggregateMembers.length > 0,
    poeMode: strField(effectiveField(override, profile, "poe_mode")) || strField(table.poe_mode),
    poe: table.port_poe === true || table.poe_enable === true,
    up: table.up === true,
    speed: typeof table.speed === "number" ? table.speed : null,
    hasNativeNetworkField:
      Boolean(override && Object.prototype.hasOwnProperty.call(override, "native_networkconf_id")) ||
      Boolean(profile && Object.prototype.hasOwnProperty.call(profile, "native_networkconf_id")),
  };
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
  for (const lldp of objectRows(table?.lldp_table)) {
    add(strField(lldp.lldp_chassis_id) || strField(lldp.chassis_id), "lldp");
  }
  for (const lldp of objectRows(opts.device.lldp_table)) {
    if (Number(lldp.local_port_idx) !== opts.portIdx) continue;
    add(strField(lldp.chassis_id), "lldp");
  }
  for (const other of opts.devices) {
    const uplink = other.uplink && typeof other.uplink === "object" && !Array.isArray(other.uplink) ? other.uplink : null;
    if (!uplink) continue;
    if (normalizeMac(strField(uplink.uplink_mac)) !== switchMac) continue;
    if (Number(uplink.uplink_remote_port) !== opts.portIdx) continue;
    add(strField(other.mac), "uplink");
  }
  return [...macs.entries()].map(([mac, source]) => ({ mac, source }));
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
  const switches = opts.devices.filter((device) => isSwitchDevice(device));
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
 * Ports that must not be rewritten.
 * @param {object} opts
 * @param {Record<string, unknown>} opts.device
 * @param {number} opts.portIdx
 * @param {ReturnType<typeof describeSwitchPort>} opts.view
 * @param {{ mac: string; source: string }[]} opts.clients
 * @param {Record<string, unknown>[]} opts.devices
 * @param {Record<string, unknown>[]} opts.stations
 * @param {string[]} opts.protectedClients
 * @param {string} [opts.controllerAddress]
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
    return `port ${opts.portIdx} is an aggregate, mirror, or trunk port`;
  }
  if (view.taggedNetworks === "all" || (Array.isArray(view.taggedNetworks) && view.taggedNetworks.length > 0)) {
    return `port ${opts.portIdx} carries tagged networks`;
  }
  if (view.profileName.toLowerCase() === "all" || view.forward === "all") {
    return `port ${opts.portIdx} uses a trunk profile`;
  }
  if (opts.clients.length > 1) {
    return `port ${opts.portIdx} has more than one client MAC`;
  }
  const protectedMacs = new Set(opts.protectedClients.map((mac) => normalizeMac(mac)).filter(Boolean));
  for (const device of opts.devices) {
    if (!isControllerDevice(device, opts.controllerAddress ?? "")) continue;
    const mac = normalizeMac(strField(device.mac));
    if (mac) protectedMacs.add(mac);
    const deviceUplink =
      device.uplink && typeof device.uplink === "object" && !Array.isArray(device.uplink)
        ? /** @type {Record<string, unknown>} */ (device.uplink)
        : null;
    if (
      deviceUplink &&
      normalizeMac(strField(deviceUplink.uplink_mac)) === normalizeMac(strField(opts.device.mac)) &&
      Number(deviceUplink.uplink_remote_port) === opts.portIdx
    ) {
      return `port ${opts.portIdx} carries the UniFi controller uplink`;
    }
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
  if (!view.hasNativeNetworkField && view.portconfId) {
    return `port ${opts.portIdx} uses a portconf_id-only profile and has no native_networkconf_id; refusing to guess`;
  }
  return "";
}

/**
 * Merge one port's native network into the device port_overrides list.
 * Other ports' override objects are kept as they were read.
 * @param {Record<string, unknown>} device
 * @param {number} portIdx
 * @param {string} nativeNetworkId
 * @param {string} name
 */
export function mergePortOverride(device, portIdx, nativeNetworkId, name) {
  const current = objectRows(device.port_overrides).map((row) => ({ ...row }));
  const table = portTableEntry(device, portIdx);
  const index = current.findIndex((row) => Number(row.port_idx) === portIdx);
  /** @type {Record<string, unknown>} */
  let next;
  if (index >= 0) {
    next = { ...current[index] };
  } else {
    next = { port_idx: portIdx };
    const portconfId = strField(table?.portconf_id);
    if (portconfId) next.portconf_id = portconfId;
    const currentName = strField(table?.name);
    if (currentName) next.name = currentName;
    const poeMode = strField(table?.poe_mode);
    if (poeMode) next.poe_mode = poeMode;
    const opMode = strField(table?.op_mode);
    if (opMode) next.op_mode = opMode;
  }
  next.native_networkconf_id = nativeNetworkId;
  if (name) next.name = name;
  if (index >= 0) current[index] = next;
  else current.push(next);
  return current;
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
    if (!next || JSON.stringify(next) !== JSON.stringify(row)) {
      errors.push(`port ${portIdx} override changed`);
    }
  }
  for (const portIdx of afterByPort.keys()) {
    if (!changed.has(portIdx) && !beforeByPort.has(portIdx)) errors.push(`unexpected override for port ${portIdx}`);
  }
  return errors;
}

/**
 * @param {object} opts
 * @param {{ device: string; port: number; nativeNetwork: string; name: string }[]} opts.desired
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
    if (!device || !isSwitchDevice(device)) {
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
    const refusal = switchPortRefusal({
      device,
      portIdx: item.port,
      view,
      clients,
      devices: opts.devices,
      stations: opts.stations,
      protectedClients: opts.protectedClients,
      controllerAddress: opts.controllerAddress,
    });
    if (refusal) {
      refusals.push(`${strField(device.name) || item.device}: ${refusal}`);
      continue;
    }
    const id = strField(device._id);
    if (!byDevice.has(id)) byDevice.set(id, { device, ports: [] });
    byDevice.get(id).ports.push({ item, view, network, clients });
  }

  if (refusals.length) {
    return { ok: false, refusals, writes: [], diffs: [] };
  }

  /** @type {string[]} */
  const diffs = [];
  for (const group of byDevice.values()) {
    let merged = objectRows(group.device.port_overrides).map((row) => ({ ...row }));
    const beforePorts = [];
    for (const change of group.ports) {
      const beforeNative = change.view.nativeNetworkId || "(unset)";
      const beforeName = change.view.name;
      merged = mergePortOverride({ ...group.device, port_overrides: merged }, change.item.port, change.network.id, change.item.name);
      const afterName = change.item.name || beforeName;
      diffs.push(
        `${strField(group.device.name) || strField(group.device.mac)} port ${change.item.port}: native ${beforeNative} -> ${change.network.id} (${change.network.name}); name ${beforeName} -> ${afterName}`,
      );
      beforePorts.push(change.item.port);
    }
    const already =
      group.ports.every((change) => {
        const override = merged.find((row) => Number(row.port_idx) === change.item.port);
        const nameOk = !change.item.name || strField(override?.name) === change.item.name;
        return change.view.nativeNetworkId === change.network.id && nameOk && (!change.item.name || change.view.name === change.item.name);
      }) &&
      group.ports.every((change) => change.view.nativeNetworkId === change.network.id && (!change.item.name || change.view.name === change.item.name));
    if (already) continue;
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
      })),
    });
  }
  return { ok: true, refusals: [], writes, diffs };
}

/**
 * @param {object} api
 * @param {ReturnType<typeof planSwitchPortSync>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void }} opts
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
      const devices = await api.listDevices();
      const after = devices.find((row) => strField(row._id) === write.deviceId);
      if (!after) throw new Error("readback missing device");
      const afterOverrides = objectRows(after.port_overrides);
      const untouched = unchangedOverrideErrors(write.before, afterOverrides, write.ports);
      if (untouched.length) throw new Error(`readback changed an unlisted port: ${untouched.join(", ")}`);
      for (const expected of write.expected) {
        const override = afterOverrides.find((row) => Number(row.port_idx) === expected.port);
        if (!override) throw new Error(`readback missing port ${expected.port} override`);
        if (strField(override.native_networkconf_id) !== expected.nativeNetworkId) {
          throw new Error(`readback native network mismatch on port ${expected.port}`);
        }
        if (expected.name && strField(override.name) !== expected.name) {
          throw new Error(`readback name mismatch on port ${expected.port}`);
        }
      }
      applied.push(label);
      log(`Applied ${label}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, applied, error: `${message}; applied: ${applied.join(", ") || "(none)"}; failed at ${label}` };
    }
  }
  return { ok: true, applied, error: "" };
}
