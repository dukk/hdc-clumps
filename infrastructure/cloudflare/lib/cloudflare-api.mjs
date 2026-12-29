/** @typedef {{ id: string; name: string; status?: string; account_id?: string }} CfZone */

/** @typedef {{ id: string; type: string; name: string }} CfAccessIdp */

/** @typedef {{ id: string; name: string; decision: string; include: unknown[] }} CfAccessPolicy */

/**
 * @typedef {object} CfAccessApp
 * @property {string} id
 * @property {string} name
 * @property {string} domain
 * @property {string} [aud]
 * @property {string} [session_duration]
 * @property {string[]} [allowed_idps]
 * @property {boolean} [app_launcher_visible]
 * @property {boolean} [auto_redirect_to_identity]
 * @property {{ id?: string; precedence?: number }[]} [policies]
 * @property {{ type?: string; uri?: string }[]} [destinations]
 */

/** @typedef {{ id: string; type: string; name: string; content: string; ttl: number; proxied?: boolean; priority?: number }} CfDnsRecord */

/** @typedef {{ id: string; priority: number; status: string; targets: unknown[]; actions: unknown[] }} CfPageRule */

/** @typedef {{ id: string; name?: string; enabled: boolean; priority?: number; matchers: unknown[]; actions: unknown[] }} CfEmailRoutingRule */

/** @typedef {{ enabled?: boolean; name?: string; matchers?: unknown[]; actions: unknown[] }} CfEmailRoutingCatchAll */

/** Hard stop so a broken paginated endpoint cannot loop forever. */
export const LIST_ALL_MAX_PAGES = 1000;

const REQUEST_TIMEOUT_MS = 120_000;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function errorTextFromUnknown(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const obj = /** @type {{ message?: unknown; error?: unknown; code?: unknown }} */ (value);
  const nested =
    errorTextFromUnknown(obj.message) ||
    errorTextFromUnknown(obj.error);
  if (!nested) return "";
  return obj.code != null && obj.code !== "" ? `${nested} (code ${obj.code})` : nested;
}

/**
 * Build a safe API error string. Never includes tokens or request headers.
 * @param {unknown} body
 * @param {number} status
 * @param {string} [rawText]
 * @returns {string}
 */
export function cloudflareErrorMessage(body, status, rawText = "") {
  const parts = [];
  if (body && typeof body === "object") {
    const b = /** @type {{ errors?: unknown[]; messages?: unknown[]; error?: unknown; message?: unknown }} */ (
      body
    );
    if (Array.isArray(b.errors)) {
      for (const e of b.errors) {
        const text = errorTextFromUnknown(e);
        if (text) parts.push(text);
      }
    }
    if (!parts.length) {
      const topError = errorTextFromUnknown(b.error);
      if (topError) parts.push(topError);
    }
    if (!parts.length && typeof b.message === "string" && b.message.trim()) {
      parts.push(b.message.trim());
    }
    if (!parts.length && Array.isArray(b.messages)) {
      for (const m of b.messages) {
        const text = errorTextFromUnknown(m);
        if (text) parts.push(text);
      }
    }
  }
  if (!parts.length && typeof rawText === "string" && rawText.trim() && body == null) {
    parts.push(rawText.trim().slice(0, 300));
  }
  const detail = parts.length ? parts.join("; ") : "Cloudflare API request failed";
  return `HTTP ${status}: ${detail}`;
}

/**
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} [opts.baseUrl]
 * @param {string | null} [opts.accountId]
 */
