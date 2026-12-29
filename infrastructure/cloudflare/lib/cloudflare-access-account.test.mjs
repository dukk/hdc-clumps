import { afterEach, describe, expect, it, vi } from "vitest";

import { createCloudflareClient } from "./cloudflare-api.mjs";
import {
  longestMatchingZone,
  resolveAccessAccount,
} from "./cloudflare-access-account.mjs";
import { normalizeCloudflareConfig } from "./cloudflare-config.mjs";
import { runCloudflareMaintain } from "./cloudflare-maintain.mjs";

const ACCOUNT_A = "acct-jdlxp-aaaa";
const ACCOUNT_B = "acct-dukk-bbbb";
const OTP_ID = "42371634-842f-4bb8-902b-77bd8dbbbcd0";

const accessApps = {
  identity_providers: [{ id: "otp", type: "onetimepin", name: "One-time PIN login" }],
  applications: [
    {
      id: "projects",
      domain: "projects.dukk.org",
      session_duration: "24h",
      allowed_idps: ["otp"],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
      policies: [
        {
          id: "allow-owners",
          decision: "allow",
          precedence: 1,
          include: { emails: ["owner@example.invalid"] },
        },
      ],
    },
    {
      id: "projects-acme",
      domain: "projects.dukk.org",
      path: ".well-known/acme-challenge/*",
      destinations: ["projects.dukk.org/.well-known/acme-challenge"],
      app_launcher_visible: false,
      policies: [
        {
          id: "bypass-everyone",
          decision: "bypass",
          precedence: 1,
          include: { everyone: true },
        },
      ],
    },
  ],
};

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  };
}

function twoAccountConfig(extraAccess = {}) {
  return normalizeCloudflareConfig({
    cloudflare: { api_base_url: "https://cf.example.invalid", account_id: null },
    zones: [
      { name: "aimzii.com", records: [] },
      { name: "dukk.org", records: [] },
    ],
    access: { ...accessApps, ...extraAccess },
  });
}

/**
 * @param {{ accessAccount?: string }} [opts]
 */
