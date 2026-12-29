import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CLOUDFLARE_MAINTAIN_USAGE,
  parseCloudflareMaintainArgv,
  parseOnlySections,
} from "./cloudflare-maintain-args.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const maintainScript = join(here, "..", "maintain", "run.mjs");
const clumpsRoot = join(here, "..", "..", "..");
const hdcRoot = join(clumpsRoot, "..", "hdc");
const preload = join(hdcRoot, "apps", "hdc-cli", "lib", "package", "preload.mjs");

/**
 * @param {string[]} args
 */
function runMaintain(args) {
  if (!existsSync(preload)) {
    throw new Error(`hdc preload not found at ${preload}`);
  }
  return spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, maintainScript, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HDC_CLUMPS_ROOT: clumpsRoot,
      HDC_CLOUDFLARE_API_TOKEN: "",
    },
    timeout: 10_000,
  });
}

describe("parseCloudflareMaintainArgv", () => {
  it("accepts skip and only flags", () => {
    const parsed = parseCloudflareMaintainArgv([
      "--dry-run",
      "--skip-dns",
      "--skip-page-rules",
      "--skip-email-routing",
      "--only",
      "access",
      "--zone",
      "example.invalid",
      "--prune",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.skipDns).toBe(true);
    expect(parsed.only).toEqual(new Set(["access"]));
    expect(parsed.zone).toBe("example.invalid");
    expect(parsed.prune).toBe(true);

    const skipped = parseCloudflareMaintainArgv(["--skip-access", "--skip-dns"]);
    expect(skipped.ok).toBe(true);
    expect(skipped.skipAccess).toBe(true);
    expect(skipped.skipDns).toBe(true);
  });

  it("treats -h and --help as help", () => {
    expect(parseCloudflareMaintainArgv(["-h"]).help).toBe(true);
    expect(parseCloudflareMaintainArgv(["--help"]).help).toBe(true);
    expect(parseCloudflareMaintainArgv(["-h"]).ok).toBe(true);
  });

  it("rejects unknown flags", () => {
    const parsed = parseCloudflareMaintainArgv(["--not-a-flag"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/unknown flag --not-a-flag/);
  });

  it("collects repeated --record values and requires DNS-only maintain", () => {
    const parsed = parseCloudflareMaintainArgv([
      "--only",
      "dns",
      "--record",
      "projects.dukk.org",
      "--record",
      "Dukk.Org.",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.records).toEqual(["projects.dukk.org", "Dukk.Org."]);

    const missing = parseCloudflareMaintainArgv(["--only", "dns", "--record"]);
    expect(missing.ok).toBe(false);
    expect(missing.errors.join(" ")).toMatch(/--record needs a value/);

    const noOnly = parseCloudflareMaintainArgv(["--record", "projects.dukk.org"]);
    expect(noOnly.ok).toBe(false);
    expect(noOnly.errors.join(" ")).toMatch(/--only dns/);
  });

  it("rejects unknown --only sections", () => {
    const parsed = parseOnlySections("dns,widgets");
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/unknown section/);
  });

  it("lists every maintain flag in usage", () => {
    for (const flag of [
      "--zone",
      "--dry-run",
      "--prune",
      "--skip-dns",
      "--skip-page-rules",
      "--skip-email-routing",
      "--skip-access",
      "--only",
      "--record",
      "--no-report",
      "--report",
      "--help",
      "-h",
    ]) {
      expect(CLOUDFLARE_MAINTAIN_USAGE).toContain(flag);
    }
  });
});

describe("cloudflare maintain CLI argv", () => {
  it("prints usage for --help and -h and exits 0 without requiring a token", () => {
    for (const flag of ["--help", "-h"]) {
      const result = runMaintain([flag]);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("Usage: hdc run infrastructure cloudflare maintain");
      expect(result.stderr).toContain("--skip-dns");
      expect(result.stderr).toContain("--only");
      expect(result.stderr).toContain("--record");
      expect(result.stderr).not.toMatch(/API token/i);
    }
  });

  it("prints an error plus usage for unknown flags and exits non-zero", () => {
    const result = runMaintain(["--bogus-flag"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unknown flag --bogus-flag/);
    expect(result.stderr).toContain("Usage: hdc run infrastructure cloudflare maintain");
    expect(result.stderr).not.toMatch(/listing Cloudflare zones/);
  });

  it("rejects --record without --only dns before any API call", () => {
    const result = runMaintain(["--record", "projects.dukk.org", "--dry-run"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/--only dns/);
    expect(result.stderr).not.toMatch(/listing Cloudflare zones/);
  });
});
