/**
 * IPv4 helpers for declared UniFi network validation.
 */

/**
 * @param {unknown} v
 */
export function strField(v) {
  return typeof v === "string" ? v.trim() : v !== undefined && v !== null ? String(v).trim() : "";
}

/**
 * @param {string} ip
 * @returns {number | null}
 */
export function ipv4ToInt(ip) {
  const parts = strField(ip).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    n = (n << 8) + octet;
  }
  return n >>> 0;
}

/**
 * @param {number} n
 */
export function intToIpv4(n) {
  const v = n >>> 0;
  return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join(".");
}

/**
 * @param {string} value
 */
export function isIpv4(value) {
  return ipv4ToInt(value) !== null;
}

/**
 * Parse a CIDR. Host bits may be set (gateway/prefix form).
 * @param {string} cidr
 * @returns {{ cidr: string; network: number; broadcast: number; prefix: number; mask: number } | null}
 */
export function parseCidr(cidr) {
  const raw = strField(cidr);
  const slash = raw.lastIndexOf("/");
  if (slash <= 0) return null;
  const ip = ipv4ToInt(raw.slice(0, slash));
  const prefix = Number(raw.slice(slash + 1));
  if (ip === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ip & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return {
    cidr: `${intToIpv4(network)}/${prefix}`,
    network,
    broadcast,
    prefix,
    mask,
  };
}

/**
 * @param {string} ip
 * @param {{ network: number; broadcast: number }} cidr
 */
export function ipInCidr(ip, cidr) {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  return n >= cidr.network && n <= cidr.broadcast;
}

/**
 * Usable host address: inside the subnet and not the network or broadcast address.
 * @param {string} ip
 * @param {{ network: number; broadcast: number; prefix: number }} cidr
 */
export function ipIsHostInCidr(ip, cidr) {
  const n = ipv4ToInt(ip);
  if (n === null || !ipInCidr(ip, cidr)) return false;
  if (cidr.prefix >= 31) return true;
  return n !== cidr.network && n !== cidr.broadcast;
}

/**
 * @param {{ network: number; broadcast: number }} a
 * @param {{ network: number; broadcast: number }} b
 */
export function cidrsOverlap(a, b) {
  return a.network <= b.broadcast && b.network <= a.broadcast;
}

/**
 * @param {string} mac
 */
export function normalizeMac(mac) {
  const hex = strField(mac).toLowerCase().replace(/[^0-9a-f]/g, "");
  if (hex.length !== 12) return "";
  return hex.match(/.{2}/g)?.join(":") ?? "";
}

/**
 * @param {string} start
 * @param {string} end
 */
export function ipRangeOrdered(start, end) {
  const a = ipv4ToInt(start);
  const b = ipv4ToInt(end);
  if (a === null || b === null) return false;
  return a <= b;
}

/**
 * Inclusive range contains ip.
 * @param {string} ip
 * @param {string} start
 * @param {string} end
 */
export function ipInRange(ip, start, end) {
  const n = ipv4ToInt(ip);
  const a = ipv4ToInt(start);
  const b = ipv4ToInt(end);
  if (n === null || a === null || b === null) return false;
  return n >= a && n <= b;
}

/**
 * Controller host from a base URL, only when the host is a literal IPv4 address.
 * @param {string} baseUrl
 */
export function controllerIpv4FromUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname;
    return isIpv4(host) ? host : "";
  } catch {
    return "";
  }
}
