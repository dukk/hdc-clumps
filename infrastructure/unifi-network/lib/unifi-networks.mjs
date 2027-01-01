/**
 * Declared UniFi network plan/apply/query.
 * Writes use official Integration API v1 network fields only.
 * Reservation writes are planned separately from classic rest/user.
 */

import { cloneJson, diffDeclaredFields, formatFieldChanges, mergeDeclaredFields } from "./unifi-declared-diff.mjs";
import { pollReadback, readbackPollOptions } from "./unifi-readback.mjs";
import {
  cidrsOverlap,
  controllerIpv4FromUrl,
  intToIpv4,
  ipInCidr,
  ipInRange,
  ipIsHostInCidr,
  ipRangeOrdered,
  isIpv4,
  ipv4ToInt,
  normalizeMac,
  parseCidr,
  strField,
} from "./unifi-netaddr.mjs";
import { assertPruneAllowed, isSystemManagedUniFiItem, planPruneDeletes } from "./unifi-prune-guard.mjs";

export const NETWORK_QUERY_FIELDS = [
  "id",
  "name",
  "vlan_id",
  "subnet",
  "gateway",
  "dhcp_mode",
  "dhcp_start",
  "dhcp_end",
  "dhcp_dns",
  "reservations",
  "mdns",
];

export const RESERVATION_READ_BLOCKED =
  "Fixed-IP reservations cannot be read, so network prune and subnet changes that could strand a reservation are refused.";

const LEASE_FIELDS = new Set(["subnet", "gateway", "vlan_id", "dhcp_mode", "dhcp_start", "dhcp_end", "dhcp_dns"]);
const READ_ONLY_NETWORK_KEYS = ["id", "default", "metadata"];

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {Record<string, unknown>} detail
 */
export function networkWriteBody(detail) {
  const body = /** @type {Record<string, unknown>} */ (cloneJson(detail) ?? {});
  for (const key of READ_ONLY_NETWORK_KEYS) delete body[key];
  return body;
}

/**
 * @param {unknown} raw
 * @param {string} label
 */
function requireIpv4(raw, label) {
  const ip = strField(raw);
  if (!isIpv4(ip)) throw new Error(`${label} must be a valid IPv4 address`);
  return ip;
}

/**
 * @param {unknown} raw
 * @returns {import("./unifi-networks.mjs").ConfigNetwork[]}
 */
export function normalizeNetworkConfigList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("networks must be an array");
  /** @type {ConfigNetwork[]} */
  const out = [];
  const ids = new Set();
  for (const item of raw) {
    if (!isObject(item)) throw new Error("networks[] entry must be an object");
    const row = /** @type {Record<string, unknown>} */ (item);
    /** @type {ConfigNetwork} */
    const entry = {};
    const id = strField(row.id);
    if (id) entry.id = id;
    if (row.name !== undefined) {
      const name = strField(row.name);
      if (!name) throw new Error("networks[].name must be a non-empty string");
      entry.name = name;
    }
    if (row.vlan_id !== undefined) {
      const vlan = Number(row.vlan_id);
      if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4009) {
        throw new Error(`networks[${id || entry.name || "?"}].vlan_id must be an integer from 1 to 4009`);
      }
      entry.vlan_id = vlan;
    }
    if (row.subnet !== undefined) {
      const parsed = parseCidr(strField(row.subnet));
      if (!parsed) throw new Error(`networks[${id || entry.name || "?"}].subnet must be a valid IPv4 CIDR`);
      entry.subnet = parsed.cidr;
    }
    if (row.gateway !== undefined) {
      entry.gateway = requireIpv4(row.gateway, `networks[${id || entry.name || "?"}].gateway`);
    }
    if (row.dhcp !== undefined) entry.dhcp = normalizeDhcp(row.dhcp, id || entry.name || "?");
    if (row.reservations !== undefined) {
      entry.reservations = normalizeReservations(row.reservations, id || entry.name || "?");
    }
    if (row.mdns !== undefined) {
      if (typeof row.mdns !== "boolean") throw new Error(`networks[${id || entry.name || "?"}].mdns must be a boolean`);
      entry.mdns = row.mdns;
    }
    if (row.create !== undefined) {
      if (typeof row.create !== "boolean") throw new Error(`networks[${id || entry.name || "?"}].create must be a boolean`);
      entry.create = row.create;
    }
    if (entry.id) {
      if (ids.has(entry.id)) throw new Error(`Duplicate networks[].id in config: ${entry.id}`);
      ids.add(entry.id);
    }
    out.push(entry);
  }
  return out;
}

/**
 * @param {unknown} raw
 * @param {string} label
 */
function normalizeDhcp(raw, label) {
  if (!isObject(raw)) throw new Error(`networks[${label}].dhcp must be an object`);
  const row = /** @type {Record<string, unknown>} */ (raw);
  /** @type {ConfigDhcp} */
  const dhcp = {};
  if (row.mode !== undefined) {
    const mode = strField(row.mode).toLowerCase();
    if (mode !== "server" && mode !== "relay" && mode !== "off") {
      throw new Error(`networks[${label}].dhcp.mode must be server, relay, or off`);
    }
    dhcp.mode = mode;
  }
  if (row.start !== undefined) dhcp.start = requireIpv4(row.start, `networks[${label}].dhcp.start`);
  if (row.end !== undefined) dhcp.end = requireIpv4(row.end, `networks[${label}].dhcp.end`);
  if (row.dns !== undefined) {
    if (row.dns === "automatic") dhcp.dns = "automatic";
    else if (Array.isArray(row.dns)) {
      if (!row.dns.length || row.dns.length > 4) {
        throw new Error(`networks[${label}].dhcp.dns must be "automatic" or 1-4 IPv4 addresses`);
      }
      dhcp.dns = row.dns.map((ip, i) => requireIpv4(ip, `networks[${label}].dhcp.dns[${i}]`));
    } else {
      throw new Error(`networks[${label}].dhcp.dns must be "automatic" or an ordered IPv4 list`);
    }
  }
  if (row.relay_servers !== undefined) {
    if (!Array.isArray(row.relay_servers) || !row.relay_servers.length) {
      throw new Error(`networks[${label}].dhcp.relay_servers must be a non-empty IPv4 list`);
    }
    dhcp.relay_servers = row.relay_servers.map((ip, i) =>
      requireIpv4(ip, `networks[${label}].dhcp.relay_servers[${i}]`),
    );
  }
  return dhcp;
}

