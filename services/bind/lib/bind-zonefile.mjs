/**
 * BIND zone-file parser and single-owner editor.
 * Refuses $INCLUDE / $GENERATE. Keeps comments, $TTL, $ORIGIN, and unrelated records.
 *
 * Owner inheritance follows BIND: a line that starts with whitespace continues the
 * previous owner. Column-0 names are new owners.
 */

const UNSAFE_DIRECTIVES = new Set(["$INCLUDE", "$GENERATE"]);
const KNOWN_DIRECTIVES = new Set(["$TTL", "$ORIGIN"]);

/** @param {string} s */
function stripTrailingDot(s) {
  return s.endsWith(".") ? s.slice(0, -1) : s;
}

/**
 * @param {string} name
 * @param {string} origin
 */
export function absolutizeOwner(name, origin) {
  const raw = String(name ?? "").trim();
  const apex = stripTrailingDot(String(origin ?? "").trim()).toLowerCase();
  if (!raw || raw === "@") return apex;
  if (raw === ".") return "";
  if (raw.endsWith(".")) return stripTrailingDot(raw).toLowerCase();
  return `${raw.toLowerCase()}.${apex}`;
}

/**
 * Canonical relative owner for comparisons (`@` at apex).
 * @param {string} name
 * @param {string} zone
 */
export function canonicalOwner(name, zone) {
  const z = stripTrailingDot(zone).toLowerCase();
  const abs = absolutizeOwner(name, z);
  if (abs === z) return "@";
  if (z && abs.endsWith(`.${z}`)) return abs.slice(0, -(z.length + 1));
  return abs;
}

/**
 * Split a zone line into tokens, keeping quoted strings intact.
 * @param {string} line
 */
function tokenizeLine(line) {
  /** @type {string[]} */
  const tokens = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i];
    if (c === " " || c === "\t") {
      i += 1;
      continue;
    }
    if (c === ";") break;
    if (c === "(" || c === ")") {
      tokens.push(c);
      i += 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let value = '"';
      while (j < n) {
        const ch = line[j];
        value += ch;
        if (ch === "\\" && j + 1 < n) {
          value += line[j + 1];
          j += 2;
          continue;
        }
        if (ch === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      if (!value.endsWith('"') || value.length < 2) {
        throw new Error("unterminated quoted string");
      }
      tokens.push(value);
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !" \t();\"".includes(line[j])) j += 1;
    tokens.push(line.slice(i, j));
    i = j;
  }
  return tokens;
}

/**
 * @typedef {object} ZoneRecord
 * @property {string} ownerRaw
 * @property {string} ownerAbs
 * @property {string} ownerCanon
 * @property {number | null} ttl
 * @property {string} rrClass
 * @property {string} type
 * @property {string} rdata
 * @property {string[]} rdataParts
 * @property {number} startLine
 * @property {number} endLine
 * @property {boolean} inheritedOwner
 */

/**
 * @typedef {object} ParsedZone
 * @property {string} zone
 * @property {string} origin
 * @property {number | null} ttl
 * @property {string} text
 * @property {string[]} lines
 * @property {ZoneRecord[]} records
 * @property {ZoneRecord | null} soa
 */

/**
 * Parse a BIND master file. Throws on unsafe directives or syntax it cannot handle.
 * @param {string} text
 * @param {string} zone
 * @returns {ParsedZone}
 */
