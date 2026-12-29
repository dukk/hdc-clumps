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

function projectsStyleSite() {
  const projectsCatalog = mergePolicyDefinitions(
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
  const site = {
    id: "projects",
    host_names: ["projects.example.invalid"],
    listen: [80, 443],
    upstream: "http://192.0.2.50:8080",
    client_ip: "cloudflare",
    tls: { enabled: true, cert_name: "projects.example.invalid", http_redirect: true },
    policies: [
      "modsecurity-default",
      "cloudflare-only",
      {
        type: "cloudflare_access",
        mode: "jwt",
        team_domain: "example.cloudflareaccess.com",
        aud: "abc123aud",
      },
      "hide-version",
      "block-exploits",
    ],
    locations: [{ path: "/", proxy_headers: true }],
  };
  return { site, catalog: projectsCatalog };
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

  it("require_cloudflare_ip denies non-Cloudflare peers on port 80 except the ACME path", () => {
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
    expect(vhost.startsWith("# hdc site example-proxied\ngeo $realip_remote_addr $hdc_cfip_example_proxied {")).toBe(
      true,
    );
    expect(vhost).not.toContain("geo $remote_addr $hdc_cfip_example_proxied");
    expect(vhost).not.toContain("geo $http_");
    const port80 = vhost.match(/server \{\s*listen 80;[\s\S]*?\n\}/)?.[0] ?? "";
    const port443 = vhost.match(/server \{\s*listen 443 ssl[\s\S]*?\n\}/)?.[0] ?? "";
    expect(port80).toContain("if ($hdc_cfip_example_proxied = 0) { return 403; }");
    expect(port80).not.toContain('if ($http_cf_connecting_ip = "") { return 403; }');
    expect(port443).toContain("if ($hdc_cfip_example_proxied = 0) { return 403; }");
    const acme = port80.match(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(acme).not.toContain("hdc_cfip_example_proxied");
  });

  it("projects-style site denies non-Cloudflare peers and requires JWT on port 80 while TLS is deferred", () => {
    const { site, catalog: projectsCatalog } = projectsStyleSite();
    const vhost = render(site, { policyCatalog: projectsCatalog, deferTlsUntilCertExists: true });
    expect(vhost).toContain("geo $realip_remote_addr $hdc_cfip_projects {");
    expect(vhost).not.toContain("listen 443 ssl");
    const port80 = vhost.match(/server \{\s*listen 80;[\s\S]*?\n\}/)?.[0] ?? "";
    expect(port80).toContain("proxy_pass http://192.0.2.50:8080");
    expect(port80).toContain("if ($hdc_cfip_projects = 0) { return 403; }");
    expect(port80).not.toMatch(/^    if \(\$hdc_cfip_projects = 0\)/m);
    const slash = port80.match(/location \/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(slash).toContain("if ($hdc_cfip_projects = 0) { return 403; }");
    expect(slash).toContain("auth_request /_hdc_cf_access_jwt;");
    expect(slash).toContain("proxy_pass http://192.0.2.50:8080");
    const acme = port80.match(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(acme).toContain("root /var/www/letsencrypt;");
    expect(acme).not.toContain("hdc_cfip_projects");
    expect(acme).not.toContain("auth_request");
    expect(port80).toContain("location = /_hdc_cf_access_jwt");
  });

  it("projects-style site keeps Cloudflare IP deny, ACME exemption, and JWT after the certificate exists", () => {
    const { site, catalog: projectsCatalog } = projectsStyleSite();
    const vhost = render(site, { policyCatalog: projectsCatalog });
    expect(vhost).toContain("geo $realip_remote_addr $hdc_cfip_projects {");
    const port80 = vhost.match(/server \{\s*listen 80;[\s\S]*?\n\}/)?.[0] ?? "";
    const port443 = vhost.match(/server \{\s*listen 443 ssl[\s\S]*?\n\}/)?.[0] ?? "";
    expect(port80).toContain("return 301 https://$host$request_uri;");
    expect(port80).not.toContain("proxy_pass http://192.0.2.50:8080");
    const redirect = port80.match(/location \/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(redirect).toContain("if ($hdc_cfip_projects = 0) { return 403; }");
    expect(redirect).toContain("auth_request /_hdc_cf_access_jwt;");
    const acme80 = port80.match(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(acme80).not.toContain("hdc_cfip_projects");
    expect(acme80).not.toContain("auth_request");
    expect(port443).toContain("if ($hdc_cfip_projects = 0) { return 403; }");
    const slash443 = port443.match(/location \/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(slash443).toContain("auth_request /_hdc_cf_access_jwt;");
    expect(slash443).toContain("proxy_pass http://192.0.2.50:8080");
    const acme443 = port443.match(/location \^~ \/\.well-known\/acme-challenge\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(acme443).not.toContain("auth_request");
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
