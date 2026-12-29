/**
 * Live Integration API adapter for SSID sync. Tests inject a mock with the same methods.
 */

import {
  integrationCreateWifiBroadcast,
  integrationDeleteWifiBroadcast,
  integrationListAllNetworkOverviews,
  integrationListAllWifiBroadcasts,
  integrationUpdateWifiBroadcast,
  integrationWifiBroadcastDetail,
} from "./unifi-api.mjs";

/**
 * @param {object} ctx
 * @param {string} ctx.base
 * @param {string} ctx.apiKey
 * @param {string} ctx.siteId
 * @param {boolean} ctx.rejectUnauthorized
 */
export function createLiveSsidApi(ctx) {
  return {
    async listBroadcasts() {
      return integrationListAllWifiBroadcasts(ctx.base, ctx.apiKey, ctx.siteId, ctx.rejectUnauthorized);
    },
    async getBroadcast(id) {
      const body = await integrationWifiBroadcastDetail(
        ctx.base,
        ctx.apiKey,
        ctx.siteId,
        id,
        ctx.rejectUnauthorized,
      );
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error(`WiFi broadcast ${id} detail was not an object`);
      }
      return /** @type {Record<string, unknown>} */ (body);
    },
    async updateBroadcast(id, payload) {
      return integrationUpdateWifiBroadcast(
        ctx.base,
        ctx.apiKey,
        ctx.siteId,
        id,
        payload,
        ctx.rejectUnauthorized,
      );
    },
    async createBroadcast(payload) {
      const body = await integrationCreateWifiBroadcast(
        ctx.base,
        ctx.apiKey,
        ctx.siteId,
        payload,
        ctx.rejectUnauthorized,
      );
      return body && typeof body === "object" && !Array.isArray(body)
        ? /** @type {Record<string, unknown>} */ (body)
        : {};
    },
    async deleteBroadcast(id) {
      return integrationDeleteWifiBroadcast(ctx.base, ctx.apiKey, ctx.siteId, id, ctx.rejectUnauthorized);
    },
    async listNetworks() {
      const rows = await integrationListAllNetworkOverviews(
        ctx.base,
        ctx.apiKey,
        ctx.siteId,
        ctx.rejectUnauthorized,
      );
      return rows
        .map((r) => ({
          id: typeof r.id === "string" ? r.id : "",
          name: typeof r.name === "string" ? r.name : "",
        }))
        .filter((r) => r.id);
    },
  };
}

/**
 * Load overview + detail for every broadcast. Details are required for bands, PMF, hidden, isolation.
 *
 * @param {ReturnType<typeof createLiveSsidApi>} api
 * @param {(line: string) => void} [log]
 */
export async function fetchLiveSsidDetails(api, log = () => {}) {
  const overviews = await api.listBroadcasts();
  log(`WiFi broadcasts listed: ${overviews.length}`);
  /** @type {Record<string, unknown>[]} */
  const details = [];
  for (const ov of overviews) {
    const id = typeof ov.id === "string" ? ov.id : "";
    if (!id) continue;
    const detail = await api.getBroadcast(id);
    details.push({ ...ov, ...detail });
  }
  return details;
}
