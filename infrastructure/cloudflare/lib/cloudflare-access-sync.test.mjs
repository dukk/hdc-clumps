import { describe, expect, it } from "vitest";

import {
  accessPathTakesPrecedence,
  findAcmeBypassApp,
  normalizeAccessConfig,
} from "./cloudflare-access-config.mjs";
import {
  accessPlanIsNoop,
  applyAccessSync,
  planAccessSync,
} from "./cloudflare-access-sync.mjs";
import { normalizeCloudflareConfig } from "./cloudflare-config.mjs";

const projectsAccess = {
  identity_providers: [{ id: "otp", type: "onetimepin", name: "One-time PIN login" }],
  applications: [
    {
      id: "projects",
      domain: "projects.example.invalid",
      session_duration: "24h",
      allowed_idps: ["otp"],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
      policies: [
        {
          id: "allow-owners",
          decision: "allow",
          precedence: 1,
          include: { emails: ["owner@example.invalid", "guest@example.invalid"] },
        },
      ],
    },
    {
      id: "projects-acme",
      domain: "projects.example.invalid",
      path: ".well-known/acme-challenge/*",
      destinations: ["projects.example.invalid/.well-known/acme-challenge"],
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

function liveFromDesired(parsed, ids) {
  const otp = { id: ids.otp, type: "onetimepin", name: "One-time PIN login" };
  const policies = [];
  const apps = [];
  for (const app of parsed.applications) {
    const attached = [];
    for (const policy of app.policies) {
      const pid = `${app.id}-${policy.id}`;
      policies.push({
        id: pid,
        name: policy.name,
        decision: policy.decision,
        include: [
          ...(policy.everyone ? [{ everyone: {} }] : []),
          ...policy.emails.map((email) => ({ email: { email } })),
        ],
      });
      attached.push({ id: pid, precedence: policy.precedence });
    }
    apps.push({
      id: `app-${app.id}`,
      name: app.name,
      domain: app.uri,
      aud: `aud-${app.id}`,
      session_duration: app.session_duration,
      allowed_idps: app.allowed_idp_ids.map(() => ids.otp),
      app_launcher_visible: app.app_launcher_visible,
      auto_redirect_to_identity: app.auto_redirect_to_identity,
      policies: attached,
      destinations: app.destinations.map((uri) => ({ type: "public", uri })),
    });
  }
  return { idps: [otp], policies, apps };
}

describe("cloudflare access config", () => {
  it("parses OTP, allow emails, and the ACME bypass app", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    expect(parsed.manages_access).toBe(true);
    expect(parsed.identity_providers[0].type).toBe("onetimepin");
    expect(parsed.applications).toHaveLength(2);
    const host = parsed.applications.find((a) => a.id === "projects");
    const acme = parsed.applications.find((a) => a.id === "projects-acme");
    expect(host?.policies[0].emails).toEqual(["owner@example.invalid", "guest@example.invalid"]);
    expect(acme?.uri).toBe("projects.example.invalid/.well-known/acme-challenge/*");
    expect(acme?.policies[0].decision).toBe("bypass");
    expect(acme?.policies[0].everyone).toBe(true);
    expect(host?.name.startsWith("hdc-managed:")).toBe(true);
  });

  it("leaves Access unmanaged when the access key is omitted", () => {
    const cfg = normalizeCloudflareConfig({
      schema_version: 1,
      zones: [{ name: "example.invalid", records: [] }],
    });
    expect(cfg.manages_access).toBe(false);
  });

  it("treats the ACME path app as more specific than the hostname app", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const found = findAcmeBypassApp(parsed.applications, "projects.example.invalid");
    expect(found.precedenceOk).toBe(true);
    expect(
      accessPathTakesPrecedence(
        "projects.example.invalid/.well-known/acme-challenge/*",
        "projects.example.invalid"
      )
    ).toBe(true);
  });
});

describe("planAccessSync", () => {
  it("reuses an existing onetimepin IdP that is not hdc-managed", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: parsed.applications,
      liveIdps: [{ id: "42371634-842f-4bb8-902b-77bd8dbbbcd0", type: "onetimepin", name: "One-time PIN login" }],
      livePolicies: [],
      liveApps: [],
    });
    expect(plan.idpCreate).toHaveLength(0);
    expect(plan.idpIdByRef.get("otp")).toBe("42371634-842f-4bb8-902b-77bd8dbbbcd0");
    expect(plan.policyCreate).toHaveLength(2);
    expect(plan.appCreate).toHaveLength(2);
  });

  it("plans creates when nothing managed exists", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: parsed.applications,
      liveIdps: [],
      livePolicies: [],
      liveApps: [{ id: "dash", name: "Dashboard wiki", domain: "wiki.example.invalid" }],
      prune: false,
    });
    expect(plan.idpCreate).toHaveLength(1);
    expect(plan.appCreate.map((a) => a.key).sort()).toEqual(["projects", "projects-acme"]);
    expect(plan.policyCreate).toHaveLength(2);
    expect(plan.appDelete).toHaveLength(0);
  });

  it("is a no-op when live policies are returned out of order", () => {
    const parsed = normalizeAccessConfig({
      access: {
        ...projectsAccess,
        applications: [
          {
            ...projectsAccess.applications[0],
            policies: [
              ...projectsAccess.applications[0].policies,
              {
                id: "deny-rest",
                decision: "deny",
                precedence: 2,
                include: { everyone: true },
              },
            ],
          },
          projectsAccess.applications[1],
        ],
      },
    });
    const live = liveFromDesired(parsed, { otp: "idp-otp" });
    for (const app of live.apps) app.policies = [...app.policies].reverse();
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: parsed.applications,
      liveIdps: live.idps,
      livePolicies: live.policies,
      liveApps: live.apps,
      prune: false,
    });
    expect(accessPlanIsNoop(plan)).toBe(true);
  });

  it("is a no-op when live managed state already matches", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const live = liveFromDesired(parsed, { otp: "idp-otp" });
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: parsed.applications,
      liveIdps: live.idps,
      livePolicies: live.policies,
      liveApps: [
        ...live.apps,
        { id: "dash", name: "Dashboard wiki", domain: "wiki.example.invalid" },
      ],
      prune: true,
    });
    expect(accessPlanIsNoop(plan)).toBe(true);
    expect(plan.appDelete).toHaveLength(0);
  });

  it("does not delete unmanaged apps, and prunes only hdc-managed apps", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const live = liveFromDesired(parsed, { otp: "idp-otp" });
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: parsed.applications.filter((a) => a.id === "projects"),
      liveIdps: live.idps,
      livePolicies: live.policies,
      liveApps: [
        ...live.apps,
        { id: "dash", name: "Dashboard wiki", domain: "wiki.example.invalid" },
      ],
      prune: true,
    });
    expect(plan.appDelete.map((a) => a.key)).toEqual(["projects-acme"]);
    expect(plan.appDelete.some((a) => a.live.name === "Dashboard wiki")).toBe(false);
  });

  it("does not prune without --prune", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const live = liveFromDesired(parsed, { otp: "idp-otp" });
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: [],
      liveIdps: live.idps,
      livePolicies: live.policies,
      liveApps: live.apps,
      prune: false,
    });
    expect(plan.summary.delete).toBe(0);
  });

  it("refuses to take over an unmanaged app on the same destination", () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    expect(() =>
      planAccessSync({
        desiredIdps: parsed.identity_providers,
        desiredApps: parsed.applications,
        liveIdps: [],
        livePolicies: [],
        liveApps: [
          {
            id: "dash",
            name: "projects dashboard",
            domain: "projects.example.invalid",
            destinations: [{ type: "public", uri: "projects.example.invalid" }],
          },
        ],
      })
    ).toThrow(/unmanaged app/);
  });
});

