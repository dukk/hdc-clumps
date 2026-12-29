import { accessAppInZone } from "./cloudflare-access-config.mjs";

/**
 * @typedef {{ name: string; account_id?: string }} AccessZone
 * @typedef {import('./cloudflare-access-config.mjs').ConfigAccessApp} ConfigAccessApp
 */

/**
 * Hostname from an Access app domain or destination URI.
 * @param {string} value
 */
export function accessHostname(value) {
  let raw = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\.$/, "");
  const slash = raw.indexOf("/");
  if (slash >= 0) raw = raw.slice(0, slash);
  return raw.replace(/\.$/, "");
}

/**
 * Longest listed zone whose apex equals `hostname` or is a suffix of it.
 * @param {string} hostname
 * @param {AccessZone[]} zones
 * @returns {AccessZone | null}
 */
export function longestMatchingZone(hostname, zones) {
  const host = accessHostname(hostname);
  if (!host) return null;
  /** @type {AccessZone | null} */
  let best = null;
  for (const zone of zones) {
    const name = String(zone?.name ?? "")
      .trim()
      .toLowerCase()
      .replace(/\.$/, "");
    if (!name) continue;
    if (host === name || host.endsWith(`.${name}`)) {
      if (!best || name.length > best.name.length) {
        best = { name, account_id: zone.account_id };
      }
    }
  }
  return best;
}

/**
 * @param {ConfigAccessApp[]} applications
 * @param {string | null} [zoneName]
 * @returns {string[]}
 */
export function accessHostnamesForApps(applications, zoneName = null) {
  /** @type {string[]} */
  const hosts = [];
  const seen = new Set();
  for (const app of applications) {
    if (!accessAppInZone(app, zoneName)) continue;
    const candidates = [app.domain, ...(Array.isArray(app.destinations) ? app.destinations : [])];
    for (const candidate of candidates) {
      const host = accessHostname(candidate);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      hosts.push(host);
    }
  }
  return hosts;
}

/**
 * Resolve the Cloudflare account used for Access.
 * Precedence: access.account_id, then zone-derived account.id, then top-level
 * cloudflare.account_id / HDC_CLOUDFLARE_ACCOUNT_ID. Never uses the first listed zone.
 *
 * @param {object} opts
 * @param {string | null | undefined} [opts.accessAccountId]
 * @param {string | null | undefined} [opts.fallbackAccountId]
 * @param {ConfigAccessApp[]} opts.applications
 * @param {AccessZone[]} opts.zones
 * @param {string | null} [opts.zoneName]
 * @returns {{ accountId: string; source: "access.account_id" | "zone" | "fallback" }}
 */
export function resolveAccessAccount(opts) {
  const override =
    typeof opts.accessAccountId === "string" && opts.accessAccountId.trim()
      ? opts.accessAccountId.trim()
      : "";
  if (override) {
    return { accountId: override, source: "access.account_id" };
  }

  const hosts = accessHostnamesForApps(opts.applications, opts.zoneName ?? null);
  /** @type {Map<string, { accountId: string; hosts: string[] }>} */
  const byAccount = new Map();
  /** @type {string[]} */
  const unmatched = [];

  for (const host of hosts) {
    const zone = longestMatchingZone(host, opts.zones);
    if (!zone) {
      unmatched.push(host);
      continue;
    }
    const accountId =
      typeof zone.account_id === "string" && zone.account_id.trim() ? zone.account_id.trim() : "";
    if (!accountId) {
      unmatched.push(host);
      continue;
    }
    const row = byAccount.get(accountId) ?? { accountId, hosts: [] };
    row.hosts.push(host);
    byAccount.set(accountId, row);
  }

  if (byAccount.size > 1) {
    const parts = [...byAccount.values()].map(
      (row) => `${row.accountId} (${row.hosts.join(", ")})`
    );
    throw new Error(
      `Access apps resolve to more than one Cloudflare account: ${parts.join("; ")}`
    );
  }

  if (unmatched.length) {
    throw new Error(
      `No listed zone matches Access hostname ${unmatched.join(", ")} and access.account_id is unset`
    );
  }

  if (byAccount.size === 1) {
    return { accountId: [...byAccount.keys()][0], source: "zone" };
  }

  const fallback =
    typeof opts.fallbackAccountId === "string" && opts.fallbackAccountId.trim()
      ? opts.fallbackAccountId.trim()
      : "";
  if (fallback) {
    return { accountId: fallback, source: "fallback" };
  }

  throw new Error(
    "Cloudflare account id required for Access. Set access.account_id, or ensure listed zones carry account.id for each Access hostname."
  );
}
