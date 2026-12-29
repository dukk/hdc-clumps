import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  defaultLxcRootPasswordVaultKey,
  readVaultSecret,
  resolveLxcRootPassword,
} from "./lxc-root-password.mjs";
import { resolveLxcRootPassword as resolveFromOldPath } from "../../../services/ollama/lib/lxc-password.mjs";
import {
  parseRootHash,
  shadowTextWithRootHash,
  writeShadowFileAtomic,
} from "./lxc-shadow.mjs";
import { rotateStateCase } from "./proxmox-lxc-root-rotate.mjs";
import { resolvePiHoleWebPasswordFromVault } from "../../../services/pi-hole/lib/inventory.mjs";

const FIXTURE = "fixture-secret-not-real";

function vaultWith(map, mode = "ok") {
  return {
    async getSecret(key) {
      if (mode === "locked") throw new Error("Vault is locked");
      if (mode === "failed") throw new Error("bw get password failed");
      return map[key] ?? "";
    },
    async setSecret(key, value) {
      map[key] = value;
    },
  };
}

describe("LXC root password vault lookup", () => {
  it("normalizes instance ids into the default vault key", () => {
    expect(defaultLxcRootPasswordVaultKey("pi-hole-a")).toBe("HDC_LXC_ROOT_PASSWORD_PI_HOLE_A");
    expect(defaultLxcRootPasswordVaultKey("uptime-kuma-ext-a")).toBe(
      "HDC_LXC_ROOT_PASSWORD_UPTIME_KUMA_EXT_A",
    );
  });

  it("lets the vault win over a plain-text config password", async () => {
    const logs = [];
    const pw = await resolveLxcRootPassword(
      "pi-hole-a",
      110,
      { password: "config-fixture-not-real" },
      {},
      { vault: vaultWith({ HDC_LXC_ROOT_PASSWORD_PI_HOLE_A: FIXTURE }), log: (l) => logs.push(l) },
    );
    expect(pw).toBe(FIXTURE);
    expect(logs.join("\n")).not.toContain(FIXTURE);
    expect(logs.join("\n")).not.toContain("config-fixture-not-real");
  });

  it("warns with the field name and not the value when only plain text exists", async () => {
    const logs = [];
    const pw = await resolveLxcRootPassword(
      "pi-hole-a",
      110,
      { password: "config-fixture-not-real" },
      {},
      { vault: vaultWith({}), log: (l) => logs.push(l) },
    );
    expect(pw).toBe("config-fixture-not-real");
    expect(logs.join("\n")).toContain("proxmox.lxc.password");
    expect(logs.join("\n")).not.toContain("config-fixture-not-real");
  });

  it("does not treat a locked vault or a failed read as missing", async () => {
    await expect(
      resolveLxcRootPassword("pi-hole-a", 110, { password: "config-fixture-not-real" }, {}, {
        vault: vaultWith({}, "locked"),
      }),
    ).rejects.toThrow(/locked/);
    await expect(
      resolveLxcRootPassword("pi-hole-a", 110, { password: "config-fixture-not-real" }, {}, {
        vault: vaultWith({}, "failed"),
      }),
    ).rejects.toThrow(/failed/);
    expect(await readVaultSecret(vaultWith({}), "HDC_MISSING")).toEqual({ status: "missing" });
  });

  it("requires an explicit vault key for postfix-relay", async () => {
    await expect(
      resolveLxcRootPassword("postfix-relay-a", 120, {}, {}, {
        vault: vaultWith({}),
        requireExplicitVaultKey: true,
      }),
    ).rejects.toThrow(/password_vault_key/);
  });

  it("keeps the old ollama import path", async () => {
    const pw = await resolveFromOldPath("ollama-a", 470, {}, { password: "from-flag" });
    expect(pw).toBe("from-flag");
  });
});

