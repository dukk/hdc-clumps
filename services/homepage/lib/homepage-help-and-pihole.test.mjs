import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { resolveHomepagePiholeWidgetEnv } from "./homepage-pihole-widget.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");

function hooksUrl() {
  const candidates = [
    join(process.cwd(), "apps/hdc-cli/lib/package/preload.mjs"),
    join(process.cwd(), "../hdc/apps/hdc-cli/lib/package/preload.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  throw new Error("hdc package preload.mjs not found");
}

function runStep(verb, args) {
  const script = join(packageRoot, verb, "run.mjs");
  return spawnSync(process.execPath, ["--import", hooksUrl(), script, ...args], {
    encoding: "utf8",
    env: { ...process.env, HDC_PRIVATE_ROOT: join(tmpdir(), "hdc-homepage-help-no-private") },
  });
}

function writePiholeRoot(webpassword) {
  const privateRoot = mkdtempSync(join(tmpdir(), "hdc-homepage-pihole-"));
  const configDir = join(privateRoot, "clumps", "services", "pi-hole");
  mkdirSync(configDir, { recursive: true });
  const pihole = {
    schema_version: 2,
    defaults: {
      mode: "proxmox-lxc",
      pihole: webpassword ? { webpassword } : {},
    },
    deployments: [
      {
        system_id: "pi-hole-a",
        proxmox: { host_id: "pve-b", lxc: { vmid: 110, ip_config: "192.0.2.4/24,gw=192.0.2.1" } },
      },
    ],
  };
  writeFileSync(join(configDir, "config.json"), JSON.stringify(pihole));
  process.env.HDC_PRIVATE_ROOT = privateRoot;
  return join(process.cwd(), "..", "hdc-clumps", "services", "pi-hole");
}

const homepage = {
  pihole_widget: { enabled: true, version: 6, instances: ["a"] },
};

const previousPrivateRoot = process.env.HDC_PRIVATE_ROOT;

afterEach(() => {
  if (previousPrivateRoot === undefined) delete process.env.HDC_PRIVATE_ROOT;
  else process.env.HDC_PRIVATE_ROOT = previousPrivateRoot;
});

describe("homepage --help", () => {
  for (const verb of ["maintain", "deploy", "query", "teardown", "health"]) {
    it(`${verb} --help and -h print usage and exit 0`, () => {
      for (const flag of ["--help", "-h"]) {
        const result = runStep(verb, [flag]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toMatch(/Usage:/);
        expect(result.stderr).not.toMatch(/missing clumps|package config missing|unlock/i);
        expect(result.stdout).toBe("");
      }
    });
  }
});

describe("homepage pihole widget password", () => {
  it("reads HDC_PIHOLE_WEBPASSWORD and does not log the secret", async () => {
    const secret = "vault-admin-secret-value";
    const chunks = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => {
      chunks.push(String(chunk));
      return original(chunk, ...rest);
    };
    try {
      const resolved = await resolveHomepagePiholeWidgetEnv({
        homepage,
        piholePackageRoot: writePiholeRoot(""),
        dryRun: false,
        vaultAccess: {
          async getSecret(key) {
            expect(key).toBe("HDC_PIHOLE_WEBPASSWORD");
            return secret;
          },
        },
      });
      expect(resolved?.instances).toEqual(["pi-hole-a"]);
      expect(resolved?.lines.some((line) => line.includes(secret))).toBe(true);
      expect(chunks.join("")).not.toContain(secret);
    } finally {
      process.stderr.write = original;
    }
  });

  it("uses the config password only when the vault key is missing", async () => {
    const resolved = await resolveHomepagePiholeWidgetEnv({
      homepage,
      piholePackageRoot: writePiholeRoot("config-fallback-secret"),
      dryRun: false,
      vaultAccess: {
        async getSecret() {
          return "";
        },
      },
    });
    expect(resolved?.lines).toContain("HOMEPAGE_VAR_PIHOLE_A_KEY=config-fallback-secret");
  });

  it("live run refuses when the vault key and config fallback are both missing", async () => {
    await expect(
      resolveHomepagePiholeWidgetEnv({
        homepage,
        piholePackageRoot: writePiholeRoot(""),
        dryRun: false,
        vaultAccess: {
          async getSecret() {
            return "";
          },
        },
      }),
    ).rejects.toThrow(/HDC_PIHOLE_WEBPASSWORD/);
  });

  it("dry run warns, still returns the widget plan, and does not drop the widget", async () => {
    const resolved = await resolveHomepagePiholeWidgetEnv({
      homepage,
      piholePackageRoot: writePiholeRoot(""),
      dryRun: true,
      vaultAccess: {
        async getSecret() {
          return "";
        },
      },
    });
    expect(resolved?.missingSecret).toBe(true);
    expect(resolved?.instances).toEqual(["pi-hole-a"]);
    expect(resolved?.warning).toMatch(/HDC_PIHOLE_WEBPASSWORD/);
    expect(resolved?.lines.join("\n")).toMatch(/pi-hole-a/);
    expect(resolved?.lines.join("\n")).not.toMatch(/KEY=/);
  });
});