/**
 * @param {unknown} raw
 * @param {string} label
 */
function normalizeReservations(raw, label) {
  if (!Array.isArray(raw)) throw new Error(`networks[${label}].reservations must be an array`);
  return raw.map((item, i) => {
    if (!isObject(item)) throw new Error(`networks[${label}].reservations[${i}] must be an object`);
    const row = /** @type {Record<string, unknown>} */ (item);
    const mac = normalizeMac(strField(row.mac));
    if (!mac) throw new Error(`networks[${label}].reservations[${i}].mac must be a valid MAC`);
    const ip = requireIpv4(row.ip, `networks[${label}].reservations[${i}].ip`);
    /** @type {ConfigReservation} */
    const res = { mac, ip };
    if (row.name !== undefined) {
      const name = strField(row.name);
      if (!name) throw new Error(`networks[${label}].reservations[${i}].name must be a non-empty string`);
      res.name = name;
    }
    return res;
  });
}

/**
 * Declared-only checks that do not need the controller.
 * @param {ConfigNetwork[]} declared
 */
export function validateDeclaredNetworks(declared) {
  /** @type {{ label: string; cidr: NonNullable<ReturnType<typeof parseCidr>> }[]} */
  const seen = [];
  /** @type {Map<string, string>} */
  const macs = new Map();
  /** @type {Map<string, string>} */
  const ips = new Map();

  for (const entry of declared) {
    const label = entry.id || entry.name || "(unnamed)";
    if (entry.subnet || entry.gateway) {
      if (!entry.subnet || !entry.gateway) {
        throw new Error(`Network ${label}: subnet and gateway must be declared together`);
      }
      const cidr = parseCidr(entry.subnet);
      if (!cidr) throw new Error(`Network ${label}: subnet must be a valid IPv4 CIDR`);
      if (!ipIsHostInCidr(entry.gateway, cidr)) {
        throw new Error(`Network ${label}: gateway ${entry.gateway} is not a host address inside ${entry.subnet}`);
      }
      for (const prev of seen) {
        if (cidrsOverlap(prev.cidr, cidr)) {
          throw new Error(`Network ${label}: subnet ${entry.subnet} overlaps declared network ${prev.label}`);
        }
      }
      seen.push({ label, cidr });
    }
    if (entry.dhcp) validateDhcpAgainstSubnet(label, entry.dhcp, entry.subnet, entry.gateway);
    for (const res of entry.reservations ?? []) {
      if (entry.subnet) {
        const cidr = parseCidr(entry.subnet);
        if (!cidr || !ipIsHostInCidr(res.ip, cidr)) {
          throw new Error(`Network ${label}: reservation ${res.mac} IP ${res.ip} is outside ${entry.subnet}`);
        }
      }
      const prevMac = macs.get(res.mac);
      if (prevMac) throw new Error(`Duplicate reservation MAC ${res.mac} on ${prevMac} and ${label}`);
      macs.set(res.mac, label);
      const prevIp = ips.get(res.ip);
      if (prevIp) throw new Error(`Duplicate reservation IP ${res.ip} on ${prevIp} and ${label}`);
      ips.set(res.ip, label);
    }
  }
}

/**
 * @param {string} label
 * @param {ConfigDhcp} dhcp
 * @param {string | undefined} subnet
 * @param {string | undefined} gateway
 */
function validateDhcpAgainstSubnet(label, dhcp, subnet, gateway) {
  if (dhcp.mode === "relay" && !(dhcp.relay_servers && dhcp.relay_servers.length)) {
    throw new Error(`Network ${label}: dhcp.mode relay requires dhcp.relay_servers`);
  }
  if (dhcp.start || dhcp.end) {
    if (!dhcp.start || !dhcp.end) throw new Error(`Network ${label}: DHCP range needs both start and end`);
    if (!ipRangeOrdered(dhcp.start, dhcp.end) || dhcp.start === dhcp.end) {
      throw new Error(`Network ${label}: DHCP start must be before end`);
    }
    if (subnet) {
      const cidr = parseCidr(subnet);
      if (!cidr || !ipIsHostInCidr(dhcp.start, cidr) || !ipIsHostInCidr(dhcp.end, cidr)) {
        throw new Error(`Network ${label}: DHCP range ${dhcp.start}-${dhcp.end} is outside ${subnet}`);
      }
    }
    if (gateway && ipInRange(gateway, dhcp.start, dhcp.end)) {
      throw new Error(`Network ${label}: DHCP range must not include gateway ${gateway}`);
    }
  }
}

/**
 * @param {Record<string, unknown>} live
 */