describe("Pi-hole web password vault lookup", () => {
  it("reads HDC_PIHOLE_WEBPASSWORD and warns only for plain text", async () => {
    const logs = [];
    const fromVault = await resolvePiHoleWebPasswordFromVault(
      { webpassword: "config-fixture-not-real" },
      {},
      vaultWith({ HDC_PIHOLE_WEBPASSWORD: FIXTURE }),
      (l) => logs.push(l),
    );
    expect(fromVault).toBe(FIXTURE);
    const plain = await resolvePiHoleWebPasswordFromVault(
      { webpassword: "config-fixture-not-real" },
      {},
      vaultWith({}),
      (l) => logs.push(l),
    );
    expect(plain).toBe("config-fixture-not-real");
    expect(logs.join("\n")).toContain("pihole.webpassword");
    expect(logs.join("\n")).not.toContain("config-fixture-not-real");
  });
});

describe("shadow edit", () => {
  it("covers lock prefixes and refuses an empty hash", () => {
    for (const hash of ["!", "!!", "*", "!*"]) {
      expect(parseRootHash(hash).locked).toBe(true);
    }
    expect(parseRootHash("").empty).toBe(true);
    expect(() => shadowTextWithRootHash("root::0:0:99999:7:::\n", "$6$fixturehash")).toThrow(/empty/);
  });

  it("rewrites a real temp shadow file and keeps a locked root locked", () => {
    const dir = mkdtempSync(join(tmpdir(), "hdc-shadow-"));
    const shadow = join(dir, "shadow");
    writeFileSync(shadow, "root:!$6$oldfixture:19000:0:99999:7:::\ndaemon:*:19000:0:99999:7:::\n", { mode: 0o640 });
    const next = shadowTextWithRootHash(readFileSync(shadow, "utf8"), "$6$newfixture");
    writeShadowFileAtomic(shadow, next, { mountRoot: dir });
    const text = readFileSync(shadow, "utf8");
    expect(text.startsWith("root:!*$6$newfixture:") || text.startsWith("root:!$6$newfixture:")).toBe(true);
    expect(text).toContain("daemon:*:");
    expect(statSync(shadow).mode & 0o777).toBe(0o640);
    expect(parseRootHash(text.split("\n")[0].split(":")[1]).locked).toBe(true);
  });

  it("refuses a shadow symlink that leaves the mount", () => {
    const dir = mkdtempSync(join(tmpdir(), "hdc-shadow-link-"));
    const outside = join(dir, "outside");
    writeFileSync(outside, "root:!$6$oldfixture:0:0:99999:7:::\n");
    const mount = mkdtempSync(join(tmpdir(), "hdc-shadow-mount-"));
    const shadow = join(mount, "shadow");
    symlinkSync(outside, shadow);
    expect(() => writeShadowFileAtomic(shadow, "root:x\n", { mountRoot: mount })).toThrow(/outside|symlink/);
  });
});

describe("rotate state table", () => {
  it("resumes when the vault differs from the guest, and generates only for an explicit rotate", () => {
    expect(rotateStateCase({ vaultStatus: "missing", vaultEqualsGuest: null, vaultEqualsExposed: false, resume: false }).action).toBe("generate");
    expect(rotateStateCase({ vaultStatus: "found", vaultEqualsGuest: true, vaultEqualsExposed: false, resume: false }).action).toBe("generate");
    expect(rotateStateCase({ vaultStatus: "found", vaultEqualsGuest: false, vaultEqualsExposed: false, resume: false }).action).toBe("resume");
    expect(rotateStateCase({ vaultStatus: "found", vaultEqualsGuest: true, vaultEqualsExposed: true, resume: false }).action).toBe("generate");
    expect(rotateStateCase({ vaultStatus: "found", vaultEqualsGuest: false, vaultEqualsExposed: false, resume: true }).action).toBe("resume");
  });

  it("for an unconfigured guest, missing vault generates and a differing vault applies the saved password", () => {
    expect(rotateStateCase({ vaultStatus: "missing", vaultEqualsGuest: null, vaultEqualsExposed: false, resume: false, hasExposedConfig: false }).action).toBe("generate");
    expect(rotateStateCase({ vaultStatus: "found", vaultEqualsGuest: false, vaultEqualsExposed: true, resume: false, hasExposedConfig: false }).action).toBe("resume");
    expect(rotateStateCase({ vaultStatus: "found", vaultEqualsGuest: true, vaultEqualsExposed: false, resume: false, hasExposedConfig: false }).action).toBe("generate");
  });
});
