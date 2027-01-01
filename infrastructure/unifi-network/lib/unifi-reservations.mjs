/**
 * Fixed-IP reservations from classic rest/user and rest/networkconf.
 * Only use_fixedip marks an active reservation. Network membership is by fixed_ip subnet.
 */

import { ipInCidr, ipIsHostInCidr, isIpv4, normalizeMac, parseCidr, strField } from "./unifi-netaddr.mjs";
import { pollReadback, readbackPollOptions } from "./unifi-readback.mjs";

export const RESERVATION_PUT_KEYS = ["_id", "use_fixedip", "fixed_ip", "network_id"];

/**
 * Map classic networkconf rows. Fail if external_id or legacy_id is missing or not unique.
 * @param {Record<string, unknown>[]} classicNetworks
 */
export function mapClassicNetworks(classicNetworks) {
  /** @type {{ officialId: string; legacyId: string; classicId: string; name: string; subnet: string }[]} */
  const mapped = [];
  const official = new Map();
  const legacy = new Map();
  for (const row of classicNetworks) {
    const officialId = strField(row.external_id);
    const legacyId = strField(row.legacy_id);
    const name = strField(row.name) || officialId || "(unnamed)";
    if (!officialId || !legacyId) {
      throw new Error(`Network ${name}: classic networkconf is missing external_id or legacy_id`);
    }
    if (official.has(officialId)) throw new Error(`Network external_id ${officialId} is not unique`);
    if (legacy.has(legacyId)) throw new Error(`Network legacy_id ${legacyId} is not unique`);
    official.set(officialId, true);
    legacy.set(legacyId, true);
    mapped.push({
      officialId,
      legacyId,
      classicId: strField(row._id),
      name,
      subnet: strField(row.ip_subnet),
    });
  }
  return mapped;
}

/**
 * @param {{ subnet: string }[]} networks
 * @param {string} ip
 */
export function networksContainingFixedIp(networks, ip) {
  if (!isIpv4(ip)) return [];
  return networks.filter((network) => {
    const cidr = parseCidr(network.subnet);
    return Boolean(cidr && ipInCidr(ip, cidr));
  });
}

/**
 * @param {Record<string, unknown>} user
 */
export function activeReservation(user) {
  if (user.use_fixedip !== true) return null;
  const ip = strField(user.fixed_ip);
  const mac = normalizeMac(strField(user.mac));
  if (!mac || !isIpv4(ip)) return null;
  return {
    id: strField(user._id),
    mac,
    ip,
    name: strField(user.name),
    networkId: strField(user.network_id),
    localDns: strField(user.local_dns_record),
    localDnsEnabled: user.local_dns_record_enabled === true,
    note: strField(user.note),
    blocked: user.blocked === true,
  };
}

/**
 * @param {Record<string, unknown>[]} users
 * @param {ReturnType<typeof mapClassicNetworks>} networks
 */
export function listReservations(users, networks) {
  /** @type {object[]} */
  const rows = [];
  for (const user of users) {
    const reservation = activeReservation(user);
    if (!reservation) continue;
    const hits = networksContainingFixedIp(networks, reservation.ip);
    const network = hits.length === 1 ? hits[0] : null;
    let mismatch = "";
    if (hits.length !== 1) mismatch = `fixed_ip ${reservation.ip} matched ${hits.length} networks`;
    else if (!reservation.networkId) mismatch = "network_id missing";
    else if (reservation.networkId !== network.legacyId) {
      mismatch = `network_id ${reservation.networkId} does not match subnet network ${network.legacyId}`;
    }
    rows.push({
      ...reservation,
      officialNetworkId: network ? network.officialId : "",
      networkName: network ? network.name : "",
      mismatch,
    });
  }
  return rows;
}

/**
 * @param {object} reservation
 */
export function formatReservationLine(reservation) {
  const dns = reservation.localDnsEnabled || reservation.localDns ? "yes" : "no";
  const mismatch = reservation.mismatch ? ` mismatch: ${reservation.mismatch}` : "";
  return `  reservation ${reservation.mac} ${reservation.ip} ${reservation.name || "(unnamed)"} local_dns=${dns}${mismatch}`;
}