export function liveNetworkView(live) {
  const ipv4 = isObject(live.ipv4Configuration) ? /** @type {Record<string, unknown>} */ (live.ipv4Configuration) : null;
  const prefix = ipv4 && typeof ipv4.prefixLength === "number" ? ipv4.prefixLength : null;
  const gateway = ipv4 && typeof ipv4.hostIpAddress === "string" ? ipv4.hostIpAddress.trim() : "";
  let subnet = null;
  if (gateway && prefix !== null) {
    const parsed = parseCidr(`${gateway}/${prefix}`);
    subnet = parsed ? parsed.cidr : null;
  }
  const dhcp = ipv4 && isObject(ipv4.dhcpConfiguration) ? /** @type {Record<string, unknown>} */ (ipv4.dhcpConfiguration) : null;
  const modeRaw = dhcp && typeof dhcp.mode === "string" ? dhcp.mode.toUpperCase() : "";
  const range = dhcp && isObject(dhcp.ipAddressRange) ? /** @type {Record<string, unknown>} */ (dhcp.ipAddressRange) : null;
  const dnsOverride =
    dhcp && Array.isArray(dhcp.dnsServerIpAddressesOverride) && dhcp.dnsServerIpAddressesOverride.length
      ? dhcp.dnsServerIpAddressesOverride
      : null;
  return {
    id: strField(live.id),
    name: strField(live.name),
    vlan_id: typeof live.vlanId === "number" ? live.vlanId : null,
    subnet,
    gateway: gateway || null,
    dhcp_mode: !dhcp ? "off" : modeRaw === "RELAY" ? "relay" : modeRaw === "SERVER" ? "server" : modeRaw.toLowerCase() || null,
    dhcp_start: range && typeof range.start === "string" ? range.start : null,
    dhcp_end: range && typeof range.stop === "string" ? range.stop : null,
    dhcp_dns: dnsOverride && dnsOverride.length ? dnsOverride.map((x) => String(x)) : "automatic",
    dhcp_relay_servers:
      dhcp && Array.isArray(dhcp.dhcpServerIpAddresses) ? dhcp.dhcpServerIpAddresses.map((x) => String(x)) : [],
    reservations: null,
    mdns: typeof live.mdnsForwardingEnabled === "boolean" ? live.mdnsForwardingEnabled : null,
    default: live.default === true,
    management: strField(live.management) || null,
  };
}

/**
 * @param {Record<string, unknown>} live
 * @param {ConfigNetwork} declared
 */
export function mergeDeclaredNetwork(live, declared) {
  /** @type {Record<string, unknown>} */
  const overlay = {};
  if (declared.name !== undefined) overlay.name = declared.name;
  if (declared.vlan_id !== undefined) overlay.vlanId = declared.vlan_id;
  if (declared.mdns !== undefined) overlay.mdnsForwardingEnabled = declared.mdns;

  const liveIpv4 = isObject(live.ipv4Configuration)
    ? /** @type {Record<string, unknown>} */ (cloneJson(live.ipv4Configuration))
    : null;
  if (declared.subnet !== undefined || declared.gateway !== undefined || declared.dhcp !== undefined) {
    if (!liveIpv4 && (declared.subnet === undefined || declared.gateway === undefined)) {
      throw new Error(`Network ${strField(live.id) || declared.name}: live IPv4 configuration is missing`);
    }
    const ipv4 = liveIpv4 ?? { autoScaleEnabled: false };
    if (declared.gateway !== undefined) ipv4.hostIpAddress = declared.gateway;
    if (declared.subnet !== undefined) {
      const cidr = parseCidr(declared.subnet);
      if (!cidr) throw new Error(`Network ${declared.name || declared.id}: invalid subnet`);
      ipv4.prefixLength = cidr.prefix;
    }
    if (declared.dhcp !== undefined) {
      ipv4.dhcpConfiguration = mergeDhcp(ipv4.dhcpConfiguration, declared.dhcp, declared.gateway);
    } else if (declared.gateway !== undefined && isObject(ipv4.dhcpConfiguration)) {
      const dhcp = /** @type {Record<string, unknown>} */ (ipv4.dhcpConfiguration);
      if (typeof dhcp.gatewayIpAddressOverride === "string" && dhcp.gatewayIpAddressOverride.trim()) {
        dhcp.gatewayIpAddressOverride = declared.gateway;
      }
    }
    overlay.ipv4Configuration = ipv4;
  }
  return mergeDeclaredFields(live, overlay);
}

/**
 * @param {unknown} liveDhcp
 * @param {ConfigDhcp} declared
 * @param {string | undefined} gateway
 */
function mergeDhcp(liveDhcp, declared, gateway) {
  const live = isObject(liveDhcp) ? /** @type {Record<string, unknown>} */ (cloneJson(liveDhcp)) : null;
  const mode = declared.mode ?? (live && typeof live.mode === "string" ? live.mode.toLowerCase() : "server");
  if (mode === "off") return null;
  if (mode === "relay") {
    const servers = declared.relay_servers ?? (live && Array.isArray(live.dhcpServerIpAddresses) ? live.dhcpServerIpAddresses : []);
    if (!servers.length) throw new Error("DHCP relay requires relay_servers");
    const next = live && String(live.mode).toUpperCase() === "RELAY" ? live : {};
    next.mode = "RELAY";
    next.dhcpServerIpAddresses = servers;
    return next;
  }
  const liveRange = live && isObject(live.ipAddressRange) ? /** @type {Record<string, unknown>} */ (live.ipAddressRange) : {};
  const start = declared.start ?? (typeof liveRange.start === "string" ? liveRange.start : "");
  const stop = declared.end ?? (typeof liveRange.stop === "string" ? liveRange.stop : "");
  if (!start || !stop) throw new Error("DHCP server mode requires a start and end range");
  /** @type {Record<string, unknown>} */
  const next = live && String(live.mode).toUpperCase() === "SERVER" ? live : {};
  next.mode = "SERVER";
  next.ipAddressRange = { start, stop };
  if (typeof next.leaseTimeSeconds !== "number") next.leaseTimeSeconds = 86400;
  if (typeof next.pingConflictDetectionEnabled !== "boolean") next.pingConflictDetectionEnabled = false;
  if (declared.dns === "automatic") next.dnsServerIpAddressesOverride = null;
  else if (Array.isArray(declared.dns)) next.dnsServerIpAddressesOverride = declared.dns;
  if (gateway && typeof next.gatewayIpAddressOverride === "string" && next.gatewayIpAddressOverride.trim()) {
    next.gatewayIpAddressOverride = gateway;
  }
  return next;
}

