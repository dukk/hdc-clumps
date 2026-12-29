import { buildZoneBundle } from "./bind-zones.mjs";
import { soaSerialFromTimestamp } from "./bind-zones.mjs";
import {
  canonicalOwner,
  diffCanonicalZones,
  formatDesiredRdata,
  nextSoaSerial,
  nsDelegationHidesChildren,
  parseCanonicalDump,
  parseZoneFile,
  recordsAtOwner,
  recordsEqual,
  replaceOwnerRecords,
  replaceSoaSerial,
  soaSerialOf,
} from "./bind-zonefile.mjs";

/** @param {string} s */
function stripDot(s) {
  return String(s ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
}

/**
 * Normalize --name against --zone. Refuses apex, @, wildcards, and names outside the zone.
 * @param {string} name
 * @param {string} zone
 */
export function resolveRecordOwner(name, zone) {
  const z = stripDot(zone);
  const raw = String(name ?? "").trim();
  if (!z) throw new Error("zone is required");
  if (!raw) throw new Error("name is required");
  if (raw === "@" || stripDot(raw) === z) {
    throw new Error("refusing zone apex / @; update a name below the apex");
  }
  if (raw.includes("*")) {
    throw new Error(`refusing wildcard name ${JSON.stringify(name)}`);
  }
  const stripped = stripDot(raw);
  let abs;
  if (raw.endsWith(".")) {
    abs = stripped;
  } else if (stripped === z || stripped.endsWith(`.${z}`)) {
    abs = stripped;
  } else if (stripped.includes(".")) {
    const zoneLabels = z.split(".");
    const nameLabels = stripped.split(".");
    const sameTld = nameLabels[nameLabels.length - 1] === zoneLabels[zoneLabels.length - 1];
    if (sameTld && nameLabels.length >= zoneLabels.length) {
      throw new Error(`name ${JSON.stringify(name)} is outside zone ${JSON.stringify(zone)}`);
    }
    abs = `${stripped}.${z}`;
  } else {
    abs = `${stripped}.${z}`;
  }
  if (abs === z) throw new Error("refusing zone apex / @; update a name below the apex");
  if (!abs.endsWith(`.${z}`)) {
    throw new Error(`name ${JSON.stringify(name)} is outside zone ${JSON.stringify(zone)}`);
  }
  const ownerCanon = canonicalOwner(`${abs}.`, z);
  if (!ownerCanon || ownerCanon === "@") {
    throw new Error("refusing zone apex / @; update a name below the apex");
  }
  if (ownerCanon.split(".").some((label) => label === "*" || label.includes("*"))) {
    throw new Error(`refusing wildcard name ${JSON.stringify(name)}`);
  }
  return { zone: z, ownerCanon, fqdn: `${ownerCanon}.${z}` };
}

/**
 * Merged records for one owner from the clump config (Cloudflare fallback included).
 * @param {object} opts
 * @param {string[]} opts.zoneIds
 * @param {Record<string, Record<string, unknown>>} opts.zoneDefinitions
 * @param {string} opts.zone
 * @param {string} opts.ownerCanon
 * @param {string} [opts.repoRoot]
 * @param {{ primaryNs: string; secondaryNs: string; primaryIp: string; secondaryIp: string; hostmaster: string }} opts.ns
 */
export function desiredRecordsForOwner(opts) {
  const zone = stripDot(opts.zone);
  const zoneIds = opts.zoneIds.map((id) => stripDot(id));
  const defs = Object.fromEntries(
    Object.entries(opts.zoneDefinitions).map(([id, def]) => [stripDot(id), def]),
  );
  if (!zoneIds.includes(zone) || !defs[zone]) {
    throw new Error(`unknown zone ${JSON.stringify(opts.zone)}`);
  }
  const { bundles } = buildZoneBundle(zoneIds, defs, opts.ns, {
    serial: "1",
    repoRoot: opts.repoRoot,
  });
  const bundle = bundles.find((b) => b.id === zone);
  if (!bundle) throw new Error(`unknown zone ${JSON.stringify(opts.zone)}`);
  const want = opts.ownerCanon;
  const records = bundle.records.filter((r) => canonicalOwner(r.name, zone) === want);
  if (!records.length) {
    throw new Error(
      `merged config has no records for ${want}.${zone}; refusing to delete live records`,
    );
  }
  return records;
}

/**
 * Plan a single-owner zone edit. Does not talk to any host.
 * @param {object} opts
 * @param {string} opts.liveText
 * @param {string} opts.zone
 * @param {string} opts.ownerCanon
 * @param {{ type: string; name: string; data: string; ttl: number }[]} opts.desired
 * @param {string} [opts.dateSerial]
 */
export function planOwnerUpdate(opts) {
  const parsed = parseZoneFile(opts.liveText, opts.zone);
  if (!parsed.soa) throw new Error("live zone file has no SOA record");
  const liveSerial = soaSerialOf(parsed.soa);
  const liveAtOwner = recordsAtOwner(parsed.records, opts.ownerCanon);
  const hidden = nsDelegationHidesChildren(parsed.records, opts.ownerCanon, opts.desired);
  if (hidden.length) {
    const names = [...new Set(hidden.map((r) => r.ownerCanon))].join(", ");
    throw new Error(
      `refusing NS delegation at ${opts.ownerCanon}: live records beneath it would be hidden (${names})`,
    );
  }

  const liveComparable = liveAtOwner.map((r) => ({
    type: r.type,
    rdata: r.rdata,
    ttl: r.ttl,
  }));
  const desiredComparable = opts.desired.map((r) => ({
    type: r.type.toUpperCase(),
    rdata: formatDesiredRdata(r),
    ttl: r.ttl,
  }));

  const sameCount = liveComparable.length === desiredComparable.length;
  const same =
    sameCount &&
    desiredComparable.every((d) => liveComparable.some((l) => recordsEqual(l, d))) &&
    liveComparable.every((l) => desiredComparable.some((d) => recordsEqual(l, d)));

  if (same) {
    return {
      changed: false,
      liveSerial,
      newSerial: liveSerial,
      beforeRecords: liveAtOwner,
      afterRecords: opts.desired,
      newText: opts.liveText,
      parsed,
    };
  }

  const dateSerial = opts.dateSerial ?? soaSerialFromTimestamp();
  const newSerial = nextSoaSerial(liveSerial, dateSerial);
  let newText = replaceOwnerRecords(parsed, opts.ownerCanon, opts.desired);
  newText = replaceSoaSerial(newText, liveSerial, newSerial, opts.zone);
  const afterParsed = parseZoneFile(newText, opts.zone);
  return {
    changed: true,
    liveSerial,
    newSerial,
    beforeRecords: liveAtOwner,
    afterRecords: opts.desired,
    newText,
    parsed,
    afterParsed,
  };
}

/**
 * @param {string} beforeDump
 * @param {string} afterDump
 * @param {string} zone
 * @param {string} ownerCanon
 */
export function assertOnlyOwnerAndSerialChanged(beforeDump, afterDump, zone, ownerCanon) {
  const diff = diffCanonicalZones(
    parseCanonicalDump(beforeDump),
    parseCanonicalDump(afterDump),
    zone,
    ownerCanon,
  );
  if (!diff.ok) {
    throw new Error(`canonical zone changed outside ${ownerCanon} / SOA serial: ${diff.unexpected.join("; ")}`);
  }
  return diff;
}

/**
 * Human-readable records at one owner.
 * @param {{ type: string; ttl?: number | null; rdata?: string; data?: string }[]} records
 */
export function formatOwnerRecordList(records) {
  if (!records.length) return "  (none)";
  return records
    .map((r) => {
      const data = r.rdata ?? r.data ?? "";
      const ttl = r.ttl != null ? ` ttl=${r.ttl}` : "";
      return `  ${r.type.toUpperCase()} ${data}${ttl}`;
    })
    .join("\n");
}
