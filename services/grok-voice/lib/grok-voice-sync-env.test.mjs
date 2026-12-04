import { describe, expect, it } from "vitest";

import {
  MANAGED_HEADER,
  MANAGED_KEYS,
  RESTART_COMMAND,
  buildReadCommand,
  buildWriteCommand,
  normalizeManagedEnv,
  onlyManagedLinesChanged,
  parseSecretsFile,
  planEnvSync,
  resolveDesired,
  syncEnvToLxc,
} from "./grok-voice-sync-env.mjs";

const HASH = "scrypt$16384$8$1$c2FsdA$aGFzaA";
const DESIRED = { UI_USERNAME: "justin", UI_PASSWORD_HASH: HASH, UI_TOTP_SECRET: "ABCDEFGH234567AB", UI_SESSION_SECRET: "sess-secret_value", UI_TRANSFER_NUMBER: "+15550100099" };
const BASE_ENV = "# grok-voice\nHOST=0.0.0.0\nPORT=8080\nADMIN_TOKEN=keep-me\n\nXAI_API_KEY=also-keep\n";

const DEP = { system_id: "grok-voice-a", configure: { via: "ssh", ssh: { host: "10.0.0.29", user: "root", key: "/keys/gv" } } };
const SVC = { env_file: "/etc/grok-voice/grok-voice.env" };

