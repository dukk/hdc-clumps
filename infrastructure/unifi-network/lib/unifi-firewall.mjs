/**
 * Declared UniFi firewall zones, policies, and ordering.
 * Writes use official Integration API v1 only.
 * NAT DNS redirect is not in that API, so a declared redirect is validated and then refused before any write.
 */

import { cloneJson, diffDeclaredFields, formatFieldChanges, mergeDeclaredFields } from "./unifi-declared-diff.mjs";
import { ipInCidr, isIpv4, parseCidr, strField } from "./unifi-netaddr.mjs";
import { metadataOrigin } from "./unifi-prune-guard.mjs";

export const NAT_WRITE_BLOCKED =
  "NAT DNS redirect cannot be written: UniFi Network Integration API 11.1.65 has no NAT rule endpoint. WAN NAT outbound settings on a network are not a DNS redirect.";

export const NAT_SAMPLE_NEEDED = [
  "Official Integration API path and method for a DNS redirect / destination NAT rule, if a later API version adds one.",
  "A redacted GET sample of one live DNS redirect rule showing source networks, TCP/UDP port 53, destination DNS server, and any exclusion of the DNS servers themselves.",
  "A redacted sample showing whether two DNS servers can be targets of one redirect.",
  "A redacted sample showing how return traffic is handled when the DNS server is in the same network as the client.",
].join(" ");

const ACTIONS = new Set(["allow", "block", "reject"]);
const PROTOCOLS = new Set(["tcp", "udp", "tcp_udp", "icmp"]);
const IP_VERSIONS = new Set(["ipv4", "ipv4_and_ipv6", "ipv6"]);
const STATES = new Set(["NEW", "INVALID", "ESTABLISHED", "RELATED"]);

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {unknown} row
 */
export function isSystemFirewallItem(row) {
  const origin = metadataOrigin(row);
  return origin === "SYSTEM_DEFINED" || origin === "DERIVED" || origin === "ORCHESTRATED";
}

/**
 * @param {unknown} row
 */
export function isUserFirewallPolicy(row) {
  return metadataOrigin(row) === "USER_DEFINED";
}

const POLICY_WRITE_KEYS = [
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
];

const LOCKED_ZONE_NAMES = new Set(["Gateway", "Vpn", "External"]);

/**
 * @param {unknown} raw
 */
export function normalizeFirewallConfig(raw) {
  if (raw === undefined || raw === null) {
    return { zones: [], policies: [], policyOrder: [], natDnsRedirect: null };
  }
  if (!isObject(raw)) throw new Error("firewall must be an object");
  const row = /** @type {Record<string, unknown>} */ (raw);
  const zones = Array.isArray(row.zones) ? row.zones.map((z, i) => normalizeZone(z, i)) : [];
  if (row.zones !== undefined && !Array.isArray(row.zones)) throw new Error("firewall.zones must be an array");
  const policies = Array.isArray(row.policies) ? row.policies.map((p, i) => normalizePolicy(p, i)) : [];
  if (row.policies !== undefined && !Array.isArray(row.policies)) throw new Error("firewall.policies must be an array");
  /** @type {string[]} */
  let policyOrder = [];
  if (row.policy_order !== undefined) {
    if (!Array.isArray(row.policy_order)) throw new Error("firewall.policy_order must be an array");
    policyOrder = row.policy_order.map((item, i) => {
      const value = strField(item);
      if (!value) throw new Error(`firewall.policy_order[${i}] must be a policy id or exact name`);
      return value;
    });
  }
  const natDnsRedirect = row.nat_dns_redirect === undefined ? null : normalizeNat(row.nat_dns_redirect);
  return { zones, policies, policyOrder, natDnsRedirect };
}

/**
 * @param {unknown} raw
 * @param {number} index
 */
function normalizeZone(raw, index) {
  if (!isObject(raw)) throw new Error(`firewall.zones[${index}] must be an object`);
  const row = /** @type {Record<string, unknown>} */ (raw);
  /** @type {{ id?: string; name?: string; networks?: string[]; create?: boolean }} */
  const zone = {};
  if (row.id !== undefined) zone.id = strField(row.id);
  if (row.name !== undefined) {
    zone.name = strField(row.name);
    if (!zone.name) throw new Error(`firewall.zones[${index}].name must be a non-empty string`);
  }
  if (row.networks !== undefined) {
    if (!Array.isArray(row.networks)) throw new Error(`firewall.zones[${index}].networks must be an array`);
    zone.networks = row.networks.map((n, i) => {
      const value = strField(n);
      if (!value) throw new Error(`firewall.zones[${index}].networks[${i}] must be a network id or exact name`);
      return value;
    });
  }
  if (row.create !== undefined) {
    if (typeof row.create !== "boolean") throw new Error(`firewall.zones[${index}].create must be a boolean`);
    zone.create = row.create;
  }
  if (!zone.id && !zone.name) throw new Error(`firewall.zones[${index}] needs id or name`);
  return zone;
}

/**
 * @param {unknown} raw
 * @param {number} index
 */
function normalizePolicy(raw, index) {
  if (!isObject(raw)) throw new Error(`firewall.policies[${index}] must be an object`);
  const row = /** @type {Record<string, unknown>} */ (raw);
  const label = strField(row.id) || strField(row.name) || String(index);
  /** @type {Record<string, unknown>} */
  const policy = {};
  if (row.id !== undefined) policy.id = strField(row.id);
  if (row.name !== undefined) {
    policy.name = strField(row.name);
    if (!policy.name) throw new Error(`firewall.policies[${label}].name must be a non-empty string`);
  }
  if (row.enabled !== undefined) {
    if (typeof row.enabled !== "boolean") throw new Error(`firewall.policies[${label}].enabled must be a boolean`);
    policy.enabled = row.enabled;
  }
  if (row.action !== undefined) {
    const action = strField(row.action).toLowerCase();
    if (!ACTIONS.has(action)) throw new Error(`firewall.policies[${label}].action must be allow, block, or reject`);
    policy.action = action;
  }
  if (row.allow_return_traffic !== undefined) {
    if (typeof row.allow_return_traffic !== "boolean") {
      throw new Error(`firewall.policies[${label}].allow_return_traffic must be a boolean`);
    }
    policy.allow_return_traffic = row.allow_return_traffic;
  }
  if (row.source !== undefined) policy.source = normalizeEndpoint(row.source, `${label}.source`);
  if (row.destination !== undefined) policy.destination = normalizeEndpoint(row.destination, `${label}.destination`);
  if (row.protocol !== undefined) {
    const protocol = strField(row.protocol).toLowerCase();
    if (!PROTOCOLS.has(protocol)) throw new Error(`firewall.policies[${label}].protocol must be tcp, udp, tcp_udp, or icmp`);
    policy.protocol = protocol;
  }
  if (row.ip_version !== undefined) {
    const version = strField(row.ip_version).toLowerCase();
    if (!IP_VERSIONS.has(version)) throw new Error(`firewall.policies[${label}].ip_version must be ipv4, ipv6, or ipv4_and_ipv6`);
    policy.ip_version = version;
  }
  if (row.connection_states !== undefined) {
    if (!Array.isArray(row.connection_states) || !row.connection_states.length) {
      throw new Error(`firewall.policies[${label}].connection_states must be a non-empty array`);
    }
    policy.connection_states = row.connection_states.map((s) => {
      const state = strField(s).toUpperCase();
      if (!STATES.has(state)) throw new Error(`firewall.policies[${label}].connection_states has unknown state ${state}`);
      return state;
    });
  }
  if (row.logging !== undefined) {
    if (typeof row.logging !== "boolean") throw new Error(`firewall.policies[${label}].logging must be a boolean`);
    policy.logging = row.logging;
  }
  if (row.create !== undefined) {
    if (typeof row.create !== "boolean") throw new Error(`firewall.policies[${label}].create must be a boolean`);
    policy.create = row.create;
  }
  if (!policy.id && !policy.name) throw new Error(`firewall.policies[${index}] needs id or name`);
  return policy;
}

