/**
 * Config-driven Pi-hole group, list, and client sync.
 *
 * Declared config lives under defaults.pihole.{groups,lists,clients} and applies
 * to every selected instance. Group names are resolved to ids separately on
 * each instance.
 */

import { createPiHoleApi, safeErrorMessage } from "./pi-hole-api.mjs";

export const GROUP_SYNC_SECTIONS = Object.freeze(["groups", "lists", "clients"]);

const MAC_RE = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {Record<string, unknown>} pihole
 */
export function hasGroupSyncConfig(pihole) {
  if (!isObject(pihole)) return false;
  return ["groups", "lists", "clients"].some((key) => Object.prototype.hasOwnProperty.call(pihole, key));
}

/**
 * Full maintain cannot dry-run gravity, core update, allowlist, configure, or baseline.
 * Those paths write. A dry run is allowed only with --only, which skips them.
 * @param {{ dryRun?: boolean, only?: Set<string> | null }} parsed
 */
export function fullMaintainDryRunRefusal(parsed) {
  if (parsed?.dryRun && !parsed?.only) {
    return "--dry-run writes nothing only with --only groups,lists,clients or --only webpassword. A full maintain still runs network apply checks, gravity, core update, allowlist, configure, and the guest baseline, and those paths write.";
  }
  return null;
}

/**
 * Query keeps the previous status result when the API listing is unavailable,
 * unless groups/lists/clients are declared or the caller passed --api.
 * @param {Record<string, unknown>} pihole
 * @param {Record<string, string>} [flags]
 */
export function queryApiSectionRequired(pihole, flags = {}) {
  return hasGroupSyncConfig(pihole) || flags.api !== undefined;
}

/**
 * @param {string} reason
 */
export function unavailableApiSection(reason) {
  return { ok: false, available: false, message: reason };
}

/**
 * @param {Record<string, unknown>} cfg
 */
export function groupSyncConfigFromClump(cfg) {
  const defaults = isObject(cfg?.defaults) ? cfg.defaults : {};
  const pihole = isObject(defaults.pihole) ? defaults.pihole : {};
  return pihole;
}

/**
 * @param {string} address
 */
export function parseIpv4(address) {
  const parts = String(address).split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/**
 * Expand an IPv6 address to 8 hextets. Returns null when invalid.
 * @param {string} address
 */
export function parseIpv6(address) {
  const raw = String(address).toLowerCase();
  if (!raw.includes(":")) return null;
  if ((raw.match(/::/g) || []).length > 1) return null;
  const [left, right] = raw.split("::");
  const leftParts = left ? left.split(":") : [];
  const rightParts = right !== undefined && raw.includes("::") ? (right ? right.split(":") : []) : [];
  if (!raw.includes("::") && leftParts.length !== 8) return null;
  const parts = raw.includes("::")
    ? [...leftParts, ...Array(8 - leftParts.length - rightParts.length).fill("0"), ...rightParts]
    : leftParts;
  if (parts.length !== 8) return null;
  const nums = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  if (nums.some((n) => !Number.isInteger(n))) return null;
  return nums;
}

/**
 * @param {string} value
 * @returns {{ ok: true, kind: "ip" | "cidr" | "mac", family?: 4 | 6, prefix?: number, network?: string } | { ok: false, message: string }}
 */
export function parseClientIdentity(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return { ok: false, message: "client identity is empty" };
  if (MAC_RE.test(raw)) return { ok: true, kind: "mac" };

  const slash = raw.indexOf("/");
  const addr = slash === -1 ? raw : raw.slice(0, slash);
  const prefixRaw = slash === -1 ? null : raw.slice(slash + 1);
  const v4 = parseIpv4(addr);
  const v6 = v4 ? null : parseIpv6(addr);
  if (!v4 && !v6) return { ok: false, message: `invalid client identity ${JSON.stringify(raw)}` };
  const family = v4 ? 4 : 6;
  const maxPrefix = family === 4 ? 32 : 128;
  if (prefixRaw === null) return { ok: true, kind: "ip", family, prefix: maxPrefix };

  if (!/^\d+$/.test(prefixRaw)) {
    return { ok: false, message: `invalid CIDR prefix in ${JSON.stringify(raw)}` };
  }
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > maxPrefix) {
    return { ok: false, message: `CIDR prefix out of range in ${JSON.stringify(raw)}` };
  }
  if (family === 4) {
    const bits = v4.reduce((acc, n) => (acc << 8) + n, 0) >>> 0;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((bits & ~mask) >>> 0 !== 0) {
      return { ok: false, message: `CIDR ${JSON.stringify(raw)} has host bits set` };
    }
  } else {
    const full = Math.floor(prefix / 16);
    const rem = prefix % 16;
    for (let i = 0; i < 8; i++) {
      if (i < full) continue;
      if (i === full && rem > 0) {
        const mask = (0xffff << (16 - rem)) & 0xffff;
        if ((v6[i] & ~mask) !== 0) {
          return { ok: false, message: `CIDR ${JSON.stringify(raw)} has host bits set` };
        }
      } else if (v6[i] !== 0) {
        return { ok: false, message: `CIDR ${JSON.stringify(raw)} has host bits set` };
      }
    }
  }
  return { ok: true, kind: "cidr", family, prefix };
}