/**
 * @param {Record<string, unknown>} user
 * @param {{ useFixedIp: boolean; fixedIp?: string; legacyId?: string }} desired
 */
export function reservationPutBody(user, desired) {
  const id = strField(user._id);
  if (!id) throw new Error("reservation write needs rest/user _id");
  if (!desired.useFixedIp) return { _id: id, use_fixedip: false };
  return {
    _id: id,
    use_fixedip: true,
    fixed_ip: desired.fixedIp,
    network_id: desired.legacyId,
  };
}

/**
 * @param {Record<string, unknown>} before
 * @param {Record<string, unknown>} after
 * @param {{ useFixedIp: boolean; fixedIp?: string; legacyId?: string }} desired
 */
export function reservationReadbackErrors(before, after, desired) {
  /** @type {string[]} */
  const errors = [];
  if (Boolean(after.use_fixedip) !== desired.useFixedIp) errors.push("use_fixedip");
  if (desired.useFixedIp && strField(after.fixed_ip) !== desired.fixedIp) errors.push("fixed_ip");
  if (desired.useFixedIp && strField(after.network_id) !== desired.legacyId) errors.push("network_id");
  for (const field of ["local_dns_record", "local_dns_record_enabled", "name", "note", "blocked"]) {
    if (JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null)) errors.push(field);
  }
  return errors;
}

/**
 * @param {object} opts
 * @param {import("./unifi-networks.mjs").ConfigNetwork[]} opts.declared
 * @param {Record<string, unknown>[]} opts.users
 * @param {Record<string, unknown>[]} opts.classicNetworks
 * @param {{ mac?: string; ip?: string; name?: string }[]} [opts.clients]
 * @param {{ id?: string; name?: string; gateway?: string; subnet?: string }[]} [opts.liveNetworks]
 * @param {boolean} [opts.pruneReservations]
 * @param {string[]} [opts.networkFilters]
 */