/**
 * @param {ConfigNetwork} entry
 */
export function defaultCreateNetwork(entry) {
  if (!entry.name) throw new Error("Create requires networks[].name");
  if (entry.vlan_id === undefined) throw new Error(`Create of network ${JSON.stringify(entry.name)} requires vlan_id`);
  if (!entry.subnet || !entry.gateway) {
    throw new Error(`Create of network ${JSON.stringify(entry.name)} requires subnet and gateway`);
  }
  if (entry.vlan_id < 2) throw new Error(`Create of network ${JSON.stringify(entry.name)} requires vlan_id >= 2`);
  const cidr = parseCidr(entry.subnet);
  if (!cidr) throw new Error(`Create of network ${JSON.stringify(entry.name)} has an invalid subnet`);
  /** @type {Record<string, unknown>} */
  const live = {
    enabled: true,
    management: "GATEWAY",
    name: entry.name,
    vlanId: entry.vlan_id,
    cellularBackupEnabled: false,
    internetAccessEnabled: true,
    isolationEnabled: false,
    mdnsForwardingEnabled: entry.mdns === true,
    ipv4Configuration: {
      autoScaleEnabled: false,
      hostIpAddress: entry.gateway,
      prefixLength: cidr.prefix,
      dhcpConfiguration: null,
    },
  };
  return mergeDeclaredNetwork(live, entry);
}

/**
 * @param {ConfigNetwork} entry
 * @param {Record<string, unknown>[]} liveDetails
 */
export function matchLiveNetwork(entry, liveDetails) {
  if (entry.id) {
    const hits = liveDetails.filter((row) => strField(row.id) === entry.id);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`Network id ${entry.id} is not unique`);
    throw new Error(`Network id ${entry.id} was not found`);
  }
  if (!entry.name) throw new Error("networks[] entry needs id, or name with create: true");
  const hits = liveDetails.filter((row) => strField(row.name) === entry.name);
  if (hits.length > 1) throw new Error(`Network name ${JSON.stringify(entry.name)} is not unique`);
  if (hits.length === 1) return hits[0];
  if (entry.create === true) return null;
  throw new Error(`Network ${JSON.stringify(entry.name)} was not found (set create: true to create)`);
}

/**
 * Classic networkconf rows whose subnet is not already represented by an Integration network.
 * Field names ip_subnet, name, and vlan are confirmed by existing query code.
 *
 * @param {Record<string, unknown>[]} classicRows
 * @param {ReturnType<typeof liveNetworkView>[]} liveViews
 */
export function extraClassicSubnets(classicRows, liveViews) {
  /** @type {{ label: string; cidr: NonNullable<ReturnType<typeof parseCidr>> }[]} */
  const extra = [];
  for (const row of classicRows) {
    const subnetRaw = strField(row.ip_subnet);
    const cidr = parseCidr(subnetRaw);
    if (!cidr) continue;
    const name = strField(row.name);
    const vlan = row.vlan === undefined || row.vlan === null ? "" : String(row.vlan);
    const matched = liveViews.filter((view) => view.name === name && (vlan === "" || String(view.vlan_id ?? "") === vlan));
    if (matched.length > 1) {
      throw new Error(`Classic network ${JSON.stringify(name)} maps to more than one Integration network`);
    }
    if (matched.length === 1) continue;
    extra.push({ label: name || strField(row._id) || subnetRaw, cidr });
  }
  return extra;
}

/**
 * @param {object} opts
 * @param {ConfigNetwork[]} opts.declared
 * @param {Record<string, unknown>[]} opts.liveDetails
 * @param {Record<string, unknown>[]} [opts.classicNetworks]
 * @param {{ mac?: string; ip?: string; name?: string }[]} [opts.clients]
 * @param {{ id: string; name: string; networkId?: string }[]} [opts.ssids]
 * @param {Record<string, { referenceResources?: { resourceType?: string; referenceCount?: number }[] }>} [opts.references]
 * @param {string} [opts.controllerAddress]
 * @param {string} [opts.controllerResolveError]
 * @param {string[]} [opts.localAddresses]
 * @param {boolean} opts.prune
 * @param {boolean} [opts.allowReaddress]
 * @param {string[]} [opts.networkFilters]
 */
