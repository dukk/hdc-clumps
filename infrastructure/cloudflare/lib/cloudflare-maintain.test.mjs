import { describe, expect, it, vi } from "vitest";

import { normalizeCloudflareConfig } from "./cloudflare-config.mjs";
import { runCloudflareMaintain } from "./cloudflare-maintain.mjs";

function baseConfig() {
  return normalizeCloudflareConfig({
    cloudflare: { account_id: "acct1" },
    zones: [
      {
        name: "example.invalid",
        records: [{ type: "A", name: "@", data: "192.0.2.10", ttl: 300, proxied: false }],
        page_rules: [],
        email_routing_rules: [],
      },
    ],
    access: {
      identity_providers: [{ id: "otp", type: "onetimepin", name: "One-time PIN login" }],
      applications: [
        {
          id: "projects",
          domain: "projects.example.invalid",
          session_duration: "24h",
          allowed_idps: ["otp"],
          policies: [
            {
              id: "allow-owners",
              decision: "allow",
              precedence: 1,
              include: { emails: ["owner@example.invalid"] },
            },
          ],
        },
      ],
    },
  });
}

function mockApi() {
  return {
    listZones: vi.fn(async () => [
      { id: "zone1", name: "example.invalid", status: "active", account_id: "acct1" },
    ]),
    listDnsRecords: vi.fn(async () => []),
    listPageRules: vi.fn(async () => []),
    listEmailRoutingRules: vi.fn(async () => []),
    getEmailRoutingCatchAll: vi.fn(async () => null),
    listAccessIdentityProviders: vi.fn(async () => [
      { id: "idp1", type: "onetimepin", name: "One-time PIN login" },
    ]),
    listAccessPolicies: vi.fn(async () => []),
    listAccessApps: vi.fn(async () => []),
    getAccessOrganization: vi.fn(async () => ({ auth_domain: "example.cloudflareaccess.com" })),
    createDnsRecord: vi.fn(async () => "rec1"),
    updateDnsRecord: vi.fn(async () => {}),
    deleteDnsRecord: vi.fn(async () => {}),
    createPageRule: vi.fn(async () => "pr1"),
    updatePageRule: vi.fn(async () => {}),
    deletePageRule: vi.fn(async () => {}),
    createEmailRoutingRule: vi.fn(async () => "er1"),
    updateEmailRoutingRule: vi.fn(async () => {}),
    deleteEmailRoutingRule: vi.fn(async () => {}),
    updateEmailRoutingCatchAll: vi.fn(async () => {}),
    createAccessIdentityProvider: vi.fn(async () => "idp-new"),
    createAccessPolicy: vi.fn(async () => "pol-new"),
    updateAccessPolicy: vi.fn(async () => {}),
    deleteAccessPolicy: vi.fn(async () => {}),
    createAccessApp: vi.fn(async () => ({ id: "app-new", aud: "aud-new" })),
    updateAccessApp: vi.fn(async () => {}),
    deleteAccessApp: vi.fn(async () => {}),
  };
}

describe("runCloudflareMaintain section flags", () => {
  it("runs only Access for --only access and skips DNS snapshot", async () => {
    const api = mockApi();
    const result = await runCloudflareMaintain({
      api,
      config: baseConfig(),
      dryRun: true,
      only: new Set(["access"]),
      prune: true,
      zoneName: "example.invalid",
    });
    expect(result.ok).toBe(true);
    expect(result.snapshot).toBeNull();
    expect(result.sections.snapshot).toBe(false);
    expect(api.listDnsRecords).not.toHaveBeenCalled();
    expect(api.listPageRules).not.toHaveBeenCalled();
    expect(api.listEmailRoutingRules).not.toHaveBeenCalled();
    expect(api.listAccessApps).toHaveBeenCalled();
    expect(api.createDnsRecord).not.toHaveBeenCalled();
    expect(api.createAccessApp).not.toHaveBeenCalled();
  });

  it("skips DNS plan and apply with --skip-dns", async () => {
    const api = mockApi();
    const logs = [];
    const result = await runCloudflareMaintain({
      api,
      config: baseConfig(),
      dryRun: true,
      skipDns: true,
      log: (line) => logs.push(line),
    });
    expect(result.sections.dns).toBe(false);
    expect(api.createDnsRecord).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("planning DNS sync"))).toBe(false);
    expect(result.snapshot).not.toBeNull();
  });

  it("still takes the DNS snapshot after a dry-run that skips email routing", async () => {
    const api = mockApi();
    api.listEmailRoutingRules = vi.fn(async () => {
      throw new Error("email routing list should still be safe if snapshot paginates");
    });
    const result = await runCloudflareMaintain({
      api,
      config: baseConfig(),
      dryRun: true,
      skipEmailRouting: true,
    });
    expect(result.snapshot).not.toBeNull();
    expect(api.listDnsRecords).toHaveBeenCalled();
  });
});
