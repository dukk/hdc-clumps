import { isIP } from "node:net";

/** Marker prefix on Access app and reusable-policy names managed by this clump. */
export const HDC_ACCESS_NAME_PREFIX = "hdc-managed:";

const ACCESS_INCLUDE_KEYS = new Set(["emails", "everyone", "ip_ranges"]);

/** @typedef {{ id: string; type: string; name: string }} ConfigAccessIdp */
/**
 * @typedef {object} ConfigAccessPolicy
 * @property {string} id
 * @property {string} name
 * @property {"allow" | "bypass" | "deny" | "non_identity"} decision
 * @property {number} precedence
 * @property {string[]} emails
 * @property {boolean} everyone
 * @property {string[]} ip_ranges
 */
/**
 * @typedef {object} ConfigAccessApp
 * @property {string} id
 * @property {string} name
 * @property {string} domain
 * @property {string} path
 * @property {string} uri
 * @property {string[]} destinations
 * @property {string} session_duration
 * @property {string[]} allowed_idp_ids
 * @property {boolean} app_launcher_visible
 * @property {boolean} auto_redirect_to_identity
 * @property {ConfigAccessPolicy[]} policies
 */

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {string} id
 */
export function managedAccessName(id) {
  return `${HDC_ACCESS_NAME_PREFIX} ${id}`;
}

/**
 * @param {unknown} name
 * @returns {string | null} managed id, or null when the name is not hdc-managed
 */
export function managedIdFromName(name) {
  const raw = String(name ?? "").trim();
  if (!raw.startsWith(HDC_ACCESS_NAME_PREFIX)) return null;
  const id = raw.slice(HDC_ACCESS_NAME_PREFIX.length).trim();
  return id || null;
}

/**
 * @param {string} domain
 * @param {string} path
 */
export function accessDestinationUri(domain, path) {
  const host = String(domain ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  let p = String(path ?? "").trim();
  if (!host) return "";
  if (!p || p === "/") return host;
  if (p.startsWith("/")) p = p.slice(1);
  return `${host}/${p}`;
}

/**
 * Specificity used to document path precedence. Longer URIs win; a wildcard
 * path is more specific than the bare hostname.
 * @param {string} uri
 */
export function accessUriSpecificity(uri) {
  const u = String(uri ?? "").trim().toLowerCase();
  const slash = u.indexOf("/");
  if (slash < 0) return 0;
  return u.length - slash;
}

/**
 * True when `specificUri` is a stricter path under the same host as `baseUri`.
 * Cloudflare Access evaluates the most specific matching application and does
 * not inherit the parent application's policies.
 * @param {string} specificUri
 * @param {string} baseUri
 */
export function accessPathTakesPrecedence(specificUri, baseUri) {
  const specific = String(specificUri ?? "").trim().toLowerCase();
  const base = String(baseUri ?? "").trim().toLowerCase();
  if (!specific || !base || specific === base) return false;
  const baseHost = base.split("/")[0];
  const specificHost = specific.split("/")[0];
  if (baseHost !== specificHost) return false;
  if (!specific.startsWith(`${baseHost}/`)) return false;
  if (base === baseHost) return accessUriSpecificity(specific) > 0;
  const basePrefix = base.endsWith("/*") ? base.slice(0, -1) : `${base}/`;
  return specific.startsWith(basePrefix) || specific.startsWith(`${base}/`);
}

/**
 * Canonical IPv4 or IPv6 CIDR. A bare address becomes /32 or /128.
 * Host bits are masked so 192.0.2.10/24 and 192.0.2.0/24 compare equal.
 * @param {unknown} value
 * @param {string} [context]
 * @returns {string}
 */
export function canonicalizeAccessCidr(value, context = "ip range") {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error(`${context}: IP range is empty`);
  const slash = raw.lastIndexOf("/");
  const addr = slash >= 0 ? raw.slice(0, slash).trim() : raw;
  const prefixRaw = slash >= 0 ? raw.slice(slash + 1).trim() : "";
  const family = isIP(addr);
  if (family !== 4 && family !== 6) {
    throw new Error(`${context}: ${JSON.stringify(raw)} is not an IPv4 or IPv6 address or CIDR`);
  }
  const maxPrefix = family === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (slash >= 0) {
    if (!/^\d{1,3}$/.test(prefixRaw)) {
      throw new Error(`${context}: ${JSON.stringify(raw)} has an invalid CIDR prefix`);
    }
    prefix = Number(prefixRaw);
    if (prefix > maxPrefix) {
      throw new Error(`${context}: ${JSON.stringify(raw)} prefix must be 0-${maxPrefix}`);
    }
  }
  if (family === 4) return `${maskIpv4(addr, prefix)}/${prefix}`;
  return `${maskIpv6(addr, prefix)}/${prefix}`;
}

/**
 * @param {string} addr
 * @param {number} prefix
 */
function maskIpv4(addr, prefix) {
  const parts = addr.split(".").map((p) => Number(p));
  let n = ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  n = (n & mask) >>> 0;
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

/**
 * @param {string} addr
 * @returns {number[] | null} eight 16-bit hextets
 */
function ipv6Hextets(addr) {
  let input = addr.toLowerCase();
  const dotted = input.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    if (isIP(dotted[2]) !== 4) return null;
    const oct = dotted[2].split(".").map((p) => Number(p));
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    input = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.some((h) => !h) || tail.some((h) => !h)) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const filled = [...head, ...Array(Math.max(missing, 0)).fill("0"), ...tail];
  if (filled.length !== 8) return null;
  /** @type {number[]} */
  const out = [];
  for (const h of filled) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    out.push(parseInt(h, 16));
  }
  return out;
}