describe("applyAccessSync dry-run", () => {
  it("prints planned writes and makes no API write calls", async () => {
    const parsed = normalizeAccessConfig({ access: projectsAccess });
    const plan = planAccessSync({
      desiredIdps: parsed.identity_providers,
      desiredApps: parsed.applications,
      liveIdps: [],
      livePolicies: [],
      liveApps: [],
    });
    /** @type {string[]} */
    const writes = [];
    const lines = [];
    const api = {
      async createAccessIdentityProvider() {
        writes.push("idp");
        return "x";
      },
      async createAccessPolicy() {
        writes.push("policy");
        return "x";
      },
      async updateAccessPolicy() {
        writes.push("policy-update");
      },
      async deleteAccessPolicy() {
        writes.push("policy-delete");
      },
      async createAccessApp() {
        writes.push("app");
        return { id: "x", aud: "aud" };
      },
      async updateAccessApp() {
        writes.push("app-update");
      },
      async deleteAccessApp() {
        writes.push("app-delete");
      },
    };
    const result = await applyAccessSync(api, "acct", plan, {
      dryRun: true,
      log: (line) => lines.push(line),
    });
    expect(result.ok).toBe(true);
    expect(writes).toEqual([]);
    expect(lines.some((l) => l.startsWith("dry-run: would create access app projects"))).toBe(true);
    expect(lines.some((l) => l.includes("projects-acme"))).toBe(true);
  });
});
