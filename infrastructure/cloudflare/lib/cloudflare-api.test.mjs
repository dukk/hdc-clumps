import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cloudflareErrorMessage,
  createCloudflareClient,
  LIST_ALL_MAX_PAGES,
} from "./cloudflare-api.mjs";
import { collectCloudflareDnsState } from "./cloudflare-collect.mjs";
import { normalizeCloudflareConfig } from "./cloudflare-config.mjs";

/**
 * @param {unknown} body
 * @param {{ ok?: boolean; status?: number }} [opts]
 */
function jsonResponse(body, opts = {}) {
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    text: async () => JSON.stringify(body),
  };
}

/**
 * @param {(url: URL) => unknown} handler
 */
function stubFetch(handler) {
  const fetchMock = vi.fn(async (input) => {
    const url = input instanceof URL ? input : new URL(String(input));
    return jsonResponse(handler(url));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("cloudflare-api errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes HTTP status and errors[].message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ success: false, errors: [{ message: "bad request", code: 1001 }] }),
      }))
    );
    const api = createCloudflareClient({ token: "secret-token", baseUrl: "https://cf.example.invalid" });
    await expect(api.listZones()).rejects.toThrow("HTTP 400: bad request (code 1001)");
  });

  it("reads errors[].error and top-level error shapes", () => {
    expect(cloudflareErrorMessage({ errors: [{ error: "zone denied" }] }, 403)).toBe(
      "HTTP 403: zone denied"
    );
    expect(cloudflareErrorMessage({ error: "Authentication error" }, 403)).toBe(
      "HTTP 403: Authentication error"
    );
    expect(cloudflareErrorMessage({ error: { message: "forbidden object" } }, 403)).toBe(
      "HTTP 403: forbidden object"
    );
    expect(cloudflareErrorMessage({ message: "top-level message" }, 502)).toBe(
      "HTTP 502: top-level message"
    );
  });

  it("surfaces a 403 body that uses error rather than message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ success: false, error: "Authentication error" }),
      }))
    );
    const api = createCloudflareClient({ token: "secret-token", baseUrl: "https://cf.example.invalid" });
    await expect(api.listZones()).rejects.toThrow("HTTP 403: Authentication error");
    await expect(api.listZones()).rejects.not.toThrow(/secret-token/);
  });

  it("handles non-JSON and empty bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 502,
        text: async () => "upstream unavailable",
      }))
    );
    const api = createCloudflareClient({ token: "secret-token", baseUrl: "https://cf.example.invalid" });
    await expect(api.listZones()).rejects.toThrow("HTTP 502: upstream unavailable");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 403,
        text: async () => "",
      }))
    );
    await expect(api.listZones()).rejects.toThrow("HTTP 403: Cloudflare API request failed");
  });
});