export function planReservationSync(opts) {
  const networks = mapClassicNetworks(opts.classicNetworks);
  const usersByMac = new Map();
  for (const user of opts.users) {
    const mac = normalizeMac(strField(user.mac));
    if (!mac) continue;
    if (usersByMac.has(mac)) throw new Error(`Client MAC ${mac} is not unique in rest/user`);
    usersByMac.set(mac, user);
  }
  const live = listReservations(opts.users, networks);
  const filters = (opts.networkFilters ?? []).map((value) => strField(value)).filter(Boolean);

  /** @type {object[]} */
  const writes = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const notes = [];

  const declaredNetworks = opts.declared.filter((entry) => Array.isArray(entry.reservations));
  for (const entry of declaredNetworks) {
    if (filters.length && !filters.includes(entry.id ?? "") && !filters.includes(entry.name ?? "")) continue;
    const target = resolveDeclaredNetwork(entry, networks, opts.liveNetworks ?? []);
    const declaredMacs = new Set();
    for (const reservation of entry.reservations ?? []) {
      declaredMacs.add(reservation.mac);
      const user = usersByMac.get(reservation.mac);
      if (!user) {
        throw new Error(`Reservation MAC ${reservation.mac} is not a known client; refusing to create a client record`);
      }
      assertReservationTarget(reservation, target, live, opts.declared);
      const current = activeReservation(user);
      const same =
        current && current.ip === reservation.ip && current.networkId === target.legacyId && user.use_fixedip === true;
      if (current && current.localDnsEnabled && current.ip !== reservation.ip) {
        notes.push(
          `Reservation ${reservation.mac} has local DNS record ${current.localDns || "(enabled)"}; IP changes from ${current.ip} to ${reservation.ip}, and it is unknown whether the record follows`,
        );
      }
      if (networkIdMismatch(current, target)) {
        notes.push(`Reservation ${reservation.mac} live network_id does not match the subnet network`);
      }
      const holder = (opts.clients ?? []).find(
        (client) => client.ip === reservation.ip && normalizeMac(client.mac ?? "") !== reservation.mac,
      );
      if (holder) {
        warnings.push(`IP ${reservation.ip} is held now by connected client ${holder.mac || holder.name || "unknown"}`);
      }
      if (!same) {
        writes.push({
          action: "set",
          mac: reservation.mac,
          user,
          desired: { useFixedIp: true, fixedIp: reservation.ip, legacyId: target.legacyId },
          body: reservationPutBody(user, { useFixedIp: true, fixedIp: reservation.ip, legacyId: target.legacyId }),
        });
      }
    }
    if (opts.pruneReservations && entry.reservations && entry.reservations.length) {
      const reservedElsewhere = new Set();
      for (const other of opts.declared) {
        if (other === entry || !Array.isArray(other.reservations)) continue;
        for (const row of other.reservations) reservedElsewhere.add(row.mac);
      }
      for (const reservation of live) {
        if (reservation.officialNetworkId !== target.officialId) continue;
        if (declaredMacs.has(reservation.mac)) continue;
        if (reservedElsewhere.has(reservation.mac)) {
          notes.push(`Reservation ${reservation.mac} stays; it is declared on another configured network`);
          continue;
        }
        const user = usersByMac.get(reservation.mac);
        if (!user) continue;
        writes.push({
          action: "clear",
          mac: reservation.mac,
          user,
          desired: { useFixedIp: false },
          body: reservationPutBody(user, { useFixedIp: false }),
        });
      }
    }
  }

  if (opts.pruneReservations && !declaredNetworks.some((entry) => entry.reservations && entry.reservations.length)) {
    throw new Error("--prune-reservations needs at least one network with a non-empty reservations list");
  }

  const ordered = orderReservationWrites(writes, live);
  return { writes: ordered, warnings, notes, live, summary: { write: ordered.length, unchanged: 0 } };
}

/**
 * @param {{ networkId?: string } | null} current
 * @param {{ legacyId: string }} target
 */
function networkIdMismatch(current, target) {
  return Boolean(current && current.networkId && current.networkId !== target.legacyId);
}

/**
 * @param {{ mac: string; ip: string }} reservation
 * @param {{ officialId: string; legacyId: string; subnet: string; gateway?: string; name: string }} target
 * @param {ReturnType<typeof listReservations>} live
 * @param {import("./unifi-networks.mjs").ConfigNetwork[]} declared
 */
function assertReservationTarget(reservation, target, live, declared) {
  const cidr = parseCidr(target.subnet);
  if (!cidr || !ipIsHostInCidr(reservation.ip, cidr)) {
    throw new Error(`Reservation ${reservation.mac} IP ${reservation.ip} is outside ${target.name}`);
  }
  if (target.gateway && reservation.ip === target.gateway) {
    throw new Error(`Reservation ${reservation.mac} IP ${reservation.ip} is the gateway`);
  }
  const declaredMove = new Set();
  for (const entry of declared) {
    for (const row of entry.reservations ?? []) declaredMove.add(row.mac);
  }
  const holder = live.find((row) => row.ip === reservation.ip && row.mac !== reservation.mac);
  if (holder && !declaredMove.has(holder.mac)) {
    throw new Error(`Reservation IP ${reservation.ip} is already reserved by ${holder.mac}`);
  }
  const declaredHolder = declared
    .flatMap((entry) => entry.reservations ?? [])
    .find((row) => row.ip === reservation.ip && row.mac !== reservation.mac);
  if (declaredHolder) {
    throw new Error(`Reservation IP ${reservation.ip} is declared for both ${declaredHolder.mac} and ${reservation.mac}`);
  }
}

/**
 * @param {import("./unifi-networks.mjs").ConfigNetwork} entry
 * @param {ReturnType<typeof mapClassicNetworks>} networks
 * @param {{ id?: string; name?: string; gateway?: string; subnet?: string }[]} liveNetworks
 */
