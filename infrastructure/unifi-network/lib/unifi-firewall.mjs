/**
 * Declared UniFi firewall zones, policies, and ordering.
 * Writes use official Integration API v1 only.
 * NAT DNS redirect is not in that API, so a declared redirect is validated and then refused before any write.
 */

import { cloneJson, diffDeclaredFields, formatFieldChanges, mergeDeclaredFields } from "./unifi-declared-diff.mjs";
import { ipInCidr, isIpv4, parseCidr, strField } from "./unifi-netaddr.mjs";
import { metadataOrigin } from "./unifi-prune-guard.mjs";
import { pollReadback, readbackPollOptions } from "./unifi-readback.mjs";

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
    if (policy.action === "block" || policy.action === "reject") {
      throw new Error(`firewall.policies[${label}].allow_return_traffic is only valid on an allow rule`);
    }
    policy.allow_return_traffic = row.allow_return_traffic;
  }
  if (row.source !== undefined) policy.source = normalizeEndpoint(row.source, `${label}.source`);
  if (row.destination !== undefined) policy.destination = normalizeEndpoint(row.destination, `${label}.destination`);
  if (row.protocol !== undefined) {
    if (row.protocol === null) policy.protocol = null;
    else {
      const protocol = strField(row.protocol).toLowerCase();
      if (!PROTOCOLS.has(protocol)) throw new Error(`firewall.policies[${label}].protocol must be tcp, udp, tcp_udp, or icmp`);
      policy.protocol = protocol;
    }
  }
  if (row.match_opposite !== undefined) {
    if (typeof row.match_opposite !== "boolean") {
      throw new Error(`firewall.policies[${label}].match_opposite must be a boolean`);
    }
    policy.match_opposite = row.match_opposite;
  }
  if (row.ip_version !== undefined) {
    const version = strField(row.ip_version).toLowerCase();
    if (!IP_VERSIONS.has(version)) throw new Error(`firewall.policies[${label}].ip_version must be ipv4, ipv6, or ipv4_and_ipv6`);
    policy.ip_version = version;
  }
  if (row.connection_states !== undefined) {
    if (row.connection_states === null) policy.connection_states = null;
    else if (!Array.isArray(row.connection_states) || !row.connection_states.length) {
      throw new Error(`firewall.policies[${label}].connection_states must be a non-empty array`);
    } else {
      policy.connection_states = row.connection_states.map((s) => {
        const state = strField(s).toUpperCase();
        if (!STATES.has(state)) throw new Error(`firewall.policies[${label}].connection_states has unknown state ${state}`);
        return state;
      });
    }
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
  /** @type {{ zone: string; network?: string | null; ip?: string | null; subnet?: string | null; port?: number | null; ports?: ({ start: number; stop: number } | number)[] | null; match_opposite?: boolean }} */
  const endpoint = { zone };
  if (row.network !== undefined) endpoint.network = row.network === null ? null : strField(row.network);
  if (row.ip !== undefined) {
    if (row.ip === null) endpoint.ip = null;
    else {
      endpoint.ip = strField(row.ip);
      if (!isIpv4(endpoint.ip)) throw new Error(`firewall.policies ${label}.ip must be a valid IPv4 address`);
    }
  }
  if (row.subnet !== undefined) {
    if (row.subnet === null) endpoint.subnet = null;
    else {
      const cidr = parseCidr(strField(row.subnet));
      if (!cidr) throw new Error(`firewall.policies ${label}.subnet must be a valid IPv4 CIDR`);
      endpoint.subnet = cidr.cidr;
    }
  }
  if (row.ip && row.subnet) throw new Error(`firewall.policies ${label} cannot set both ip and subnet`);
  if (row.network && (row.ip || row.subnet)) {
    throw new Error(`firewall.policies ${label} cannot set network together with ip or subnet`);
  }
  if (row.port !== undefined && row.ports !== undefined) {
    throw new Error(`firewall.policies ${label} cannot set both port and ports`);
  }
  if (row.port !== undefined) {
    endpoint.port = row.port === null ? null : requirePort(row.port, `firewall.policies ${label}.port`);
  }
  if (row.ports !== undefined) {
    if (row.ports === null) endpoint.ports = null;
    else {
      if (!Array.isArray(row.ports) || !row.ports.length) {
        throw new Error(`firewall.policies ${label}.ports must be a non-empty array`);
      }
      endpoint.ports = row.ports.map((item, i) => normalizePortItem(item, `firewall.policies ${label}.ports[${i}]`));
    }
  }
  if (row.match_opposite !== undefined) {
    if (typeof row.match_opposite !== "boolean") {
      throw new Error(`firewall.policies ${label}.match_opposite must be a boolean`);
    }
    endpoint.match_opposite = row.match_opposite;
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
  if (body.action) body.action = actionWriteBody(body.action);
  return body;
}

/**
 * ALLOW writes require allowReturnTraffic. BLOCK and REJECT accept only type.
 * @param {unknown} action
 */
function actionWriteBody(action) {
  if (!isObject(action)) return action;
  const row = /** @type {Record<string, unknown>} */ (action);
  const type = strField(row.type).toUpperCase();
  if (type === "ALLOW") {
    return { type: "ALLOW", allowReturnTraffic: row.allowReturnTraffic === true };
  }
  return { type };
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
  if (declared.connection_states !== undefined && declared.connection_states !== null) {
    overlay.connectionStateFilter = [...new Set(declared.connection_states)];
  }
  if (declared.action !== undefined || declared.allow_return_traffic !== undefined) {
    const current = isObject(live.action) ? /** @type {Record<string, unknown>} */ (live.action) : { type: "ALLOW" };
    const currentType = strField(current.type).toLowerCase() || "allow";
    const action = String(declared.action ?? currentType).toLowerCase();
    if (action !== "allow" && declared.allow_return_traffic !== undefined) {
      throw new Error("allow_return_traffic is only valid on an allow rule");
    }
    if (action === "allow") {
      let allowReturn = declared.allow_return_traffic;
      if (allowReturn === undefined) {
        if (currentType === "allow" && typeof current.allowReturnTraffic === "boolean") allowReturn = current.allowReturnTraffic;
        else {
          throw new Error("Changing a policy to allow requires allow_return_traffic");
        }
      }
      overlay.action = { type: "ALLOW", allowReturnTraffic: allowReturn };
    } else {
      overlay.action = { type: action.toUpperCase() };
    }
  }
  if (declared.source !== undefined) overlay.source = endpointBody(declared.source, refs, live.source);
  if (declared.destination !== undefined) overlay.destination = endpointBody(declared.destination, refs, live.destination);
  if (declared.protocol !== undefined || declared.ip_version !== undefined || declared.match_opposite !== undefined) {
    overlay.ipProtocolScope = protocolScope(declared, live.ipProtocolScope);
  }
  const merged = mergeDeclaredFields(live, overlay);
  if (overlay.action) merged.action = overlay.action;
  if (declared.source !== undefined) merged.source = overlay.source;
  if (declared.destination !== undefined) merged.destination = overlay.destination;
  if (declared.protocol !== undefined || declared.ip_version !== undefined || declared.match_opposite !== undefined) {
    merged.ipProtocolScope = overlay.ipProtocolScope;
  }
  if (declared.connection_states === null) delete merged.connectionStateFilter;
  if (declared.protocol === null && isObject(merged.ipProtocolScope)) {
    delete /** @type {Record<string, unknown>} */ (merged.ipProtocolScope).protocolFilter;
  }
  return merged;
}

/**
 * @param {{ zone: string; network?: string; ip?: string; subnet?: string; port?: number }} endpoint
 * @param {{ zones: { id: string; name: string }[]; networks: { id: string; name: string }[] }} refs
 * @param {unknown} liveEndpoint
 */
function endpointBody(endpoint, refs, liveEndpoint) {
  const zone = resolveExact(refs.zones, endpoint.zone, "zone");
  const live = isObject(liveEndpoint) ? /** @type {Record<string, unknown>} */ (cloneJson(liveEndpoint)) : {};
  const liveFilter = live.trafficFilter;
  if (liveFilter !== undefined) assertKnownTrafficFilter(liveFilter, endpoint.zone);
  const liveParts = splitTrafficFilter(liveFilter);
  const addressDeclared = endpoint.network !== undefined || endpoint.ip !== undefined || endpoint.subnet !== undefined;
  const portsDeclared = endpoint.port !== undefined || endpoint.ports !== undefined;
  if (liveParts.address && !addressDeclared) {
    throw new Error(
      `Policy ${endpoint.zone} keeps a live address filter that the config omitted. Restate network, ip, or subnet, or set that field to null to clear it.`,
    );
  }
  if (liveParts.ports && !portsDeclared) {
    throw new Error(
      `Policy ${endpoint.zone} keeps a live port filter that the config omitted. Restate port or ports, or set ports to null to clear it.`,
    );
  }

  let address = liveParts.address;
  if (endpoint.network === null || endpoint.ip === null || endpoint.subnet === null) address = null;
  else if (endpoint.network) {
    const network = resolveExact(refs.networks, endpoint.network, "network");
    address = {
      kind: "network",
      matchOpposite: endpoint.match_opposite ?? liveParts.address?.matchOpposite ?? false,
      networkIds: [network.id],
    };
  } else if (endpoint.ip || endpoint.subnet) {
    address = {
      kind: "ip",
      matchOpposite: endpoint.match_opposite ?? liveParts.address?.matchOpposite ?? false,
      items: [endpoint.subnet ? { type: "SUBNET", value: endpoint.subnet } : { type: "IP_ADDRESS", value: endpoint.ip }],
    };
  } else if (address && endpoint.match_opposite !== undefined) {
    address = { ...address, matchOpposite: endpoint.match_opposite };
  }

  let ports = liveParts.ports;
  if (endpoint.port === null || endpoint.ports === null) ports = null;
  else if (portsDeclared) {
    ports = portFilterBody(endpoint);
    if (ports && endpoint.match_opposite !== undefined) ports.matchOpposite = endpoint.match_opposite;
    else if (ports && liveParts.ports) ports.matchOpposite = liveParts.ports.matchOpposite === true;
  } else if (ports && endpoint.match_opposite !== undefined) {
    ports = { ...ports, matchOpposite: endpoint.match_opposite };
  }

  /** @type {Record<string, unknown>} */
  const body = { zoneId: zone.id };
  const trafficFilter = joinTrafficFilter(address, ports);
  if (trafficFilter) body.trafficFilter = trafficFilter;
  return body;
}

/**
 * @param {unknown} filter
 * @param {string} side
 */
function assertKnownTrafficFilter(filter, side) {
  if (!isObject(filter)) throw new Error(`Policy side ${side} has a traffic filter the code does not understand`);
  const row = /** @type {Record<string, unknown>} */ (filter);
  const type = strField(row.type);
  if (type !== "PORT" && type !== "IP_ADDRESS" && type !== "NETWORK") {
    throw new Error(`Policy side ${side} has traffic filter type ${JSON.stringify(type)} that the code does not understand`);
  }
  if (type === "PORT" && !isObject(row.portFilter)) {
    throw new Error(`Policy side ${side} has a port filter the code does not understand`);
  }
  if (type === "IP_ADDRESS") {
    const ipFilter = row.ipAddressFilter;
    if (!isObject(ipFilter) || strField(/** @type {Record<string, unknown>} */ (ipFilter).type) !== "IP_ADDRESSES") {
      throw new Error(`Policy side ${side} has an IP filter the code does not understand`);
    }
    const items = /** @type {Record<string, unknown>} */ (ipFilter).items;
    if (!Array.isArray(items) || items.some((item) => !knownIpItem(item))) {
      throw new Error(`Policy side ${side} has an IP item the code does not understand`);
    }
  }
  if (type === "NETWORK" && !isObject(row.networkFilter)) {
    throw new Error(`Policy side ${side} has a network filter the code does not understand`);
  }
  if (row.portFilter !== undefined) {
    const portFilter = row.portFilter;
    if (!isObject(portFilter) || strField(/** @type {Record<string, unknown>} */ (portFilter).type) !== "PORTS") {
      throw new Error(`Policy side ${side} has a port filter the code does not understand`);
    }
    const items = /** @type {Record<string, unknown>} */ (portFilter).items;
    if (!Array.isArray(items) || items.some((item) => !knownPortItem(item))) {
      throw new Error(`Policy side ${side} has a port item the code does not understand`);
    }
  }
}

/**
 * @param {unknown} item
 */
function knownIpItem(item) {
  if (!isObject(item)) return false;
  const type = strField(/** @type {Record<string, unknown>} */ (item).type);
  return type === "IP_ADDRESS" || type === "SUBNET";
}

/**
 * @param {unknown} item
 */
function knownPortItem(item) {
  if (!isObject(item)) return false;
  const type = strField(/** @type {Record<string, unknown>} */ (item).type);
  return type === "PORT_NUMBER" || type === "PORT_NUMBER_RANGE";
}

/**
 * @param {unknown} filter
 */
function splitTrafficFilter(filter) {
  if (!isObject(filter)) return { address: null, ports: null };
  const row = /** @type {Record<string, unknown>} */ (filter);
  const type = strField(row.type);
  /** @type {Record<string, unknown> | null} */
  let address = null;
  if (type === "NETWORK" && isObject(row.networkFilter)) {
    const network = /** @type {Record<string, unknown>} */ (row.networkFilter);
    address = {
      kind: "network",
      matchOpposite: network.matchOpposite === true,
      networkIds: Array.isArray(network.networkIds) ? network.networkIds.map((id) => String(id)) : [],
    };
  } else if (type === "IP_ADDRESS" && isObject(row.ipAddressFilter)) {
    const ipFilter = /** @type {Record<string, unknown>} */ (row.ipAddressFilter);
    address = {
      kind: "ip",
      matchOpposite: ipFilter.matchOpposite === true,
      items: Array.isArray(ipFilter.items) ? ipFilter.items : [],
    };
  }
  const ports = isObject(row.portFilter) ? /** @type {Record<string, unknown>} */ (cloneJson(row.portFilter)) : null;
  return { address, ports };
}

/**
 * @param {Record<string, unknown> | null} address
 * @param {Record<string, unknown> | null} ports
 */
function joinTrafficFilter(address, ports) {
  if (address?.kind === "network") {
    return {
      type: "NETWORK",
      networkFilter: { matchOpposite: address.matchOpposite === true, networkIds: address.networkIds },
      ...(ports ? { portFilter: ports } : {}),
    };
  }
  if (address?.kind === "ip") {
    return {
      type: "IP_ADDRESS",
      ipAddressFilter: { type: "IP_ADDRESSES", matchOpposite: address.matchOpposite === true, items: address.items },
      ...(ports ? { portFilter: ports } : {}),
    };
  }
  if (ports) return { type: "PORT", portFilter: ports };
  return null;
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
    if (live.protocolFilter) assertKnownProtocolFilter(live.protocolFilter);
    const protocol = String(declared.protocol).toLowerCase();
    const liveFilter = isObject(live.protocolFilter) ? /** @type {Record<string, unknown>} */ (live.protocolFilter) : {};
    const matchOpposite =
      declared.match_opposite !== undefined ? declared.match_opposite : liveFilter.matchOpposite === true;
    if (protocol === "tcp_udp") {
      scope.protocolFilter = { type: "PRESET", preset: { name: "TCP_UDP" } };
    } else {
      scope.protocolFilter = {
        type: "NAMED_PROTOCOL",
        matchOpposite,
        protocol: { name: protocolWriteName(protocol, ipVersion) },
      };
    }
  } else if (declared.protocol === null) {
    // Cleared below by deleting protocolFilter.
  } else if (live.protocolFilter) {
    scope.protocolFilter = cloneJson(live.protocolFilter);
    if (declared.match_opposite !== undefined && isObject(scope.protocolFilter)) {
      assertKnownProtocolFilter(scope.protocolFilter);
      /** @type {Record<string, unknown>} */ (scope.protocolFilter).matchOpposite = declared.match_opposite;
    }
  }
  return scope;
}

