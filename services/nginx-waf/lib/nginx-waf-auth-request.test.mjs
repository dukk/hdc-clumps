import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  assertNginxAuthRequestModule,
  ensureAccessJwtSupport,
  installNginxWafBase,
  nginxConfigureHasAuthRequest,
} from "./nginx-waf-configure.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const log = { info() {} };

function fakeExec(nginxV = "configure arguments: --with-http_auth_request_module\n") {
  const commands = [];
  return {
    label: "test-waf",
    commands,
    run(cmd) {
      commands.push(String(cmd));
      if (String(cmd) === "nginx -V 2>&1") {
        return { status: 0, stdout: nginxV, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
}

describe("nginx-waf auth_request on Ubuntu 24.04", () => {
  it("does not apt-install libnginx-mod-http-auth-request", () => {
    const configure = readFileSync(join(here, "nginx-waf-configure.mjs"), "utf8");
    const readme = readFileSync(join(here, "..", "README.md"), "utf8");
    expect(configure).not.toMatch(/apt-get install[^\n]*auth-request/);
    expect(readme).not.toMatch(/apt-get install[^\n]*auth-request/);

    const base = fakeExec();
    installNginxWafBase({
      exec: base,
      log,
      global: { groupPolicyPlan: { accessJwt: true }, modsecurityEnabled: false },
      dns01: false,
      allSites: [],
    });
    expect(base.commands.some((c) => c.includes("libnginx-mod-http-auth-request"))).toBe(false);
    expect(base.commands.some((c) => c.includes("apt-get install -y nginx "))).toBe(true);

    const jwt = fakeExec();
    ensureAccessJwtSupport({
      exec: jwt,
      log,
      apps: [{ aud: "abc123aud", teamDomain: "example.cloudflareaccess.com" }],
    });
    expect(jwt.commands.some((c) => c.includes("libnginx-mod-http-auth-request"))).toBe(false);
    expect(jwt.commands).toContain("nginx -V 2>&1");
    expect(jwt.commands.some((c) => c.includes("apt-get install -y python3 openssl"))).toBe(true);
  });

  it("fails clearly from nginx -V before writing JWT files when the module is missing", () => {
    const exec = fakeExec("configure arguments: --without-http_auth_request_module\n");
    expect(() =>
      ensureAccessJwtSupport({
        exec,
        log,
        apps: [{ aud: "abc123aud", teamDomain: "example.cloudflareaccess.com" }],
      }),
    ).toThrow(/--with-http_auth_request_module/);
    expect(exec.commands).toEqual(["nginx -V 2>&1"]);
  });

  it("accepts nginx -V output that lists the built-in module", () => {
    expect(nginxConfigureHasAuthRequest("configure arguments: --with-http_ssl_module --with-http_auth_request_module")).toBe(
      true,
    );
    expect(nginxConfigureHasAuthRequest("configure arguments: --without-http_auth_request_module")).toBe(false);
    const exec = fakeExec();
    expect(() => assertNginxAuthRequestModule({ exec, log })).not.toThrow();
  });
});
