/**
 * Live Integration API adapter for declared network sync.
 * Classic networkconf is read only for extra subnet overlap (VPN and other rows).
 */

import { networkInterfaces } from "node:os";

import {
  classicRestListWithFallback,
  classicRestUsers,
  integrationJson,
  integrationListAllClients,
  integrationListAllNetworkOverviews,
  integrationListAllWifiBroadcasts,
  integrationNetworkDetail,
} from "./unifi-api.mjs";
import { isIpv4, strField } from "./unifi-netaddr.mjs";

/**
 * @param {object} ctx
 * @param {string} ctx.base
 * @param {string} ctx.apiKey
 * @param {string} ctx.siteId
 * @param {string} [ctx.classicSiteKey]
 * @param {boolean} ctx.rejectUnauthorized
 */
export function createLiveNetworkApi(ctx) {
  const site = encodeURIComponent(ctx.siteId);
  return {
    async listNetworks() {
      return integrationListAllNetworkOverviews(ctx.base, ctx.apiKey, ctx.siteId, ctx.rejectUnauthorized);
    },
    async getNetwork(id) {
      const body = await integrationNetworkDetail(ctx.base, ctx.apiKey, ctx.siteId, id, ctx.rejectUnauthorized);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error(`Network ${id} detail was not an object`);
      }
      return /** @type {Record<string, unknown>} */ (body);
    },
    async updateNetwork(id, payload) {
      return integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/networks/${encodeURIComponent(id)}`,
        ctx.rejectUnauthorized,
        { method: "PUT", payload },
      );
    },
    async createNetwork(payload) {
      const body = await integrationJson(ctx.base, ctx.apiKey, `sites/${site}/networks`, ctx.rejectUnauthorized, {
        method: "POST",
        payload,
      });
      return body && typeof body === "object" && !Array.isArray(body) ? /** @type {Record<string, unknown>} */ (body) : {};
    },
    async deleteNetwork(id) {
      return integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/networks/${encodeURIComponent(id)}`,
        ctx.rejectUnauthorized,
        { method: "DELETE" },
      );
    },
    async getReferences(id) {
      const body = await integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/networks/${encodeURIComponent(id)}/references`,
        ctx.rejectUnauthorized,
      );
      return body && typeof body === "object" && !Array.isArray(body) ? /** @type {Record<string, unknown>} */ (body) : {};
    },
    async listClients() {
      return integrationListAllClients(ctx.base, ctx.apiKey, ctx.siteId, ctx.rejectUnauthorized);
    },
    async listBroadcasts() {
      return integrationListAllWifiBroadcasts(ctx.base, ctx.apiKey, ctx.siteId, ctx.rejectUnauthorized);
    },
    async listClassicNetworks() {
      if (!ctx.classicSiteKey) throw new Error("classic site key is missing, so rest/networkconf cannot be read");
      const listed = await classicRestListWithFallback(
        ctx.base,
        ctx.apiKey,
        ctx.classicSiteKey,
        "networkconf",
        ctx.rejectUnauthorized,
      );
      return listed.rows;
    },
    async listClassicUsers() {
      if (!ctx.classicSiteKey) throw new Error("classic site key is missing, so rest/user cannot be read");
      const listed = await classicRestUsers(ctx.base, ctx.apiKey, ctx.classicSiteKey, ctx.rejectUnauthorized);
      return listed.rows;
    },
  };
}

/**
 * @param {ReturnType<typeof createLiveNetworkApi>} api
 * @param {(line: string) => void} [log]
 */
export async function fetchLiveNetworkDetails(api, log = () => {}) {
  const overviews = await api.listNetworks();
  log(`Networks listed: ${overviews.length}`);
  /** @type {Record<string, unknown>[]} */
  const details = [];
  for (const ov of overviews) {
    const id = typeof ov.id === "string" ? ov.id : "";
    if (!id) continue;
    const detail = await api.getNetwork(id);
    details.push({ ...ov, ...detail });
  }
  return details;
}

/**
 * Known addresses from confirmed client fields only.
 * Integration: macAddress, ipAddress, name. Classic alias sync: mac, last_ip, name.
 *
 * @param {Record<string, unknown>[]} integrationClients
 * @param {Record<string, unknown>[]} classicUsers
 */
export function knownClientAddresses(integrationClients, classicUsers) {
  /** @type {Map<string, { mac?: string; ip?: string; name?: string }>} */
  const byMac = new Map();
  const add = (mac, ip, name) => {
    const key = strField(mac).toLowerCase() || strField(ip);
    if (!key) return;
    const prev = byMac.get(key) ?? {};
    byMac.set(key, {
      mac: strField(mac) || prev.mac,
      ip: strField(ip) || prev.ip,
      name: strField(name) || prev.name,
    });
  };
  for (const row of integrationClients) {
    add(strField(row.macAddress), strField(row.ipAddress), strField(row.name));
  }
  for (const row of classicUsers) {
    add(strField(row.mac), strField(row.last_ip), strField(row.name));
  }
  return [...byMac.values()];
}

/**
 * Local IPv4 addresses of the machine running hdc. Loopback is omitted.
 */
export function localIpv4Addresses() {
  /** @type {string[]} */
  const out = [];
  for (const rows of Object.values(networkInterfaces())) {
    for (const row of rows ?? []) {
      if (row.internal) continue;
      if (row.family !== "IPv4" && row.family !== 4) continue;
      if (isIpv4(row.address)) out.push(row.address);
    }
  }
  return out;
}

/**
 * SSID network ids from Integration wifi broadcast overviews/details.
 * @param {Record<string, unknown>[]} broadcasts
 */
export function ssidNetworkRefs(broadcasts) {
  return broadcasts.map((row) => {
    const network = row.network && typeof row.network === "object" && !Array.isArray(row.network) ? row.network : null;
    const networkId =
      network && typeof network.networkId === "string"
        ? network.networkId
        : typeof row.networkId === "string"
          ? row.networkId
          : "";
    return {
      id: strField(row.id),
      name: strField(row.name),
      networkId,
    };
  });
}