function resolveDeclaredNetwork(entry, networks, liveNetworks) {
  const live = liveNetworks.find((row) => (entry.id && row.id === entry.id) || (!entry.id && entry.name && row.name === entry.name));
  const officialId = entry.id || live?.id || "";
  const hits = officialId
    ? networks.filter((network) => network.officialId === officialId)
    : networks.filter((network) => network.name === entry.name);
  if (hits.length !== 1) {
    throw new Error(`Network ${entry.id || entry.name}: classic id mapping matched ${hits.length} networks`);
  }
  return {
    ...hits[0],
    gateway: entry.gateway || live?.gateway || "",
    subnet: entry.subnet || hits[0].subnet || live?.subnet || "",
  };
}

/**
 * Order sets so a held IP is freed before another client takes it. A swap is refused.
 * @param {object[]} writes
 * @param {ReturnType<typeof listReservations>} live
 */
export function orderReservationWrites(writes, live) {
  const clears = writes.filter((item) => item.action === "clear");
  const sets = writes.filter((item) => item.action === "set");
  /** @type {Map<string, string>} */
  const holder = new Map(live.map((row) => [row.ip, row.mac]));
  for (const item of clears) holder.delete(live.find((row) => row.mac === item.mac)?.ip ?? "");
  const pending = [...sets];
  /** @type {object[]} */
  const ordered = [...clears];
  while (pending.length) {
    const index = pending.findIndex((item) => {
      const current = holder.get(item.desired.fixedIp);
      return !current || current === item.mac;
    });
    if (index < 0) {
      const blocked = pending
        .map((item) => `${item.mac} wants ${item.desired.fixedIp} held by ${holder.get(item.desired.fixedIp)}`)
        .join("; ");
      throw new Error(`Cannot order reservation changes safely: ${blocked}`);
    }
    const [item] = pending.splice(index, 1);
    for (const [ip, mac] of holder) {
      if (mac === item.mac) holder.delete(ip);
    }
    holder.set(item.desired.fixedIp, item.mac);
    ordered.push(item);
  }
  return ordered;
}

/**
 * @param {object} api
 * @param {ReturnType<typeof planReservationSync>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void; readbackDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> }} opts
 */
export async function applyReservationSync(api, plan, opts) {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  /** @type {string[]} */
  const applied = [];
  for (const note of plan.notes) log(`NOTE: ${note}`);
  for (const warning of plan.warnings) log(`WARN: ${warning}`);
  for (const item of plan.writes) {
    const label = `${item.action} reservation ${item.mac}`;
    log(item.action === "clear" ? `Remove reservation ${item.mac} (client record stays)` : `Set reservation ${item.mac} ${item.desired.fixedIp}`);
    if (dryRun) {
      log(`dry-run: ${label}`);
      continue;
    }
    try {
      await api.putUser(item.body);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, applied, error: `${message}; applied: ${applied.join(", ") || "(none)"}; failed at ${label}` };
    }
    applied.push(label);
    const polled = await pollReadback({
      ...readbackPollOptions(opts),
      async read() {
        const users = await api.listUsers();
        return users.find((row) => strField(row._id) === strField(item.user._id)) ?? null;
      },
      problem(after) {
        if (!after) return "readback missing client";
        const errors = reservationReadbackErrors(item.user, after, item.desired);
        if (errors.length) return `readback mismatch: ${errors.join(", ")}`;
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
    log(label);
  }
  return { ok: true, applied, error: "" };
}

/**
 * Reservations whose active fixed_ip is in subnet and would fall outside nextSubnet.
 * @param {ReturnType<typeof listReservations>} reservations
 * @param {string} officialNetworkId
 * @param {string} nextSubnet
 */
export function reservationsLeavingSubnet(reservations, officialNetworkId, nextSubnet) {
  const next = parseCidr(nextSubnet);
  return reservations.filter((row) => {
    if (row.officialNetworkId !== officialNetworkId) return false;
    return !next || !ipInCidr(row.ip, next);
  });
}