export function planNetworkSync(opts) {
  validateDeclaredNetworks(opts.declared);
  const filters = (opts.networkFilters ?? []).map((s) => strField(s)).filter(Boolean);
  let declared = opts.declared;
  if (filters.length) {
    declared = opts.declared.filter((d) => filters.includes(d.id ?? "") || filters.includes(d.name ?? ""));
    for (const f of filters) {
      const hitDecl = opts.declared.some((d) => d.id === f || d.name === f);
      const hitLive = opts.liveDetails.some((row) => strField(row.id) === f || strField(row.name) === f);
      if (!hitDecl && !hitLive) throw new Error(`--network ${JSON.stringify(f)} matched nothing`);
    }
    if (!declared.length) throw new Error("--network filter matched no declared network");
  }

  const prune = Boolean(opts.prune) && !filters.length;
  if (prune && opts.reservationsReadable !== true) {
    throw new Error(
      "Refusing --prune for networks: fixed-IP reservations cannot be read, so a network that only has reservations could be deleted.",
    );
  }
  assertPruneAllowed({ prune, declaredCount: opts.declared.length, kind: "network" });

  const liveViews = opts.liveDetails.map((row) => liveNetworkView(row));
  const extraSubnets = extraClassicSubnets(opts.classicNetworks ?? [], liveViews);
  const controllerAddress = strField(opts.controllerAddress);
  const clients = opts.clients ?? [];

  /** @type {object[]} */
  const create = [];
  /** @type {object[]} */
  const update = [];
  /** @type {object[]} */
  const unchanged = [];
  /** @type {Set<string>} */
  const matchedIds = new Set();

  for (const entry of declared) {
    const live = matchLiveNetwork(entry, opts.liveDetails);
    if (!live) {
      const created = defaultCreateNetwork(entry);
      assertControllerReaddressAllowed({
        networkId: "",
        controllerAddress,
        liveViews,
        allowReaddress: true,
        resolveError: strField(opts.controllerResolveError),
        creating: true,
      });
      assertNoOverlap(liveNetworkView(created), liveViews, extraSubnets, "");
      create.push({
        declared: entry,
        body: networkWriteBody(created),
        view: liveNetworkView(created),
        changes: diffDeclaredFields({}, declaredView(entry, liveNetworkView(created)), declaredFieldNames(entry)),
      });
      continue;
    }
    matchedIds.add(strField(live.id));
    const before = liveNetworkView(live);
    const merged = mergeDeclaredNetwork(live, entry);
    const after = liveNetworkView(merged);
    assertMergedNetwork(entry, before, after);
    const readdress = readdressChanges(before, after, entry);
    const outside = devicesLeavingSubnet(before, after, clients, opts.localAddresses ?? [], controllerAddress);
    if (readdress.includes("subnet")) {
      if (opts.reservationsReadable !== true) {
        throw new Error(`Network ${before.id}: ${RESERVATION_READ_BLOCKED}`);
      }
      const nextCidr = parseCidr(after.subnet);
      const leaving = (opts.reservations ?? []).filter((row) => row.officialNetworkId === before.id && (!nextCidr || !ipInCidr(row.ip, nextCidr)));
      const stranded = leaving.filter((row) => {
        const declared = (entry.reservations ?? []).find((item) => item.mac === row.mac);
        return !declared || !nextCidr || !ipInCidr(declared.ip, nextCidr);
      });
      if (stranded.length) {
        throw new Error(
          `Network ${before.id}: reservations outside the new subnet must be redeclared inside it: ${stranded.map((row) => `${row.mac} ${row.ip}`).join(", ")}`,
        );
      }
    }
    if (readdress.length) {
      assertControllerReaddressAllowed({
        networkId: before.id,
        controllerAddress,
        liveViews,
        allowReaddress: Boolean(opts.allowReaddress),
        resolveError: strField(opts.controllerResolveError),
      });
    }
    assertNoOverlap(after, plannedViews(opts.liveDetails, declared, live, merged), extraSubnets, before.id);
    const changes = diffDeclaredFields(before, after, declaredFieldNames(entry));
    const item = {
      declared: entry,
      live,
      merged,
      body: networkWriteBody(merged),
      changes,
      readdress,
      outside,
      reservationsOutside:
        readdress.includes("subnet") && after.subnet
          ? (opts.reservations ?? []).filter((row) => {
              const nextCidr = parseCidr(after.subnet);
              return row.officialNetworkId === before.id && (!nextCidr || !ipInCidr(row.ip, nextCidr));
            })
          : [],
      leaseRenew: changes.some((c) => LEASE_FIELDS.has(c.field)),
    };
    if (!changes.length) unchanged.push(item);
    else update.push(item);
  }

  const deletes = planPruneDeletes({
    prune,
    live: opts.liveDetails.map((row) => ({ id: strField(row.id), row })),
    matchedIds,
    isProtected: (item) => networkPruneBlocked(item.row, opts).blocked,
  });
  for (const item of deletes) {
    const guard = networkPruneBlocked(item.row, opts);
    if (guard.blocked) {
      throw new Error(`Refusing to prune network ${item.id}: ${guard.reason}`);
    }
  }
  // planPruneDeletes already drops protected rows; still refuse explicitly when prune would target them.
  if (prune) {
    for (const row of opts.liveDetails) {
      const id = strField(row.id);
      if (!id || matchedIds.has(id)) continue;
      const guard = networkPruneBlocked(row, opts);
      if (guard.blocked) {
        throw new Error(`Refusing to prune network ${id}: ${guard.reason}`);
      }
    }
  }

  return {
    create,
    update,
    unchanged,
    delete: deletes.map((item) => ({ id: item.id, live: item.row, view: liveNetworkView(item.row) })),
    summary: {
      create: create.length,
      update: update.length,
      delete: deletes.length,
      unchanged: unchanged.length,
    },
  };
}

/**
 * @param {ConfigNetwork} entry
 */
function declaredFieldNames(entry) {
  /** @type {string[]} */
  const fields = [];
  if (entry.name !== undefined) fields.push("name");
  if (entry.vlan_id !== undefined) fields.push("vlan_id");
  if (entry.subnet !== undefined) fields.push("subnet");
  if (entry.gateway !== undefined) fields.push("gateway");
  if (entry.dhcp?.mode !== undefined) fields.push("dhcp_mode");
  if (entry.dhcp?.start !== undefined) fields.push("dhcp_start");
  if (entry.dhcp?.end !== undefined) fields.push("dhcp_end");
  if (entry.dhcp?.dns !== undefined) fields.push("dhcp_dns");
  if (entry.dhcp?.relay_servers !== undefined) fields.push("dhcp_relay_servers");
  if (entry.mdns !== undefined) fields.push("mdns");
  return fields;
}

/**
 * @param {ConfigNetwork} entry
 * @param {ReturnType<typeof liveNetworkView>} view
 */
