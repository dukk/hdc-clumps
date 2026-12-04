import { describe, expect, it } from "vitest";

import {
  buildAddCommand,
  buildListCommand,
  normalizeAllowlist,
  parseAllowlistOutput,
  planSync,
  shQuote,
  syncConfigToLxc,
} from "./grok-voice-sync-config.mjs";

const DEP = {
  system_id: "grok-voice-a",
  configure: { via: "ssh", ssh: { host: "10.0.0.29", user: "root", key: "/keys/grok-voice-a" } },
};
const SVC = {
  outbound_allowlist: [
    { pattern: "+15550100001", note: "family" },
    { pattern: "+15550100002", note: "family" },
  ],
};

/** Fake ssh: records remote commands, answers list/add like grok-voice-cli. */
function fakeSsh(dbRows = [], env = []) {
  const db = new Map(dbRows.map((r) => [r.pattern, r.note ?? null]));
  const calls = [];
  const ssh = (args) => {
    const cmd = args[args.length - 1];
    calls.push(cmd);
    if (cmd === "grok-voice-cli allowlist:list") {
      return { status: 0, stdout: JSON.stringify({ env, db: [...db].map(([pattern, note]) => ({ pattern, note })) }), stderr: "" };
    }
    const m = cmd.match(/^grok-voice-cli allowlist:add '([^']+)'(?: --note '([^']*)')?$/);
    if (!m) return { status: 1, stdout: "", stderr: "unexpected command" };
    db.set(m[1], m[2] ?? null);
    return { status: 0, stdout: JSON.stringify([...db].map(([pattern, note]) => ({ pattern, note }))), stderr: "" };
  };
  return { ssh, calls, db };
}

describe("shQuote", () => {
  it("single-quotes and escapes embedded quotes", () => {
    expect(shQuote("family")).toBe("'family'");
    expect(shQuote("Mom's cell")).toBe("'Mom'\\''s cell'");
    expect(shQuote("$(rm -rf /); `x`")).toBe("'$(rm -rf /); `x`'");
  });
});

describe("normalizeAllowlist", () => {
  it("accepts E.164 and prefix patterns with optional notes", () => {
    const r = normalizeAllowlist([{ pattern: "+15550100001", note: " family " }, { pattern: "+1555*" }]);
    expect(r.errors).toEqual([]);
    expect(r.entries).toEqual([
      { pattern: "+15550100001", note: "family" },
      { pattern: "+1555*", note: null },
    ]);
  });

  it("treats unset as empty", () => {
    expect(normalizeAllowlist(undefined)).toEqual({ entries: [], errors: [] });
  });

  it("rejects bad shapes, patterns, notes and duplicates", () => {
    const r = normalizeAllowlist([
      "+15550100001",
      { pattern: "15550100001" },
      { pattern: "+1555; reboot" },
      { pattern: "+15550100003", note: 5 },
      { pattern: "+15550100004", note: "--evil" },
      { pattern: "+15550100005", note: "line\nbreak" },
      { pattern: "+15550100006", note: "x".repeat(121) },
      { pattern: "+15550100007" },
      { pattern: "+15550100007" },
    ]);
    expect(r.entries).toEqual([{ pattern: "+15550100007", note: null }]);
    expect(r.errors).toHaveLength(8);
    expect(normalizeAllowlist({ pattern: "+1" }).errors).toEqual(["outbound_allowlist must be an array"]);
  });
});

describe("buildAddCommand", () => {
  it("quotes pattern and note for the remote shell", () => {
    expect(buildListCommand()).toBe("grok-voice-cli allowlist:list");
    expect(buildAddCommand({ pattern: "+15550100001", note: "family; echo hi" })).toBe(
      "grok-voice-cli allowlist:add '+15550100001' --note 'family; echo hi'",
    );
    expect(buildAddCommand({ pattern: "+1555*", note: null })).toBe("grok-voice-cli allowlist:add '+1555*'");
  });

  it("refuses unvalidated input", () => {
    expect(() => buildAddCommand({ pattern: "+1;id", note: null })).toThrow("invalid pattern");
    expect(() => buildAddCommand({ pattern: "+1555", note: "-x" })).toThrow("invalid note");
  });
});

describe("parseAllowlistOutput", () => {
  it("reads allowlist:list and allowlist:add output", () => {
    const l = parseAllowlistOutput(`{"env":["+15550100009"],"db":[{"pattern":"+15550100001","note":"family","created_at":"x"}]}\n`);
    expect([...l.db]).toEqual([["+15550100001", "family"]]);
    expect(l.env.has("+15550100009")).toBe(true);
    expect([...parseAllowlistOutput(`[{"pattern":"+1555*","note":null}]`).db]).toEqual([["+1555*", null]]);
  });

  it("returns null on junk", () => {
    expect(parseAllowlistOutput("usage: ...")).toBeNull();
    expect(parseAllowlistOutput("{not json}")).toBeNull();
    expect(parseAllowlistOutput(`{"env":[]}`)).toBeNull();
  });
});