function stubTwoAccountFetch(opts = {}) {
  const fetchMock = vi.fn(async (input) => {
    const url = input instanceof URL ? input : new URL(String(input));
    const path = url.pathname.replace(/^\/client\/v4/, "");
    if (path === "/zones") {
      expect(url.searchParams.get("account.id")).toBeNull();
      return jsonResponse({
        success: true,
        result: [
          { id: "zone-aimzii", name: "aimzii.com", status: "active", account: { id: ACCOUNT_A } },
          { id: "zone-dukk", name: "dukk.org", status: "active", account: { id: ACCOUNT_B } },
        ],
        result_info: { page: 1, per_page: 100, count: 2, total_count: 2, total_pages: 1 },
      });
    }
    const accessMatch = path.match(/^\/accounts\/([^/]+)\/access\/(identity_providers|policies|apps)$/);
    if (accessMatch) {
      const account = decodeURIComponent(accessMatch[1]);
      const kind = accessMatch[2];
      if (kind === "identity_providers") {
        const result =
          account === ACCOUNT_B
            ? [{ id: OTP_ID, type: "onetimepin", name: "One-time PIN login" }]
            : [];
        return jsonResponse({
          success: true,
          result,
          result_info: { page: 1, per_page: 50, count: result.length, total_count: result.length },
        });
      }
      return jsonResponse({
        success: true,
        result: [],
        result_info: { page: 1, per_page: 50, count: 0, total_count: 0 },
      });
    }
    throw new Error(`unexpected mock URL ${url} override=${opts.accessAccount ?? ""}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Access account resolution", () => {
  it("picks the longest matching zone suffix", () => {
    const zone = longestMatchingZone("projects.dukk.org", [
      { name: "org", account_id: "acct-org" },
      { name: "dukk.org", account_id: ACCOUNT_B },
      { name: "aimzii.com", account_id: ACCOUNT_A },
    ]);
    expect(zone?.name).toBe("dukk.org");
    expect(zone?.account_id).toBe(ACCOUNT_B);
  });

  it("lets access.account_id win over zone resolution", () => {
    const resolved = resolveAccessAccount({
      accessAccountId: ACCOUNT_B,
      applications: twoAccountConfig().access.applications,
      zones: [
        { name: "aimzii.com", account_id: ACCOUNT_A },
        { name: "dukk.org", account_id: ACCOUNT_B },
      ],
    });
    expect(resolved).toEqual({ accountId: ACCOUNT_B, source: "access.account_id" });
  });

  it("fails when hostnames map to more than one account", () => {
    const config = normalizeCloudflareConfig({
      zones: [],
      access: {
        identity_providers: accessApps.identity_providers,
        applications: [
          accessApps.applications[0],
          {
            ...accessApps.applications[0],
            id: "lab",
            domain: "lab.aimzii.com",
          },
        ],
      },
    });
    expect(() =>
      resolveAccessAccount({
        applications: config.access.applications,
        zones: [
          { name: "aimzii.com", account_id: ACCOUNT_A },
          { name: "dukk.org", account_id: ACCOUNT_B },
        ],
      })
    ).toThrow(/projects\.dukk\.org.*acct-dukk-bbbb|acct-dukk-bbbb.*projects\.dukk\.org/);
    expect(() =>
      resolveAccessAccount({
        applications: config.access.applications,
        zones: [
          { name: "aimzii.com", account_id: ACCOUNT_A },
          { name: "dukk.org", account_id: ACCOUNT_B },
        ],
      })
    ).toThrow(/lab\.aimzii\.com/);
    expect(() =>
      resolveAccessAccount({
        applications: config.access.applications,
        zones: [
          { name: "aimzii.com", account_id: ACCOUNT_A },
          { name: "dukk.org", account_id: ACCOUNT_B },
        ],
      })
    ).toThrow(new RegExp(`${ACCOUNT_A}.*${ACCOUNT_B}|${ACCOUNT_B}.*${ACCOUNT_A}`));
  });

  it("fails when no zone matches and there is no override", () => {
    const config = normalizeCloudflareConfig({
      zones: [],
      access: {
        identity_providers: accessApps.identity_providers,
        applications: [
          {
            ...accessApps.applications[0],
            domain: "projects.other.invalid",
          },
        ],
      },
    });
    expect(() =>
      resolveAccessAccount({
        applications: config.access.applications,
        zones: [
          { name: "aimzii.com", account_id: ACCOUNT_A },
          { name: "dukk.org", account_id: ACCOUNT_B },
        ],
      })
    ).toThrow(/projects\.other\.invalid/);
  });
});

describe("Access maintain account targeting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("plans Access in account B and reuses the existing OTP IdP", async () => {
    const fetchMock = stubTwoAccountFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const logs = [];
    const result = await runCloudflareMaintain({
      api,
      config: twoAccountConfig(),
      dryRun: true,
      only: new Set(["access"]),
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(logs.some((line) => line.includes(`Access account id ${ACCOUNT_B}`))).toBe(true);
    expect(logs.some((line) => line.includes("Access plan create=4 update=0 delete=0"))).toBe(true);
    expect(logs.some((line) => /create identity provider/.test(line))).toBe(false);
    expect(logs.filter((line) => line.includes("dry-run: would create access policy")).length).toBe(2);
    expect(logs.filter((line) => line.includes("dry-run: would create access app")).length).toBe(2);

    const accessUrls = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes("/access/"));
    expect(accessUrls.length).toBeGreaterThan(0);
    expect(accessUrls.every((url) => url.includes(`/accounts/${ACCOUNT_B}/`))).toBe(true);
    expect(accessUrls.some((url) => url.includes(`/accounts/${ACCOUNT_A}/`))).toBe(false);
    expect(accessUrls.some((url) => url.includes("/identity_providers"))).toBe(true);
  });

  it("uses access.account_id override without filtering listZones", async () => {
    const fetchMock = stubTwoAccountFetch({ accessAccount: ACCOUNT_B });
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const logs = [];
    const result = await runCloudflareMaintain({
      api,
      config: twoAccountConfig({ account_id: ACCOUNT_B }),
      dryRun: true,
      only: new Set(["access"]),
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(logs.some((line) => line.includes(`Access account id ${ACCOUNT_B} (access.account_id)`))).toBe(
      true
    );
    const zoneList = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)))
      .find((url) => url.pathname.endsWith("/zones"));
    expect(zoneList?.searchParams.get("account.id")).toBeNull();
  });

  it("fails mixed-account Access before listing IdPs", async () => {
    stubTwoAccountFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const warnings = [];
    const config = twoAccountConfig();
    config.access.applications.push({
      ...config.access.applications[0],
      id: "lab",
      name: "hdc-managed: lab",
      domain: "lab.aimzii.com",
      uri: "lab.aimzii.com",
      destinations: ["lab.aimzii.com"],
    });
    const result = await runCloudflareMaintain({
      api,
      config,
      dryRun: true,
      only: new Set(["access"]),
      report: { pushWarning: (warning) => warnings.push(warning) },
    });
    expect(result.ok).toBe(false);
    expect(warnings.join(" ")).toMatch(/more than one Cloudflare account/);
    expect(warnings.join(" ")).toContain("lab.aimzii.com");
    expect(warnings.join(" ")).toContain("projects.dukk.org");
    expect(warnings.join(" ")).toContain(ACCOUNT_A);
    expect(warnings.join(" ")).toContain(ACCOUNT_B);
  });

  it("fails when no zone matches an Access hostname", async () => {
    stubTwoAccountFetch();
    const api = createCloudflareClient({
      token: "test-token",
      baseUrl: "https://cf.example.invalid",
    });
    const warnings = [];
    const config = normalizeCloudflareConfig({
      cloudflare: { api_base_url: "https://cf.example.invalid", account_id: null },
      zones: [{ name: "aimzii.com", records: [] }],
      access: {
        identity_providers: accessApps.identity_providers,
        applications: [
          {
            ...accessApps.applications[0],
            domain: "projects.other.invalid",
          },
        ],
      },
    });
    const result = await runCloudflareMaintain({
      api,
      config,
      dryRun: true,
      only: new Set(["access"]),
      report: { pushWarning: (warning) => warnings.push(warning) },
    });
    expect(result.ok).toBe(false);
    expect(warnings.join(" ")).toMatch(/projects\.other\.invalid/);
  });
});