function declaredView(entry, view) {
  return {
    name: entry.name ?? view.name,
    vlan_id: entry.vlan_id ?? view.vlan_id,
    subnet: entry.subnet ?? view.subnet,
    gateway: entry.gateway ?? view.gateway,
    dhcp_mode: entry.dhcp?.mode ?? view.dhcp_mode,
    dhcp_start: entry.dhcp?.start ?? view.dhcp_start,
    dhcp_end: entry.dhcp?.end ?? view.dhcp_end,
    dhcp_dns: entry.dhcp?.dns ?? view.dhcp_dns,
    dhcp_relay_servers: entry.dhcp?.relay_servers ?? view.dhcp_relay_servers,
    mdns: entry.mdns ?? view.mdns,
  };
}

/**
 * @param {ReturnType<typeof liveNetworkView>[]} liveViews
 * @param {string} controllerAddress
 */
export function networksContainingAddress(liveViews, controllerAddress) {
  if (!controllerAddress || !isIpv4(controllerAddress)) return [];
  return liveViews.filter((view) => {
    if (!view.subnet) return false;
    const cidr = parseCidr(view.subnet);
    return Boolean(cidr && ipInCidr(controllerAddress, cidr));
  });
}

/**
 * Refuse subnet, gateway, or VLAN changes when the controller cannot be placed,
 * and refuse those changes on the controller's own network even with the flag.
 *
 * @param {object} opts
 * @param {string} opts.networkId
 * @param {string} opts.controllerAddress
 * @param {ReturnType<typeof liveNetworkView>[]} opts.liveViews
 * @param {boolean} opts.allowReaddress
 * @param {string} [opts.resolveError]
 * @param {boolean} [opts.creating]
 */
export function assertControllerReaddressAllowed(opts) {
  const label = opts.networkId || "new network";
  if (!opts.controllerAddress) {
    const why = opts.resolveError || "controller address could not be resolved";
    throw new Error(
      `Network ${label}: refusing subnet, gateway, or VLAN change because ${why}. Set controller_address or use a resolvable controller_base_url.`,
    );
  }
  const hits = networksContainingAddress(opts.liveViews, opts.controllerAddress);
  if (hits.length !== 1) {
    throw new Error(
      `Network ${label}: refusing subnet, gateway, or VLAN change because controller address ${opts.controllerAddress} matched ${hits.length} live networks`,
    );
  }
  if (!opts.creating && hits[0].id === opts.networkId) {
    throw new Error(
      `Network ${opts.networkId}: refusing subnet, gateway, or VLAN change because controller address ${opts.controllerAddress} is on this network`,
    );
  }
  if (!opts.creating && !opts.allowReaddress) {
    throw new Error(`Network ${opts.networkId}: changing subnet, gateway, or VLAN requires --allow-readdress`);
  }
}

/**
 * @param {ReturnType<typeof liveNetworkView>} before
 * @param {ReturnType<typeof liveNetworkView>} after
 * @param {ConfigNetwork} entry
 */
function readdressChanges(before, after, entry) {
  /** @type {string[]} */
  const fields = [];
  if (entry.subnet !== undefined && before.subnet !== after.subnet) fields.push("subnet");
  if (entry.gateway !== undefined && before.gateway !== after.gateway) fields.push("gateway");
  if (entry.vlan_id !== undefined && before.vlan_id !== after.vlan_id) fields.push("vlan_id");
  return fields;
}

/**
 * @param {ConfigNetwork} entry
 * @param {ReturnType<typeof liveNetworkView>} before
 * @param {ReturnType<typeof liveNetworkView>} after
 */
function assertMergedNetwork(entry, before, after) {
  const label = before.id || entry.name || "";
  if (after.subnet && after.gateway) {
    const cidr = parseCidr(after.subnet);
    if (!cidr || !ipIsHostInCidr(after.gateway, cidr)) {
      throw new Error(`Network ${label}: gateway ${after.gateway} is not inside ${after.subnet}`);
    }
  }
  if (before.default && entry.vlan_id !== undefined && entry.vlan_id !== 1) {
    throw new Error(`Network ${label}: default network VLAN must stay 1`);
  }
  if (after.dhcp_mode === "server" && after.dhcp_start && after.dhcp_end && after.subnet) {
    validateDhcpAgainstSubnet(
      label,
      { mode: "server", start: after.dhcp_start, end: after.dhcp_end },
      after.subnet,
      after.gateway ?? undefined,
    );
  }
}

/**
 * @param {ReturnType<typeof liveNetworkView>} view
 * @param {ReturnType<typeof liveNetworkView>[]} liveViews
 * @param {{ label: string; cidr: NonNullable<ReturnType<typeof parseCidr>> }[]} extra
 * @param {string} selfId
 */
function assertNoOverlap(view, liveViews, extra, selfId) {
  if (!view.subnet) return;
  const cidr = parseCidr(view.subnet);
  if (!cidr) return;
  for (const other of liveViews) {
    if (selfId && other.id === selfId) continue;
    if (!other.subnet) continue;
    const otherCidr = parseCidr(other.subnet);
    if (otherCidr && cidrsOverlap(cidr, otherCidr)) {
      throw new Error(`Network ${view.id || view.name}: subnet ${view.subnet} overlaps live network ${other.name || other.id}`);
    }
  }
  for (const other of extra) {
    if (cidrsOverlap(cidr, other.cidr)) {
      throw new Error(`Network ${view.id || view.name}: subnet ${view.subnet} overlaps ${other.label} (${other.cidr.cidr})`);
    }
  }
}

/**
 * @param {ReturnType<typeof liveNetworkView>} after
 * @param {{ mac?: string; ip?: string; name?: string }[]} clients
 * @param {string[]} localAddresses
 * @param {string} controllerAddress
 */