export function parseZoneFile(text, zone) {
  const zoneId = stripTrailingDot(zone).toLowerCase();
  const src = String(text);
  const lines = src.split(/\n/);
  let origin = zoneId;
  /** @type {number | null} */
  let ttl = null;
  /** @type {string | null} */
  let lastOwnerRaw = null;
  /** @type {ZoneRecord[]} */
  const records = [];

  let i = 0;
  while (i < lines.length) {
    const startLine = i + 1;
    let raw = lines[i] ?? "";
    if (i === lines.length - 1 && raw === "" && src.endsWith("\n")) break;

    const startsWithWs = /^[ \t]/.test(raw);
    let combined = stripComment(raw);
    let paren = countParenDelta(raw);
    while (paren > 0) {
      i += 1;
      if (i >= lines.length) throw new Error(`unbalanced parentheses starting at line ${startLine}`);
      combined += ` ${stripComment(lines[i] ?? "")}`;
      paren += countParenDelta(lines[i] ?? "");
    }
    if (paren < 0) throw new Error(`unbalanced ')' near line ${startLine}`);

    const tokens = tokenizeLine(combined);
    i += 1;
    if (!tokens.length) continue;

    const first = tokens[0];
    if (first.startsWith("$")) {
      const dir = first.toUpperCase();
      if (UNSAFE_DIRECTIVES.has(dir) || !KNOWN_DIRECTIVES.has(dir)) {
        throw new Error(`zone file uses ${dir}, which cannot be edited safely`);
      }
      if (dir === "$ORIGIN") {
        if (!tokens[1]) throw new Error("$ORIGIN needs a name");
        origin = absolutizeOwner(tokens[1], origin);
      } else if (dir === "$TTL") {
        if (!tokens[1] || !/^\d+/.test(tokens[1])) throw new Error("$TTL needs a number");
        ttl = parseInt(tokens[1], 10);
      }
      continue;
    }

    let idx = 0;
    let ownerRaw;
    let inheritedOwner = false;
    if (startsWithWs) {
      if (!lastOwnerRaw) {
        throw new Error(`record with blank owner before any name near line ${startLine}`);
      }
      ownerRaw = lastOwnerRaw;
      inheritedOwner = true;
    } else {
      ownerRaw = tokens[0];
      lastOwnerRaw = ownerRaw;
      idx = 1;
    }

    /** @type {number | null} */
    let recTtl = ttl;
    let rrClass = "IN";
    if (tokens[idx] && /^\d+$/.test(tokens[idx])) {
      recTtl = Number(tokens[idx]);
      idx += 1;
    }
    if (tokens[idx] && /^(IN|CH|HS)$/i.test(tokens[idx])) {
      rrClass = tokens[idx].toUpperCase();
      idx += 1;
    }
    if (tokens[idx] && /^\d+$/.test(tokens[idx])) {
      recTtl = Number(tokens[idx]);
      idx += 1;
    }
    const typeTok = tokens[idx];
    if (!typeTok) throw new Error(`zone record missing type near line ${startLine}`);
    const type = typeTok.toUpperCase();
    idx += 1;
    const rdataParts = tokens.slice(idx).filter((t) => t !== "(" && t !== ")");
    if (!rdataParts.length) {
      throw new Error(`zone record ${type} missing rdata near line ${startLine}`);
    }
    const ownerAbs = absolutizeOwner(ownerRaw, origin);
    records.push({
      ownerRaw,
      ownerAbs,
      ownerCanon: canonicalOwner(`${ownerAbs}.`, zoneId),
      ttl: recTtl,
      rrClass,
      type,
      rdata: rdataParts.join(" "),
      rdataParts,
      startLine,
      endLine: i,
      inheritedOwner,
    });
  }

  const soa = records.find((r) => r.type === "SOA") ?? null;
  return { zone: zoneId, origin, ttl, text: src, lines, records, soa };
}

/**
 * Strip a `;` comment, leaving quoted semicolons intact.
 * @param {string} line
 */
function stripComment(line) {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && line[i - 1] !== "\\") inQuote = !inQuote;
    if (c === ";" && !inQuote) return line.slice(0, i);
  }
  return line;
}

/**
 * @param {string} line
 */
function countParenDelta(line) {
  let n = 0;
  let inQuote = false;
  const text = stripComment(line);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' && text[i - 1] !== "\\") inQuote = !inQuote;
    if (inQuote) continue;
    if (c === "(") n += 1;
    if (c === ")") n -= 1;
  }
  return n;
}

/**
 * @param {string} serial
 */
export function parseSerial(serial) {
  const n = Number(String(serial).trim());
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
  return n >>> 0;
}

/**
 * RFC 1982: true when a is strictly ahead of b.
 * @param {number} a
 * @param {number} b
 */
export function serialAhead(a, b) {
  const aa = a >>> 0;
  const bb = b >>> 0;
  return aa !== bb && ((aa - bb) >>> 0) < 0x80000000;
}

/**
 * Next serial that is always higher than the live serial.
 * Prefers the clump date format when that value is ahead of live.
 * @param {string} liveSerial
 * @param {string} dateSerial
 */
export function nextSoaSerial(liveSerial, dateSerial) {
  const live = parseSerial(liveSerial);
  const dated = parseSerial(dateSerial);
  if (live === null) {
    throw new Error(`live SOA serial ${JSON.stringify(liveSerial)} is not a valid serial`);
  }
  if (dated !== null && serialAhead(dated, live)) return String(dated);
  const bumped = (live + 1) >>> 0;
  if (bumped === 0) throw new Error("SOA serial wrapped to 0; refuse to bump");
  return String(bumped);
}

/**
 * @param {string} type
 * @param {string} rdata
 */