/**
 * OpenAPI named-protocol maps: IPv4 uses ICMP, IPv6 uses ICMPV6, dual-stack has neither.
 * Writes keep the uppercase names accepted by the live 11.1.65 controller.
 * @param {string} protocol
 * @param {string} ipVersion
 */
function protocolWriteName(protocol, ipVersion) {
  if (protocol === "tcp") return "TCP";
  if (protocol === "udp") return "UDP";
  if (protocol === "icmp") {
    if (ipVersion === "IPV6") return "ICMPV6";
    if (ipVersion === "IPV4_AND_IPV6") {
      throw new Error("protocol icmp is not valid for ip_version ipv4_and_ipv6");
    }
    return "ICMP";
  }
  throw new Error(`protocol ${JSON.stringify(protocol)} cannot be written`);
}

/**
 * @param {unknown} filter
 */
function assertKnownProtocolFilter(filter) {
  if (!isObject(filter)) throw new Error("Policy protocol filter is not an object the code understands");
  const row = /** @type {Record<string, unknown>} */ (filter);
  const type = strField(row.type);
  if (type === "NAMED_PROTOCOL") {
    const protocol = isObject(row.protocol) ? strField(/** @type {Record<string, unknown>} */ (row.protocol).name) : "";
    if (!protocol) throw new Error("Policy protocol filter has no protocol name the code understands");
    return;
  }
  if (type === "PRESET") {
    const preset = isObject(row.preset) ? strField(/** @type {Record<string, unknown>} */ (row.preset).name) : "";
    if (preset.toUpperCase() !== "TCP_UDP") {
      throw new Error(`Policy protocol preset ${JSON.stringify(preset)} is not understood`);
    }
    return;
  }
  throw new Error(`Policy protocol filter type ${JSON.stringify(type)} is not understood`);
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
      const body = firewallPolicyWriteBody(created);
      assertFirewallPolicyWriteBody(body);
      policyCreates.push({
        declared,
        body,
        enableAfterOrder: declared.action !== "allow" && declared.enabled !== false,
        view: policyView(created),
      });
      continue;
    }
    matchedPolicyIds.add(strField(live.id));
    if (declared.allow_return_traffic !== undefined && policyView(live).action !== "allow" && declared.action !== "allow") {
      throw new Error(`Policy ${strField(live.name) || strField(live.id)}: allow_return_traffic is only valid on an allow rule`);
    }
    const merged = mergeDeclaredPolicy(live, declared, policyRefs);
    const changes = policyFieldChanges(live, merged, declared);
    if (isSystemFirewallItem(live)) {
      if (changes.length) {
        throw new Error(`Policy ${strField(live.id)} is system-defined and cannot be changed`);
      }
      policyUnchanged.push({ declared, live, merged, body: firewallPolicyWriteBody(live), changes: [] });
      continue;
    }
    const body = firewallPolicyWriteBody(merged);
    assertFirewallPolicyWriteBody(body);
    const item = {
      declared,
      live,
      merged,
      body,
      changes,
      widen: allowRuleWidened(live, merged, changes),
      omittedFilterWarnings: omittedFilterWarnings(live, declared),
    };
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
    networks: opts.networks,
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
/**
 * Compare every declared policy field after normalising order, duplicates, case, and numeric strings.
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown>} merged
 * @param {Record<string, unknown>} declared
 */