export function devicesLeavingSubnet(before, after, clients, localAddresses, controllerAddress) {
  if (!before.subnet || !after.subnet) return [];
  const oldCidr = parseCidr(before.subnet);
  const newCidr = parseCidr(after.subnet);
  if (!oldCidr || !newCidr) return [];
  /** @type {{ kind: string; name: string; ip: string; mac?: string }[]} */
  const out = [];
  const consider = (kind, name, ip, mac) => {
    if (!ip || !isIpv4(ip)) return;
    if (ipInCidr(ip, oldCidr) && !ipInCidr(ip, newCidr)) {
      out.push({ kind, name, ip, mac: mac || undefined });
    }
  };
  for (const client of clients) {
    consider("client", strField(client.name) || strField(client.ip), strField(client.ip), strField(client.mac));
  }
  for (const ip of localAddresses) consider("hdc", "hdc", ip, "");
  consider("controller", "controller", controllerAddress, "");
  return out;
}

/**
 * Live views with this plan's merged object substituted, so two declared updates
 * are checked against each other.
 * @param {Record<string, unknown>[]} liveDetails
 * @param {ConfigNetwork[]} declared
 * @param {Record<string, unknown>} currentLive
 * @param {Record<string, unknown>} currentMerged
 */
function plannedViews(liveDetails, declared, currentLive, currentMerged) {
  return liveDetails.map((row) => {
    if (strField(row.id) === strField(currentLive.id)) return liveNetworkView(currentMerged);
    const entry = declared.find((d) => (d.id && d.id === strField(row.id)) || (!d.id && d.name && d.name === strField(row.name)));
    if (!entry) return liveNetworkView(row);
    try {
      return liveNetworkView(mergeDeclaredNetwork(row, entry));
    } catch {
      return liveNetworkView(row);
    }
  });
}

/**
 * @param {Record<string, unknown>} row
 * @param {object} opts
 */
export function networkPruneBlocked(row, opts) {
  const view = liveNetworkView(row);
  if (view.default) return { blocked: true, reason: "default network" };
  if (isSystemManagedUniFiItem(row)) return { blocked: true, reason: "system-managed network" };
  const controllerAddress = strField(opts.controllerAddress);
  if (controllerAddress && view.subnet) {
    const cidr = parseCidr(view.subnet);
    if (cidr && ipInCidr(controllerAddress, cidr)) {
      return { blocked: true, reason: "management network containing the controller address" };
    }
  }
  const ssids = opts.ssids ?? [];
  if (ssids.some((s) => s.networkId === view.id)) {
    return { blocked: true, reason: "an SSID uses this network" };
  }
  const refs = opts.references?.[view.id];
  const resources = refs && Array.isArray(refs.referenceResources) ? refs.referenceResources : [];
  for (const res of resources) {
    const type = strField(res.resourceType).toUpperCase();
    const count = typeof res.referenceCount === "number" ? res.referenceCount : 0;
    if (count > 0 && (type === "WIFI" || type === "CLIENT" || type === "DEVICE")) {
      return { blocked: true, reason: `${type} references use this network` };
    }
  }
  if (view.subnet) {
    const cidr = parseCidr(view.subnet);
    if (cidr && (opts.clients ?? []).some((c) => c.ip && isIpv4(c.ip) && ipInCidr(c.ip, cidr))) {
      return { blocked: true, reason: "a connected client uses this network" };
    }
  }
  if ((opts.reservations ?? []).some((row) => row.officialNetworkId === view.id)) {
    return { blocked: true, reason: "an active fixed-IP reservation uses this network" };
  }
  return { blocked: false, reason: "" };
}

/**
 * @param {Record<string, unknown>} live
 */
export function networkQueryRecord(live) {
  const view = liveNetworkView(live);
  return {
    id: view.id,
    name: view.name,
    vlan_id: view.vlan_id,
    subnet: view.subnet,
    gateway: view.gateway,
    dhcp_mode: view.dhcp_mode,
    dhcp_start: view.dhcp_start,
    dhcp_end: view.dhcp_end,
    dhcp_dns: view.dhcp_dns,
    reservations: null,
    mdns: view.mdns,
  };
}

/**
 * @param {Record<string, unknown>} live
 * @param {{ mac: string; ip: string; name: string; localDnsEnabled?: boolean; localDns?: string; mismatch?: string }[]} [reservations]
 */
