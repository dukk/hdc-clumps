/**
 * Live Integration API adapter for firewall zones, policies, and ordering.
 */

import { integrationJson, integrationListFirewallPolicies, integrationListFirewallZones } from "./unifi-api.mjs";

/**
 * @param {object} ctx
 * @param {string} ctx.base
 * @param {string} ctx.apiKey
 * @param {string} ctx.siteId
 * @param {boolean} ctx.rejectUnauthorized
 */
export function createLiveFirewallApi(ctx) {
  const site = encodeURIComponent(ctx.siteId);
  return {
    async listZones() {
      return integrationListFirewallZones(ctx.base, ctx.apiKey, ctx.siteId, ctx.rejectUnauthorized);
    },
    async listPolicies() {
      return integrationListFirewallPolicies(ctx.base, ctx.apiKey, ctx.siteId, ctx.rejectUnauthorized);
    },
    async getPolicy(id) {
      const body = await integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/firewall/policies/${encodeURIComponent(id)}`,
        ctx.rejectUnauthorized,
      );
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(`Policy ${id} was not an object`);
      return /** @type {Record<string, unknown>} */ (body);
    },
    async createZone(payload) {
      return integrationJson(ctx.base, ctx.apiKey, `sites/${site}/firewall/zones`, ctx.rejectUnauthorized, {
        method: "POST",
        payload,
      });
    },
    async updateZone(id, payload) {
      return integrationJson(ctx.base, ctx.apiKey, `sites/${site}/firewall/zones/${encodeURIComponent(id)}`, ctx.rejectUnauthorized, {
        method: "PUT",
        payload,
      });
    },
    async deleteZone(id) {
      return integrationJson(ctx.base, ctx.apiKey, `sites/${site}/firewall/zones/${encodeURIComponent(id)}`, ctx.rejectUnauthorized, {
        method: "DELETE",
      });
    },
    async createPolicy(payload) {
      return integrationJson(ctx.base, ctx.apiKey, `sites/${site}/firewall/policies`, ctx.rejectUnauthorized, {
        method: "POST",
        payload,
      });
    },
    async updatePolicy(id, payload) {
      return integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/firewall/policies/${encodeURIComponent(id)}`,
        ctx.rejectUnauthorized,
        { method: "PUT", payload },
      );
    },
    async deletePolicy(id) {
      return integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/firewall/policies/${encodeURIComponent(id)}`,
        ctx.rejectUnauthorized,
        { method: "DELETE" },
      );
    },
    async getOrdering(sourceZoneId, destinationZoneId) {
      const query = `sourceFirewallZoneId=${encodeURIComponent(sourceZoneId)}&destinationFirewallZoneId=${encodeURIComponent(destinationZoneId)}`;
      const body = await integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/firewall/policies/ordering?${query}`,
        ctx.rejectUnauthorized,
      );
      const ordered =
        body && typeof body === "object" && !Array.isArray(body)
          ? /** @type {Record<string, unknown>} */ (body).orderedFirewallPolicyIds
          : null;
      const row = ordered && typeof ordered === "object" && !Array.isArray(ordered) ? ordered : {};
      return {
        beforeSystemDefined: Array.isArray(row.beforeSystemDefined) ? row.beforeSystemDefined.map(String) : [],
        afterSystemDefined: Array.isArray(row.afterSystemDefined) ? row.afterSystemDefined.map(String) : [],
      };
    },
    async putOrdering(sourceZoneId, destinationZoneId, payload) {
      const query = `sourceFirewallZoneId=${encodeURIComponent(sourceZoneId)}&destinationFirewallZoneId=${encodeURIComponent(destinationZoneId)}`;
      return integrationJson(
        ctx.base,
        ctx.apiKey,
        `sites/${site}/firewall/policies/ordering?${query}`,
        ctx.rejectUnauthorized,
        { method: "PUT", payload },
      );
    },
  };
}

/**
 * Load ordering for every source/destination pair that has a user-defined policy.
 * System and derived policies are not ordered by this endpoint.
 * @param {ReturnType<typeof createLiveFirewallApi>} api
 * @param {Record<string, unknown>[]} policies
 */
export async function fetchFirewallOrdering(api, policies) {
  /** @type {Record<string, { beforeSystemDefined: string[]; afterSystemDefined: string[] }>} */
  const ordering = {};
  const seen = new Set();
  for (const policy of policies) {
    const origin = policy.metadata && typeof policy.metadata === "object" ? String(policy.metadata.origin ?? "") : "";
    if (origin !== "USER_DEFINED") continue;
    const source = policy.source && typeof policy.source === "object" ? String(policy.source.zoneId ?? "") : "";
    const destination = policy.destination && typeof policy.destination === "object" ? String(policy.destination.zoneId ?? "") : "";
    if (!source || !destination) continue;
    const key = `${source}|${destination}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ordering[key] = await api.getOrdering(source, destination);
  }
  return ordering;
}