function policyFieldChanges(live, merged, declared) {
  const before = policyCompareView(live);
  const after = policyCompareView(merged);
  /** @type {string[]} */
  const fields = [];
  if (declared.name !== undefined) fields.push("name");
  if (declared.enabled !== undefined) fields.push("enabled");
  if (declared.action !== undefined) fields.push("action");
  if (
    (declared.allow_return_traffic !== undefined || declared.action !== undefined) &&
    after.action === "allow" &&
    before.action === "allow"
  ) {
    fields.push("allow_return_traffic");
  }
  if (declared.logging !== undefined) fields.push("logging");
  if (declared.ip_version !== undefined) fields.push("ip_version");
  if (declared.protocol !== undefined || declared.match_opposite !== undefined) {
    fields.push("protocol", "protocol_match_opposite");
  }
  if (declared.connection_states !== undefined) fields.push("connection_states");
  if (declared.source !== undefined) fields.push("source_zone", "source_filter");
  if (declared.destination !== undefined) fields.push("destination_zone", "destination_filter");
  /** @type {{ field: string; from: unknown; to: unknown }[]} */
  const changes = [];
  for (const field of fields) {
    if (before[field] !== after[field]) changes.push({ field, from: before[field], to: after[field] });
  }
  return changes;
}

/**
 * @param {Record<string, unknown>} live
 */