export function normalizeRdata(type, rdata) {
  const t = type.toUpperCase();
  const raw = String(rdata).trim().replace(/\s+/g, " ");
  if (t === "TXT") return raw;
  if (t === "A" || t === "AAAA") return raw.toLowerCase();
  if (t === "MX") {
    const m = raw.match(/^(\d+)\s+(\S+)$/);
    if (!m) return raw.toLowerCase();
    const host = m[2].endsWith(".") ? m[2].toLowerCase() : `${m[2].toLowerCase()}.`;
    return `${m[1]} ${host}`;
  }
  if (t === "SOA") {
    const parts = raw.replace(/[()]/g, " ").trim().split(/\s+/);
    if (parts.length >= 2) {
      parts[0] = parts[0].toLowerCase();
      parts[1] = parts[1].toLowerCase();
    }
    return parts.join(" ");
  }
  if (t === "NS" || t === "CNAME" || t === "PTR") {
    return raw.endsWith(".") ? raw.toLowerCase() : `${raw.toLowerCase()}.`;
  }
  return raw.toLowerCase();
}

/**
 * @param {{ type: string; rdata?: string; data?: string; ttl?: number | null }} a
 * @param {{ type: string; rdata?: string; data?: string; ttl?: number | null }} b
 */
export function recordsEqual(a, b) {
  const ar = a.rdata ?? a.data ?? "";
  const br = b.rdata ?? b.data ?? "";
  return (
    a.type.toUpperCase() === b.type.toUpperCase() &&
    normalizeRdata(a.type, ar) === normalizeRdata(b.type, br) &&
    (a.ttl ?? null) === (b.ttl ?? null)
  );
}

/**
 * @param {ZoneRecord[]} records
 * @param {string} ownerCanon
 */
export function recordsAtOwner(records, ownerCanon) {
  return records.filter((r) => r.ownerCanon === ownerCanon && r.type !== "SOA");
}

/**
 * @param {{ type: string; data: string }} rec
 */
export function formatDesiredRdata(rec) {
  const type = rec.type.toUpperCase();
  if (type === "A" || type === "AAAA" || type === "TXT" || type === "MX") return rec.data;
  return rec.data.endsWith(".") ? rec.data : `${rec.data}.`;
}

/**
 * SOA serial is the first integer in SOA rdata.
 * @param {ZoneRecord} soa
 */
export function soaSerialOf(soa) {
  const parts = soa.rdata.replace(/[()]/g, " ").trim().split(/\s+/);
  const serial = parts.find((p) => /^\d+$/.test(p));
  if (!serial) throw new Error("SOA record has no serial");
  return serial;
}

/**
 * Replace SOA serial in the original zone text, keeping formatting.
 * Only the SOA record lines are searched, so a matching $TTL is left alone.
 * @param {string} text
 * @param {string} oldSerial
 * @param {string} newSerial
 * @param {string} [zone]
 */
export function replaceSoaSerial(text, oldSerial, newSerial, zone) {
  const re = new RegExp(`(^|[^0-9])${oldSerial}(?=[^0-9]|$)`);
  if (zone) {
    const parsed = parseZoneFile(text, zone);
    if (!parsed.soa) throw new Error("live zone file has no SOA record");
    const lines = parsed.lines.slice();
    let replaced = false;
    for (let i = parsed.soa.startLine - 1; i < parsed.soa.endLine; i++) {
      if (re.test(lines[i] ?? "")) {
        lines[i] = String(lines[i]).replace(re, `$1${newSerial}`);
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      throw new Error(`could not find SOA serial ${oldSerial} in zone text`);
    }
    const joined = lines.join("\n");
    return text.endsWith("\n") && !joined.endsWith("\n") ? `${joined}\n` : joined;
  }
  if (!re.test(text)) {
    throw new Error(`could not find SOA serial ${oldSerial} in zone text`);
  }
  return text.replace(re, `$1${newSerial}`);
}

/**
 * Replace records at one owner. Unrelated lines stay as they were.
 * After removal, a following inherited-owner line is rewritten with an explicit owner
 * so it does not attach to the replacement records.
 * @param {ParsedZone} parsed
 * @param {string} ownerCanon
 * @param {{ type: string; name: string; data: string; ttl: number }[]} desired
 */
export function replaceOwnerRecords(parsed, ownerCanon, desired) {
  const targets = recordsAtOwner(parsed.records, ownerCanon);
  const drop = new Set();
  for (const rec of targets) {
    for (let ln = rec.startLine; ln <= rec.endLine; ln++) drop.add(ln);
  }

  const ownerOut = ownerCanon === "@" ? "@" : ownerCanon;
  const rendered = desired.map(
    (rec) => `${ownerOut}\t${rec.ttl}\tIN\t${rec.type.toUpperCase()}\t${formatDesiredRdata(rec)}`,
  );

  /** @type {Map<number, ZoneRecord>} */
  const byStart = new Map(parsed.records.map((r) => [r.startLine, r]));

  /** @type {string[]} */
  const out = [];
  let inserted = false;
  const endsWithNl = parsed.text.endsWith("\n");
  const lastIdx = parsed.lines.length - (endsWithNl ? 1 : 0);
  for (let i = 0; i < lastIdx; i++) {
    const lineNo = i + 1;
    if (drop.has(lineNo)) {
      if (!inserted) {
        out.push(...rendered);
        inserted = true;
      }
      continue;
    }
    const rec = byStart.get(lineNo);
    let line = parsed.lines[i] ?? "";
    if (rec?.inheritedOwner && drop.has(rec.startLine - 1)) {
      line = `${rec.ownerRaw}\t${line.trim()}`;
    }
    out.push(line);
  }
  if (!inserted) {
    if (out.length && out[out.length - 1] !== "") out.push("");
    out.push(...rendered);
  }
  return `${out.join("\n")}\n`;
}

/**
 * Canonical RR set from named-checkzone -D / named-compilezone -D output.
 * @param {string} dump
 */
export function parseCanonicalDump(dump) {
  /** @type {{ owner: string; ttl: string; type: string; rdata: string }[]} */
  const out = [];
  for (const line of String(dump).split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(";")) continue;
    const m = trimmed.match(/^(\S+)\s+(\d+)\s+IN\s+(\S+)\s+(.+)$/i);
    if (!m) continue;
    out.push({
      owner: stripTrailingDot(m[1]).toLowerCase(),
      ttl: m[2],
      type: m[3].toUpperCase(),
      rdata: m[4].trim(),
    });
  }
  return out;
}