/**
 * @param {string} address
 */
export function isHttpUrl(address) {
  try {
    const url = new URL(String(address));
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * True when two IPv4/IPv6 CIDRs or host addresses overlap.
 * @param {string} a
 * @param {string} b
 */
export function clientIdentitiesOverlap(a, b) {
  const pa = parseClientIdentity(a);
  const pb = parseClientIdentity(b);
  if (!pa.ok || !pb.ok) return false;
  if (pa.kind === "mac" || pb.kind === "mac") return false;
  if (pa.family !== pb.family) return false;
  const prefix = Math.min(pa.prefix ?? 0, pb.prefix ?? 0);
  if (pa.family === 4) {
    const aa = parseIpv4(a.split("/")[0]);
    const bb = parseIpv4(b.split("/")[0]);
    if (!aa || !bb) return false;
    const na = aa.reduce((acc, n) => (acc << 8) + n, 0) >>> 0;
    const nb = bb.reduce((acc, n) => (acc << 8) + n, 0) >>> 0;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return ((na & mask) >>> 0) === ((nb & mask) >>> 0);
  }
  const aa = parseIpv6(a.split("/")[0]);
  const bb = parseIpv6(b.split("/")[0]);
  if (!aa || !bb) return false;
  let bits = prefix;
  for (let i = 0; i < 8; i++) {
    if (bits <= 0) break;
    const take = Math.min(16, bits);
    const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if ((aa[i] & mask) !== (bb[i] & mask)) return false;
    bits -= take;
  }
  return true;
}

/**
 * @param {unknown} raw
 * @param {string} label
 */
function optionalString(raw, label) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") throw new Error(`${label} must be a string`);
  return raw;
}

/**
 * @param {unknown} raw
 * @param {string} label
 */
function optionalBool(raw, label) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") throw new Error(`${label} must be a boolean`);
  return raw;
}

/**
 * @param {unknown} raw
 * @param {string} label
 * @returns {string[] | undefined}
 */
function optionalGroupNames(raw, label) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((g) => typeof g !== "string" || !g.trim())) {
    throw new Error(`${label} must be an array of group names`);
  }
  const names = raw.map((g) => g.trim());
  const seen = new Set();
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`${label} repeats group ${JSON.stringify(name)}`);
    seen.add(key);
  }
  return names;
}

/**
 * Parse and structurally validate declared groups/lists/clients.
 * Does not talk to any instance.
 * @param {Record<string, unknown>} pihole
 */
