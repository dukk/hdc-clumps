import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { mergePolicyDefinitions, resolveSitePolicyPlan } from "./nginx-waf-policies.mjs";
import { renderSiteVhost } from "./nginx-waf-render.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const catalog = mergePolicyDefinitions(
  {
    nginx_waf: {
      modsecurity: { enabled: true, rule_engine: "On" },
      trusted_cidrs: ["192.0.2.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8"],
      policy_definitions: {
        "cloudflare-only": {
          type: "cloudflare_origin",
          require_headers: true,
          deny_status: 403,
        },
      },
    },
  },
  null,
);

const sampleSite = {
  id: "example-app",
  host_names: ["app.hdc.example.invalid"],
  listen: [80, 443],
  upstream: "http://192.0.2.50:8080",
  tls: { enabled: true, cert_name: "app.hdc.example.invalid" },
  policies: ["modsecurity-default"],
  locations: [{ path: "/", proxy_headers: true }],
};

const proxied = {
  ...sampleSite,
  id: "example-proxied",
  host_names: ["proxied.hdc.example.invalid"],
  client_ip: "cloudflare",
  tls: { enabled: true, cert_name: "proxied.hdc.example.invalid" },
  policies: ["modsecurity-default", "cloudflare-only", "hide-version", "block-exploits"],
};

function render(site, extra = {}) {
  return renderSiteVhost({
    site,
    modsecurityEnabled: true,
    http01Acme: true,
    webroot: "/var/www/letsencrypt",
    policyCatalog: catalog,
    clientIp: site.client_ip === "cloudflare" ? "cloudflare" : "remote_addr",
    cloudflareIpv4: true,
    ...extra,
  });
}

describe("nginx-waf origin lock", () => {
  it("keeps existing vhosts byte-identical when they do not opt in", () => {
    expect(render(sampleSite)).toBe(readFileSync(join(here, "fixtures", "vhost-sample.conf"), "utf8"));
    expect(render(proxied)).toBe(readFileSync(join(here, "fixtures", "vhost-proxied.conf"), "utf8"));
    expect(render(proxied, { acmeChallengeProxy: "http://192.0.2.20" })).toBe(
      readFileSync(join(here, "fixtures", "vhost-proxied-peer.conf"), "utf8"),
    );
  });

  it("documents cloudflare-only on a proxied vhost and skips it on port 80 for HTTP-01", () => {
    const vhost = render(proxied);
    const port80 = vhost.match(/server \{\s*listen 80;[\s\S]*?\n\}/)?.[0] ?? "";
    const port443 = vhost.match(/server \{\s*listen 443 ssl[\s\S]*?\n\}/)?.[0] ?? "";
    expect(port80).not.toContain("$http_cf_connecting_ip");
    expect(port443).toContain('if ($http_cf_connecting_ip = "") { return 403; }');
    expect(vhost).toContain("location ^~ /.well-known/acme-challenge/");
  });

  it("requires the Access JWT on app locations and leaves the ACME path unchecked", () => {
    const site = {
      ...proxied,
      id: "projects",
      host_names: ["projects.example.invalid"],
      tls: { enabled: true, cert_name: "projects.example.invalid" },
      policies: [
        "modsecurity-default",
        "cloudflare-only",
        {
          type: "cloudflare_access",
          mode: "jwt",
          team_domain: "example.cloudflareaccess.com",
          aud: "abc123aud",
        },
      ],
    };
    const vhost = render(site);
    const acmeBlocks = [...vhost.matchAll(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/g)].map(
      (m) => m[0],
    );
    expect(acmeBlocks.length).toBeGreaterThan(0);
    for (const block of acmeBlocks) {
      expect(block).not.toContain("auth_request");
      expect(block).not.toContain("cf_access_jwt_assertion");
    }
    expect(vhost).toContain("auth_request /_hdc_cf_access_jwt;");
    expect(vhost).toContain("location = /_hdc_cf_access_jwt");
    expect(vhost).toContain("X-HDC-Access-Aud abc123aud;");
    const plan = resolveSitePolicyPlan(site, catalog, "projects");
    expect(plan.cloudflare_access.mode).toBe("jwt");
  });

  it("require_cloudflare_ip adds a peer geo check and still skips it on port 80 for HTTP-01", () => {
    const lockedCatalog = mergePolicyDefinitions(
      {
        nginx_waf: {
          modsecurity: { enabled: true, rule_engine: "On" },
          policy_definitions: {
            "cloudflare-only": {
              type: "cloudflare_origin",
              require_headers: true,
              require_cloudflare_ip: true,
              deny_status: 403,
            },
          },
        },
      },
      null,
    );
    const vhost = render(proxied, { policyCatalog: lockedCatalog });
    expect(vhost.startsWith("# hdc site example-proxied\ngeo ")).toBe(true);
    expect(vhost).toContain("$hdc_cfip_example_proxied");
    const port80 = vhost.match(/server \{\s*listen 80;[\s\S]*?\n\}/)?.[0] ?? "";
    const port443 = vhost.match(/server \{\s*listen 443 ssl[\s\S]*?\n\}/)?.[0] ?? "";
    expect(port80).not.toContain("$hdc_cfip_example_proxied = 0");
    expect(port443).toContain("if ($hdc_cfip_example_proxied = 0) { return 403; }");
    const acme = vhost.match(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(acme).not.toContain("hdc_cfip_example_proxied");
  });

  it("header mode rejects a missing Cf-Access-Jwt-Assertion outside the ACME location", () => {
    const site = {
      ...proxied,
      policies: [
        "modsecurity-default",
        "cloudflare-only",
        { type: "cloudflare_access", mode: "header" },
      ],
    };
    const vhost = render(site);
    expect(vhost).toContain('if ($http_cf_access_jwt_assertion = "") { return 403; }');
    const acme = vhost.match(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(acme).not.toContain("cf_access_jwt_assertion");
  });
});