export function createCloudflareClient(opts) {
  const baseUrl = (opts.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
  const token = opts.token;
  const accountId =
    typeof opts.accountId === "string" && opts.accountId.trim() ? opts.accountId.trim() : null;

  /**
   * @param {string} acct
   */
  function requireAccountId(acct) {
    const id = typeof acct === "string" && acct.trim() ? acct.trim() : accountId ?? "";
    if (!id) {
      throw new Error(
        "Cloudflare account id required for Access. Set cloudflare.account_id or HDC_CLOUDFLARE_ACCOUNT_ID."
      );
    }
    return id;
  }

  /**
   * @param {string} path
   * @param {{ method?: string; query?: Record<string, string>; body?: unknown }} [req]
   */
  async function request(path, req = {}) {
    const url = new URL(`${baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
    if (req.query) {
      for (const [k, v] of Object.entries(req.query)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, v);
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    let res;
    try {
      res = await fetch(url, {
        method: req.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    let body = null;
    const text = await res.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(cloudflareErrorMessage(null, res.status, text));
      }
    }
    if (!res.ok || (body && typeof body === "object" && body.success === false)) {
      throw new Error(cloudflareErrorMessage(body, res.status, text));
    }
    return /** @type {{ success?: boolean; result?: unknown; result_info?: { page?: number; per_page?: number; count?: number; total_count?: number; total_pages?: number } }} */ (
      body ?? {}
    );
  }

  /**
   * @param {string} path
   * @param {Record<string, string>} [query]
   */
  async function listAll(path, query = {}) {
    /** @type {unknown[]} */
    const items = [];
    let page = 1;
    const requestedPerPage = 100;
    for (;;) {
      if (page > LIST_ALL_MAX_PAGES) {
        throw new Error(
          `Cloudflare API pagination exceeded ${LIST_ALL_MAX_PAGES} pages for ${path}`
        );
      }
      const res = await request(path, {
        query: { ...query, page: String(page), per_page: String(requestedPerPage) },
      });
      const chunk = Array.isArray(res.result) ? res.result : [];
      items.push(...chunk);
      const info =
        res.result_info && typeof res.result_info === "object" ? res.result_info : null;
      const perPage = finiteNumber(info?.per_page) ?? requestedPerPage;
      const totalCount = finiteNumber(info?.total_count);
      const totalPages = finiteNumber(info?.total_pages);

      if (chunk.length === 0) break;
      if (totalCount != null && items.length >= totalCount) break;
      if (totalPages != null && page >= totalPages) break;
      if (chunk.length < perPage) break;
      page += 1;
    }
    return items;
  }

  return {
    /**
     * @returns {Promise<CfZone[]>}
     */
    async listZones() {
      const query = accountId ? { "account.id": accountId } : {};
      const raw = await listAll("/zones", query);
      return raw
        .map((z) => {
          const row = /** @type {{ id?: string; name?: string; status?: string; account?: { id?: string } }} */ (
            z
          );
          return {
            id: String(row.id ?? ""),
            name: String(row.name ?? "").toLowerCase(),
            status: row.status,
            account_id: typeof row.account?.id === "string" ? row.account.id : undefined,
          };
        })
        .filter((z) => z.id && z.name);
    },

    /**
     * @param {string} acct
     * @returns {Promise<CfAccessIdp[]>}
     */
    async listAccessIdentityProviders(acct) {
      const account = requireAccountId(acct);
      const raw = await listAll(`/accounts/${encodeURIComponent(account)}/access/identity_providers`);
      return raw.map((r) => {
        const row = /** @type {{ id?: string; type?: string; name?: string }} */ (r);
        return {
          id: String(row.id ?? ""),
          type: String(row.type ?? ""),
          name: String(row.name ?? ""),
        };
      });
    },

    /**
     * @param {string} acct
     * @param {Record<string, unknown>} body
     */
    async createAccessIdentityProvider(acct, body) {
      const account = requireAccountId(acct);
      const res = await request(`/accounts/${encodeURIComponent(account)}/access/identity_providers`, {
        method: "POST",
        body,
      });
      const row = /** @type {{ id?: string }} */ (res.result ?? {});
      return String(row.id ?? "");
    },

    /**
     * @param {string} acct
     * @returns {Promise<CfAccessPolicy[]>}
     */
    async listAccessPolicies(acct) {
      const account = requireAccountId(acct);
      const raw = await listAll(`/accounts/${encodeURIComponent(account)}/access/policies`);
      return raw.map((r) => {
        const row = /** @type {{ id?: string; name?: string; decision?: string; include?: unknown[] }} */ (r);
        return {
          id: String(row.id ?? ""),
          name: String(row.name ?? ""),
          decision: String(row.decision ?? ""),
          include: Array.isArray(row.include) ? row.include : [],
        };
      });
    },

    /**
     * @param {string} acct
     * @param {Record<string, unknown>} body
     */
    async createAccessPolicy(acct, body) {
      const account = requireAccountId(acct);
      const res = await request(`/accounts/${encodeURIComponent(account)}/access/policies`, {
        method: "POST",
        body,
      });
      const row = /** @type {{ id?: string }} */ (res.result ?? {});
      return String(row.id ?? "");
    },

    /**
     * @param {string} acct
     * @param {string} policyId
     * @param {Record<string, unknown>} body
     */
    async updateAccessPolicy(acct, policyId, body) {
      const account = requireAccountId(acct);
      await request(
        `/accounts/${encodeURIComponent(account)}/access/policies/${encodeURIComponent(policyId)}`,
        { method: "PUT", body }
      );
    },

    /**
     * @param {string} acct
     * @param {string} policyId
     */
    async deleteAccessPolicy(acct, policyId) {
      const account = requireAccountId(acct);
      await request(
        `/accounts/${encodeURIComponent(account)}/access/policies/${encodeURIComponent(policyId)}`,
        { method: "DELETE" }
      );
    },

    /**
     * @param {string} acct
     * @returns {Promise<CfAccessApp[]>}
     */
    async listAccessApps(acct) {
      const account = requireAccountId(acct);
      const raw = await listAll(`/accounts/${encodeURIComponent(account)}/access/apps`);
      return raw.map((r) => {
        const row = /** @type {Record<string, unknown>} */ (r);
        return {
          id: String(row.id ?? ""),
          name: String(row.name ?? ""),
          domain: String(row.domain ?? ""),
          aud: typeof row.aud === "string" ? row.aud : undefined,
          session_duration: typeof row.session_duration === "string" ? row.session_duration : undefined,
          allowed_idps: Array.isArray(row.allowed_idps)
            ? row.allowed_idps
                .map((idp) => {
                  if (typeof idp === "string") return idp;
                  if (idp && typeof idp === "object" && typeof (/** @type {{ id?: string }} */ (idp).id) === "string") {
                    return /** @type {{ id: string }} */ (idp).id;
                  }
                  return "";
                })
                .filter(Boolean)
            : [],
          app_launcher_visible: row.app_launcher_visible === true,
          auto_redirect_to_identity: row.auto_redirect_to_identity === true,
          policies: Array.isArray(row.policies)
            ? row.policies.map((p) => {
                if (typeof p === "string") return { id: p };
                const pr = /** @type {{ id?: string; precedence?: number }} */ (p);
                return { id: pr.id, precedence: pr.precedence };
              })
            : [],
          destinations: Array.isArray(row.destinations)
            ? row.destinations.map((d) => {
                const dest = /** @type {{ type?: string; uri?: string }} */ (d);
                return { type: dest.type, uri: dest.uri };
              })
            : [],
        };
      });
    },

    /**
     * @param {string} acct
     * @param {Record<string, unknown>} body
     */
    async createAccessApp(acct, body) {
      const account = requireAccountId(acct);
      const res = await request(`/accounts/${encodeURIComponent(account)}/access/apps`, {
        method: "POST",
        body,
      });
      const row = /** @type {{ id?: string; aud?: string }} */ (res.result ?? {});
      return { id: String(row.id ?? ""), aud: typeof row.aud === "string" ? row.aud : "" };
    },

    /**
     * @param {string} acct
     * @param {string} appId
     * @param {Record<string, unknown>} body
     */
    async updateAccessApp(acct, appId, body) {
      const account = requireAccountId(acct);
      await request(`/accounts/${encodeURIComponent(account)}/access/apps/${encodeURIComponent(appId)}`, {
        method: "PUT",
        body,
      });
    },

    /**
     * @param {string} acct
     * @param {string} appId
     */
    async deleteAccessApp(acct, appId) {
      const account = requireAccountId(acct);
      await request(`/accounts/${encodeURIComponent(account)}/access/apps/${encodeURIComponent(appId)}`, {
        method: "DELETE",
      });
    },

    /**
     * @param {string} acct
     * @returns {Promise<{ auth_domain?: string; name?: string } | null>}
     */
    async getAccessOrganization(acct) {
      const account = requireAccountId(acct);
      const res = await request(`/accounts/${encodeURIComponent(account)}/access/organizations`);
      if (!res.result || typeof res.result !== "object") return null;
      const row = /** @type {{ auth_domain?: string; name?: string }} */ (res.result);
      return {
        auth_domain: typeof row.auth_domain === "string" ? row.auth_domain : undefined,
        name: typeof row.name === "string" ? row.name : undefined,
      };
    },

    /**
     * @param {string} zoneId
     * @returns {Promise<CfDnsRecord[]>}
     */
    async listDnsRecords(zoneId) {
      const raw = await listAll(`/zones/${encodeURIComponent(zoneId)}/dns_records`);
      return raw.map((r) => {
        const row = /** @type {{ id?: string; type?: string; name?: string; content?: string; ttl?: number; proxied?: boolean; priority?: number }} */ (
          r
        );
        return {
          id: String(row.id ?? ""),
          type: String(row.type ?? "").toUpperCase(),
          name: String(row.name ?? ""),
          content: String(row.content ?? ""),
          ttl: typeof row.ttl === "number" ? row.ttl : 1,
          proxied: Boolean(row.proxied),
          priority: typeof row.priority === "number" ? row.priority : undefined,
        };
      });
    },

    /**
     * @param {string} zoneId
     * @param {Record<string, unknown>} body
     */
    async createDnsRecord(zoneId, body) {
      const res = await request(`/zones/${encodeURIComponent(zoneId)}/dns_records`, {
        method: "POST",
        body,
      });
      const row = /** @type {{ id?: string }} */ (res.result ?? {});
      return String(row.id ?? "");
    },

    /**
     * @param {string} zoneId
     * @param {string} recordId
     * @param {Record<string, unknown>} body
     */
    async updateDnsRecord(zoneId, recordId, body) {
      await request(
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
        { method: "PATCH", body }
      );
    },

    /**
     * @param {string} zoneId
     * @param {string} recordId
     */
    async deleteDnsRecord(zoneId, recordId) {
      await request(
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
        { method: "DELETE" }
      );
    },

    /**
     * @param {string} zoneId
     * @returns {Promise<CfPageRule[]>}
     */
    async listPageRules(zoneId) {
      const raw = await listAll(`/zones/${encodeURIComponent(zoneId)}/pagerules`);
      return raw.map((r) => {
        const row = /** @type {{ id?: string; priority?: number; status?: string; targets?: unknown[]; actions?: unknown[] }} */ (
          r
        );
        return {
          id: String(row.id ?? ""),
          priority: typeof row.priority === "number" ? row.priority : 0,
          status: String(row.status ?? "active"),
          targets: Array.isArray(row.targets) ? row.targets : [],
          actions: Array.isArray(row.actions) ? row.actions : [],
        };
      });
    },

    /**
     * @param {string} zoneId
     * @param {Record<string, unknown>} body
     */
    async createPageRule(zoneId, body) {
      const res = await request(`/zones/${encodeURIComponent(zoneId)}/pagerules`, {
        method: "POST",
        body,
      });
      const row = /** @type {{ id?: string }} */ (res.result ?? {});
      return String(row.id ?? "");
    },

    /**
     * @param {string} zoneId
     * @param {string} ruleId
     * @param {Record<string, unknown>} body
     */
    async updatePageRule(zoneId, ruleId, body) {
      await request(
        `/zones/${encodeURIComponent(zoneId)}/pagerules/${encodeURIComponent(ruleId)}`,
        { method: "PATCH", body }
      );
    },

    /**
     * @param {string} zoneId
     * @param {string} ruleId
     */
    async deletePageRule(zoneId, ruleId) {
      await request(
        `/zones/${encodeURIComponent(zoneId)}/pagerules/${encodeURIComponent(ruleId)}`,
        { method: "DELETE" }
      );
    },

    /**
     * @param {string} zoneId
     * @returns {Promise<CfEmailRoutingRule[]>}
     */
    async listEmailRoutingRules(zoneId) {
      const raw = await listAll(`/zones/${encodeURIComponent(zoneId)}/email/routing/rules`);
      return raw.map((r) => {
        const row = /** @type {{ id?: string; name?: string; enabled?: boolean; priority?: number; matchers?: unknown[]; actions?: unknown[] }} */ (
          r
        );
        return {
          id: String(row.id ?? ""),
          name: typeof row.name === "string" ? row.name : undefined,
          enabled: row.enabled !== false,
          priority: typeof row.priority === "number" ? row.priority : undefined,
          matchers: Array.isArray(row.matchers) ? row.matchers : [],
          actions: Array.isArray(row.actions) ? row.actions : [],
        };
      });
    },

    /**
     * @param {string} zoneId
     * @param {Record<string, unknown>} body
     */
    async createEmailRoutingRule(zoneId, body) {
      const res = await request(`/zones/${encodeURIComponent(zoneId)}/email/routing/rules`, {
        method: "POST",
        body,
      });
      const row = /** @type {{ id?: string }} */ (res.result ?? {});
      return String(row.id ?? "");
    },

    /**
     * @param {string} zoneId
     * @param {string} ruleId
     * @param {Record<string, unknown>} body
     */
    async updateEmailRoutingRule(zoneId, ruleId, body) {
      await request(
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
        { method: "PUT", body }
      );
    },

    /**
     * @param {string} zoneId
     * @param {string} ruleId
     */
    async deleteEmailRoutingRule(zoneId, ruleId) {
      await request(
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
        { method: "DELETE" }
      );
    },

    /**
     * @param {string} zoneId
     * @returns {Promise<CfEmailRoutingCatchAll | null>}
     */
    async getEmailRoutingCatchAll(zoneId) {
      const res = await request(
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/catch_all`
      );
      if (!res.result || typeof res.result !== "object") return null;
      const row = /** @type {{ enabled?: boolean; name?: string; matchers?: unknown[]; actions?: unknown[] }} */ (
        res.result
      );
      return {
        enabled: row.enabled !== false,
        name: typeof row.name === "string" ? row.name : undefined,
        matchers: Array.isArray(row.matchers) ? row.matchers : undefined,
        actions: Array.isArray(row.actions) ? row.actions : [],
      };
    },

    /**
     * @param {string} zoneId
     * @param {Record<string, unknown>} body
     */
    async updateEmailRoutingCatchAll(zoneId, body) {
      await request(`/zones/${encodeURIComponent(zoneId)}/email/routing/rules/catch_all`, {
        method: "PUT",
        body,
      });
    },

    /**
     * Disable Email Routing for a zone (unlocks MX records for custom mail servers).
     * @param {string} zoneId
     */
    async disableEmailRouting(zoneId) {
      await request(`/zones/${encodeURIComponent(zoneId)}/email/routing/disable`, {
        method: "POST",
        body: {},
      });
    },
  };
}