export function parseGroupSyncConfig(pihole) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  const groupsDeclared = Object.prototype.hasOwnProperty.call(pihole, "groups");
  const listsDeclared = Object.prototype.hasOwnProperty.call(pihole, "lists");
  const clientsDeclared = Object.prototype.hasOwnProperty.call(pihole, "clients");

  /** @type {{ name: string, enabled?: boolean, comment?: string | null }[]} */
  const groups = [];
  if (groupsDeclared) {
    if (!Array.isArray(pihole.groups)) errors.push("pihole.groups must be an array");
    else {
      const seen = new Set();
      pihole.groups.forEach((entry, idx) => {
        if (!isObject(entry) || typeof entry.name !== "string" || !entry.name.trim()) {
          errors.push(`pihole.groups[${idx}] needs a name`);
          return;
        }
        const name = entry.name.trim();
        const key = name.toLowerCase();
        if (seen.has(key)) errors.push(`duplicate group name ${JSON.stringify(name)}`);
        seen.add(key);
        try {
          groups.push({
            name,
            enabled: optionalBool(entry.enabled, `pihole.groups[${idx}].enabled`),
            comment: optionalString(entry.comment, `pihole.groups[${idx}].comment`),
          });
        } catch (e) {
          errors.push(String(/** @type {Error} */ (e).message || e));
        }
      });
    }
  }

  /** @type {{ address: string, type: "allow" | "block", enabled?: boolean, comment?: string | null, groups?: string[] }[]} */
  const lists = [];
  if (listsDeclared) {
    if (!Array.isArray(pihole.lists)) errors.push("pihole.lists must be an array");
    else {
      const seen = new Set();
      pihole.lists.forEach((entry, idx) => {
        if (!isObject(entry)) {
          errors.push(`pihole.lists[${idx}] must be an object`);
          return;
        }
        const address = typeof entry.address === "string" ? entry.address.trim() : "";
        const type = typeof entry.type === "string" ? entry.type.trim() : "";
        if (!address) errors.push(`pihole.lists[${idx}] needs an address`);
        else if (!isHttpUrl(address)) {
          errors.push(`pihole.lists[${idx}] address must be an http(s) URL`);
        }
        if (type !== "allow" && type !== "block") {
          errors.push(`pihole.lists[${idx}] type must be "block" or "allow"`);
        }
        const key = `${type}\n${address}`;
        if (address && (type === "allow" || type === "block")) {
          if (seen.has(key)) errors.push(`duplicate list ${type} ${JSON.stringify(address)}`);
          seen.add(key);
        }
        try {
          lists.push({
            address,
            type: /** @type {"allow" | "block"} */ (type),
            enabled: optionalBool(entry.enabled, `pihole.lists[${idx}].enabled`),
            comment: optionalString(entry.comment, `pihole.lists[${idx}].comment`),
            groups: optionalGroupNames(entry.groups, `pihole.lists[${idx}].groups`),
          });
        } catch (e) {
          errors.push(String(/** @type {Error} */ (e).message || e));
        }
      });
    }
  }

  /** @type {{ client: string, comment?: string | null, groups?: string[] }[]} */
  const clients = [];
  if (clientsDeclared) {
    if (!Array.isArray(pihole.clients)) errors.push("pihole.clients must be an array");
    else {
      const seen = new Set();
      pihole.clients.forEach((entry, idx) => {
        if (!isObject(entry) || typeof entry.client !== "string" || !entry.client.trim()) {
          errors.push(`pihole.clients[${idx}] needs a client identity`);
          return;
        }
        const client = entry.client.trim();
        const parsed = parseClientIdentity(client);
        if (!parsed.ok) errors.push(`pihole.clients[${idx}]: ${parsed.message}`);
        const key = client.toLowerCase();
        if (seen.has(key)) errors.push(`duplicate client ${JSON.stringify(client)}`);
        seen.add(key);
        try {
          clients.push({
            client,
            comment: optionalString(entry.comment, `pihole.clients[${idx}].comment`),
            groups: optionalGroupNames(entry.groups, `pihole.clients[${idx}].groups`),
          });
        } catch (e) {
          errors.push(String(/** @type {Error} */ (e).message || e));
        }
      });
      for (let i = 0; i < clients.length; i++) {
        for (let j = i + 1; j < clients.length; j++) {
          if (clientIdentitiesOverlap(clients[i].client, clients[j].client)) {
            warnings.push(
              `overlapping client subnets ${clients[i].client} and ${clients[j].client}: Pi-hole uses the most specific match (most matching prefix bits). If two matches have the same prefix length, FTL keeps the matching row with the highest client id and logs a warning.`,
            );
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    declared: { groups: groupsDeclared, lists: listsDeclared, clients: clientsDeclared },
    groups,
    lists,
    clients,
  };
}

/**
 * @param {{ id?: number, name?: string }[]} liveGroups
 */
export function groupIndex(liveGroups) {
  /** @type {Map<string, { id: number, name: string, enabled: boolean, comment: string | null }>} */
  const byName = new Map();
  /** @type {Map<number, string>} */
  const byId = new Map();
  for (const row of liveGroups) {
    if (!row || typeof row !== "object") continue;
    const name = typeof row.name === "string" ? row.name : "";
    const id = typeof row.id === "number" ? row.id : Number(row.id);
    if (!name || !Number.isFinite(id)) continue;
    byName.set(name.toLowerCase(), {
      id,
      name,
      enabled: row.enabled !== false,
      comment: typeof row.comment === "string" ? row.comment : row.comment == null ? null : String(row.comment),
    });
    byId.set(id, name);
  }
  return { byName, byId };
}

/**
 * @param {number[]} ids
 * @param {Map<number, string>} byId
 */
export function groupNamesFromIds(ids, byId) {
  return ids.map((id) => byId.get(id) ?? `id:${id}`);
}

/**
 * @param {string[]} names
 * @param {Map<string, { id: number }>} byName
 */
export function resolveGroupIds(names, byName) {
  /** @type {number[]} */
  const ids = [];
  /** @type {string[]} */
  const missing = [];
  for (const name of names) {
    const row = byName.get(name.toLowerCase());
    if (!row) missing.push(name);
    else ids.push(row.id);
  }
  return { ids, missing };
}

function sameIds(a, b) {
  if (a.length !== b.length) return false;
  const left = [...a].sort((x, y) => x - y);
  const right = [...b].sort((x, y) => x - y);
  return left.every((v, i) => v === right[i]);
}

function sameComment(a, b) {
  const left = a == null || a === "" ? null : String(a);
  const right = b == null || b === "" ? null : String(b);
  return left === right;
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof parseGroupSyncConfig>} opts.desired
 * @param {{ groups: any[], lists: any[], clients: any[] }} opts.live
 * @param {Set<string>} opts.sections
 * @param {boolean} opts.prune
 */
export function planInstanceSync(opts) {
  const { desired, live, sections, prune } = opts;
  const index = groupIndex(live.groups);
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, unknown>[]} */
  const changes = [];

  const knownNames = new Set(index.byName.keys());
  if (sections.has("groups")) {
    for (const group of desired.groups) knownNames.add(group.name.toLowerCase());
  }

  const checkNames = (names, label) => {
    if (!names) return;
    for (const name of names) {
      if (!knownNames.has(name.toLowerCase()) && !index.byName.has(name.toLowerCase())) {
        errors.push(`${label} references unknown group ${JSON.stringify(name)}`);
      }
    }
  };

  if (sections.has("groups")) {
    if (prune && desired.groups.length === 0) {
      errors.push("refusing to prune groups: declared groups section is empty");
    }
    for (const group of desired.groups) {
      const liveGroup = index.byName.get(group.name.toLowerCase());
      if (!liveGroup) {
        changes.push({
          section: "groups",
          action: "create",
          name: group.name,
          fields: {
            enabled: { from: null, to: group.enabled ?? true },
            comment: { from: null, to: group.comment ?? null },
          },
        });
        continue;
      }
      /** @type {Record<string, { from: unknown, to: unknown }>} */
      const fields = {};
      if (group.enabled !== undefined && group.enabled !== liveGroup.enabled) {
        fields.enabled = { from: liveGroup.enabled, to: group.enabled };
      }
      if (group.comment !== undefined && !sameComment(group.comment, liveGroup.comment)) {
        fields.comment = { from: liveGroup.comment, to: group.comment };
      }
      if (Object.keys(fields).length) {
        changes.push({ section: "groups", action: "update", name: liveGroup.name, id: liveGroup.id, fields });
      }
    }
    if (prune) {
      const declared = new Set(desired.groups.map((g) => g.name.toLowerCase()));
      for (const liveGroup of index.byName.values()) {
        if (liveGroup.id === 0 || liveGroup.name.toLowerCase() === "default") continue;
        if (!declared.has(liveGroup.name.toLowerCase())) {
          changes.push({ section: "groups", action: "delete", name: liveGroup.name, id: liveGroup.id });
        }
      }
    }
  }

  if (sections.has("lists")) {
    if (prune && desired.lists.length === 0) {
      errors.push("refusing to prune lists: declared lists section is empty");
    }
    for (const list of desired.lists) checkNames(list.groups, `list ${list.type} ${list.address}`);
    const liveLists = live.lists.filter((row) => row && typeof row === "object");
    for (const list of desired.lists) {
      const liveList = liveLists.find(
        (row) => row.address === list.address && row.type === list.type,
      );
      const resolved = list.groups ? resolveGroupIds(list.groups, index.byName) : { ids: [], missing: [] };
      // Names for groups that will be created in this run are resolved at apply time.
      if (!liveList) {
        const names = list.groups ?? ["Default"];
        changes.push({
          section: "lists",
          action: "create",
          address: list.address,
          type: list.type,
          fields: {
            enabled: { from: null, to: list.enabled ?? true },
            comment: { from: null, to: list.comment ?? null },
            groups: {
              from: null,
              to: names,
              leaves_default: !names.some((n) => n.toLowerCase() === "default"),
            },
          },
        });
        continue;
      }
      const liveIds = Array.isArray(liveList.groups) ? liveList.groups.map(Number) : [];
      const liveNames = groupNamesFromIds(liveIds, index.byId);
      /** @type {Record<string, { from: unknown, to: unknown, leaves_default?: boolean }>} */
      const fields = {};
      if (list.enabled !== undefined && Boolean(liveList.enabled) !== list.enabled) {
        fields.enabled = { from: Boolean(liveList.enabled), to: list.enabled };
      }
      if (list.comment !== undefined && !sameComment(list.comment, liveList.comment)) {
        fields.comment = { from: liveList.comment ?? null, to: list.comment };
      }
      if (list.groups) {
        const nextIds = resolveGroupIds(
          list.groups,
          new Map([
            ...index.byName,
            ...desired.groups.map((g) => [g.name.toLowerCase(), { id: index.byName.get(g.name.toLowerCase())?.id ?? -1 }]),
          ]),
        );
        const idsComparable = nextIds.missing.length === 0 && nextIds.ids.every((id) => id >= 0);
        if (!idsComparable || !sameIds(liveIds, nextIds.ids) || liveNames.join("\0") !== list.groups.join("\0")) {
          const leavesDefault =
            liveNames.some((n) => n.toLowerCase() === "default") &&
            !list.groups.some((n) => n.toLowerCase() === "default");
          fields.groups = { from: liveNames, to: list.groups, leaves_default: leavesDefault };
        }
      }
      if (Object.keys(fields).length) {
        changes.push({
          section: "lists",
          action: "update",
          address: list.address,
          type: list.type,
          id: liveList.id,
          fields,
        });
      }
      void resolved;
    }
    if (prune) {
      const declared = new Set(desired.lists.map((l) => `${l.type}\n${l.address}`));
      for (const liveList of liveLists) {
        const key = `${liveList.type}\n${liveList.address}`;
        if (!declared.has(key)) {
          changes.push({
            section: "lists",
            action: "delete",
            address: liveList.address,
            type: liveList.type,
            id: liveList.id,
          });
        }
      }
    }
  }

  if (sections.has("clients")) {
    if (prune && desired.clients.length === 0) {
      errors.push("refusing to prune clients: declared clients section is empty");
    }
    for (const client of desired.clients) checkNames(client.groups, `client ${client.client}`);
    const liveClients = live.clients.filter((row) => row && typeof row === "object");
    for (const client of desired.clients) {
      const liveClient = liveClients.find((row) => String(row.client).toLowerCase() === client.client.toLowerCase());
      if (!liveClient) {
        const names = client.groups ?? ["Default"];
        changes.push({
          section: "clients",
          action: "create",
          client: client.client,
          fields: {
            comment: { from: null, to: client.comment ?? null },
            groups: {
              from: null,
              to: names,
              leaves_default: !names.some((n) => n.toLowerCase() === "default"),
            },
          },
        });
        continue;
      }
      const liveIds = Array.isArray(liveClient.groups) ? liveClient.groups.map(Number) : [];
      const liveNames = groupNamesFromIds(liveIds, index.byId);
      /** @type {Record<string, { from: unknown, to: unknown, leaves_default?: boolean }>} */
      const fields = {};
      if (client.comment !== undefined && !sameComment(client.comment, liveClient.comment)) {
        fields.comment = { from: liveClient.comment ?? null, to: client.comment };
      }
      if (client.groups) {
        const leavesDefault =
          liveNames.some((n) => n.toLowerCase() === "default") &&
          !client.groups.some((n) => n.toLowerCase() === "default");
        const next = resolveGroupIds(client.groups, index.byName);
        const same =
          next.missing.length === 0 &&
          sameIds(liveIds, next.ids) &&
          liveNames.map((n) => n.toLowerCase()).sort().join("\0") ===
            client.groups.map((n) => n.toLowerCase()).sort().join("\0");
        if (!same) {
          fields.groups = { from: liveNames, to: client.groups, leaves_default: leavesDefault };
        }
      }
      if (Object.keys(fields).length) {
        changes.push({
          section: "clients",
          action: "update",
          client: liveClient.client,
          id: liveClient.id,
          fields,
        });
      }
    }
    if (prune) {
      const declared = new Set(desired.clients.map((c) => c.client.toLowerCase()));
      for (const liveClient of liveClients) {
        if (!declared.has(String(liveClient.client).toLowerCase())) {
          changes.push({
            section: "clients",
            action: "delete",
            client: liveClient.client,
            id: liveClient.id,
          });
        }
      }
    }
  }

  const listsChanged = changes.some((c) => c.section === "lists");
  return { ok: errors.length === 0, errors, changes, listsChanged, index };
}

/**
 * @param {Record<string, unknown>[]} changes
 */
export function formatDiffLines(systemId, changes) {
  /** @type {string[]} */
  const lines = [];
  if (!changes.length) {
    lines.push(`${systemId}: no group/list/client changes`);
    return lines;
  }
  for (const change of changes) {
    const id =
      change.section === "groups"
        ? change.name
        : change.section === "lists"
          ? `${change.type} ${change.address}`
          : change.client;
    lines.push(`${systemId}: ${change.action} ${change.section} ${id}`);
    const fields = change.fields && typeof change.fields === "object" ? change.fields : null;
    if (fields) {
      for (const [field, diff] of Object.entries(fields)) {
        const row = /** @type {{ from: unknown, to: unknown, leaves_default?: boolean }} */ (diff);
        lines.push(`  ${field}: ${JSON.stringify(row.from)} -> ${JSON.stringify(row.to)}`);
        if (row.leaves_default) {
          lines.push(
            `  note: ${id} leaves the Default group, so it no longer receives Default block lists`,
          );
        }
      }
    }
  }
  return lines;
}

/**
 * Compare live group/list/client state between instances.
 * @param {{ systemId: string, live: { groups: any[], lists: any[], clients: any[] } }[]} snapshots
 */
export function diffInstances(snapshots) {
  /** @type {string[]} */
  const lines = [];
  if (snapshots.length < 2) return lines;
  const [first, ...rest] = snapshots;
  const summarize = (live) => {
    const index = groupIndex(live.groups);
    return {
      groups: live.groups
        .map((g) => `${g.name}|${g.enabled !== false}|${g.comment ?? ""}`)
        .sort(),
      lists: live.lists
        .map((l) => `${l.type}|${l.address}|${l.enabled !== false}|${l.comment ?? ""}|${groupNamesFromIds((l.groups ?? []).map(Number), index.byId).sort().join(",")}`)
        .sort(),
      clients: live.clients
        .map((c) => `${c.client}|${c.comment ?? ""}|${groupNamesFromIds((c.groups ?? []).map(Number), index.byId).sort().join(",")}`)
        .sort(),
    };
  };
  const base = summarize(first.live);
  for (const other of rest) {
    const next = summarize(other.live);
    for (const section of GROUP_SYNC_SECTIONS) {
      const a = new Set(base[section]);
      const b = new Set(next[section]);
      const onlyA = [...a].filter((x) => !b.has(x));
      const onlyB = [...b].filter((x) => !a.has(x));
      if (onlyA.length || onlyB.length) {
        lines.push(`${first.systemId} and ${other.systemId} differ in ${section}`);
        for (const row of onlyA) lines.push(`  only ${first.systemId}: ${row}`);
        for (const row of onlyB) lines.push(`  only ${other.systemId}: ${row}`);
      }
    }
  }
  return lines;
}

/**
 * Writable group fields for PUT. FTL resets omitted comment to NULL and omitted enabled to true.
 * @param {{ name?: unknown, enabled?: unknown, comment?: unknown }} live
 * @param {{ name: string, enabled?: boolean, comment?: string | null }} declared
 */
export function groupPutBody(live, declared) {
  return {
    name: declared.name || String(live?.name ?? ""),
    enabled: declared.enabled !== undefined ? declared.enabled : live?.enabled !== false,
    comment: declared.comment !== undefined ? declared.comment : (live?.comment ?? null),
  };
}

/**
 * @param {{ type?: unknown, enabled?: unknown, comment?: unknown }} live
 * @param {{ type: "allow" | "block", enabled?: boolean, comment?: string | null }} declared
 * @param {number[]} groupIds
 */
export function listPutBody(live, declared, groupIds) {
  return {
    type: declared.type || live?.type,
    enabled: declared.enabled !== undefined ? declared.enabled : live?.enabled !== false,
    comment: declared.comment !== undefined ? declared.comment : (live?.comment ?? null),
    groups: groupIds,
  };
}

/**
 * @param {{ comment?: unknown }} live
 * @param {{ comment?: string | null }} declared
 * @param {number[]} groupIds
 */
export function clientPutBody(live, declared, groupIds) {
  return {
    comment: declared.comment !== undefined ? declared.comment : (live?.comment ?? null),
    groups: groupIds,
  };
}

/**
 * @param {any} api
 * @param {ReturnType<typeof parseGroupSyncConfig>} desired
 * @param {ReturnType<typeof planInstanceSync>} plan
 * @param {Set<string>} sections
 */
async function applyPlan(api, desired, plan, sections) {
  const createsAndUpdates = plan.changes.filter((c) => c.action !== "delete");
  const deletes = plan.changes.filter((c) => c.action === "delete");

  const applySection = async (section, rows) => {
    for (const change of rows.filter((c) => c.section === section)) {
      if (section === "groups") {
        const declared = desired.groups.find((g) => g.name.toLowerCase() === String(change.name).toLowerCase());
        if (change.action === "create") {
          await api.createGroup({
            name: declared.name,
            enabled: declared.enabled ?? true,
            comment: declared.comment ?? null,
          });
        } else if (change.action === "update") {
          const live = (await api.getGroups()).find((g) => g.name === change.name);
          // PUT replaces the row. Omitted comment becomes NULL and omitted enabled becomes true.
          // Always send the merged writable fields. Sending the current name leaves the group unrenamed.
          await api.replaceGroup(String(change.name), groupPutBody(live, declared));
        }
      } else if (section === "lists") {
        const declared = desired.lists.find((l) => l.address === change.address && l.type === change.type);
        const liveGroups = await api.getGroups();
        const index = groupIndex(liveGroups);
        if (change.action === "create") {
          const names = declared.groups ?? ["Default"];
          const resolved = resolveGroupIds(names, index.byName);
          if (resolved.missing.length) {
            throw new Error(`list ${declared.address} references unknown group ${resolved.missing[0]}`);
          }
          await api.createList(declared.type, {
            address: declared.address,
            comment: declared.comment ?? null,
            groups: resolved.ids,
            enabled: declared.enabled ?? true,
          });
        } else if (change.action === "update") {
          const live = (await api.getLists()).find((l) => l.address === declared.address && l.type === declared.type);
          const names = declared.groups ?? groupNamesFromIds((live.groups ?? []).map(Number), index.byId);
          const resolved = resolveGroupIds(names, index.byName);
          if (resolved.missing.length) {
            throw new Error(`list ${declared.address} references unknown group ${resolved.missing[0]}`);
          }
          await api.replaceList(declared.address, declared.type, listPutBody(live, declared, resolved.ids));
        }
      } else if (section === "clients") {
        const declared = desired.clients.find((c) => c.client.toLowerCase() === String(change.client).toLowerCase());
        const liveGroups = await api.getGroups();
        const index = groupIndex(liveGroups);
        if (change.action === "create") {
          const names = declared.groups ?? ["Default"];
          const resolved = resolveGroupIds(names, index.byName);
          if (resolved.missing.length) {
            throw new Error(`client ${declared.client} references unknown group ${resolved.missing[0]}`);
          }
          await api.createClient({
            client: declared.client,
            comment: declared.comment ?? null,
            groups: resolved.ids,
          });
          // Pi-hole assigns Default on create. A declared membership without Default must replace it.
          if (declared.groups) {
            await api.replaceClient(declared.client, clientPutBody(
              { comment: declared.comment ?? null, groups: resolved.ids },
              declared,
              resolved.ids,
            ));
          }
        } else if (change.action === "update") {
          const live = (await api.getClients()).find(
            (c) => String(c.client).toLowerCase() === declared.client.toLowerCase(),
          );
          const names = declared.groups ?? groupNamesFromIds((live.groups ?? []).map(Number), index.byId);
          const resolved = resolveGroupIds(names, index.byName);
          if (resolved.missing.length) {
            throw new Error(`client ${declared.client} references unknown group ${resolved.missing[0]}`);
          }
          await api.replaceClient(String(live.client), clientPutBody(live, declared, resolved.ids));
        }
      }
    }
  };

  if (sections.has("groups")) await applySection("groups", createsAndUpdates);
  if (sections.has("lists")) await applySection("lists", createsAndUpdates);
  if (sections.has("clients")) await applySection("clients", createsAndUpdates);

  const deleteOrder = ["clients", "lists", "groups"];
  for (const section of deleteOrder) {
    if (!sections.has(section)) continue;
    for (const change of deletes.filter((c) => c.section === section)) {
      if (section === "groups") {
        if (change.id === 0 || String(change.name).toLowerCase() === "default") {
          throw new Error("refusing to delete the Default group");
        }
        await api.deleteGroup(String(change.name));
      } else if (section === "lists") {
        await api.deleteList(String(change.address), /** @type {"allow"|"block"} */ (change.type));
      } else {
        await api.deleteClient(String(change.client));
      }
    }
  }

  if (plan.listsChanged) {
    try {
      await api.updateGravity();
    } catch (e) {
      throw new Error(`gravity update failed: ${safeErrorMessage(e, api.secrets())}`);
    }
  }
}

/**
 * @param {any} api
 * @param {ReturnType<typeof parseGroupSyncConfig>} desired
 * @param {Set<string>} sections
 * @param {boolean} prune
 */
async function confirmInstance(api, desired, sections, prune) {
  const live = {
    groups: await api.getGroups(),
    lists: await api.getLists(),
    clients: await api.getClients(),
  };
  const plan = planInstanceSync({ desired, live, sections, prune });
  const leftover = plan.changes.filter((c) => c.action !== "delete" || prune);
  // After a successful apply, a fresh plan with the same prune flag should be empty.
  if (plan.changes.length) {
    throw new Error(`read-back did not match declared config (${plan.changes.length} remaining change(s))`);
  }
  void leftover;
  return live;
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.pihole
 * @param {{ systemId: string, baseUrl: string, password: string }[]} opts.instances
 * @param {boolean} [opts.dryRun]
 * @param {boolean} [opts.prune]
 * @param {Set<string> | null} [opts.sections]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(line: string) => void} [opts.log]
 * @param {(spec: { systemId: string, baseUrl: string, password: string }) => ReturnType<typeof createPiHoleApi>} [opts.apiFactory]
 */
export async function syncPiHoleGroups(opts) {
  const log = opts.log ?? (() => {});
  const parsed = parseGroupSyncConfig(opts.pihole);
  for (const warning of parsed.warnings) log(`warning: ${warning}`);
  if (!parsed.ok) {
    return { ok: false, message: parsed.errors.join("; "), errors: parsed.errors, warnings: parsed.warnings, writes: 0 };
  }

  const sections = opts.sections ?? new Set(GROUP_SYNC_SECTIONS.filter((s) => parsed.declared[s]));
  for (const section of sections) {
    if (!parsed.declared[section]) {
      return {
        ok: false,
        message: `--only ${section} requires pihole.${section} to be declared`,
        warnings: parsed.warnings,
        writes: 0,
      };
    }
  }

  const prune = opts.prune === true;
  const dryRun = opts.dryRun === true;
  const instances = opts.instances;
  if (!instances.length) {
    return { ok: false, message: "no Pi-hole instances selected", warnings: parsed.warnings, writes: 0 };
  }

  const factory =
    opts.apiFactory ??
    ((spec) =>
      createPiHoleApi({
        baseUrl: spec.baseUrl,
        password: spec.password,
        fetchImpl: opts.fetchImpl,
        log,
        label: spec.systemId,
      }));

  /** @type {{ systemId: string, api: ReturnType<typeof createPiHoleApi>, live: any }[]} */
  const opened = [];
  try {
    for (const spec of instances) {
      const api = factory(spec);
      try {
        await api.login();
        const live = {
          groups: await api.getGroups(),
          lists: await api.getLists(),
          clients: await api.getClients(),
        };
        opened.push({ systemId: spec.systemId, api, live });
      } catch (e) {
        await api.logout();
        const message = `${spec.systemId} is unreachable or authentication failed: ${safeErrorMessage(e, [spec.password])}`;
        for (const row of opened) await row.api.logout();
        return { ok: false, message, warnings: parsed.warnings, writes: 0 };
      }
    }

    /** @type {Record<string, unknown>[]} */
    const plans = [];
    for (const row of opened) {
      const plan = planInstanceSync({ desired: parsed, live: row.live, sections, prune });
      if (!plan.ok) {
        for (const item of opened) await item.api.logout();
        return {
          ok: false,
          message: `${row.systemId}: ${plan.errors.join("; ")}`,
          errors: plan.errors,
          warnings: parsed.warnings,
          writes: 0,
        };
      }
      plans.push({ systemId: row.systemId, plan, live: row.live });
      for (const line of formatDiffLines(row.systemId, plan.changes)) log(line);
    }

    const peerDiff = diffInstances(opened.map((row) => ({ systemId: row.systemId, live: row.live })));
    for (const line of peerDiff) log(line);

    if (dryRun) {
      for (const row of opened) await row.api.logout();
      return {
        ok: true,
        dry_run: true,
        warnings: parsed.warnings,
        peer_diff: peerDiff,
        instances: plans.map((p) => ({
          system_id: p.systemId,
          changes: p.plan.changes,
          lists_changed: p.plan.listsChanged,
        })),
        writes: 0,
      };
    }

    /** @type {Record<string, unknown>[]} */
    const results = [];
    for (let i = 0; i < opened.length; i++) {
      const row = opened[i];
      const plan = plans[i].plan;
      try {
        if (plan.changes.length || plan.listsChanged) {
          await applyPlan(row.api, parsed, plan, sections);
        }
        await confirmInstance(row.api, parsed, sections, prune);
        results.push({
          system_id: row.systemId,
          ok: true,
          changes: plan.changes,
          gravity: plan.listsChanged,
        });
      } catch (e) {
        const message = `${row.systemId}: ${safeErrorMessage(e, row.api.secrets())}`;
        log(message);
        for (const item of opened) await item.api.logout();
        return {
          ok: false,
          message,
          warnings: parsed.warnings,
          instances: results,
          stopped_before: opened.slice(i + 1).map((item) => item.systemId),
          writes: results.length,
        };
      }
    }

    for (const row of opened) await row.api.logout();
    return {
      ok: true,
      dry_run: false,
      warnings: parsed.warnings,
      peer_diff: peerDiff,
      instances: results,
    };
  } catch (e) {
    for (const row of opened) await row.api.logout();
    return { ok: false, message: safeErrorMessage(e, instances.map((i) => i.password)), warnings: parsed.warnings };
  }
}

/**
 * Read-only group/list/client listing with membership by name.
 * @param {object} opts
 * @param {{ systemId: string, baseUrl: string, password: string }} opts.instance
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(line: string) => void} [opts.log]
 * @param {(spec: { systemId: string, baseUrl: string, password: string }) => ReturnType<typeof createPiHoleApi>} [opts.apiFactory]
 */
export async function queryPiHoleGroups(opts) {
  const api =
    opts.apiFactory ??
    ((spec) =>
      createPiHoleApi({
        baseUrl: spec.baseUrl,
        password: spec.password,
        fetchImpl: opts.fetchImpl,
        log: opts.log,
        label: spec.systemId,
      }));
  const client = api(opts.instance);
  try {
    return await client.withSession(async () => {
      const groups = await client.getGroups();
      const lists = await client.getLists();
      const clients = await client.getClients();
      const index = groupIndex(groups);
      return {
        ok: true,
        groups: groups.map((g) => ({
          name: g.name,
          id: g.id,
          enabled: g.enabled !== false,
          comment: g.comment ?? null,
        })),
        lists: lists.map((l) => ({
          address: l.address,
          type: l.type,
          enabled: l.enabled !== false,
          comment: l.comment ?? null,
          groups: groupNamesFromIds((l.groups ?? []).map(Number), index.byId),
        })),
        clients: clients.map((c) => ({
          client: c.client,
          comment: c.comment ?? null,
          groups: groupNamesFromIds((c.groups ?? []).map(Number), index.byId),
        })),
      };
    });
  } catch (e) {
    await client.logout();
    return { ok: false, message: safeErrorMessage(e, [opts.instance.password]) };
  }
}
