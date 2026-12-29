import { afterEach, describe, expect, it, vi } from "vitest";

import { createCloudflareClient } from "./cloudflare-api.mjs";
import { collectCloudflareDnsState } from "./cloudflare-collect.mjs";
import { normalizeCloudflareConfig } from "./cloudflare-config.mjs";
import { runCloudflareMaintain } from "./cloudflare-maintain.mjs";

const ZONE = "dukk.org";

function jsonResponse(body, opts = {}) {
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    text: async () => JSON.stringify(body),
  };
}

function dukkConfig() {
  return normalizeCloudflareConfig({
    cloudflare: { api_base_url: "https://cf.example.invalid", account_id: null },
    zones: [
      {
        name: ZONE,
        records: [
          { type: "CNAME", name: "projects", data: "waf.dukk.org", ttl: 300, proxied: true },
          { type: "A", name: "okf-mcp", data: "192.0.2.10", ttl: 300, proxied: false },
          { type: "A", name: "@", data: "192.0.2.1", ttl: 300, proxied: false },
        ],
      },
    ],
  });
}

function liveRecords() {
  return [
    {
      id: "rec-projects",
      type: "CNAME",
      name: "projects.dukk.org",
      content: "waf.dukk.org",
      ttl: 300,
      proxied: false,
    },
    {
      id: "rec-okf",
      type: "A",
      name: "okf-mcp.dukk.org",
      content: "192.0.2.10",
      ttl: 300,
      proxied: true,
    },
    {
      id: "rec-apex",
      type: "A",
      name: "dukk.org",
      content: "192.0.2.1",
      ttl: 120,
      proxied: false,
    },
    {
      id: "rec-extra",
      type: "TXT",
      name: "projects.dukk.org",
      content: "stale",
      ttl: 120,
    },
  ];
}

/**
 * @param {{ writes?: { method: string; path: string; body: unknown }[] }} [state]
 */
function stubDnsFetch(state = { writes: [] }) {
  const fetchMock = vi.fn(async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(String(input));
    const path = url.pathname.replace(/^\/client\/v4/, "");
    const method = String(init.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      state.writes.push({
        method,
        path,
        body: init.body ? JSON.parse(String(init.body)) : null,
      });
      return jsonResponse({ success: true, result: { id: "written" } });
    }
    if (path === "/zones") {
      return jsonResponse({
        success: true,
        result: [{ id: "zone-dukk", name: ZONE, status: "active", account: { id: "acct-dukk" } }],
        result_info: { page: 1, per_page: 100, count: 1, total_count: 1, total_pages: 1 },
      });
    }
    if (path.includes("/dns_records")) {
      const result = liveRecords();
      return jsonResponse({
        success: true,
        result,
        result_info: { page: 1, per_page: 100, count: result.length, total_count: result.length, total_pages: 1 },
      });
    }
    if (path.includes("/pagerules") || path.includes("/email/routing/")) {
      return jsonResponse({
        success: true,
        result: path.includes("catch_all") ? { enabled: false, actions: [] } : [],
        result_info: { page: 1, per_page: 100, count: 0, total_count: 0, total_pages: 1 },
      });
    }
    throw new Error(`unexpected mock URL ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, state };
}

describe("cloudflare maintain --record filter", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("plans and writes only the named drifting record", async () => {
    const { state } = stubDnsFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const logs = [];
    const result = await runCloudflareMaintain({
      api,
      config: dukkConfig(),
      zoneName: ZONE,
      records: ["projects.dukk.org"],
      only: new Set(["dns"]),
      dryRun: false,
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(logs.some((line) => /DNS plan create=0 update=1 delete=0/.test(line))).toBe(true);
    expect(logs.some((line) => line.includes("okf-mcp"))).toBe(false);
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0].method).toBe("PATCH");
    expect(state.writes[0].path).toContain("/dns_records/rec-projects");
    expect(state.writes[0].body.proxied).toBe(true);
    expect(result.snapshot?.account_zones[0].record_count).toBe(4);
    expect(result.snapshot?.account_zones[0].desired_count).toBe(3);
  });

  it("accepts repeated --record names, apex, case, and a trailing dot", async () => {
    stubDnsFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const logs = [];
    const result = await runCloudflareMaintain({
      api,
      config: dukkConfig(),
      zoneName: ZONE,
      records: ["Projects.Dukk.Org.", "DUKK.ORG."],
      only: new Set(["dns"]),
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(logs.some((line) => line.includes("would update CNAME projects waf.dukk.org"))).toBe(true);
    expect(logs.some((line) => line.includes("would update A @ 192.0.2.1"))).toBe(true);
    expect(logs.some((line) => line.includes("okf-mcp"))).toBe(false);
  });

  it("limits prune deletes to the named record", async () => {
    const { state } = stubDnsFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const result = await runCloudflareMaintain({
      api,
      config: dukkConfig(),
      zoneName: ZONE,
      records: ["projects.dukk.org"],
      only: new Set(["dns"]),
      prune: true,
      dryRun: false,
    });
    expect(result.ok).toBe(true);
    const deleted = state.writes.filter((w) => w.method === "DELETE");
    expect(deleted).toHaveLength(1);
    expect(deleted[0].path).toContain("/dns_records/rec-extra");
    expect(state.writes.some((w) => w.path.includes("rec-okf"))).toBe(false);
  });

  it("rejects an unmatched --record with zero write calls", async () => {
    const { fetchMock, state } = stubDnsFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    await expect(
      runCloudflareMaintain({
        api,
        config: dukkConfig(),
        zoneName: ZONE,
        records: ["projects.dukk.org", "missing.dukk.org"],
        only: new Set(["dns"]),
        dryRun: false,
      })
    ).rejects.toThrow(/missing\.dukk\.org/);
    expect(state.writes).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps unfiltered records in the DNS snapshot", async () => {
    stubDnsFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const snapshot = await collectCloudflareDnsState({
      config: dukkConfig(),
      api,
      zoneFilterName: ZONE,
    });
    expect(snapshot.account_zones[0].record_count).toBe(4);
    expect(snapshot.account_zones[0].desired_count).toBe(3);
    expect(snapshot.account_zones[0].diff.update).toBeGreaterThan(0);
  });
});
