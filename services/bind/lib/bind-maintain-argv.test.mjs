import { describe, expect, it } from "vitest";
import {
  FULL_MAINTAIN_DRY_RUN_REFUSAL,
  parseBindMaintainArgv,
} from "./bind-maintain-argv.mjs";

describe("bind-maintain-argv", () => {
  it("accepts --only record with zone, name, and dry-run", () => {
    const parsed = parseBindMaintainArgv([
      "--only",
      "record",
      "--zone",
      "example.invalid",
      "--name",
      "projects",
      "--dry-run",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.onlyRecord).toBe(true);
    expect(parsed.dryRun).toBe(true);
  });

  it("accepts --only zones with repeated --zone and dry-run", () => {
    const parsed = parseBindMaintainArgv([
      "--only",
      "zones",
      "--zone",
      "0.2.10.in-addr.arpa",
      "--zone",
      "9.0.10.in-addr.arpa.",
      "--dry-run",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.onlyZones).toBe(true);
    expect(parsed.zones).toEqual(["0.2.10.in-addr.arpa", "9.0.10.in-addr.arpa"]);
    expect(parsed.dryRun).toBe(true);
    expect(parseBindMaintainArgv(["--only", "zones"]).ok).toBe(true);
  });

  it("refuses a plain --dry-run on full maintain", () => {
    const parsed = parseBindMaintainArgv(["--dry-run"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toContain(FULL_MAINTAIN_DRY_RUN_REFUSAL);
  });

  it("refuses unknown flags and unsupported --only values", () => {
    expect(parseBindMaintainArgv(["--wat"]).ok).toBe(false);
    expect(parseBindMaintainArgv(["--only", "nope"]).errors.join(" ")).toMatch(/unsupported --only/);
    expect(parseBindMaintainArgv(["--only", "record", "--zone", "example.invalid"]).ok).toBe(false);
  });

  it("still accepts existing full-maintain skip flags", () => {
    const parsed = parseBindMaintainArgv(["--skip-admin-user", "--skip-clamav", "--no-report"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.onlyRecord).toBe(false);
    expect(parsed.onlyTsig).toBe(false);
  });

  it("accepts --only tsig and defaults to the prepare phase", () => {
    const parsed = parseBindMaintainArgv(["--only", "tsig", "--dry-run"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.onlyTsig).toBe(true);
    expect(parsed.tsigPhase).toBe("prepare");
    expect(parsed.dryRun).toBe(true);
  });

  it("requires --acme-updated before retire", () => {
    const refused = parseBindMaintainArgv(["--only", "tsig", "--phase", "retire"]);
    expect(refused.ok).toBe(false);
    expect(refused.errors.join(" ")).toMatch(/--acme-updated/);
    const ok = parseBindMaintainArgv(["--only", "tsig", "--phase", "retire", "--acme-updated"]);
    expect(ok.ok).toBe(true);
    expect(ok.tsigPhase).toBe("retire");
  });

  it("accepts --only tsig --phase acme", () => {
    const parsed = parseBindMaintainArgv(["--only", "tsig", "--phase", "acme", "--dry-run"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.tsigPhase).toBe("acme");
  });

  it("accepts --skip-acme-package only with --only tsig", () => {
    const parsed = parseBindMaintainArgv([
      "--only",
      "tsig",
      "--phase",
      "acme",
      "--skip-acme-package",
      "nginx",
      "--skip-acme-package",
      "nginx-waf",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.skipAcmePackages).toEqual(["nginx", "nginx-waf"]);
    expect(parseBindMaintainArgv(["--skip-acme-package", "nginx"]).ok).toBe(false);
  });

  it("accepts --skip-acme-host only for tsig acme or retire", () => {
    const parsed = parseBindMaintainArgv([
      "--only",
      "tsig",
      "--phase",
      "acme",
      "--skip-acme-host",
      "vm-nginx-waf-b",
      "--skip-acme-host",
      "vm-nginx-a",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.skipAcmeHosts).toEqual(["vm-nginx-waf-b", "vm-nginx-a"]);
    expect(parseBindMaintainArgv(["--only", "tsig", "--skip-acme-host", "vm-nginx-waf-b"]).ok).toBe(false);
    expect(parseBindMaintainArgv(["--skip-acme-host", "vm-nginx-waf-b"]).ok).toBe(false);
    expect(parseBindMaintainArgv(["--only", "tsig", "--phase", "acme", "--skip-acme-host"]).ok).toBe(false);
  });
});