/** Fake host: holds the env file, answers cat / write(stdin) / restart. Records every command and stdin. */
function fakeHost(initial = BASE_ENV, { failWrite = false, corruptWrite = false } = {}) {
  let file = initial;
  const calls = [];
  const stdins = [];
  const ssh = (args, input) => {
    const cmd = args[args.length - 1];
    calls.push(cmd);
    if (input !== undefined) stdins.push(input);
    if (cmd.startsWith("cat -- ")) return { status: 0, stdout: file, stderr: "" };
    if (cmd.startsWith("set -eu;")) {
      if (failWrite) return { status: 1, stdout: "", stderr: "disk full" };
      file = corruptWrite ? input + "\nTAMPERED=1\n" : input;
      return { status: 0, stdout: "backup=/etc/grok-voice/grok-voice.env.bak-20261204180000\n", stderr: "" };
    }
    if (cmd === RESTART_COMMAND) return { status: 0, stdout: "active\n", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  return { ssh, calls, stdins, get file() { return file; } };
}
const run = (host, extra = {}) => syncEnvToLxc({ deployment: DEP, svc: SVC, desired: DESIRED, dryRun: false, ssh: host.ssh, keyExists: () => true, ...extra });

describe("normalizeManagedEnv", () => {
  it("accepts plain config and vault key references", () => {
    const r = normalizeManagedEnv({ plain: { UI_USERNAME: "justin", UI_TRANSFER_NUMBER: "+18017181171" }, secret_vault_keys: { UI_PASSWORD_HASH: "HDC_GROK_VOICE_UI_PASSWORD_HASH" } });
    expect(r.errors).toEqual([]);
    expect(r.plain.UI_USERNAME).toBe("justin");
    expect(r.secretRefs.UI_PASSWORD_HASH).toBe("HDC_GROK_VOICE_UI_PASSWORD_HASH");
  });
  it("rejects non-whitelisted keys, secrets in plain, and bad refs", () => {
    const r = normalizeManagedEnv({ plain: { ADMIN_TOKEN: "x", UI_TOTP_SECRET: "ABC" }, secret_vault_keys: { UI_SESSION_SECRET: "not-a-vault-key", XAI_API_KEY: "HDC_X" } });
    expect(r.errors).toHaveLength(4);
  });
  it("rejects values that are not literal-safe", () => {
    expect(normalizeManagedEnv({ plain: { UI_USERNAME: "a b" } }).errors).toHaveLength(1);
    expect(normalizeManagedEnv({ plain: { UI_USERNAME: "a'b" } }).errors).toHaveLength(1);
  });
});

describe("parseSecretsFile", () => {
  it("reads only whitelisted KEY=VALUE lines and ignores comments (otpauth URI, password)", () => {
    const text = ["# header", `UI_USERNAME=justin`, `UI_PASSWORD_HASH=${HASH}`, "UI_TOTP_SECRET=ABC", "ADMIN_TOKEN=nope", "# UI_SESSION_SECRET=commented", "# otpauth://totp/x?secret=ZZZ"].join("\r\n");
    expect(parseSecretsFile(text)).toEqual({ UI_USERNAME: "justin", UI_PASSWORD_HASH: HASH, UI_TOTP_SECRET: "ABC" });
  });
});

describe("resolveDesired", () => {
  const refs = { UI_PASSWORD_HASH: "HDC_A", UI_TOTP_SECRET: "HDC_B", UI_SESSION_SECRET: "HDC_C" };
  it("prefers the secrets file, then env, then vault, and reports sources without values", async () => {
    const r = await resolveDesired({
      plain: { UI_USERNAME: "justin" },
      secretRefs: refs,
      fileValues: { UI_PASSWORD_HASH: HASH },
      env: { HDC_B: "ABCDEFGH234567AB" },
      readVault: async () => ({ HDC_C: "vault-session" }),
    });
    expect(r.missing).toEqual([]);
    expect(r.report.find((x) => x.key === "UI_PASSWORD_HASH").source).toBe("env-file");
    expect(r.report.find((x) => x.key === "UI_TOTP_SECRET").source).toBe("env:HDC_B");
    expect(r.report.find((x) => x.key === "UI_SESSION_SECRET").source).toBe("vault:HDC_C");
    expect(JSON.stringify(r.report)).not.toContain(HASH);
  });
  it("lists missing and invalid secrets by key name and survives a locked vault", async () => {
    const r = await resolveDesired({ plain: {}, secretRefs: refs, fileValues: { UI_TOTP_SECRET: "has space" }, readVault: async () => { throw new Error("locked"); } });
    expect(r.missing).toEqual(["UI_PASSWORD_HASH", "UI_SESSION_SECRET"]);
    expect(r.invalid).toEqual(["UI_TOTP_SECRET"]);
  });
  it("does not touch the vault when everything is already resolved", async () => {
    let touched = false;
    await resolveDesired({ plain: {}, secretRefs: refs, fileValues: { UI_PASSWORD_HASH: HASH, UI_TOTP_SECRET: "ABC", UI_SESSION_SECRET: "def" }, readVault: async () => { touched = true; return {}; } });
    expect(touched).toBe(false);
  });
});

describe("planEnvSync", () => {
  it("appends missing keys under one header and keeps every other line verbatim", () => {
    const p = planEnvSync(BASE_ENV, DESIRED);
    expect(p.results.every((r) => r.status === "added")).toBe(true);
    expect(p.newText.startsWith(BASE_ENV)).toBe(true);
    expect(p.newText).toContain(MANAGED_HEADER);
    expect(p.newText).toContain(`UI_PASSWORD_HASH=${HASH}`);
    expect(onlyManagedLinesChanged(BASE_ENV, p.newText)).toBe(true);
  });
  it("is idempotent: a second plan reports unchanged and returns the text untouched", () => {
    const first = planEnvSync(BASE_ENV, DESIRED).newText;
    const second = planEnvSync(first, DESIRED);
    expect(second.changed).toBe(false);
    expect(second.results.every((r) => r.status === "unchanged")).toBe(true);
    expect(second.newText).toBe(first);
  });
  it("updates only the managed key whose value differs, in place", () => {
    const cur = `${BASE_ENV}UI_USERNAME=old\nUI_TRANSFER_NUMBER=+15550100099\nTAIL=1\n`;
    const p = planEnvSync(cur, { UI_USERNAME: "justin", UI_TRANSFER_NUMBER: "+15550100099" });
    expect(p.results).toEqual([{ key: "UI_USERNAME", status: "updated" }, { key: "UI_TRANSFER_NUMBER", status: "unchanged" }]);
    expect(p.newText).toBe(`${BASE_ENV}UI_USERNAME=justin\nUI_TRANSFER_NUMBER=+15550100099\nTAIL=1\n`);
  });
  it("writes `$` literally and ignores non-managed keys in desired", () => {
    const p = planEnvSync("A=1\n", { UI_PASSWORD_HASH: HASH, ADMIN_TOKEN: "evil" });
    expect(p.newText).toContain(`UI_PASSWORD_HASH=${HASH}`);
    expect(p.newText).not.toContain("ADMIN_TOKEN");
  });
  it("flags duplicates, updating only the effective (last) occurrence, and handles a missing final newline", () => {
    const p = planEnvSync("UI_USERNAME=a\nX=1\nUI_USERNAME=b", { UI_USERNAME: "justin" });
    expect(p.duplicates).toEqual(["UI_USERNAME"]);
    expect(p.newText).toBe("UI_USERNAME=a\nX=1\nUI_USERNAME=justin\n");
  });
  it("only ever manages the whitelist", () => {
    expect(MANAGED_KEYS.every((k) => k.startsWith("UI_"))).toBe(true);
  });
});

describe("remote commands", () => {
  it("builds a backup-first write that preserves mode and owner and carries no values", () => {
    const c = buildWriteCommand("/etc/grok-voice/grok-voice.env");
    expect(c.indexOf("cp -p")).toBeLessThan(c.indexOf('cat > "$t"'));
    expect(c).toContain('chown --reference="$f"');
    expect(c).toContain('chmod --reference="$f"');
    expect(c).not.toContain(HASH);
  });
  it("rejects odd env file paths", () => {
    expect(() => buildReadCommand("/etc/x; rm -rf /")).toThrow();
    expect(() => buildWriteCommand("relative.env")).toThrow();
  });
});

describe("syncEnvToLxc", () => {
  it("dry-run makes no SSH at all and prints key names only", () => {
    const h = fakeHost();
    const r = run(h, { dryRun: true });
    expect(h.calls).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.keys).toEqual(Object.keys(DESIRED));
    expect(JSON.stringify(r)).not.toContain(HASH);
    expect(JSON.stringify(r)).not.toContain("sess-secret_value");
  });
  it("dry-run with readHost reads once, writes nothing, reports changed/unchanged without values", () => {
    const h = fakeHost();
    const r = run(h, { dryRun: true, readHost: true });
    expect(h.calls).toHaveLength(1);
    expect(h.file).toBe(BASE_ENV);
    expect(r.results.every((x) => x.status === "added")).toBe(true);
    expect(r.restart_needed).toBe(true);
    expect(JSON.stringify(r)).not.toContain(HASH);
  });
  it("applies: backs up, writes via stdin, verifies, reports restart_needed but does not restart", () => {
    const h = fakeHost();
    const r = run(h);
    expect(r.ok).toBe(true);
    expect(r.backup).toMatch(/\.bak-\d+$/);
    expect(r.restart_needed).toBe(true);
    expect(r.restarted).toBe(false);
    expect(h.calls).not.toContain(RESTART_COMMAND);
    expect(h.calls.some((c) => c.includes(HASH))).toBe(false);
    expect(h.stdins).toHaveLength(1);
    expect(h.file).toContain(`UI_PASSWORD_HASH=${HASH}`);
    expect(h.file.startsWith(BASE_ENV)).toBe(true);
    expect(JSON.stringify(r)).not.toContain(HASH);
  });
  it("restarts only with restart:true and only when something changed", () => {
    const h = fakeHost();
    const r = run(h, { restart: true });
    expect(r.ok).toBe(true);
    expect(r.restarted).toBe(true);
    expect(r.restart_needed).toBe(false);
    expect(h.calls.filter((c) => c === RESTART_COMMAND)).toHaveLength(1);
    const again = run(h, { restart: true });
    expect(again.restarted).toBe(false);
    expect(h.calls.filter((c) => c === RESTART_COMMAND)).toHaveLength(1);
  });
  it("second apply writes nothing", () => {
    const h = fakeHost();
    run(h);
    const before = h.stdins.length;
    const r = run(h);
    expect(r.restart_needed).toBe(false);
    expect(h.stdins.length).toBe(before);
  });
  it("fails closed on write error and on read-back mismatch, with a rollback hint", () => {
    expect(run(fakeHost(BASE_ENV, { failWrite: true })).ok).toBe(false);
    const bad = run(fakeHost(BASE_ENV, { corruptWrite: true }));
    expect(bad.ok).toBe(false);
    expect(bad.failed_step).toBe("verify read-back");
    expect(bad.rollback).toMatch(/^cp -p /);
  });
  it("refuses values that are not literal-safe and missing ssh key", () => {
    const h = fakeHost();
    expect(run(h, { desired: { UI_USERNAME: "bad value" } }).ok).toBe(false);
    expect(run(h, { keyExists: () => false }).ok).toBe(false);
    expect(h.calls).toEqual([]);
  });
});