describe("cloudflare-api pagination", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stops email routing after a full page 1 and empty page 2 with no total_pages", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: `rule-${i}`,
      enabled: true,
      matchers: [],
      actions: [],
    }));
    const fetchMock = stubFetch((url) => {
      expect(url.pathname).toContain("/email/routing/rules");
      const page = url.searchParams.get("page");
      if (page === "1") {
        return {
          success: true,
          result: page1,
          result_info: { page: 1, per_page: 100, count: 100, total_count: 150 },
        };
      }
      return {
        success: true,
        result: [],
        result_info: { page: Number(page), per_page: 100, count: 0, total_count: 150 },
      };
    });

    const api = createCloudflareClient({ token: "test-token", baseUrl: "https://cf.example.invalid" });
    const rules = await api.listEmailRoutingRules("zone-aimzii");
    expect(rules).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const pages = fetchMock.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("page"));
    expect(pages).toEqual(["1", "2"]);
  });

  it("stops when the running count reaches total_count", async () => {
    const fetchMock = stubFetch((url) => {
      const page = Number(url.searchParams.get("page"));
      return {
        success: true,
        result: Array.from({ length: 100 }, (_, i) => ({
          id: `z-${page}-${i}`,
          name: `z${page}${i}.example.invalid`,
        })),
        result_info: { page, per_page: 100, count: 100, total_count: 100 },
      };
    });
    const api = createCloudflareClient({ token: "test-token", baseUrl: "https://cf.example.invalid" });
    const zones = await api.listZones();
    expect(zones).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops when page >= total_pages if total_pages is present", async () => {
    const fetchMock = stubFetch((url) => {
      const page = Number(url.searchParams.get("page"));
      return {
        success: true,
        result: [{ id: `rec-${page}`, type: "A", name: "www.example.invalid", content: "192.0.2.1", ttl: 300 }],
        result_info: { page, per_page: 1, count: 1, total_count: 2, total_pages: 2 },
      };
    });
    const api = createCloudflareClient({ token: "test-token", baseUrl: "https://cf.example.invalid" });
    const records = await api.listDnsRecords("zone1");
    expect(records).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops when a page returns fewer than per_page items", async () => {
    const fetchMock = stubFetch(() => ({
      success: true,
      result: [{ id: "idp1", type: "onetimepin", name: "OTP" }],
      result_info: { page: 1, per_page: 100, count: 1 },
    }));
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
      accountId: "acct1",
    });
    const idps = await api.listAccessIdentityProviders("acct1");
    expect(idps).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws a clear error after the hard max-page guard", async () => {
    const fetchMock = stubFetch((url) => {
      const page = Number(url.searchParams.get("page"));
      return {
        success: true,
        result: Array.from({ length: 100 }, (_, i) => ({
          id: `app-${page}-${i}`,
          name: `hdc-managed:app-${page}-${i}`,
          domain: "projects.example.invalid",
        })),
        result_info: { page, per_page: 100, count: 100 },
      };
    });
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
      accountId: "acct1",
    });
    await expect(api.listAccessApps("acct1")).rejects.toThrow(
      `Cloudflare API pagination exceeded ${LIST_ALL_MAX_PAGES} pages`
    );
    expect(fetchMock).toHaveBeenCalledTimes(LIST_ALL_MAX_PAGES);
  });

  it("paginates Access policy lists without hanging when total_pages is absent", async () => {
    const fetchMock = stubFetch((url) => {
      const page = url.searchParams.get("page");
      if (page === "1") {
        return {
          success: true,
          result: Array.from({ length: 100 }, (_, i) => ({
            id: `pol-${i}`,
            name: `hdc-managed:p${i}`,
            decision: "allow",
            include: [],
          })),
          result_info: { page: 1, per_page: 100, count: 100, total_count: 101 },
        };
      }
      return {
        success: true,
        result: [{ id: "pol-100", name: "hdc-managed:plast", decision: "allow", include: [] }],
        result_info: { page: 2, per_page: 100, count: 1, total_count: 101 },
      };
    });
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
      accountId: "acct1",
    });
    const policies = await api.listAccessPolicies("acct1");
    expect(policies).toHaveLength(101);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("collectCloudflareDnsState pagination", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("finishes the DNS snapshot when email routing page 2 is empty and total_pages is missing", async () => {
    const fetchMock = stubFetch((url) => {
      const path = url.pathname;
      const page = url.searchParams.get("page") ?? "1";
      if (path.endsWith("/zones") && !path.includes("/zones/")) {
        return {
          success: true,
          result: [{ id: "zone-aimzii", name: "aimzii.example.invalid", status: "active" }],
          result_info: { page: 1, per_page: 100, count: 1, total_count: 1 },
        };
      }
      if (path.includes("/dns_records")) {
        return {
          success: true,
          result: [],
          result_info: { page: 1, per_page: 100, count: 0, total_count: 0 },
        };
      }
      if (path.includes("/pagerules")) {
        return { success: true, result: [] };
      }
      if (path.includes("/email/routing/rules/catch_all")) {
        return { success: true, result: { enabled: false, actions: [{ type: "drop" }] } };
      }
      if (path.includes("/email/routing/rules")) {
        if (page === "1") {
          return {
            success: true,
            result: Array.from({ length: 100 }, (_, i) => ({
              id: `er-${i}`,
              enabled: true,
              matchers: [{ type: "literal", field: "to", value: `u${i}@aimzii.example.invalid` }],
              actions: [{ type: "drop" }],
            })),
            result_info: { page: 1, per_page: 100, count: 100, total_count: 150 },
          };
        }
        return {
          success: true,
          result: [],
          result_info: { page: 2, per_page: 100, count: 0, total_count: 150 },
        };
      }
      throw new Error(`unexpected mock URL ${url}`);
    });

    const config = normalizeCloudflareConfig({
      cloudflare: { api_base_url: "https://cf.example.invalid" },
      zones: [
        {
          name: "aimzii.example.invalid",
          records: [],
          email_routing_rules: [],
        },
      ],
    });
    const api = createCloudflareClient({ token: "test-token", baseUrl: "https://cf.example.invalid" });
    const snapshot = await collectCloudflareDnsState({ config, api });
    expect(snapshot.account_zones).toHaveLength(1);
    expect(snapshot.account_zones[0].email_routing_rule_count).toBe(100);
    const emailPages = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter((url) => url.pathname.includes("/email/routing/rules") && !url.pathname.includes("catch_all"))
      .map((url) => url.searchParams.get("page"));
    expect(emailPages).toEqual(["1", "2"]);
  });
});
