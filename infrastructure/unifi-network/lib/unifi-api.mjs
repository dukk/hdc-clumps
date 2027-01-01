import https from "node:https";
import http from "node:http";

import { redactSecrets, redactSecretsJson } from "./unifi-secrets.mjs";

/**
 * @param {import("node:https").RequestOptions & { url: string; body?: string }} opts
 */
export function requestJson(opts) {
  const { url, body, ...rest } = opts;
  const u = new URL(url);
  const isHttps = u.protocol === "https:";
  const lib = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || defaultPort,
        path: `${u.pathname}${u.search}`,
        method: rest.method ?? "GET",
        headers: rest.headers ?? {},
        rejectUnauthorized: isHttps ? rest.rejectUnauthorized !== false : undefined,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => {
          raw += c;
        });
        res.on("end", () => {
          /** @type {unknown} */
          let parsed;
          try {
            parsed = raw.length ? JSON.parse(raw) : null;
          } catch (e) {
            reject(new Error(`Invalid JSON from ${url} (${res.statusCode}): ${String(e)}`));
            return;
          }
          if (res.statusCode === undefined || res.statusCode < 200 || res.statusCode >= 300) {
            const redacted = redactSecrets(parsed);
            const detail = formatUniFiApiError(redacted);
            const err = new Error(detail ? `HTTP ${res.statusCode} ${url}: ${detail}` : `HTTP ${res.statusCode} ${url}`);
            // @ts-expect-error attach
            err.statusCode = res.statusCode;
            // @ts-expect-error attach
            err.body = redacted;
            reject(err);
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * @param {unknown} body
 */
export function formatUniFiApiError(body) {
  const redacted = redactSecrets(body);
  if (!redacted || typeof redacted !== "object" || Array.isArray(redacted)) return "";
  const o = /** @type {Record<string, unknown>} */ (redacted);
  const meta = o.meta && typeof o.meta === "object" && !Array.isArray(o.meta) ? o.meta : null;
  const parts = [];
  if (meta) {
    const m = /** @type {Record<string, unknown>} */ (meta);
    if (typeof m.msg === "string" && m.msg.trim()) parts.push(m.msg.trim());
    if (typeof m.rc === "string" && m.rc.trim() && m.rc !== "ok") parts.push(`rc=${m.rc.trim()}`);
  }
  if (typeof o.message === "string" && o.message.trim()) parts.push(o.message.trim());
  if (typeof o.code === "string" && o.code.trim()) parts.push(o.code.trim());
  if (!parts.length) {
    const dumped = redactSecretsJson(redacted);
    if (dumped && dumped !== "{}" && dumped !== "null") parts.push(dumped);
  }
  return parts.join("; ");
}

/** @param {string} s */
export function baseUrlFromString(s) {
  const trimmed = s.trim();
  const withProto = /:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  const u = new URL(withProto);
  return `${u.protocol}//${u.host}`;
}

/**
 * @param {unknown} body
 * @returns {Record<string, unknown>[]}
 */
export function classicDataArray(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const o = /** @type {Record<string, unknown>} */ (body);
  const meta = o.meta && typeof o.meta === "object" && !Array.isArray(o.meta) ? o.meta : null;
  const rc = meta && typeof meta.rc === "string" ? meta.rc : "";
  if (rc !== "ok") return [];
  const data = o.data;
  if (!Array.isArray(data)) return [];
  return data.filter((x) => x && typeof x === "object" && !Array.isArray(x)).map((x) => /** @type {Record<string, unknown>} */ (x));
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {boolean} rejectUnauthorized
 */
export async function integrationInfo(base, apiKey, rejectUnauthorized) {
  const url = `${base}/proxy/network/integration/v1/info`;
  return requestJson({
    url,
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    rejectUnauthorized,
  });
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListSites(base, apiKey, rejectUnauthorized) {
  const url = `${base}/proxy/network/integration/v1/sites?limit=200&offset=0`;
  return requestJson({
    url,
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    rejectUnauthorized,
  });
}

/**
 * @param {unknown} body
 * @returns {Record<string, unknown>[]}
 */
function integrationPageData(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const data = /** @type {Record<string, unknown>} */ (body).data;
  if (!Array.isArray(data)) return [];
  return data.filter((x) => x && typeof x === "object" && !Array.isArray(x)).map((x) => /** @type {Record<string, unknown>} */ (x));
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} urlPath path after /proxy/network/integration/v1 (no leading slash)
 * @param {boolean} rejectUnauthorized
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function integrationPaginatedGet(base, apiKey, urlPath, rejectUnauthorized) {
  /** @type {Record<string, unknown>[]} */
  const all = [];
  let offset = 0;
  const limit = 200;
  for (;;) {
    const sep = urlPath.includes("?") ? "&" : "?";
    const url = `${base}/proxy/network/integration/v1/${urlPath}${sep}offset=${offset}&limit=${limit}`;
    const body = await requestJson({
      url,
      headers: {
        Accept: "application/json",
        "X-API-KEY": apiKey,
      },
      rejectUnauthorized,
    });
    const chunk = integrationPageData(body);
    all.push(...chunk);
    const totalCount =
      body && typeof body === "object" && !Array.isArray(body) && typeof body.totalCount === "number"
        ? body.totalCount
        : null;
    if (totalCount !== null) {
      if (all.length > totalCount) {
        throw new Error(`Paged list collected ${all.length} rows but totalCount is ${totalCount}`);
      }
      if (all.length === totalCount) break;
      if (!chunk.length) throw new Error(`Paged list stopped at ${all.length} of ${totalCount}`);
      offset += chunk.length;
      continue;
    }
    if (!chunk.length || chunk.length < limit) break;
    offset += chunk.length;
  }
  return all;
}

/**
 * Page an Integration API list and refuse a partial result.
 * Firewall ordering and prune must not run on an incomplete policy or zone list.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} urlPath
 * @param {boolean} rejectUnauthorized
 */
export async function integrationPaginatedGetComplete(base, apiKey, urlPath, rejectUnauthorized) {
  /** @type {Record<string, unknown>[]} */
  const all = [];
  let offset = 0;
  const limit = 200;
  let expected = null;
  for (;;) {
    const sep = urlPath.includes("?") ? "&" : "?";
    const url = `${base}/proxy/network/integration/v1/${urlPath}${sep}offset=${offset}&limit=${limit}`;
    const body = await requestJson({
      url,
      headers: {
        Accept: "application/json",
        "X-API-KEY": apiKey,
      },
      rejectUnauthorized,
    });
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.totalCount !== "number") {
      throw new Error(`Paged list ${urlPath} did not return totalCount`);
    }
    if (expected === null) expected = body.totalCount;
    else if (body.totalCount !== expected) {
      throw new Error(`Paged list ${urlPath} totalCount changed from ${expected} to ${body.totalCount}`);
    }
    const chunk = integrationPageData(body);
    all.push(...chunk);
    if (all.length > expected) {
      throw new Error(`Paged list ${urlPath} collected ${all.length} rows but totalCount is ${expected}`);
    }
    if (all.length === expected) return all;
    if (!chunk.length) throw new Error(`Paged list ${urlPath} stopped at ${all.length} of ${expected}`);
    offset += chunk.length;
  }
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function classicNetworkconf(base, apiKey, siteId, rejectUnauthorized) {
  const pathSeg = encodeURIComponent(siteId);
  const url = `${base}/proxy/network/api/s/${pathSeg}/rest/networkconf`;
  return requestJson({
    url,
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    rejectUnauthorized,
  });
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} resource classic rest segment (e.g. portforward)
 * @param {boolean} rejectUnauthorized
 */
export async function classicRestList(base, apiKey, siteId, resource, rejectUnauthorized) {
  const pathSeg = encodeURIComponent(siteId);
  const url = `${base}/proxy/network/api/s/${pathSeg}/rest/${resource}`;
  const body = await requestJson({
    url,
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    rejectUnauthorized,
  });
  return classicDataArray(body);
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} resource
 * @param {"POST" | "PUT" | "DELETE"} method
 * @param {Record<string, unknown> | null} payload
 * @param {string | null} rowId
 * @param {boolean} rejectUnauthorized
 */
export async function classicRestWrite(base, apiKey, siteId, resource, method, payload, rowId, rejectUnauthorized) {
  const pathSeg = encodeURIComponent(siteId);
  let url = `${base}/proxy/network/api/s/${pathSeg}/rest/${resource}`;
  if (rowId) url += `/${encodeURIComponent(rowId)}`;
  /** @type {Record<string, string>} */
  const headers = {
    Accept: "application/json",
    "X-API-KEY": apiKey,
  };
  let body;
  if (payload && method !== "DELETE") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(payload);
  }
  return requestJson({
    url,
    method,
    headers,
    body,
    rejectUnauthorized,
  });
}

/** @param {string} siteKey */
export function normalizeClassicSiteKey(siteKey) {
  const s = String(siteKey ?? "").trim().toLowerCase();
  return s || "default";
}

/**
 * Classic REST uses site keys like "default"; Integration API uses UUID site ids.
 *
 * @param {unknown} sitesBody
 * @param {string} [preferredSiteId] integration id, classic key, or empty
 * @returns {{ integrationSiteId: string; classicSiteKey: string; siteName: string }}
 */
export function resolveUniFiSiteKeys(sitesBody, preferredSiteId = "") {
  const sites =
    sitesBody && typeof sitesBody === "object" && !Array.isArray(sitesBody) && Array.isArray(sitesBody.data)
      ? sitesBody.data.filter((x) => x && typeof x === "object" && !Array.isArray(x))
      : [];

  const pref = preferredSiteId.trim().toLowerCase();
  /** @type {Record<string, unknown> | undefined} */
  let match;
  if (pref) {
    match = sites.find((s) => {
      const id = typeof s.id === "string" ? s.id.trim().toLowerCase() : "";
      const name = typeof s.name === "string" ? s.name.trim().toLowerCase() : "";
      return id === pref || name === pref;
    });
  }
  if (!match && sites[0]) match = /** @type {Record<string, unknown>} */ (sites[0]);

  const integrationSiteId = match && typeof match.id === "string" ? match.id.trim() : "";
  const siteName = match && typeof match.name === "string" ? match.name.trim() : "";
  const classicSiteKey = normalizeClassicSiteKey(siteName || "default");

  if (!integrationSiteId) {
    throw new Error("Could not resolve UniFi site id from GET /integration/v1/sites. Set HDC_UNIFI_SITE_ID or default_site_id.");
  }

  return { integrationSiteId, classicSiteKey, siteName: siteName || classicSiteKey };
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteKey classic site key (e.g. default)
 * @param {string} resource
 * @param {boolean} rejectUnauthorized
 * @returns {Promise<{ rows: Record<string, unknown>[]; siteKey: string }>}
 */
export async function classicRestListWithFallback(base, apiKey, siteKey, resource, rejectUnauthorized) {
  const primary = normalizeClassicSiteKey(siteKey);
  /** @type {string[]} */
  const keys = [primary];
  if (primary !== "default") keys.push("default");

  /** @type {Error | undefined} */
  let lastErr;
  for (const key of keys) {
    try {
      const rows = await classicRestList(base, apiKey, key, resource, rejectUnauthorized);
      return { rows, siteKey: key };
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr ?? new Error(`classic REST ${resource} failed`);
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteKey
 * @param {boolean} rejectUnauthorized
 * @returns {Promise<{ rows: Record<string, unknown>[]; siteKey: string }>}
 */
export async function classicPortForwards(base, apiKey, siteKey, rejectUnauthorized) {
  return classicRestListWithFallback(base, apiKey, siteKey, "portforward", rejectUnauthorized);
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListAllNetworkOverviews(base, apiKey, siteId, rejectUnauthorized) {
  return integrationPaginatedGet(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/networks`,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListAllDevices(base, apiKey, siteId, rejectUnauthorized) {
  return integrationPaginatedGet(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/devices`,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListAllClients(base, apiKey, siteId, rejectUnauthorized) {
  return integrationPaginatedGet(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/clients`,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListPendingDevices(base, apiKey, rejectUnauthorized) {
  return integrationPaginatedGet(base, apiKey, "pending-devices", rejectUnauthorized);
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListFirewallPolicies(base, apiKey, siteId, rejectUnauthorized) {
  return integrationPaginatedGetComplete(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/firewall/policies`,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListFirewallZones(base, apiKey, siteId, rejectUnauthorized) {
  return integrationPaginatedGetComplete(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/firewall/zones`,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function classicActiveStations(base, apiKey, siteId, rejectUnauthorized) {
  const pathSeg = encodeURIComponent(siteId);
  const url = `${base}/proxy/network/api/s/${pathSeg}/stat/sta`;
  const body = await requestJson({
    url,
    method: "POST",
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
      "Content-Type": "application/json",
    },
    body: "{}",
    rejectUnauthorized,
  });
  return classicDataArray(body);
}

/**
 * Adopted devices, including switch port_table and port_overrides.
 * aiounifi reads GET /stat/device; Art-of-WiFi posts an optional MAC filter to the same path.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function classicStatDevices(base, apiKey, siteId, rejectUnauthorized) {
  const pathSeg = encodeURIComponent(siteId);
  const url = `${base}/proxy/network/api/s/${pathSeg}/stat/device`;
  const headers = {
    Accept: "application/json",
    "X-API-KEY": apiKey,
  };
  try {
    const body = await requestJson({ url, headers, rejectUnauthorized });
    return classicDataArray(body);
  } catch (e) {
    // @ts-expect-error statusCode
    if (!e || typeof e !== "object" || (e.statusCode !== 404 && e.statusCode !== 405)) throw e;
  }
  const body = await requestJson({
    url,
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: "{}",
    rejectUnauthorized,
  });
  return classicDataArray(body);
}

/**
 * Switch port profiles. py-unifi lists GET /rest/portconf.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function classicPortProfiles(base, apiKey, siteId, rejectUnauthorized) {
  return classicRestList(base, apiKey, siteId, "portconf", rejectUnauthorized);
}

/**
 * Replace a device's full port_overrides array. The controller has no per-port write.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} deviceId
 * @param {Record<string, unknown>[]} portOverrides
 * @param {boolean} rejectUnauthorized
 */
export async function classicSetDevicePortOverrides(base, apiKey, siteId, deviceId, portOverrides, rejectUnauthorized) {
  const id = String(deviceId ?? "").trim();
  if (!id) throw new Error("classicSetDevicePortOverrides: missing device _id");
  if (!Array.isArray(portOverrides)) throw new Error("classicSetDevicePortOverrides: port_overrides must be an array");
  return classicRestWrite(
    base,
    apiKey,
    siteId,
    "device",
    "PUT",
    { port_overrides: portOverrides },
    id,
    rejectUnauthorized,
  );
}

/**
 * Known clients (rest/user) with classic site-key fallback.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteKey
 * @param {boolean} rejectUnauthorized
 * @returns {Promise<{ rows: Record<string, unknown>[]; siteKey: string }>}
 */
export async function classicRestUsers(base, apiKey, siteKey, rejectUnauthorized) {
  return classicRestListWithFallback(base, apiKey, siteKey, "user", rejectUnauthorized);
}

/**
 * Lookup a known client by MAC (includes offline). Prefer over rest/user for _id resolution.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId classic site key
 * @param {string} mac
 * @param {boolean} rejectUnauthorized
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function classicUserByMac(base, apiKey, siteId, mac, rejectUnauthorized) {
  const macNorm = String(mac ?? "")
    .trim()
    .toLowerCase();
  if (!macNorm) return null;
  const pathSeg = encodeURIComponent(siteId);
  const url = `${base}/proxy/network/api/s/${pathSeg}/stat/user/${encodeURIComponent(macNorm)}`;
  try {
    const body = await requestJson({
      url,
      headers: {
        Accept: "application/json",
        "X-API-KEY": apiKey,
      },
      rejectUnauthorized,
    });
    const rows = classicDataArray(body);
    return rows[0] ?? null;
  } catch (e) {
    // @ts-expect-error statusCode
    if (e && typeof e === "object" && e.statusCode === 404) return null;
    throw e;
  }
}

/**
 * Partial PUT of fixed-IP reservation fields on rest/user.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId classic site key
 * @param {Record<string, unknown>} payload
 * @param {boolean} rejectUnauthorized
 */
export async function classicSetClientReservation(base, apiKey, siteId, payload, rejectUnauthorized) {
  const id = strFieldUserId(payload);
  return classicRestWrite(base, apiKey, siteId, "user", "PUT", payload, id, rejectUnauthorized);
}

/**
 * @param {Record<string, unknown>} payload
 */
function strFieldUserId(payload) {
  const id = typeof payload._id === "string" ? payload._id.trim() : "";
  if (!id) throw new Error("classicSetClientReservation: missing user _id");
  const keys = Object.keys(payload);
  const allowed = new Set(["_id", "use_fixedip", "fixed_ip", "network_id"]);
  if (keys.some((key) => !allowed.has(key))) {
    throw new Error("classicSetClientReservation: payload has fields other than the reservation fields");
  }
  return id;
}

/**
 * Read classic NAT rules. The list shape is counted only; rule fields are not interpreted.
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function classicNatRuleCount(base, apiKey, siteId, rejectUnauthorized) {
  const url = `${base}/proxy/network/v2/api/site/${encodeURIComponent(siteId)}/nat`;
  const body = await requestJson({
    url,
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    rejectUnauthorized,
  });
  if (Array.isArray(body)) return body.length;
  if (body && typeof body === "object" && Array.isArray(/** @type {Record<string, unknown>} */ (body).data)) {
    return /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (body).data).length;
  }
  throw new Error("NAT list was not an array");
}

/**
 * Set UniFi client alias (display name).
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId classic site key
 * @param {string} userId rest/user _id
 * @param {string} name desired alias
 * @param {boolean} rejectUnauthorized
 */
export async function classicSetClientName(base, apiKey, siteId, userId, name, rejectUnauthorized) {
  const id = String(userId ?? "").trim();
  if (!id) throw new Error("classicSetClientName: missing user _id");
  const alias = String(name ?? "").trim();
  if (!alias) throw new Error("classicSetClientName: empty name");
  return classicRestWrite(
    base,
    apiKey,
    siteId,
    "user",
    "PUT",
    { _id: id, name: alias },
    id,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} netId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationNetworkDetail(base, apiKey, siteId, netId, rejectUnauthorized) {
  const url = `${base}/proxy/network/integration/v1/sites/${encodeURIComponent(siteId)}/networks/${encodeURIComponent(netId)}`;
  return requestJson({
    url,
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    rejectUnauthorized,
  });
}

/**
 * Integration API JSON helper (official Network Integration API v1).
 *
 * @param {string} base
 * @param {string} apiKey
 * @param {string} urlPath path after /proxy/network/integration/v1 (no leading slash)
 * @param {boolean} rejectUnauthorized
 * @param {{ method?: string; payload?: unknown }} [opts]
 */
export async function integrationJson(base, apiKey, urlPath, rejectUnauthorized, opts = {}) {
  const method = opts.method ?? "GET";
  const url = `${base}/proxy/network/integration/v1/${urlPath}`;
  /** @type {Record<string, string>} */
  const headers = {
    Accept: "application/json",
    "X-API-KEY": apiKey,
  };
  let body;
  if (opts.payload !== undefined && method !== "GET" && method !== "DELETE") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.payload);
  }
  return requestJson({
    url,
    method,
    headers,
    body,
    rejectUnauthorized,
  });
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationListAllWifiBroadcasts(base, apiKey, siteId, rejectUnauthorized) {
  return integrationPaginatedGet(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/wifi/broadcasts`,
    rejectUnauthorized,
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} wifiBroadcastId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationWifiBroadcastDetail(base, apiKey, siteId, wifiBroadcastId, rejectUnauthorized) {
  return integrationJson(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/wifi/broadcasts/${encodeURIComponent(wifiBroadcastId)}`,
    rejectUnauthorized,
  );
}

/**
 * PUT replaces the WiFi broadcast object (OpenAPI request body is the full create/update DTO).
 *
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} wifiBroadcastId
 * @param {Record<string, unknown>} payload
 * @param {boolean} rejectUnauthorized
 */
export async function integrationUpdateWifiBroadcast(
  base,
  apiKey,
  siteId,
  wifiBroadcastId,
  payload,
  rejectUnauthorized,
) {
  return integrationJson(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/wifi/broadcasts/${encodeURIComponent(wifiBroadcastId)}`,
    rejectUnauthorized,
    { method: "PUT", payload },
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {Record<string, unknown>} payload
 * @param {boolean} rejectUnauthorized
 */
export async function integrationCreateWifiBroadcast(base, apiKey, siteId, payload, rejectUnauthorized) {
  return integrationJson(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/wifi/broadcasts`,
    rejectUnauthorized,
    { method: "POST", payload },
  );
}

/**
 * @param {string} base
 * @param {string} apiKey
 * @param {string} siteId
 * @param {string} wifiBroadcastId
 * @param {boolean} rejectUnauthorized
 */
export async function integrationDeleteWifiBroadcast(base, apiKey, siteId, wifiBroadcastId, rejectUnauthorized) {
  return integrationJson(
    base,
    apiKey,
    `sites/${encodeURIComponent(siteId)}/wifi/broadcasts/${encodeURIComponent(wifiBroadcastId)}`,
    rejectUnauthorized,
    { method: "DELETE" },
  );
}
