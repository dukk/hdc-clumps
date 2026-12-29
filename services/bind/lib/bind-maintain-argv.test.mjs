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

  it("refuses a plain --dry-run on full maintain", () => {
    const parsed = parseBindMaintainArgv(["--dry-run"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toContain(FULL_MAINTAIN_DRY_RUN_REFUSAL);
  });

  it("refuses unknown flags and unsupported --only values", () => {
    expect(parseBindMaintainArgv(["--wat"]).ok).toBe(false);
    expect(parseBindMaintainArgv(["--only", "zones"]).errors.join(" ")).toMatch(/unsupported --only/);
    expect(parseBindMaintainArgv(["--only", "record", "--zone", "example.invalid"]).ok).toBe(false);
  });

  it("still accepts existing full-maintain skip flags", () => {
    const parsed = parseBindMaintainArgv(["--skip-admin-user", "--skip-clamav", "--no-report"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.onlyRecord).toBe(false);
  });
});
