import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveBindTsigSecret } from "./bind-tsig.mjs";

const global = { tsigVaultKey: "HDC_BIND_TSIG_KEY" };

/**
 * @param {Record<string, string>} [secrets]
 */
function makeVault(secrets = {}) {
  const store = { ...secrets };
  return {
    store,
    unlock: vi.fn(async () => "pass"),
    readSecrets: vi.fn(async () => ({ ...store })),
    getSecret: vi.fn(async (key) => store[key] ?? ""),
    setSecret: vi.fn(async (key, value) => {
      store[key] = value;
    }),
    setSecretConfirmed: vi.fn(async (key, value) => {
      store[key] = value;
    }),
  };
}

describe("resolveBindTsigSecret", () => {
  it("prefers the vault and does not rewrite config or the vault from a stale config value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bind-tsig-"));
    const cfgPath = join(dir, "config.json");
    const cfg = { bind: { tsig_secret: "stale-config-secret==" } };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const vault = makeVault({ HDC_BIND_TSIG_KEY: "rotated-vault-secret==" });
    const log = vi.fn();
    const secret = await resolveBindTsigSecret({ cfgPath, cfg, global, vault, log });
    expect(secret).toBe("rotated-vault-secret==");
    expect(vault.setSecret).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).bind.tsig_secret).toBe("stale-config-secret==");
    const logged = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toMatch(/bind\.tsig_secret/);
    expect(logged).not.toContain("stale-config-secret");
    expect(logged).not.toContain("rotated-vault-secret");
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses the config value only when the vault is empty, and still does not write config", async () => {
    const cfg = { bind: { tsig_secret: "from-config==" } };
    const vault = makeVault();
    const log = vi.fn();
    const secret = await resolveBindTsigSecret({ cfg, global, vault, log });
    expect(secret).toBe("from-config==");
    expect(vault.setSecretConfirmed).toHaveBeenCalledWith("HDC_BIND_TSIG_KEY", "from-config==");
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("from-config==");
  });

  it("generates into the vault only when both vault and config are empty", async () => {
    const vault = makeVault();
    const secret = await resolveBindTsigSecret({
      cfg: { bind: {} },
      global,
      vault,
      log: () => {},
    });
    expect(Buffer.from(secret, "base64").length).toBe(32);
    expect(vault.setSecretConfirmed).toHaveBeenCalledWith("HDC_BIND_TSIG_KEY", secret);
  });

  it("refuses --regenerate-tsig", async () => {
    await expect(
      resolveBindTsigSecret({
        cfg: { bind: {} },
        global,
        vault: makeVault({ HDC_BIND_TSIG_KEY: "old==" }),
        regenerate: true,
        log: () => {},
      }),
    ).rejects.toThrow(/--only tsig/);
  });
});