/**
 * @param {number[]} hextets
 */
function formatIpv6(hextets) {
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (hextets[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && hextets[j] === 0) j += 1;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (bestLen < 2) return hextets.map((h) => h.toString(16)).join(":");
  const left = hextets.slice(0, bestStart).map((h) => h.toString(16)).join(":");
  const right = hextets.slice(bestStart + bestLen).map((h) => h.toString(16)).join(":");
  if (!left && !right) return "::";
  if (!left) return `::${right}`;
  if (!right) return `${left}::`;
  return `${left}::${right}`;
}

/**
 * @param {string} addr
 * @param {number} prefix
 */
function maskIpv6(addr, prefix) {
  const hextets = ipv6Hextets(addr);
  if (!hextets) throw new Error(`invalid IPv6 address ${JSON.stringify(addr)}`);
  let bits = prefix;
  for (let i = 0; i < 8; i++) {
    if (bits >= 16) {
      bits -= 16;
      continue;
    }
    if (bits <= 0) {
      hextets[i] = 0;
      continue;
    }
    const mask = (0xffff << (16 - bits)) & 0xffff;
    hextets[i] &= mask;
    bits = 0;
  }
  return formatIpv6(hextets);
}

/**
 * @param {unknown} raw
 * @param {string} context
 * @returns {string[]}
 */
function parseIpRanges(raw, context) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${context}: include.ip_ranges must be an array of CIDR strings`);
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const [i, value] of raw.entries()) {
    const cidr = canonicalizeAccessCidr(value, `${context} include.ip_ranges[${i}]`);
    if (seen.has(cidr)) continue;
    seen.add(cidr);
    out.push(cidr);
  }
  return out;
}

/**
 * @param {unknown} raw
 * @param {string} context
 * @returns {ConfigAccessPolicy}
 */
function parsePolicy(raw, context) {
  if (!isObject(raw)) throw new Error(`${context}: policy must be an object`);
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) throw new Error(`${context}: policy id required`);
  const decisionRaw = typeof raw.decision === "string" ? raw.decision.trim().toLowerCase() : "";
  if (
    decisionRaw !== "allow" &&
    decisionRaw !== "bypass" &&
    decisionRaw !== "deny" &&
    decisionRaw !== "non_identity"
  ) {
    throw new Error(`${context}: decision must be allow, bypass, deny, or non_identity`);
  }
  if (raw.include !== undefined && !isObject(raw.include)) {
    throw new Error(`${context}: include must be an object`);
  }
  const include = isObject(raw.include) ? raw.include : {};
  for (const key of Object.keys(include)) {
    if (!ACCESS_INCLUDE_KEYS.has(key)) {
      throw new Error(
        `${context}: unknown include key ${JSON.stringify(key)}; supported keys are emails, everyone, ip_ranges`
      );
    }
  }
  const emails = Array.isArray(include.emails)
    ? include.emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
    : Array.isArray(raw.emails)
      ? raw.emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
      : [];
  const everyone = include.everyone === true || raw.everyone === true;
  const ip_ranges = parseIpRanges(include.ip_ranges, context);
  const hasInclude = everyone || emails.length > 0 || ip_ranges.length > 0;
  if (decisionRaw === "non_identity" && everyone) {
    throw new Error(
      `${context}: non_identity policy cannot include everyone; that would open the application to the world`
    );
  }
  // Bypass + everyone stays valid for the ACME HTTP-01 path app, which must be public.
  if (decisionRaw === "bypass" && everyone && (emails.length || ip_ranges.length)) {
    throw new Error(`${context}: bypass policy include.everyone cannot be combined with emails or ip_ranges`);
  }
  if (decisionRaw === "allow" && !hasInclude) {
    throw new Error(`${context}: allow policy needs include.emails, include.everyone, or include.ip_ranges`);
  }
  if ((decisionRaw === "bypass" || decisionRaw === "non_identity") && !hasInclude) {
    throw new Error(`${context}: ${decisionRaw} policy needs a non-empty include`);
  }
  const precedence =
    typeof raw.precedence === "number" && Number.isFinite(raw.precedence) ? raw.precedence : 1;
  const name =
    typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : managedAccessName(id);
  return {
    id,
    name: name.startsWith(HDC_ACCESS_NAME_PREFIX) ? name : managedAccessName(id),
    decision: decisionRaw,
    precedence,
    emails,
    everyone,
    ip_ranges,
  };
}

/**
 * @param {unknown} raw
 * @param {Map<string, ConfigAccessIdp>} idpsById
 * @returns {ConfigAccessApp}
 */
function parseApp(raw, idpsById) {
  if (!isObject(raw)) throw new Error("access.applications[] entries must be objects");
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) throw new Error("access application id required");
  const domain = typeof raw.domain === "string" ? raw.domain.trim().toLowerCase() : "";
  if (!domain) throw new Error(`access application ${id}: domain required`);
  const path = typeof raw.path === "string" ? raw.path.trim() : "";
  const uri = accessDestinationUri(domain, path);
  /** @type {string[]} */
  const destinations = [uri];
  if (Array.isArray(raw.destinations)) {
    for (const d of raw.destinations) {
      const extra = String(d ?? "")
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "");
      if (extra && !destinations.includes(extra)) destinations.push(extra);
    }
  }
  const allowed = Array.isArray(raw.allowed_idps)
    ? raw.allowed_idps.map((x) => String(x).trim()).filter(Boolean)
    : [];
  for (const ref of allowed) {
    if (!idpsById.has(ref) && !/^[0-9a-f-]{8,}$/i.test(ref)) {
      throw new Error(`access application ${id}: unknown allowed_idps ref ${JSON.stringify(ref)}`);
    }
  }
  const policiesRaw = Array.isArray(raw.policies) ? raw.policies : [];
  if (!policiesRaw.length) throw new Error(`access application ${id}: policies[] required`);
  const policies = policiesRaw.map((p, i) => parsePolicy(p, `access application ${id} policies[${i}]`));
  const seen = new Set();
  for (const p of policies) {
    if (seen.has(p.id)) throw new Error(`access application ${id}: duplicate policy id ${p.id}`);
    seen.add(p.id);
    p.name = managedAccessName(`${id}/${p.id}`);
  }
  policies.sort((a, b) => a.precedence - b.precedence || a.id.localeCompare(b.id));
  return {
    id,
    name: managedAccessName(id),
    domain,
    path,
    uri,
    destinations,
    session_duration:
      typeof raw.session_duration === "string" && raw.session_duration.trim()
        ? raw.session_duration.trim()
        : "24h",
    allowed_idp_ids: allowed,
    app_launcher_visible: raw.app_launcher_visible === true,
    auto_redirect_to_identity: raw.auto_redirect_to_identity === true,
    policies,
  };
}

/**
 * Parse the optional top-level `access` object. Omit the key to leave live Access untouched.
 * @param {Record<string, unknown>} cfg
 */
export function normalizeAccessConfig(cfg) {
  const manages = Object.prototype.hasOwnProperty.call(cfg, "access");
  if (!manages) {
    return {
      manages_access: false,
      account_id: null,
      identity_providers: /** @type {ConfigAccessIdp[]} */ ([]),
      applications: /** @type {ConfigAccessApp[]} */ ([]),
    };
  }
  const access = isObject(cfg.access) ? cfg.access : {};
  const account_id =
    typeof access.account_id === "string" && access.account_id.trim()
      ? access.account_id.trim()
      : null;
  /** @type {ConfigAccessIdp[]} */
  const identity_providers = [];
  const idpRaw = Array.isArray(access.identity_providers) ? access.identity_providers : [];
  for (const row of idpRaw) {
    if (!isObject(row)) continue;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const type = typeof row.type === "string" ? row.type.trim().toLowerCase() : "";
    if (!id || !type) throw new Error("access.identity_providers[] needs id and type");
    if (type !== "onetimepin") {
      throw new Error(`access identity provider ${id}: only type onetimepin is supported`);
    }
    identity_providers.push({
      id,
      type,
      name:
        typeof row.name === "string" && row.name.trim()
          ? row.name.trim()
          : "One-time PIN login",
    });
  }
  const idpsById = new Map(identity_providers.map((i) => [i.id, i]));
  /** @type {ConfigAccessApp[]} */
  const applications = [];
  const appsRaw = Array.isArray(access.applications) ? access.applications : [];
  const seen = new Set();
  for (const row of appsRaw) {
    const app = parseApp(row, idpsById);
    if (seen.has(app.id)) throw new Error(`duplicate access application id ${app.id}`);
    seen.add(app.id);
    applications.push(app);
  }
  return { manages_access: true, account_id, identity_providers, applications };
}

/**
 * @param {ConfigAccessApp} app
 * @param {string | null} zoneName
 */
export function accessAppInZone(app, zoneName) {
  if (!zoneName) return true;
  const z = zoneName.toLowerCase();
  return app.domain === z || app.domain.endsWith(`.${z}`);
}

/**
 * ACME HTTP-01 must hit a more-specific bypass app, not the hostname Allow app.
 * @param {ConfigAccessApp[]} applications
 * @param {string} hostname
 */
export function findAcmeBypassApp(applications, hostname) {
  const host = hostname.trim().toLowerCase();
  const hostApp = applications.find((a) => a.uri === host || a.domain === host && (!a.path || a.path === "/"));
  const bypass = applications.find((a) => {
    if (a.domain !== host && !a.uri.startsWith(`${host}/`)) return false;
    if (!a.policies.some((p) => p.decision === "bypass" && p.everyone)) return false;
    return a.uri.includes("/.well-known/acme-challenge");
  });
  return {
    hostApp: hostApp ?? null,
    bypassApp: bypass ?? null,
    precedenceOk: Boolean(
      bypass && hostApp && accessPathTakesPrecedence(bypass.uri, hostApp.uri)
    ),
  };
}