/**
 * @param {unknown} raw
 * @param {string} label
 */
function normalizeEndpoint(raw, label) {
  if (!isObject(raw)) throw new Error(`firewall.policies ${label} must be an object`);
  const row = /** @type {Record<string, unknown>} */ (raw);
  const zone = strField(row.zone);
  if (!zone) throw new Error(`firewall.policies ${label}.zone is required`);
  /** @type {{ zone: string; network?: string; ip?: string; subnet?: string; port?: number; ports?: ({ start: number; stop: number } | number)[] }} */
  const endpoint = { zone };
  if (row.network !== undefined) endpoint.network = strField(row.network);
  if (row.ip !== undefined) {
    endpoint.ip = strField(row.ip);
    if (!isIpv4(endpoint.ip)) throw new Error(`firewall.policies ${label}.ip must be a valid IPv4 address`);
  }
  if (row.subnet !== undefined) {
    const cidr = parseCidr(strField(row.subnet));
    if (!cidr) throw new Error(`firewall.policies ${label}.subnet must be a valid IPv4 CIDR`);
    endpoint.subnet = cidr.cidr;
  }
  if (row.ip && row.subnet) throw new Error(`firewall.policies ${label} cannot set both ip and subnet`);
  if (row.network && (row.ip || row.subnet)) {
    throw new Error(`firewall.policies ${label} cannot set network together with ip or subnet`);
  }
  if (row.port !== undefined && row.ports !== undefined) {
    throw new Error(`firewall.policies ${label} cannot set both port and ports`);
  }
  if (row.port !== undefined) {
    endpoint.port = requirePort(row.port, `firewall.policies ${label}.port`);
  }
  if (row.ports !== undefined) {
    if (!Array.isArray(row.ports) || !row.ports.length) {
      throw new Error(`firewall.policies ${label}.ports must be a non-empty array`);
    }
    endpoint.ports = row.ports.map((item, i) => normalizePortItem(item, `firewall.policies ${label}.ports[${i}]`));
  }
  return endpoint;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function requirePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be an integer from 1 to 65535`);
  }
  return port;
}

/**
 * @param {unknown} item
 * @param {string} label
 */
function normalizePortItem(item, label) {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const row = /** @type {Record<string, unknown>} */ (item);
    const start = requirePort(row.start, `${label}.start`);
    const stop = requirePort(row.stop, `${label}.stop`);
    if (stop < start) throw new Error(`${label} stop must be >= start`);
    return { start, stop };
  }
  return requirePort(item, label);
}

/**
 * @param {unknown} raw
 */
function normalizeNat(raw) {
  if (!isObject(raw)) throw new Error("firewall.nat_dns_redirect must be an object");
  const row = /** @type {Record<string, unknown>} */ (raw);
  if (!Array.isArray(row.source_networks) || !row.source_networks.length) {
    throw new Error("firewall.nat_dns_redirect.source_networks must be a non-empty array");
  }
  if (!Array.isArray(row.dns_servers) || !row.dns_servers.length) {
    throw new Error("firewall.nat_dns_redirect.dns_servers must be a non-empty array");
  }
  const dnsServers = row.dns_servers.map((ip, i) => {
    const value = strField(ip);
    if (!isIpv4(value)) throw new Error(`firewall.nat_dns_redirect.dns_servers[${i}] must be a valid IPv4 address`);
    return value;
  });
  return {
    source_networks: row.source_networks.map((n) => strField(n)).filter(Boolean),
    dns_servers: dnsServers,
    port: 53,
    protocols: ["tcp", "udp"],
  };
}

/**
 * @param {ReturnType<typeof normalizeFirewallConfig>} firewall
 */
export function assertNatWritable(firewall) {
  if (!firewall?.natDnsRedirect) return;
  throw new Error(`${NAT_WRITE_BLOCKED} Sample needed: ${NAT_SAMPLE_NEEDED}`);
}

/**
 * @param {{ id: string; name: string }[]} items
 * @param {string} ref
 * @param {string} kind
 */
export function resolveExact(items, ref, kind) {
  const want = strField(ref);
  const byId = items.filter((item) => item.id === want);
  if (byId.length === 1) return byId[0];
  const byName = items.filter((item) => item.name === want);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`${kind} name ${JSON.stringify(want)} is not unique`);
  throw new Error(`${kind} ${JSON.stringify(want)} was not found`);
}

/**
 * @param {Record<string, unknown>} live
 */
export function zoneView(live) {
  return {
    id: strField(live.id),
    name: strField(live.name),
    networks: Array.isArray(live.networkIds) ? live.networkIds.map((id) => String(id)) : [],
    origin: metadataOrigin(live) || "USER_DEFINED",
    configurable: zoneConfigurable(live),
  };
}

/**
 * @param {Record<string, unknown>} live
 */
export function zoneConfigurable(live) {
  const origin = metadataOrigin(live);
  if (origin === "USER_DEFINED") return true;
  const meta = live.metadata && typeof live.metadata === "object" && !Array.isArray(live.metadata) ? live.metadata : null;
  return Boolean(meta && /** @type {Record<string, unknown>} */ (meta).configurable === true);
}

/**
 * Membership may change on user zones and on built-in zones with configurable true.
 * Gateway, Vpn, and External stay locked even if a sample omitted the flag.
 * @param {Record<string, unknown>} live
 */
export function zoneMembershipWritable(live) {
  if (LOCKED_ZONE_NAMES.has(strField(live.name))) return false;
  return zoneConfigurable(live);
}

/**
 * @param {Record<string, unknown>} live
 */
export function policyView(live) {
  const action = isObject(live.action) ? /** @type {Record<string, unknown>} */ (live.action) : {};
  const source = isObject(live.source) ? /** @type {Record<string, unknown>} */ (live.source) : {};
  const destination = isObject(live.destination) ? /** @type {Record<string, unknown>} */ (live.destination) : {};
  const scope = isObject(live.ipProtocolScope) ? /** @type {Record<string, unknown>} */ (live.ipProtocolScope) : {};
  return {
    id: strField(live.id),
    name: strField(live.name),
    enabled: live.enabled !== false,
    action: strField(action.type).toLowerCase(),
    allow_return_traffic: action.allowReturnTraffic === true,
    source_zone: strField(source.zoneId),
    destination_zone: strField(destination.zoneId),
    ip_version: strField(scope.ipVersion).toLowerCase(),
    logging: live.loggingEnabled === true,
    connection_states: Array.isArray(live.connectionStateFilter) ? live.connectionStateFilter.map((s) => String(s)) : null,
    index: typeof live.index === "number" ? live.index : null,
    origin: metadataOrigin(live) || "USER_DEFINED",
  };
}

/**
 * @param {Record<string, unknown>} live
 */
export function firewallPolicyWriteBody(live) {
  const source = live && typeof live === "object" ? live : {};
  /** @type {Record<string, unknown>} */
  const body = {};
  for (const key of POLICY_WRITE_KEYS) {
    if (source[key] !== undefined) body[key] = cloneJson(source[key]);
  }
  if (body.source) body.source = endpointWriteBody(body.source);
  if (body.destination) body.destination = endpointWriteBody(body.destination);
  return body;
}

/**
 * Source and destination writes keep only the OpenAPI fields zoneId and trafficFilter.
 * @param {unknown} endpoint
 */
function endpointWriteBody(endpoint) {
  if (!isObject(endpoint)) return endpoint;
  const row = /** @type {Record<string, unknown>} */ (endpoint);
  /** @type {Record<string, unknown>} */
  const body = {};
  if (row.zoneId !== undefined) body.zoneId = row.zoneId;
  if (row.trafficFilter !== undefined) body.trafficFilter = row.trafficFilter;
  return body;
}

/**
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown>} declared
 * @param {{ zones: { id: string; name: string }[]; networks: { id: string; name: string }[] }} refs
 */
export function mergeDeclaredPolicy(live, declared, refs) {
  /** @type {Record<string, unknown>} */
  const overlay = {};
  if (declared.name !== undefined) overlay.name = declared.name;
  if (declared.enabled !== undefined) overlay.enabled = declared.enabled;
  if (declared.logging !== undefined) overlay.loggingEnabled = declared.logging;
  if (declared.connection_states !== undefined) overlay.connectionStateFilter = declared.connection_states;
  if (declared.action !== undefined || declared.allow_return_traffic !== undefined) {
    const current = isObject(live.action) ? /** @type {Record<string, unknown>} */ (cloneJson(live.action)) : { type: "ALLOW" };
    const action = String(declared.action ?? current.type ?? "allow").toLowerCase();
    if (action === "allow") {
      overlay.action = {
        type: "ALLOW",
        allowReturnTraffic:
          declared.allow_return_traffic !== undefined ? declared.allow_return_traffic : current.allowReturnTraffic === true,
      };
    } else {
      overlay.action = { type: action.toUpperCase() };
    }
  }
  if (declared.source !== undefined) overlay.source = endpointBody(declared.source, refs, live.source);
  if (declared.destination !== undefined) overlay.destination = endpointBody(declared.destination, refs, live.destination);
  if (declared.protocol !== undefined || declared.ip_version !== undefined) {
    overlay.ipProtocolScope = protocolScope(declared, live.ipProtocolScope);
  }
  return mergeDeclaredFields(live, overlay);
}

/**
 * @param {{ zone: string; network?: string; ip?: string; subnet?: string; port?: number }} endpoint
 * @param {{ zones: { id: string; name: string }[]; networks: { id: string; name: string }[] }} refs
 * @param {unknown} liveEndpoint
 */
function endpointBody(endpoint, refs, liveEndpoint) {
  const zone = resolveExact(refs.zones, endpoint.zone, "zone");
  const live = isObject(liveEndpoint) ? /** @type {Record<string, unknown>} */ (cloneJson(liveEndpoint)) : {};
  /** @type {Record<string, unknown>} */
  const body = { ...live, zoneId: zone.id };
  const portFilter = portFilterBody(endpoint);
  if (endpoint.network) {
    const network = resolveExact(refs.networks, endpoint.network, "network");
    body.trafficFilter = {
      type: "NETWORK",
      networkFilter: { matchOpposite: false, networkIds: [network.id] },
      ...(portFilter ? { portFilter } : {}),
    };
  } else if (endpoint.ip || endpoint.subnet) {
    body.trafficFilter = {
      type: "IP_ADDRESS",
      ipAddressFilter: {
        type: "IP_ADDRESSES",
        matchOpposite: false,
        items: [endpoint.subnet ? { type: "SUBNET", value: endpoint.subnet } : { type: "IP_ADDRESS", value: endpoint.ip }],
      },
      ...(portFilter ? { portFilter } : {}),
    };
  } else if (portFilter) {
    body.trafficFilter = { type: "PORT", portFilter };
  }
  return body;
}

/**
 * Single port uses OpenAPI PORT_NUMBER. A range uses the live sample PORT_NUMBER_RANGE.
 * Several ports are the OpenAPI items array of those two item shapes.
 * @param {{ port?: number; ports?: ({ start: number; stop: number } | number)[] }} endpoint
 */
function portFilterBody(endpoint) {
  /** @type {({ start: number; stop: number } | number)[]} */
  const items = [];
  if (endpoint.port !== undefined) items.push(endpoint.port);
  if (endpoint.ports) items.push(...endpoint.ports);
  if (!items.length) return undefined;
  return {
    type: "PORTS",
    matchOpposite: false,
    items: items.map((item) =>
      typeof item === "number"
        ? { type: "PORT_NUMBER", value: item }
        : { type: "PORT_NUMBER_RANGE", start: item.start, stop: item.stop },
    ),
  };
}

/**
 * @param {Record<string, unknown>} declared
 * @param {unknown} liveScope
 */
function protocolScope(declared, liveScope) {
  const live = isObject(liveScope) ? /** @type {Record<string, unknown>} */ (liveScope) : {};
  const version = String(declared.ip_version ?? live.ipVersion ?? "IPV4").toUpperCase();
  const ipVersion = version === "IPV4_AND_IPV6" ? "IPV4_AND_IPV6" : version === "IPV6" ? "IPV6" : "IPV4";
  /** @type {Record<string, unknown>} */
  const scope = { ipVersion };
  if (declared.protocol) {
    const protocol = String(declared.protocol).toLowerCase();
    if (protocol === "tcp_udp") {
      scope.protocolFilter = { type: "PRESET", preset: { name: "TCP_UDP" } };
    } else {
      const names = { tcp: "TCP", udp: "UDP", icmp: "ICMP" };
      scope.protocolFilter = {
        type: "NAMED_PROTOCOL",
        matchOpposite: false,
        protocol: { name: names[protocol] },
      };
    }
  } else if (live.protocolFilter) {
    scope.protocolFilter = cloneJson(live.protocolFilter);
  }
  return scope;
}

/**
 * Keep undeclared policy ids in their current relative order.
 * Declared ids take the declared relative order inside the slots they already occupy.
 * New declared ids are appended. Returns null when the declared order cannot be applied
 * without moving undeclared policies relative to each other.
 *
 * @param {string[]} current
 * @param {string[]} declaredOrder
 */
export function reorderPreservingUndeclared(current, declaredOrder) {
  const declaredSet = new Set(declaredOrder);
  const undeclaredBefore = current.filter((id) => !declaredSet.has(id));
  const declaredPresent = declaredOrder.filter((id) => current.includes(id));
  const slots = [];
  for (let i = 0; i < current.length; i++) {
    if (declaredSet.has(current[i])) slots.push(i);
  }
  if (slots.length !== declaredPresent.length) return null;
  const next = [...current];
  declaredPresent.forEach((id, index) => {
    next[slots[index]] = id;
  });
  for (const id of declaredOrder) {
    if (!next.includes(id)) next.push(id);
  }
  const undeclaredAfter = next.filter((id) => !declaredSet.has(id));
  if (undeclaredAfter.join("\0") !== undeclaredBefore.join("\0")) return null;
  const declaredAfter = next.filter((id) => declaredSet.has(id));
  const declaredWanted = declaredOrder.filter((id) => next.includes(id));
  if (declaredAfter.join("\0") !== declaredWanted.join("\0")) return null;
  return next;
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof normalizeFirewallConfig>} opts.firewall
 * @param {Record<string, unknown>[]} opts.zones
 * @param {Record<string, unknown>[]} opts.policies
 * @param {{ id: string; name: string }[]} opts.networks
 * @param {Record<string, { beforeSystemDefined?: string[]; afterSystemDefined?: string[] }>} opts.ordering
 * @param {string} [opts.controllerNetworkId]
 * @param {boolean} [opts.controllerKnown]
 * @param {string[]} [opts.localAddresses]
 * @param {boolean} opts.prune
 * @param {boolean} [opts.allowLockoutRisk]
 */
export function planFirewallSync(opts) {
  assertNatWritable(opts.firewall);
  const zoneRefs = opts.zones.map((z) => ({ id: strField(z.id), name: strField(z.name) }));
  const networkRefs = opts.networks;
  const lockout = lockoutWarnings(opts);

  /** @type {object[]} */
  const zoneCreates = [];
  /** @type {object[]} */
  const zoneUpdates = [];
  /** @type {object[]} */
  const zoneMoves = [];
  const matchedZoneIds = new Set();

  for (const declared of opts.firewall.zones) {
    const live = matchZone(declared, opts.zones);
    const networkIds = (declared.networks ?? []).map((ref) => resolveExact(networkRefs, ref, "network").id);
    if (!live) {
      if (declared.create !== true) {
        throw new Error(`Zone ${JSON.stringify(declared.name)} was not found (set create: true to create)`);
      }
      if (!declared.name) throw new Error("Create requires firewall.zones[].name");
      zoneCreates.push({ declared, body: { name: declared.name, networkIds: [] }, networkIds });
      continue;
    }
    matchedZoneIds.add(strField(live.id));
    if (isSystemFirewallItem(live) && declared.name !== undefined && declared.name !== strField(live.name)) {
      throw new Error(`Zone ${strField(live.id)} is built-in and cannot be renamed`);
    }
    const before = zoneView(live);
    const afterName = declared.name ?? before.name;
    const changes = diffDeclaredFields(
      { name: before.name },
      { name: afterName },
      declared.name !== undefined ? ["name"] : [],
    );
    if (changes.length) {
      zoneUpdates.push({
        live,
        body: { name: afterName, networkIds: before.networks },
        changes,
      });
    }
  }

  /** @type {Map<string, string>} */
  const claimed = new Map();
  for (const declared of opts.firewall.zones) {
    if (declared.networks === undefined) continue;
    const live = matchZone(declared, opts.zones);
    const zoneKey = live ? strField(live.id) : `pending:${declared.name}`;
    for (const ref of declared.networks) {
      const network = resolveExact(networkRefs, ref, "network");
      const previous = claimed.get(network.id);
      if (previous && previous !== zoneKey) {
        throw new Error(`Network ${network.name || network.id} is declared in more than one zone`);
      }
      claimed.set(network.id, zoneKey);
    }
  }
  for (const live of opts.zones) {
    const zoneId = strField(live.id);
    const declared = opts.firewall.zones.find((zone) => {
      const hit = matchZone(zone, opts.zones);
      return hit && strField(hit.id) === zoneId;
    });
    const before = zoneView(live).networks;
    let next = before.filter((id) => !claimed.has(id) || claimed.get(id) === zoneId);
    if (declared?.networks !== undefined) {
      next = declared.networks.map((ref) => resolveExact(networkRefs, ref, "network").id);
    }
    if (!sameMembers(before, next)) {
      if (!zoneMembershipWritable(live)) {
        throw new Error(
          `Zone ${strField(live.name) || zoneId} cannot change network membership (built-in and not configurable)`,
        );
      }
      const left = before.filter((id) => !next.includes(id));
      zoneMoves.push({
        live,
        name: declared?.name ?? strField(live.name),
        body: { name: declared?.name ?? strField(live.name), networkIds: next },
        from: before,
        to: next,
        left,
      });
    }
  }
  for (const created of zoneCreates) {
    if (!created.networkIds.length) continue;
    zoneMoves.push({
      live: null,
      name: created.declared.name,
      body: { name: created.declared.name, networkIds: created.networkIds },
      from: [],
      to: created.networkIds,
      left: [],
    });
  }

  const policyRefs = {
    zones: [
      ...zoneRefs,
      ...zoneCreates.map((z) => ({ id: `pending:${z.declared.name}`, name: z.declared.name })),
    ],
    networks: networkRefs,
  };

  /** @type {object[]} */
  const policyCreates = [];
  /** @type {object[]} */
  const policyUpdates = [];
  /** @type {object[]} */
  const policyUnchanged = [];
  const matchedPolicyIds = new Set();

  for (const declared of opts.firewall.policies) {
    const live = matchPolicy(declared, opts.policies);
    if (!live) {
      if (declared.create !== true) {
        throw new Error(`Policy ${JSON.stringify(declared.name)} was not found (set create: true to create)`);
      }
      if (!declared.name || !declared.action || !declared.source || !declared.destination) {
        throw new Error(`Create of policy ${JSON.stringify(declared.name)} requires name, action, source, and destination`);
      }
      const created = mergeDeclaredPolicy(
        {
          name: declared.name,
          enabled: declared.action === "allow" ? declared.enabled !== false : false,
          loggingEnabled: declared.logging === true,
          action: { type: "ALLOW", allowReturnTraffic: false },
          source: { zoneId: "" },
          destination: { zoneId: "" },
          ipProtocolScope: { ipVersion: "IPV4" },
        },
        declared,
        policyRefs,
      );
      policyCreates.push({
        declared,
        body: firewallPolicyWriteBody(created),
        enableAfterOrder: declared.action !== "allow" && declared.enabled !== false,
        view: policyView(created),
      });
      continue;
    }
    matchedPolicyIds.add(strField(live.id));
    const merged = mergeDeclaredPolicy(live, declared, policyRefs);
    if (isSystemFirewallItem(live)) {
      const beforeSystem = policyView(live);
      const afterSystem = policyView(merged);
      const systemFields = ["name", "enabled", "action", "allow_return_traffic", "source_zone", "destination_zone", "ip_version", "logging", "connection_states"].filter(
        (field) => declaredFieldPresent(declared, field),
      );
      const systemChanges = diffDeclaredFields(
        beforeSystem,
        afterSystem,
        systemFields.filter((field) => field !== "connection_states"),
      );
      if (
        systemFields.includes("connection_states") &&
        !sameMembers(beforeSystem.connection_states ?? [], afterSystem.connection_states ?? [])
      ) {
        systemChanges.push({
          field: "connection_states",
          from: beforeSystem.connection_states,
          to: afterSystem.connection_states,
        });
      }
      if (systemChanges.length) {
        throw new Error(`Policy ${strField(live.id)} is system-defined and cannot be changed`);
      }
      policyUnchanged.push({ declared, live, merged, body: firewallPolicyWriteBody(live), changes: [] });
      continue;
    }
    const before = policyView(live);
    const after = policyView(merged);
    const fields = ["name", "enabled", "action", "allow_return_traffic", "source_zone", "destination_zone", "ip_version", "logging", "connection_states"].filter(
      (field) => declaredFieldPresent(declared, field),
    );
    const changes = diffDeclaredFields(before, after, fields.filter((field) => field !== "connection_states"));
    if (fields.includes("connection_states") && !sameMembers(before.connection_states ?? [], after.connection_states ?? [])) {
      changes.push({ field: "connection_states", from: before.connection_states, to: after.connection_states });
    }
    const item = { declared, live, merged, body: firewallPolicyWriteBody(merged), changes };
    if (!changes.length) policyUnchanged.push(item);
    else policyUpdates.push(item);
  }

  assertOrderingMatchesPolicies(opts);
  const orderPlans = planOrdering(opts, policyCreates);
  const zoneMoveNotes = zoneMoveDefaultNotes(opts, zoneMoves, zoneCreates);

  const zoneDeletes = [];
  const policyDeletes = [];
  if (opts.prune) {
    if (!opts.firewall.zones.length && !opts.firewall.policies.length) {
      throw new Error("Refusing --prune: declared firewall zones and policies are empty");
    }
    for (const zone of opts.zones) {
      const id = strField(zone.id);
      if (matchedZoneIds.has(id)) continue;
      if (isSystemFirewallItem(zone)) continue;
      zoneDeletes.push(zone);
    }
    for (const policy of opts.policies) {
      const id = strField(policy.id);
      if (matchedPolicyIds.has(id)) continue;
      if (!isUserFirewallPolicy(policy)) continue;
      policyDeletes.push(policy);
    }
  }

  if (lockout.required && !opts.allowLockoutRisk) {
    throw new Error(`Firewall change may lock out access: ${lockout.reasons.join("; ")}. Pass --allow-lockout-risk to continue.`);
  }

  return {
    zoneCreates,
    zoneUpdates,
    zoneMoves,
    zoneDeletes,
    policyCreates,
    policyUpdates,
    policyUnchanged,
    policyDeletes,
    orderPlans,
    zoneMoveNotes,
    lockout,
    summary: {
      zone_create: zoneCreates.length,
      zone_update: zoneUpdates.length + zoneMoves.length,
      policy_create: policyCreates.length,
      policy_update: policyUpdates.length,
      policy_delete: policyDeletes.length,
      reorder: orderPlans.filter((p) => p.changed).length,
    },
  };
}

/**
 * @param {Record<string, unknown>} declared
 * @param {string} field
 */
/**
 * Membership lists have no order. Duplicates still count as a difference.
 * @param {unknown} left
 * @param {unknown} right
 */
function sameMembers(left, right) {
  const a = Array.isArray(left) ? left.map((value) => String(value)).sort() : [];
  const b = Array.isArray(right) ? right.map((value) => String(value)).sort() : [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * @param {Record<string, unknown>} declared
 * @param {string} field
 */
function declaredFieldPresent(declared, field) {
  if (field === "source_zone") return declared.source !== undefined;
  if (field === "destination_zone") return declared.destination !== undefined;
  if (field === "allow_return_traffic") return declared.allow_return_traffic !== undefined || declared.action !== undefined;
  if (field === "connection_states") return declared.connection_states !== undefined;
  if (field === "ip_version") return declared.ip_version !== undefined;
  return declared[field] !== undefined;
}

/**
 * @param {{ id?: string; name?: string; create?: boolean }} declared
 * @param {Record<string, unknown>[]} live
 */
function matchZone(declared, live) {
  if (declared.id) {
    const hits = live.filter((row) => strField(row.id) === declared.id);
    if (hits.length === 1) return hits[0];
    throw new Error(`Zone id ${declared.id} was not found`);
  }
  const hits = live.filter((row) => strField(row.name) === declared.name);
  if (hits.length > 1) throw new Error(`Zone name ${JSON.stringify(declared.name)} is not unique`);
  if (hits.length === 1) return hits[0];
  return null;
}

/**
 * @param {{ id?: string; name?: string }} declared
 * @param {Record<string, unknown>[]} live
 */
function matchPolicy(declared, live) {
  if (declared.id) {
    const hits = live.filter((row) => strField(row.id) === declared.id);
    if (hits.length === 1) {
      if (!isUserFirewallPolicy(hits[0])) {
        throw new Error(`Policy id ${declared.id} is not a user-defined policy`);
      }
      return hits[0];
    }
    throw new Error(`Policy id ${declared.id} was not found`);
  }
  const hits = live.filter((row) => isUserFirewallPolicy(row) && strField(row.name) === declared.name);
  if (hits.length > 1) throw new Error(`Policy name ${JSON.stringify(declared.name)} is not unique`);
  if (hits.length === 1) return hits[0];
  const other = live.filter((row) => !isUserFirewallPolicy(row) && strField(row.name) === declared.name);
  if (other.length) {
    throw new Error(`Policy ${JSON.stringify(declared.name)} matched only a non-user policy`);
  }
  return null;
}

/**
 * User-defined policy ids for a zone pair must be exactly the ordering ids.
 * @param {object} opts
 */
function assertOrderingMatchesPolicies(opts) {
  const ordering = opts.ordering ?? {};
  /** @type {Map<string, string[]>} */
  const listed = new Map();
  for (const policy of opts.policies) {
    if (!isUserFirewallPolicy(policy)) continue;
    const view = policyView(policy);
    if (!view.source_zone || !view.destination_zone || !view.id) continue;
    const key = `${view.source_zone}|${view.destination_zone}`;
    if (!listed.has(key)) listed.set(key, []);
    listed.get(key).push(view.id);
  }
  const keys = new Set([...listed.keys(), ...Object.keys(ordering)]);
  for (const key of keys) {
    const order = ordering[key];
    if (!order) throw new Error(`Firewall ordering is missing zone pair ${key}`);
    const ordered = [...(order.beforeSystemDefined ?? []), ...(order.afterSystemDefined ?? [])];
    const policies = listed.get(key) ?? [];
    const orderedSet = new Set(ordered);
    const policySet = new Set(policies);
    if (orderedSet.size !== ordered.length) throw new Error(`Firewall ordering for ${key} repeats a policy id`);
    for (const id of policies) {
      if (!orderedSet.has(id)) throw new Error(`User policy ${id} is in the policy list but not in ordering for ${key}`);
    }
    for (const id of ordered) {
      if (!policySet.has(id)) throw new Error(`Ordering for ${key} has policy ${id} that is not a user policy in the list`);
    }
  }
}

/**
 * Default actions come from SYSTEM_DEFINED policies already on the controller.
 * A zone that does not exist yet has no such rows, so its defaults cannot be known.
 * @param {object} opts
 * @param {object[]} zoneMoves
 * @param {object[]} zoneCreates
 */
function zoneMoveDefaultNotes(opts, zoneMoves, zoneCreates) {
  /** @type {string[]} */
  const notes = [];
  if (!zoneMoves.length) return notes;
  notes.push(
    "Moving a network into another zone changes which built-in default policies apply. Devices on that network could lose access to other networks, the internet, DNS, or DHCP.",
  );
  const createdNames = new Set(zoneCreates.map((item) => item.declared.name));
  for (const move of zoneMoves) {
    const zoneName = move.live ? strField(move.live.name) : move.name;
    const zoneId = move.live ? strField(move.live.id) : "";
    if (!zoneId || createdNames.has(zoneName)) {
      notes.push(
        `Zone ${zoneName} is new, so its built-in default actions cannot be known until the zone exists.`,
      );
      continue;
    }
    for (const other of opts.zones) {
      const otherId = strField(other.id);
      if (!otherId || otherId === zoneId) continue;
      notes.push(
        `Default ${zoneName} -> ${strField(other.name)}: ${defaultActionBetween(opts.policies, zoneId, otherId)}`,
      );
      notes.push(
        `Default ${strField(other.name)} -> ${zoneName}: ${defaultActionBetween(opts.policies, otherId, zoneId)}`,
      );
    }
  }
  return notes;
}

/**
 * @param {Record<string, unknown>[]} policies
 * @param {string} source
 * @param {string} destination
 */
function defaultActionBetween(policies, source, destination) {
  const hits = policies.filter((policy) => {
    if (metadataOrigin(policy) !== "SYSTEM_DEFINED") return false;
    const view = policyView(policy);
    return view.source_zone === source && view.destination_zone === destination;
  });
  if (!hits.length) return "not shown by the policy list";
  return hits
    .map((policy) => `${policyView(policy).action || "unknown"} (${strField(policy.name) || strField(policy.id)})`)
    .join(", ");
}

/**
 * @param {object} opts
 * @param {object[]} policyCreates
 */
function planOrdering(opts, policyCreates) {
  const orderRefs = opts.firewall.policyOrder.length
    ? opts.firewall.policyOrder
    : opts.firewall.policies.map((p) => p.id || p.name).filter(Boolean);
  const declaredIds = [];
  for (const ref of orderRefs) {
    const liveHits = opts.policies.filter((p) => isUserFirewallPolicy(p) && (strField(p.id) === ref || strField(p.name) === ref));
    if (liveHits.length > 1) throw new Error(`firewall.policy_order ${JSON.stringify(ref)} is not unique`);
    const live = liveHits[0];
    const created = opts.firewall.policies.find((p) => p.id === ref || p.name === ref);
    if (!live && !created) throw new Error(`firewall.policy_order ${JSON.stringify(ref)} matched nothing`);
    declaredIds.push(live ? strField(live.id) : `pending:${created.name}`);
  }
  /** @type {Map<string, { source: string; destination: string; before: string[]; after: string[] }>} */
  const pairs = new Map();
  for (const [key, order] of Object.entries(opts.ordering ?? {})) {
    const [source, destination] = key.split("|");
    pairs.set(key, {
      source,
      destination,
      before: [...(order.beforeSystemDefined ?? [])],
      after: [...(order.afterSystemDefined ?? [])],
    });
  }
  for (const created of policyCreates) {
    const source = strField(created.body.source?.zoneId);
    const destination = strField(created.body.destination?.zoneId);
    const key = `${source}|${destination}`;
    if (!pairs.has(key)) pairs.set(key, { source, destination, before: [], after: [] });
  }

  /** @type {object[]} */
  const plans = [];
  for (const pair of pairs.values()) {
    const declaredInPair = declaredIds.filter((id) => pair.before.includes(id) || pair.after.includes(id) || id.startsWith("pending:"));
    const nextBefore = reorderPreservingUndeclared(
      pair.before,
      declaredInPair.filter((id) => pair.before.includes(id) || (id.startsWith("pending:") && createPair(policyCreates, id) === `${pair.source}|${pair.destination}`)),
    );
    const nextAfter = reorderPreservingUndeclared(
      pair.after,
      declaredInPair.filter((id) => pair.after.includes(id)),
    );
    if (!nextBefore || !nextAfter) {
      throw new Error(
        `Cannot reorder zone pair ${pair.source} -> ${pair.destination} without moving undeclared policies relative to each other`,
      );
    }
    const changed = nextBefore.join("\0") !== pair.before.join("\0") || nextAfter.join("\0") !== pair.after.join("\0");
    const system = opts.policies
      .filter((p) => !isUserFirewallPolicy(p) && policyView(p).source_zone === pair.source && policyView(p).destination_zone === pair.destination)
      .sort((a, b) => (policyView(a).index ?? 0) - (policyView(b).index ?? 0))
      .map((p) => strField(p.id));
    plans.push({
      source: pair.source,
      destination: pair.destination,
      before: nextBefore,
      after: nextAfter,
      system,
      fullOrder: [...nextBefore, ...system, ...nextAfter],
      changed,
    });
  }
  return plans.filter((plan) => plan.changed || declaredIds.length);
}

/**
 * @param {object[]} creates
 * @param {string} pendingId
 */
function createPair(creates, pendingId) {
  const hit = creates.find((c) => `pending:${c.declared.name}` === pendingId);
  if (!hit) return "";
  return `${strField(hit.body.source?.zoneId)}|${strField(hit.body.destination?.zoneId)}`;
}

/**
 * Conservative lockout check. It does not prove a path stays open.
 * @param {object} opts
 */
export function lockoutWarnings(opts) {
  /** @type {string[]} */
  const reasons = [];
  const controllerNetworkId = strField(opts.controllerNetworkId);
  const controllerZone = opts.zones.find((z) => Array.isArray(z.networkIds) && controllerNetworkId && z.networkIds.includes(controllerNetworkId));
  const controllerZoneId = controllerZone ? strField(controllerZone.id) : "";
  if (!opts.controllerKnown || !controllerZoneId) {
    const risky = opts.firewall.policies.some((p) => p.action === "block" || p.action === "reject");
    const moving = opts.firewall.zones.some((z) => Array.isArray(z.networks));
    if (risky || moving) {
      reasons.push("controller zone could not be identified, so any block, reject, or zone membership change needs the flag");
    }
  }
  for (const policy of opts.firewall.policies) {
    if (policy.action !== "block" && policy.action !== "reject") continue;
    const dest = policy.destination?.zone ? String(policy.destination.zone) : "";
    const destZone = opts.zones.find((z) => strField(z.id) === dest || strField(z.name) === dest);
    if (controllerZoneId && destZone && strField(destZone.id) === controllerZoneId) {
      reasons.push(`policy ${policy.name || policy.id} is a ${policy.action} toward the controller zone`);
      if (strField(controllerZone?.name) === "Internal") {
        reasons.push(`policy ${policy.name || policy.id} is a ${policy.action} toward Internal, which contains the controller`);
      }
    }
    if (destZone && strField(destZone.name) === "Gateway") {
      reasons.push(`policy ${policy.name || policy.id} is a ${policy.action} toward the Gateway zone`);
    }
    const hdcZones = localAddressZoneIds(opts);
    if (destZone && hdcZones.has(strField(destZone.id))) {
      reasons.push(`policy ${policy.name || policy.id} is a ${policy.action} toward the zone of the machine running hdc`);
    }
    const ports = [];
    for (const endpoint of [policy.destination, policy.source]) {
      if (endpoint?.port !== undefined) ports.push(endpoint.port);
      if (Array.isArray(endpoint?.ports)) {
        for (const item of endpoint.ports) {
          if (typeof item === "number") ports.push(item);
          else if (item && typeof item === "object") {
            for (let port = item.start; port <= item.stop; port++) ports.push(port);
          }
        }
      }
    }
    const dnsOrDhcp = ports.find((port) => port === 53 || port === 67 || port === 68);
    if (dnsOrDhcp !== undefined) {
      reasons.push(`policy ${policy.name || policy.id} can block DNS or DHCP port ${dnsOrDhcp}`);
    }
  }
  for (const zone of opts.firewall.zones) {
    if (!zone.networks || !controllerNetworkId) continue;
    const wantsController = zone.networks.some((ref) => ref === controllerNetworkId || opts.networks.some((n) => n.id === controllerNetworkId && n.name === ref));
    const liveHas = opts.zones.some((z) => Array.isArray(z.networkIds) && z.networkIds.includes(controllerNetworkId) && (strField(z.id) === zone.id || strField(z.name) === zone.name));
    if (liveHas && !wantsController) reasons.push("declared zones move the controller network");
    if (!liveHas && wantsController) reasons.push("declared zones move the controller network");
  }
  const localNetworks = localAddressNetworkIds(opts);
  if (localNetworks.size) {
    for (const zone of opts.firewall.zones) {
      if (!zone.networks) continue;
      const movesLocal = [...localNetworks].some((networkId) => {
        const liveHas = opts.zones.some(
          (z) => Array.isArray(z.networkIds) && z.networkIds.includes(networkId) && (strField(z.id) === zone.id || strField(z.name) === zone.name),
        );
        const wants = zone.networks.some(
          (ref) => ref === networkId || opts.networks.some((n) => n.id === networkId && n.name === ref),
        );
        return liveHas !== wants;
      });
      if (movesLocal) reasons.push("declared zones move a network used by the machine running hdc");
    }
  }
  return { required: reasons.length > 0, reasons };
}

/**
 * @param {object} opts
 */
function localAddressNetworkIds(opts) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const address of opts.localAddresses ?? []) {
    for (const network of opts.networks ?? []) {
      const cidr = network.subnet ? parseCidr(network.subnet) : null;
      if (cidr && isIpv4(address) && ipInCidr(address, cidr)) ids.add(network.id);
    }
  }
  return ids;
}

/**
 * @param {object} opts
 */
function localAddressZoneIds(opts) {
  const networks = localAddressNetworkIds(opts);
  /** @type {Set<string>} */
  const zones = new Set();
  for (const zone of opts.zones) {
    if (Array.isArray(zone.networkIds) && zone.networkIds.some((id) => networks.has(String(id)))) {
      zones.add(strField(zone.id));
    }
  }
  return zones;
}

/**
 * @param {Record<string, unknown>} zone
 * @param {{ id: string; name: string }[]} networks
 */
export function formatZoneQueryBlock(zone, networks) {
  const view = zoneView(zone);
  const names = view.networks.map((id) => networks.find((n) => n.id === id)?.name || id);
  return [`— ${view.name}`, `  id: ${view.id}`, `  origin: ${view.origin}`, `  networks: ${names.join(", ") || "(none)"}`, ""].join("\n");
}

/**
 * @param {Record<string, unknown>} policy
 */
export function formatPolicyQueryBlock(policy) {
  const view = policyView(policy);
  return [
    `— ${view.name}`,
    `  id: ${view.id}`,
    `  origin: ${view.origin}`,
    `  index: ${view.index ?? ""}`,
    `  enabled: ${view.enabled}`,
    `  action: ${view.action}`,
    `  source_zone: ${view.source_zone}`,
    `  destination_zone: ${view.destination_zone}`,
    "",
  ].join("\n");
}

/**
 * @param {object} api
 * @param {ReturnType<typeof planFirewallSync>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void }} opts
 */
export async function applyFirewallSync(api, plan, opts) {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  /** @type {string[]} */
  const applied = [];
  /** @type {string[]} */
  const pending = [];
  const steps = [];

  for (const reason of plan.lockout.reasons) log(`WARN lockout: ${reason}`);
  for (const note of plan.zoneMoveNotes ?? []) log(`WARN zone move: ${note}`);

  const run = async (label, fn) => {
    steps.push(label);
    if (dryRun) {
      log(`dry-run: ${label}`);
      return;
    }
    await fn();
    applied.push(label);
    log(label);
  };

  try {
    for (const item of plan.zoneCreates) {
      await run(`create zone ${item.declared.name}`, () => api.createZone(item.body));
    }
    for (const item of plan.policyUpdates) {
      log(`Policy ${strField(item.live.id)}:`);
      for (const line of formatFieldChanges(item.changes)) log(line);
      await run(`update policy ${strField(item.live.id)}`, async () => {
        await api.updatePolicy(strField(item.live.id), item.body);
        const back = await api.getPolicy(strField(item.live.id));
        assertPolicyReadback(item.live, back, item.declared);
      });
    }
    for (const item of plan.policyCreates.filter((p) => p.declared.action === "allow")) {
      log(`Create policy ${item.declared.name}:`);
      for (const line of formatFieldChanges(
        Object.entries(item.view).map(([field, to]) => ({ field, from: undefined, to })),
      )) {
        log(line);
      }
      await run(`create allow policy ${item.declared.name}`, async () => {
        const created = await api.createPolicy(await resolvePendingZones(api, item.body));
        let id = strField(created && typeof created === "object" ? created.id : "");
        if (!id) {
          const hits = (await api.listPolicies()).filter(
            (row) => isUserFirewallPolicy(row) && strField(row.name) === item.declared.name,
          );
          if (hits.length !== 1) throw new Error(`created policy ${item.declared.name} was not found for readback`);
          id = strField(hits[0].id);
        }
        const back = await api.getPolicy(id);
        assertPolicyReadback(null, back, item.declared);
      });
    }
    for (const item of plan.policyCreates.filter((p) => p.declared.action !== "allow")) {
      await run(`create disabled ${item.declared.action} policy ${item.declared.name}`, async () => {
        await api.createPolicy({ ...(await resolvePendingZones(api, item.body)), enabled: false });
      });
    }
    const livePolicies = dryRun ? [] : await api.listPolicies();
    const liveZones = dryRun ? [] : await api.listZones();
    for (const item of plan.orderPlans) {
      const source = dryRun ? item.source : resolveZoneRef(item.source, liveZones);
      const destination = dryRun ? item.destination : resolveZoneRef(item.destination, liveZones);
      const before = item.before.map((id) => realPolicyId(id, livePolicies));
      const after = item.after.map((id) => realPolicyId(id, livePolicies));
      const fullOrder = item.fullOrder.map((id) => realPolicyId(id, livePolicies));
      log(`Zone pair ${source} -> ${destination} order: ${fullOrder.join(", ") || "(empty)"}`);
      if (!item.changed) {
        log(`order already matches for ${source} -> ${destination}`);
        continue;
      }
      await run(`reorder ${source} -> ${destination}`, () =>
        api.putOrdering(source, destination, {
          orderedFirewallPolicyIds: { beforeSystemDefined: before, afterSystemDefined: after },
        }),
      );
    }
    for (const item of plan.policyCreates.filter((p) => p.enableAfterOrder)) {
      await run(`enable policy ${item.declared.name}`, async () => {
        const live = (await api.listPolicies()).find((p) => isUserFirewallPolicy(p) && strField(p.name) === item.declared.name);
        if (!live) throw new Error(`created policy ${item.declared.name} was not found for enable`);
        await api.updatePolicy(strField(live.id), { ...firewallPolicyWriteBody(live), enabled: true });
      });
    }
    for (const item of plan.zoneUpdates) {
      log(`Zone ${strField(item.live.id)}:`);
      for (const line of formatFieldChanges(item.changes.filter((c) => c.field === "name"))) log(line);
      if (item.changes.some((c) => c.field === "name")) {
        await run(`rename zone ${strField(item.live.id)}`, () => api.updateZone(strField(item.live.id), item.body));
      }
    }
    const zonesAfterPolicies = dryRun ? [] : await api.listZones();
    const shrinks = plan.zoneMoves.filter((item) => item.from.some((id) => !item.to.includes(id)));
    const grows = plan.zoneMoves.filter((item) => item.to.some((id) => !item.from.includes(id)));
    for (const item of [...shrinks, ...grows.filter((item) => !shrinks.includes(item))]) {
      const zoneId = item.live ? strField(item.live.id) : resolveZoneRef(`pending:${item.name}`, zonesAfterPolicies);
      for (const networkId of item.left ?? []) {
        log(`Network ${networkId} leaves zone ${item.live ? strField(item.live.name) : item.name}`);
      }
      log(`Zone ${zoneId || item.name} networks: ${item.from.join(", ") || "(none)"} → ${item.to.join(", ") || "(none)"}`);
      await run(`move networks on zone ${zoneId || item.name}`, () => api.updateZone(zoneId, item.body));
    }
    for (const policy of plan.policyDeletes) {
      await run(`delete policy ${strField(policy.id)}`, () => api.deletePolicy(strField(policy.id)));
    }
    for (const zone of plan.zoneDeletes) {
      await run(`delete zone ${strField(zone.id)}`, () => api.deleteZone(strField(zone.id)));
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const remaining = steps.length ? `failed at ${steps[steps.length - 1]}` : "failed before any firewall write";
    return {
      ok: false,
      applied,
      pending,
      error: `${message}; applied: ${applied.join(", ") || "(none)"}; ${remaining}`,
    };
  }
  return { ok: true, applied, pending, error: "" };
}

/**
 * @param {object} api
 * @param {Record<string, unknown>} body
 */
async function resolvePendingZones(api, body) {
  const zones = await api.listZones();
  const next = cloneJson(body);
  for (const side of ["source", "destination"]) {
    const endpoint = next[side];
    if (!endpoint || typeof endpoint !== "object") continue;
    const zoneId = strField(endpoint.zoneId);
    if (!zoneId.startsWith("pending:")) continue;
    const name = zoneId.slice("pending:".length);
    const hit = zones.find((z) => strField(z.name) === name);
    if (!hit) throw new Error(`zone ${JSON.stringify(name)} was not found after create`);
    endpoint.zoneId = strField(hit.id);
  }
  return next;
}

/**
 * @param {string} id
 * @param {Record<string, unknown>[]} policies
 */
function realPolicyId(id, policies) {
  if (!id.startsWith("pending:")) return id;
  const name = id.slice("pending:".length);
  const hits = policies.filter((p) => isUserFirewallPolicy(p) && strField(p.name) === name);
  if (hits.length > 1) throw new Error(`created policy name ${JSON.stringify(name)} is not unique`);
  return hits[0] ? strField(hits[0].id) : id;
}

/**
 * @param {Record<string, unknown> | null} before
 * @param {Record<string, unknown>} after
 * @param {Record<string, unknown>} declared
 */
function assertPolicyReadback(before, after, declared) {
  if (!after || typeof after !== "object") throw new Error("readback missing policy");
  if (!isUserFirewallPolicy(after)) throw new Error("readback policy is not user-defined");
  if (declared.name !== undefined && strField(after.name) !== declared.name) throw new Error("readback mismatch: name");
  if (declared.enabled !== undefined && Boolean(after.enabled) !== declared.enabled) throw new Error("readback mismatch: enabled");
  if (before) {
    for (const field of ["description", "reportFlowEnabled"]) {
      if (JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null)) {
        throw new Error(`readback mismatch: ${field}`);
      }
    }
    if (before.connectionStateFilter === undefined && after.connectionStateFilter !== undefined) {
      throw new Error("readback mismatch: connectionStateFilter");
    }
    const beforeScope = before.ipProtocolScope && typeof before.ipProtocolScope === "object" ? before.ipProtocolScope : {};
    const afterScope = after.ipProtocolScope && typeof after.ipProtocolScope === "object" ? after.ipProtocolScope : {};
    if (beforeScope.protocolFilter === undefined && afterScope.protocolFilter !== undefined && declared.protocol === undefined) {
      throw new Error("readback mismatch: protocolFilter");
    }
  }
}

/**
 * @param {string} ref
 * @param {Record<string, unknown>[]} zones
 */
function resolveZoneRef(ref, zones) {
  if (!ref.startsWith("pending:")) return ref;
  const name = ref.slice("pending:".length);
  const hit = zones.find((zone) => strField(zone.name) === name);
  if (!hit) throw new Error(`zone ${JSON.stringify(name)} was not found after create`);
  return strField(hit.id);
}