export function formatNetworkQueryBlock(live, reservations = []) {
  const rec = networkQueryRecord(live);
  const lines = [
    `— ${rec.name || "(unnamed)"}`,
    `  id: ${rec.id}`,
    `  vlan_id: ${rec.vlan_id ?? ""}`,
    `  subnet: ${rec.subnet ?? ""}`,
    `  gateway: ${rec.gateway ?? ""}`,
    `  dhcp_mode: ${rec.dhcp_mode ?? ""}`,
    `  dhcp_range: ${rec.dhcp_start ?? ""} – ${rec.dhcp_end ?? ""}`,
    `  dhcp_dns: ${Array.isArray(rec.dhcp_dns) ? rec.dhcp_dns.join(", ") : rec.dhcp_dns}`,
    `  reservations: ${reservations.length}`,
    `  mdns: ${rec.mdns === null ? "" : String(rec.mdns)}`,
  ];
  for (const row of reservations) {
    const dns = row.localDnsEnabled || row.localDns ? "yes" : "no";
    const mismatch = row.mismatch ? ` mismatch: ${row.mismatch}` : "";
    lines.push(`  reservation ${row.mac} ${row.ip} ${row.name || "(unnamed)"} local_dns=${dns}${mismatch}`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * @param {object} api
 * @param {ReturnType<typeof planNetworkSync>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void; readbackDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> }} opts
 */
export async function applyNetworkSync(api, plan, opts) {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  /** @type {{ action: string; id: string; name: string; ok: boolean; error?: string }[]} */
  const results = [];
  /** @type {string[]} */
  const applied = [];

  const fail = (action, id, name, error) => {
    results.push({ action, id, name, ok: false, error: String(error) });
    return { ok: false, results, applied, stopped: true };
  };

  for (const item of plan.update) {
    const id = strField(item.live.id);
    const name = strField(item.merged.name) || strField(item.live.name);
    log(`Network ${id} ${JSON.stringify(name)}:`);
    for (const line of formatFieldChanges(item.changes)) log(line);
    if (item.leaseRenew) log("  clients must renew their DHCP lease to pick up this change");
    if (item.readdress?.length) {
      log(`  readdress: ${item.readdress.join(", ")}`);
      for (const dev of item.outside ?? []) {
        log(`  outside new subnet: ${dev.kind} ${dev.name} ${dev.ip}`);
      }
      for (const row of item.reservationsOutside ?? []) {
        log(`  reservation outside new subnet: ${row.mac} ${row.ip}`);
      }
    }
    try {
      if (dryRun) log(`dry-run: would update network ${id}`);
      else {
        await api.updateNetwork(id, item.body);
        applied.push(`update ${id}`);
        const polled = await pollReadback({
          ...readbackPollOptions(opts),
          read: () => api.getNetwork(id),
          problem: (back) => {
            const mismatches = readbackNetwork(back, item.declared);
            return mismatches.length ? `readback mismatch: ${mismatches.join(", ")}` : "";
          },
        });
        if (!polled.ok) {
          log(`applied, readback not confirmed: update ${id}`);
          return fail("update", id, name, `${polled.error}; applied, readback not confirmed`);
        }
        log(`updated network ${id}`);
      }
      results.push({ action: "update", id, name, ok: true });
    } catch (e) {
      return fail("update", id, name, e instanceof Error ? e.message : String(e));
    }
  }

  for (const item of plan.create) {
    const name = strField(item.declared.name);
    log(`Network (create) ${JSON.stringify(name)}:`);
    for (const line of formatFieldChanges(item.changes)) log(line);
    try {
      if (dryRun) {
        log(`dry-run: would create network ${JSON.stringify(name)}`);
        results.push({ action: "create", id: "", name, ok: true });
      } else {
        const created = await api.createNetwork(item.body);
        const id = strField(created.id);
        if (!id) return fail("create", "", name, "create readback missing id");
        applied.push(`create ${id}`);
        const polled = await pollReadback({
          ...readbackPollOptions(opts),
          read: () => api.getNetwork(id),
          problem: (back) => {
            const mismatches = readbackNetwork(back, item.declared);
            return mismatches.length ? `readback mismatch: ${mismatches.join(", ")}` : "";
          },
        });
        if (!polled.ok) {
          log(`applied, readback not confirmed: create ${id}`);
          return fail("create", id, name, `${polled.error}; applied, readback not confirmed`);
        }
        log(`created network ${id}`);
        results.push({ action: "create", id, name, ok: true });
      }
    } catch (e) {
      return fail("create", "", name, e instanceof Error ? e.message : String(e));
    }
  }

  for (const item of plan.unchanged) {
    const id = strField(item.live.id);
    log(`Network ${id} unchanged`);
    results.push({ action: "unchanged", id, name: strField(item.live.name), ok: true });
  }

  for (const item of plan.delete) {
    const id = item.id;
    const name = strField(item.live.name);
    log(`Network ${id} ${JSON.stringify(name)}: delete`);
    try {
      if (dryRun) log(`dry-run: would delete network ${id}`);
      else {
        await api.deleteNetwork(id);
        applied.push(`delete ${id}`);
        log(`deleted network ${id}`);
      }
      results.push({ action: "delete", id, name, ok: true });
    } catch (e) {
      return fail("delete", id, name, e instanceof Error ? e.message : String(e));
    }
  }

  return { ok: true, results, applied, stopped: false };
}

/**
 * @param {Record<string, unknown>} live
 * @param {ConfigNetwork} declared
 */
export function readbackNetwork(live, declared) {
  const view = liveNetworkView(live);
  /** @type {string[]} */
  const mismatches = [];
  if (declared.name !== undefined && view.name !== declared.name) mismatches.push("name");
  if (declared.vlan_id !== undefined && view.vlan_id !== declared.vlan_id) mismatches.push("vlan_id");
  if (declared.subnet !== undefined && view.subnet !== declared.subnet) mismatches.push("subnet");
  if (declared.gateway !== undefined && view.gateway !== declared.gateway) mismatches.push("gateway");
  if (declared.dhcp?.mode !== undefined && view.dhcp_mode !== declared.dhcp.mode) mismatches.push("dhcp_mode");
  if (declared.dhcp?.start !== undefined && view.dhcp_start !== declared.dhcp.start) mismatches.push("dhcp_start");
  if (declared.dhcp?.end !== undefined && view.dhcp_end !== declared.dhcp.end) mismatches.push("dhcp_end");
  if (declared.dhcp?.dns !== undefined) {
    const want = declared.dhcp.dns;
    const got = view.dhcp_dns;
    if (JSON.stringify(want) !== JSON.stringify(got)) mismatches.push("dhcp_dns");
  }
  if (declared.dhcp?.relay_servers !== undefined) {
    if (JSON.stringify(declared.dhcp.relay_servers) !== JSON.stringify(view.dhcp_relay_servers)) {
      mismatches.push("dhcp_relay_servers");
    }
  }
  if (declared.mdns !== undefined && view.mdns !== declared.mdns) mismatches.push("mdns");
  return mismatches;
}

export { controllerIpv4FromUrl, intToIpv4, ipv4ToInt };