/**
 * Compare canonical dumps. Only the target owner (non-SOA) and SOA serial may differ.
 * @param {ReturnType<typeof parseCanonicalDump>} before
 * @param {ReturnType<typeof parseCanonicalDump>} after
 * @param {string} zone
 * @param {string} ownerCanon
 */
export function diffCanonicalZones(before, after, zone, ownerCanon) {
  const zoneAbs = stripTrailingDot(zone).toLowerCase();
  const targetAbs = ownerCanon === "@" ? zoneAbs : `${ownerCanon}.${zoneAbs}`;

  const keyOther = (r) => `${r.owner}|${r.ttl}|${r.type}|${normalizeRdata(r.type, r.rdata)}`;
  const othersBefore = before.filter((r) => !(r.owner === targetAbs && r.type !== "SOA") && r.type !== "SOA");
  const othersAfter = after.filter((r) => !(r.owner === targetAbs && r.type !== "SOA") && r.type !== "SOA");
  const soaBefore = before.filter((r) => r.type === "SOA");
  const soaAfter = after.filter((r) => r.type === "SOA");

  const bag = (rows) => {
    /** @type {Map<string, number>} */
    const m = new Map();
    for (const r of rows) {
      const k = keyOther(r);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const b = bag(othersBefore);
  const a = bag(othersAfter);
  /** @type {string[]} */
  const unexpected = [];
  for (const [k, n] of b) {
    if ((a.get(k) ?? 0) !== n) unexpected.push(`removed or changed: ${k}`);
  }
  for (const [k, n] of a) {
    if ((b.get(k) ?? 0) !== n) unexpected.push(`added or changed: ${k}`);
  }

  const soaKeep = (rows) =>
    rows.map((r) => {
      const parts = r.rdata.replace(/[()]/g, " ").trim().split(/\s+/);
      return `${r.owner}|${r.ttl}|SOA|${(parts[0] ?? "").toLowerCase()}|${(parts[1] ?? "").toLowerCase()}|${parts.slice(3).join(" ")}`;
    });
  if (soaBefore.length !== 1 || soaAfter.length !== 1) {
    unexpected.push("SOA record count changed");
  } else if (soaKeep(soaBefore)[0] !== soaKeep(soaAfter)[0]) {
    unexpected.push("SOA fields other than serial changed");
  }

  return { ok: unexpected.length === 0, unexpected };
}

/**
 * True when `child` is a strict subdomain of `owner`.
 * @param {string} childCanon
 * @param {string} ownerCanon
 */
export function isStrictSubowner(childCanon, ownerCanon) {
  if (!childCanon || childCanon === "@" || childCanon === ownerCanon) return false;
  return childCanon.endsWith(`.${ownerCanon}`);
}

/**
 * Live children hidden by a new NS delegation at ownerCanon.
 * @param {ZoneRecord[]} liveRecords
 * @param {string} ownerCanon
 * @param {{ type: string }[]} desired
 */
export function nsDelegationHidesChildren(liveRecords, ownerCanon, desired) {
  const wantsNs = desired.some((r) => r.type.toUpperCase() === "NS");
  if (!wantsNs || ownerCanon === "@") return [];
  return liveRecords.filter((r) => isStrictSubowner(r.ownerCanon, ownerCanon));
}
