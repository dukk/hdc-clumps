/** Marker prefix on Access app and reusable-policy names managed by this clump. */
export const HDC_ACCESS_NAME_PREFIX = "hdc-managed:";

/** @typedef {{ id: string; type: string; name: string }} ConfigAccessIdp */
/**
 * @typedef {object} ConfigAccessPolicy
 * @property {string} id
 * @property {string} name
 * @property {"allow" | "bypass" | "deny"} decision
 * @property {number} precedence
 * @property {string[]} emails
 * @property {boolean} everyone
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
 * @param {unknown} raw
 * @param {string} context
 * @returns {ConfigAccessPolicy}
 */
function parsePolicy(raw, context) {
  if (!isObject(raw)) throw new Error(`${context}: policy must be an object`);
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) throw new Error(`${context}: policy id required`);
  const decisionRaw = typeof raw.decision === "string" ? raw.decision.trim().toLowerCase() : "";
  if (decisionRaw !== "allow" && decisionRaw !== "bypass" && decisionRaw !== "deny") {
    throw new Error(`${context}: decision must be allow, bypass, or deny`);
  }
  const include = isObject(raw.include) ? raw.include : {};
  const emails = Array.isArray(include.emails)
    ? include.emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
    : Array.isArray(raw.emails)
      ? raw.emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
      : [];
  const everyone = include.everyone === true || raw.everyone === true;
  if (decisionRaw === "allow" && !emails.length && !everyone) {
    throw new Error(`${context}: allow policy needs include.emails or include.everyone`);
  }
  if (decisionRaw === "bypass" && !everyone && !emails.length) {
    throw new Error(`${context}: bypass policy needs include.everyone or include.emails`);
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