describe("planSync", () => {
  it("skips patterns already in the db (add-only, never overwrites notes)", () => {
    const p = planSync(
      [
        { pattern: "+15550100001", note: "family" },
        { pattern: "+15550100002", note: "family" },
      ],
      new Map([["+15550100001", "old note"]]),
    );
    expect(p.toAdd).toEqual([{ pattern: "+15550100002", note: "family" }]);
    expect(p.skipped).toEqual([{ pattern: "+15550100001", reason: "already in db", note_differs: true }]);
  });
});

describe("syncConfigToLxc", () => {
  it("dry-run makes no ssh calls and lists the commands", () => {
    const f = fakeSsh();
    const r = syncConfigToLxc({ deployment: DEP, svc: SVC, dryRun: true, ssh: f.ssh, keyExists: () => true });
    expect(r.ok).toBe(true);
    expect(f.calls).toEqual([]);
    expect(r.would_run).toEqual([
      "grok-voice-cli allowlist:list",
      "grok-voice-cli allowlist:add '+15550100001' --note 'family'",
      "grok-voice-cli allowlist:add '+15550100002' --note 'family'",
    ]);
  });

  it("lists first, adds only missing entries, and is idempotent on re-run", () => {
    const f = fakeSsh([{ pattern: "+15550100001", note: "family" }]);
    const r = syncConfigToLxc({ deployment: DEP, svc: SVC, dryRun: false, ssh: f.ssh, keyExists: () => true });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([{ pattern: "+15550100002", note: "family" }]);
    expect(r.skipped).toEqual([{ pattern: "+15550100001", reason: "already in db" }]);
    expect(f.calls).toEqual(["grok-voice-cli allowlist:list", "grok-voice-cli allowlist:add '+15550100002' --note 'family'"]);

    const again = syncConfigToLxc({ deployment: DEP, svc: SVC, dryRun: false, ssh: f.ssh, keyExists: () => true });
    expect(again.added).toEqual([]);
    expect(again.skipped).toHaveLength(2);
    expect(f.calls.filter((c) => c.includes("allowlist:add"))).toHaveLength(1);
  });

  it("passes BatchMode ssh options, key and target", () => {
    const seen = [];
    const f = fakeSsh();
    syncConfigToLxc({ deployment: DEP, svc: SVC, dryRun: false, ssh: (a) => (seen.push(a), f.ssh(a)), keyExists: () => true });
    expect(seen[0].slice(0, -1)).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-i", "/keys/grok-voice-a", "root@10.0.0.29"]);
  });

  it("sends nothing when the config is invalid", () => {
    const f = fakeSsh();
    const r = syncConfigToLxc({ deployment: DEP, svc: { outbound_allowlist: [{ pattern: "bad" }] }, dryRun: false, ssh: f.ssh, keyExists: () => true });
    expect(r.ok).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it("is a no-op when outbound_allowlist is unset", () => {
    const f = fakeSsh();
    const r = syncConfigToLxc({ deployment: DEP, svc: {}, dryRun: false, ssh: f.ssh });
    expect(r).toMatchObject({ ok: true, configured: 0, added: [] });
    expect(f.calls).toEqual([]);
  });

  it("fails on a missing key file, list error, or add that does not stick", () => {
    expect(syncConfigToLxc({ deployment: DEP, svc: SVC, dryRun: false, ssh: fakeSsh().ssh, keyExists: () => false }).message).toMatch(/ssh key not found/);

    const listFail = syncConfigToLxc({ deployment: DEP, svc: SVC, dryRun: false, ssh: () => ({ status: 255, stdout: "", stderr: "Permission denied" }), keyExists: () => true });
    expect(listFail).toMatchObject({ ok: false, failed_step: "allowlist:list", status: 255 });

    const noStick = syncConfigToLxc({
      deployment: DEP,
      svc: SVC,
      dryRun: false,
      ssh: (a) => ({ status: 0, stdout: a[a.length - 1].includes(":list") ? `{"env":[],"db":[]}` : "[]", stderr: "" }),
      keyExists: () => true,
    });
    expect(noStick).toMatchObject({ ok: false, failed_step: "allowlist:add +15550100001" });
  });

  it("rejects a missing or odd ssh host", () => {
    expect(syncConfigToLxc({ deployment: { system_id: "x" }, svc: SVC, dryRun: true }).message).toBe("configure.ssh.host missing");
    const odd = { system_id: "x", configure: { ssh: { host: "h;id" } } };
    expect(syncConfigToLxc({ deployment: odd, svc: SVC, dryRun: true }).ok).toBe(false);
  });
});