function policyCompareView(live) {
  const view = policyView(live);
  const scope = isObject(live.ipProtocolScope) ? /** @type {Record<string, unknown>} */ (live.ipProtocolScope) : {};
  const filter = isObject(scope.protocolFilter) ? /** @type {Record<string, unknown>} */ (scope.protocolFilter) : null;
  let protocol = "";
  let protocolMatch = "";
  if (filter) {
    if (strField(filter.type) === "PRESET") {
      const preset = isObject(filter.preset) ? strField(/** @type {Record<string, unknown>} */ (filter.preset).name) : "";
      protocol = preset.toUpperCase() === "TCP_UDP" ? "tcp_udp" : preset.toLowerCase();
    } else if (strField(filter.type) === "NAMED_PROTOCOL") {
      const name = isObject(filter.protocol) ? strField(/** @type {Record<string, unknown>} */ (filter.protocol).name) : "";
      protocol = name.toLowerCase() === "icmpv6" ? "icmp" : name.toLowerCase();
      protocolMatch = filter.matchOpposite === true ? "true" : filter.matchOpposite === false ? "false" : "";
    } else {
      protocol = strField(filter.type).toLowerCase();
    }
  }
  const action = isObject(live.action) ? /** @type {Record<string, unknown>} */ (live.action) : {};
  return {
    name: view.name,
    enabled: typeof live.enabled === "boolean" ? live.enabled : "unset",
    action: view.action,
    allow_return_traffic: typeof action.allowReturnTraffic === "boolean" ? action.allowReturnTraffic : "unset",
    logging: typeof live.loggingEnabled === "boolean" ? live.loggingEnabled : "unset",
    ip_version: view.ip_version,
    protocol,
    protocol_match_opposite: protocolMatch,
    connection_states: canonicalStates(live.connectionStateFilter),
    source_zone: view.source_zone,
    destination_zone: view.destination_zone,
    source_filter: canonicalEndpointFilter(live.source),
    destination_filter: canonicalEndpointFilter(live.destination),
  };
}

/**
 * @param {unknown} states
 */
function canonicalStates(states) {
  if (!Array.isArray(states) || !states.length) return "";
  return [...new Set(states.map((state) => String(state).toUpperCase()))].sort().join(",");
}

/**
 * @param {unknown} endpoint
 */
function canonicalEndpointFilter(endpoint) {
  if (!isObject(endpoint)) return "";
  const filter = /** @type {Record<string, unknown>} */ (endpoint).trafficFilter;
  if (filter === undefined) return "";
  if (!isObject(filter)) return "unknown";
  const row = /** @type {Record<string, unknown>} */ (filter);
  const type = strField(row.type);
  const parts = [];
  if (type === "NETWORK" && isObject(row.networkFilter)) {
    const network = /** @type {Record<string, unknown>} */ (row.networkFilter);
    const ids = Array.isArray(network.networkIds) ? [...new Set(network.networkIds.map((id) => String(id)))].sort() : [];
    parts.push(`network:${matchFlag(network.matchOpposite)}${ids.join(",")}`);
  } else if (type === "IP_ADDRESS" && isObject(row.ipAddressFilter)) {
    const ipFilter = /** @type {Record<string, unknown>} */ (row.ipAddressFilter);
    const items = Array.isArray(ipFilter.items) ? ipFilter.items.map((item) => canonicalIpItem(item)).sort() : [];
    parts.push(`ip:${matchFlag(ipFilter.matchOpposite)}${[...new Set(items)].join(",")}`);
  } else if (type !== "PORT") {
    parts.push(`type:${type || "unknown"}`);
  }
  if (isObject(row.portFilter)) {
    const portFilter = /** @type {Record<string, unknown>} */ (row.portFilter);
    const items = Array.isArray(portFilter.items) ? portFilter.items.map((item) => canonicalPortItem(item)).sort() : [];
    parts.push(`ports:${matchFlag(portFilter.matchOpposite)}${[...new Set(items)].join(",")}`);
  }
  return parts.join("|");
}

/**
 * @param {unknown} item
 */
function canonicalIpItem(item) {
  if (!isObject(item)) return String(item);
  const row = /** @type {Record<string, unknown>} */ (item);
  return `${strField(row.type)}:${strField(row.value)}`;
}

/**
 * @param {unknown} item
 */
/**
 * Required matchOpposite is compared as written. An absent value is not treated as false.
 * @param {unknown} value
 */
function matchFlag(value) {
  if (value === true) return "not:";
  if (value === false) return "";
  return "unset:";
}

/**
 * @param {unknown} item
 */
function canonicalPortItem(item) {
  if (!isObject(item)) return String(item);
  const row = /** @type {Record<string, unknown>} */ (item);
  if (strField(row.type) === "PORT_NUMBER_RANGE") return `range:${Number(row.start)}-${Number(row.stop)}`;
  if (strField(row.type) === "PORT_NUMBER") return `port:${Number(row.value)}`;
  return `${strField(row.type)}`;
}

/**
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown>} merged
 * @param {{ field: string }[]} changes
 */
function allowRuleWidened(live, merged, changes) {
  if (!changes.length) return false;
  const next = policyCompareView(merged);
  if (next.action !== "allow" || next.enabled !== true) return false;
  const before = policyCompareView(live);
  if (before.enabled !== true || before.action !== "allow") return true;
  if (filterWider(before.source_filter, next.source_filter) || filterWider(before.destination_filter, next.destination_filter)) {
    return true;
  }
  if (before.protocol && !next.protocol) return true;
  if (before.connection_states && !next.connection_states) return true;
  if (before.allow_return_traffic !== true && next.allow_return_traffic === true) return true;
  if (before.ip_version === "ipv4" && next.ip_version !== "ipv4") return true;
  if (before.ip_version === "ipv6" && next.ip_version === "ipv4_and_ipv6") return true;
  return changes.some((change) => change.field === "source_zone" || change.field === "destination_zone");
}

/**
 * A missing filter is wider than any present filter. Dropping items is wider. Adding matchOpposite is wider.
 * @param {string} before
 * @param {string} after
 */
function filterWider(before, after) {
  if (before && !after) return true;
  if (!before || !after || before === after) return false;
  if (!before.includes("not:") && after.includes("not:")) return true;
  const beforeItems = new Set(before.split(/[:,|]/).filter(Boolean));
  return after.split(/[:,|]/).filter(Boolean).some((item) => !beforeItems.has(item));
}

/**
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown>} declared
 */
function omittedFilterWarnings(live, declared) {
  /** @type {string[]} */
  const warnings = [];
  const name = strField(declared.name) || strField(live.name) || strField(live.id);
  if (declared.source === undefined && canonicalEndpointFilter(live.source)) {
    warnings.push(`Policy ${name} has a live source filter and the config does not declare source; the live filter is kept`);
  }
  if (declared.destination === undefined && canonicalEndpointFilter(live.destination)) {
    warnings.push(`Policy ${name} has a live destination filter and the config does not declare destination; the live filter is kept`);
  }
  const scope = isObject(live.ipProtocolScope) ? live.ipProtocolScope : {};
  if (declared.protocol === undefined && isObject(scope) && /** @type {Record<string, unknown>} */ (scope).protocolFilter) {
    warnings.push(`Policy ${name} has a live protocol filter and the config does not declare protocol; the live filter is kept`);
  }
  if (declared.connection_states === undefined && Array.isArray(live.connectionStateFilter) && live.connectionStateFilter.length) {
    warnings.push(`Policy ${name} has live connection states and the config does not declare connection_states; the live states are kept`);
  }
  return warnings;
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
 * @param {{ dryRun?: boolean; log?: (line: string) => void; readbackDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> }} opts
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
    try {
      await fn();
    } catch (e) {
      if (e && typeof e === "object" && "readbackUnconfirmed" in e && e.readbackUnconfirmed) {
        applied.push(label);
        log(`applied, readback not confirmed: ${label}`);
      }
      throw e;
    }
    applied.push(label);
    log(label);
  };

  const confirmPolicy = async (id, live, declared) => {
    const polled = await pollReadback({
      ...readbackPollOptions(opts),
      read: () => api.getPolicy(id),
      problem: (back) => {
        try {
          assertPolicyReadback(live, back, declared, zonesForReadback, plan.networks ?? []);
          return "";
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      },
    });
    if (!polled.ok) {
      const error = new Error(`${polled.error}; applied, readback not confirmed`);
      error.readbackUnconfirmed = true;
      throw error;
    }
  };

  const findCreatedPolicy = async (name, missingMessage) => {
    const polled = await pollReadback({
      ...readbackPollOptions(opts),
      read: async () =>
        (await api.listPolicies()).filter((row) => isUserFirewallPolicy(row) && strField(row.name) === name),
      problem: (hits) => (hits.length === 1 ? "" : missingMessage),
    });
    if (!polled.ok || !polled.value || polled.value.length !== 1) {
      const error = new Error(`${missingMessage}; applied, readback not confirmed`);
      error.readbackUnconfirmed = true;
      throw error;
    }
    return polled.value[0];
  };
  /** @type {Record<string, unknown>[]} */
  let zonesForReadback = [];

  try {
    for (const item of [...plan.policyCreates, ...plan.policyUpdates]) {
      assertFirewallPolicyWriteBody(item.body);
    }
    for (const item of plan.zoneCreates) {
      await run(`create zone ${item.declared.name}`, () => api.createZone(item.body));
    }
    for (const item of [...plan.policyUpdates, ...plan.policyUnchanged]) {
      for (const warning of item.omittedFilterWarnings ?? []) log(`WARN filter: ${warning}`);
    }
    for (const item of plan.policyUpdates) {
      log(`Policy ${strField(item.live.id)}:`);
      for (const line of formatFieldChanges(item.changes)) log(line);
      if (item.widen) log("WARN widen: this change widens an enabled allow rule");
      await run(`update policy ${strField(item.live.id)}`, async () => {
        assertFirewallPolicyWriteBody(item.body);
        await api.updatePolicy(strField(item.live.id), item.body);
        zonesForReadback = await api.listZones();
        await confirmPolicy(strField(item.live.id), item.live, item.declared);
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
        const payload = await resolvePendingZones(api, item.body);
        assertFirewallPolicyWriteBody(payload);
        const created = await api.createPolicy(payload);
        let id = strField(created && typeof created === "object" ? created.id : "");
        if (!id) {
          const found = await findCreatedPolicy(
            item.declared.name,
            `created policy ${item.declared.name} was not found for readback`,
          );
          id = strField(found.id);
        }
        zonesForReadback = await api.listZones();
        await confirmPolicy(id, null, item.declared);
      });
    }
    for (const item of plan.policyCreates.filter((p) => p.declared.action !== "allow")) {
      await run(`create disabled ${item.declared.action} policy ${item.declared.name}`, async () => {
        const payload = { ...(await resolvePendingZones(api, item.body)), enabled: false };
        assertFirewallPolicyWriteBody(payload);
        const created = await api.createPolicy(payload);
        const id = strField(created && typeof created === "object" ? created.id : "");
        if (!id) throw new Error(`created policy ${item.declared.name} returned no id`);
        zonesForReadback = await api.listZones();
        await confirmPolicy(id, null, { ...item.declared, enabled: false });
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
        const live = await findCreatedPolicy(
          item.declared.name,
          `created policy ${item.declared.name} was not found for enable`,
        );
        const enableBody = { ...firewallPolicyWriteBody(live), enabled: true };
        assertFirewallPolicyWriteBody(enableBody);
        await api.updatePolicy(strField(live.id), enableBody);
        zonesForReadback = await api.listZones();
        await confirmPolicy(strField(live.id), live, { ...item.declared, enabled: true });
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
function assertPolicyReadback(before, after, declared, zones = [], networks = []) {
  if (!after || typeof after !== "object") throw new Error("readback missing policy");
  if (!isUserFirewallPolicy(after)) throw new Error("readback policy is not user-defined");
  const view = policyCompareView(after);
  if (declared.name !== undefined && view.name !== declared.name) throw new Error("readback mismatch: name");
  if (declared.enabled !== undefined && view.enabled !== declared.enabled) throw new Error("readback mismatch: enabled");
  if (declared.action !== undefined && view.action !== declared.action) throw new Error("readback mismatch: action");
  if (
    declared.allow_return_traffic !== undefined &&
    view.action === "allow" &&
    view.allow_return_traffic !== declared.allow_return_traffic
  ) {
    throw new Error("readback mismatch: allow_return_traffic");
  }
  if (declared.logging !== undefined && view.logging !== declared.logging) throw new Error("readback mismatch: logging");
  if (declared.ip_version !== undefined && view.ip_version !== declared.ip_version) throw new Error("readback mismatch: ip_version");
  if (declared.protocol !== undefined) {
    const want = declared.protocol === null ? "" : declared.protocol;
    if (view.protocol !== want) throw new Error("readback mismatch: protocol");
  }
  if (declared.match_opposite !== undefined && view.protocol_match_opposite !== String(declared.match_opposite)) {
    throw new Error("readback mismatch: match_opposite");
  }
  if (declared.connection_states !== undefined) {
    const want = declared.connection_states === null ? "" : canonicalStates(declared.connection_states);
    if (view.connection_states !== want) throw new Error("readback mismatch: connection_states");
  }
  const refs = {
    zones: zones.map((zone) => ({ id: strField(zone.id), name: strField(zone.name) })),
    networks: networks.map((network) => ({ id: strField(network.id), name: strField(network.name) })),
  };
  if (declared.source !== undefined) assertEndpointReadback("source", after.source, declared.source, refs);
  if (declared.destination !== undefined) assertEndpointReadback("destination", after.destination, declared.destination, refs);
  if (before) {
    for (const field of ["description", "reportFlowEnabled"]) {
      if (JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null)) {
        throw new Error(`readback mismatch: ${field}`);
      }
    }
    if (before.connectionStateFilter === undefined && after.connectionStateFilter !== undefined && declared.connection_states === undefined) {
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
 * @param {string} side
 * @param {unknown} liveEndpoint
 * @param {Record<string, unknown>} declared
 * @param {{ zones: { id: string; name: string }[]; networks: { id: string; name: string }[] }} refs
 */
function assertEndpointReadback(side, liveEndpoint, declared, refs) {
  const live = isObject(liveEndpoint) ? /** @type {Record<string, unknown>} */ (liveEndpoint) : {};
  const zone = resolveExact(refs.zones, String(declared.zone ?? ""), "zone");
  if (strField(live.zoneId) !== zone.id) throw new Error(`readback mismatch: ${side} zone`);
  const expected = endpointBody(declared, refs, liveEndpoint);
  if (canonicalEndpointFilter(live) !== canonicalEndpointFilter(expected)) {
    throw new Error(`readback mismatch: ${side} filter`);
  }
}

const POLICY_WRITE_KEY_SET = new Set(POLICY_WRITE_KEYS);
const CONNECTION_STATES = new Set(["NEW", "INVALID", "ESTABLISHED", "RELATED"]);
const IPV4_PROTOCOLS = new Set(["TCP", "UDP", "ICMP"]);
const IPV6_PROTOCOLS = new Set(["TCP", "UDP", "ICMPV6"]);
const DUAL_PROTOCOLS = new Set(["TCP", "UDP"]);

/**
 * Reject a policy write body the UniFi 11.1.65 create/update schema would refuse.
 * Unknown properties are rejected per action, filter, port, IP, protocol, and scope variant.
 * @param {unknown} body
 */
export function assertFirewallPolicyWriteBody(body) {
  if (!isObject(body)) throw new Error("Firewall policy write body must be an object");
  const row = /** @type {Record<string, unknown>} */ (body);
  for (const key of Object.keys(row)) {
    if (!POLICY_WRITE_KEY_SET.has(key)) throw new Error(`Unknown request body property '$.${key}'`);
  }
  for (const key of ["action", "destination", "enabled", "ipProtocolScope", "loggingEnabled", "name", "source"]) {
    if (row[key] === undefined) throw new Error(`Firewall policy write body is missing ${key}`);
  }
  assertActionBody(row.action);
  assertEndpointWrite(row.source, "source");
  assertEndpointWrite(row.destination, "destination");
  assertIpScope(row.ipProtocolScope);
  if (row.connectionStateFilter !== undefined) assertConnectionStates(row.connectionStateFilter);
  if (typeof row.enabled !== "boolean") throw new Error("Firewall policy enabled must be a boolean");
  if (typeof row.loggingEnabled !== "boolean") throw new Error("Firewall policy loggingEnabled must be a boolean");
  if (!strField(row.name)) throw new Error("Firewall policy name must be a non-empty string");
}

/**
 * @param {Record<string, unknown>} row
 * @param {Set<string>} allowed
 * @param {string} label
 */
function rejectUnknown(row, allowed, label) {
  for (const key of Object.keys(row)) {
    if (!allowed.has(key)) throw new Error(`Unknown request body property '$.${label}.${key}'`);
  }
}

/**
 * @param {unknown} action
 */
function assertActionBody(action) {
  if (!isObject(action)) throw new Error("Firewall policy action must be an object");
  const row = /** @type {Record<string, unknown>} */ (action);
  const type = strField(row.type).toUpperCase();
  if (type === "ALLOW") {
    rejectUnknown(row, new Set(["type", "allowReturnTraffic"]), "action");
    if (typeof row.allowReturnTraffic !== "boolean") {
      throw new Error("ALLOW requires allowReturnTraffic");
    }
    return;
  }
  if (type === "BLOCK" || type === "REJECT") {
    rejectUnknown(row, new Set(["type"]), "action");
    return;
  }
  throw new Error(`Firewall policy action type ${JSON.stringify(row.type)} is not understood`);
}

/**
 * @param {unknown} endpoint
 * @param {string} side
 */
function assertEndpointWrite(endpoint, side) {
  if (!isObject(endpoint)) throw new Error(`Firewall policy ${side} must be an object`);
  const row = /** @type {Record<string, unknown>} */ (endpoint);
  rejectUnknown(row, new Set(["zoneId", "trafficFilter"]), side);
  const zoneId = strField(row.zoneId);
  if (!zoneId) throw new Error(`Firewall policy ${side}.zoneId is required`);
  if (row.trafficFilter !== undefined) assertTrafficFilterWrite(row.trafficFilter, side);
}

/**
 * @param {unknown} filter
 * @param {string} side
 */
function assertTrafficFilterWrite(filter, side) {
  if (!isObject(filter)) throw new Error(`Firewall policy ${side} traffic filter must be an object`);
  const row = /** @type {Record<string, unknown>} */ (filter);
  const type = strField(row.type);
  if (type === "PORT") {
    rejectUnknown(row, new Set(["type", "portFilter"]), `${side}.trafficFilter`);
    assertPortFilterWrite(row.portFilter, `${side}.trafficFilter.portFilter`);
    return;
  }
  if (type === "IP_ADDRESS") {
    const allowed = side === "source"
      ? new Set(["type", "ipAddressFilter", "portFilter", "macAddressFilter"])
      : new Set(["type", "ipAddressFilter", "portFilter"]);
    rejectUnknown(row, allowed, `${side}.trafficFilter`);
    assertIpFilterWrite(row.ipAddressFilter, `${side}.trafficFilter.ipAddressFilter`);
    if (row.portFilter !== undefined) assertPortFilterWrite(row.portFilter, `${side}.trafficFilter.portFilter`);
    return;
  }
  if (type === "NETWORK") {
    const allowed = side === "source"
      ? new Set(["type", "networkFilter", "portFilter", "macAddressFilter"])
      : new Set(["type", "networkFilter", "portFilter"]);
    rejectUnknown(row, allowed, `${side}.trafficFilter`);
    assertNetworkFilterWrite(row.networkFilter, `${side}.trafficFilter.networkFilter`);
    if (row.portFilter !== undefined) assertPortFilterWrite(row.portFilter, `${side}.trafficFilter.portFilter`);
    return;
  }
  throw new Error(`Firewall policy ${side} traffic filter type ${JSON.stringify(type)} is not a supported write shape`);
}

/**
 * @param {unknown} filter
 * @param {string} label
 */
function assertPortFilterWrite(filter, label) {
  if (!isObject(filter)) throw new Error(`${label} must be an object`);
  const row = /** @type {Record<string, unknown>} */ (filter);
  if (strField(row.type) !== "PORTS") throw new Error(`${label} type must be PORTS`);
  rejectUnknown(row, new Set(["type", "matchOpposite", "items"]), label);
  if (typeof row.matchOpposite !== "boolean") throw new Error(`${label}.matchOpposite is required`);
  if (!Array.isArray(row.items) || !row.items.length) throw new Error(`${label}.items must be a non-empty array`);
  for (const item of row.items) assertPortItemWrite(item, label);
}

/**
 * @param {unknown} item
 * @param {string} label
 */
function assertPortItemWrite(item, label) {
  if (!isObject(item)) throw new Error(`${label} item must be an object`);
  const row = /** @type {Record<string, unknown>} */ (item);
  const type = strField(row.type);
  if (type === "PORT_NUMBER") {
    rejectUnknown(row, new Set(["type", "value"]), `${label}.items`);
    if (!Number.isInteger(row.value)) throw new Error(`${label} PORT_NUMBER value must be an integer`);
    return;
  }
  if (type === "PORT_NUMBER_RANGE") {
    rejectUnknown(row, new Set(["type", "start", "stop"]), `${label}.items`);
    if (!Number.isInteger(row.start) || !Number.isInteger(row.stop)) {
      throw new Error(`${label} PORT_NUMBER_RANGE start and stop must be integers`);
    }
    return;
  }
  throw new Error(`${label} port item type ${JSON.stringify(type)} is not understood`);
}

/**
 * @param {unknown} filter
 * @param {string} label
 */
function assertIpFilterWrite(filter, label) {
  if (!isObject(filter)) throw new Error(`${label} must be an object`);
  const row = /** @type {Record<string, unknown>} */ (filter);
  if (strField(row.type) !== "IP_ADDRESSES") throw new Error(`${label} type must be IP_ADDRESSES`);
  rejectUnknown(row, new Set(["type", "matchOpposite", "items"]), label);
  if (typeof row.matchOpposite !== "boolean") throw new Error(`${label}.matchOpposite is required`);
  if (!Array.isArray(row.items) || !row.items.length) throw new Error(`${label}.items must be a non-empty array`);
  for (const item of row.items) assertIpItemWrite(item, label);
}

/**
 * @param {unknown} item
 * @param {string} label
 */
function assertIpItemWrite(item, label) {
  if (!isObject(item)) throw new Error(`${label} item must be an object`);
  const row = /** @type {Record<string, unknown>} */ (item);
  const type = strField(row.type);
  if (type === "IP_ADDRESS" || type === "SUBNET") {
    rejectUnknown(row, new Set(["type", "value"]), `${label}.items`);
    if (!strField(row.value)) throw new Error(`${label} ${type} value is required`);
    return;
  }
  if (type === "IP_ADDRESS_RANGE") {
    rejectUnknown(row, new Set(["type", "start", "stop"]), `${label}.items`);
    if (!strField(row.start) || !strField(row.stop)) throw new Error(`${label} IP_ADDRESS_RANGE start and stop are required`);
    return;
  }
  throw new Error(`${label} IP item type ${JSON.stringify(type)} is not understood`);
}

/**
 * @param {unknown} filter
 * @param {string} label
 */
function assertNetworkFilterWrite(filter, label) {
  if (!isObject(filter)) throw new Error(`${label} must be an object`);
  const row = /** @type {Record<string, unknown>} */ (filter);
  rejectUnknown(row, new Set(["matchOpposite", "networkIds"]), label);
  if (typeof row.matchOpposite !== "boolean") throw new Error(`${label}.matchOpposite is required`);
  if (!Array.isArray(row.networkIds) || !row.networkIds.length) throw new Error(`${label}.networkIds must be a non-empty array`);
}

/**
 * @param {unknown} scope
 */
function assertIpScope(scope) {
  if (!isObject(scope)) throw new Error("Firewall policy ipProtocolScope must be an object");
  const row = /** @type {Record<string, unknown>} */ (scope);
  rejectUnknown(row, new Set(["ipVersion", "protocolFilter"]), "ipProtocolScope");
  const version = strField(row.ipVersion);
  if (version !== "IPV4" && version !== "IPV6" && version !== "IPV4_AND_IPV6") {
    throw new Error(`Firewall policy ipVersion ${JSON.stringify(row.ipVersion)} is not understood`);
  }
  if (row.protocolFilter !== undefined) assertProtocolFilterWrite(row.protocolFilter, version);
}

/**
 * @param {unknown} filter
 * @param {string} version
 */
function assertProtocolFilterWrite(filter, version) {
  if (!isObject(filter)) throw new Error("Firewall policy protocolFilter must be an object");
  const row = /** @type {Record<string, unknown>} */ (filter);
  const type = strField(row.type);
  if (type === "PRESET") {
    rejectUnknown(row, new Set(["type", "preset"]), "ipProtocolScope.protocolFilter");
    if (!isObject(row.preset)) throw new Error("Firewall policy protocol preset must be an object");
    const preset = /** @type {Record<string, unknown>} */ (row.preset);
    rejectUnknown(preset, new Set(["name"]), "ipProtocolScope.protocolFilter.preset");
    if (strField(preset.name) !== "TCP_UDP") throw new Error("Firewall policy protocol preset must be TCP_UDP");
    return;
  }
  if (type === "NAMED_PROTOCOL") {
    rejectUnknown(row, new Set(["type", "matchOpposite", "protocol"]), "ipProtocolScope.protocolFilter");
    if (typeof row.matchOpposite !== "boolean") throw new Error("Firewall policy protocol matchOpposite is required");
    if (!isObject(row.protocol)) throw new Error("Firewall policy protocol must be an object");
    const protocol = /** @type {Record<string, unknown>} */ (row.protocol);
    const name = strField(protocol.name).toUpperCase();
    const allowed = version === "IPV6" ? IPV6_PROTOCOLS : version === "IPV4_AND_IPV6" ? DUAL_PROTOCOLS : IPV4_PROTOCOLS;
    const protocolKeys = name === "ICMP" || name === "ICMPV6" ? new Set(["name", "typenameFilter"]) : new Set(["name"]);
    rejectUnknown(protocol, protocolKeys, "ipProtocolScope.protocolFilter.protocol");
    if (!allowed.has(name)) {
      throw new Error(`Protocol ${JSON.stringify(protocol.name)} is not valid for ipVersion ${version}`);
    }
    return;
  }
  throw new Error(`Firewall policy protocol filter type ${JSON.stringify(type)} is not understood`);
}

/**
 * @param {unknown} states
 */
function assertConnectionStates(states) {
  if (!Array.isArray(states) || !states.length) throw new Error("connectionStateFilter must be a non-empty array");
  const seen = new Set();
  for (const state of states) {
    const value = strField(state);
    if (!CONNECTION_STATES.has(value)) throw new Error(`connectionStateFilter has unknown state ${JSON.stringify(state)}`);
    if (seen.has(value)) throw new Error("connectionStateFilter items must be unique");
    seen.add(value);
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
