import { describe, expect, it } from "vitest";

import { parseMailcowMaintainArgv } from "./mailcow-argv.mjs";
import {
  DKIM_UNRECOVERABLE,
  addressDomainEquals,
  normalizeRemoveDomainName,
  removeMailcowDomain,
} from "./mailcow-remove-domain.mjs";

const API_KEY = "sentinel-mailcow-api-key-do-not-log";
const DKIM_PRIV = "sentinel-dkim-private-key-do-not-log";
const RELAY_PASS = "sentinel-relay-password-do-not-log";
const RELAY_USER = "sentinel-relay-username-do-not-log";
const DOMAIN = "dead.example.invalid";
const OTHER = "live.example.invalid";

/**
 * @param {Record<string, unknown>} [overrides]
 */
function baseState(overrides = {}) {
  return {
    domains: [
      {
        domain_name: DOMAIN,
        active: 0,
        relayhost: "0",
      },
      {
        domain_name: OTHER,
        active: 1,
        relayhost: "0",
      },
      {
        domain_name: "mail.dead.example.invalid",
        active: 1,
        relayhost: "0",
      },
    ],
    aliasDomains: [],
    mailboxes: [],
    aliases: [],
    resources: [],
    syncjobs: [],
    admins: [],
    relayhosts: [
      {
        id: 1,
        hostname: "[smtp.example.invalid]:587",
        username: RELAY_USER,
        password: RELAY_PASS,
        password_short: "sen...",
        active: 1,
        used_by_domains: "",
        used_by_mailboxes: "",
      },
    ],
    transports: [],
    dkim: {
      [DOMAIN]: {
        pubkey: "PUB",
        dkim_txt: "v=DKIM1;k=rsa;p=PUB",
        dkim_selector: "dkim",
        privkey: DKIM_PRIV,
      },
    },
    deleteDomainBody: [{ type: "success", msg: ["domain_removed", DOMAIN] }],
    deleteDkimBody: [{ type: "success", msg: ["dkim_removed", DOMAIN] }],
    failPath: "",
    oddPath: "",
    oddBody: null,
    ...overrides,
  };
}

/**
 * @param {ReturnType<typeof baseState>} state
 */
function createMockClient(state) {
  /** @type {{ method: string, path: string, body: unknown }[]} */
  const calls = [];

  function listOrEmpty(rows) {
    return rows.length ? rows : {};
  }

  const client = {
    request: async (path, opts = {}) => {
      const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
      calls.push({ method, path, body: opts.body ?? null });
      if (state.failPath && path === state.failPath) {
        throw new Error(`mailcow API ${method} ${path} failed (500): ${API_KEY} ${DKIM_PRIV}`);
      }
      if (state.oddPath && path === state.oddPath) return state.oddBody;

      if (path === "/api/v1/get/domain/all" && method === "GET") return listOrEmpty(state.domains);
      if (path.startsWith("/api/v1/get/domain/") && method === "GET") {
        const name = decodeURIComponent(path.slice("/api/v1/get/domain/".length));
        const row = state.domains.find((d) => d.domain_name === name);
        return row ?? {};
      }
      if (path === "/api/v1/get/alias-domain/all" && method === "GET") {
        return listOrEmpty(state.aliasDomains);
      }
      if (path === "/api/v1/get/mailbox/all" && method === "GET") return listOrEmpty(state.mailboxes);
      if (path === "/api/v1/get/alias/all" && method === "GET") return listOrEmpty(state.aliases);
      if (path === "/api/v1/get/resource/all" && method === "GET") return listOrEmpty(state.resources);
      if (path === "/api/v1/get/syncjobs/all/no_log" && method === "GET") {
        return listOrEmpty(state.syncjobs);
      }
      if (path === "/api/v1/get/domain-admin/all" && method === "GET") return listOrEmpty(state.admins);
      if (path === "/api/v1/get/relayhost/all" && method === "GET") return listOrEmpty(state.relayhosts);
      if (path === "/api/v1/get/transport/all" && method === "GET") return listOrEmpty(state.transports);
      if (path.startsWith("/api/v1/get/dkim/") && method === "GET") {
        const name = decodeURIComponent(path.slice("/api/v1/get/dkim/".length));
        return state.dkim[name] ?? {};
      }
      if (path === "/api/v1/delete/domain" && method === "POST") {
        const body = state.deleteDomainBody;
        const failed =
          (Array.isArray(body) && body.some((item) => item && (item.type === "danger" || item.type === "error"))) ||
          (body && typeof body === "object" && !Array.isArray(body) && (body.type === "error" || body.type === "danger"));
        if (!failed) {
          const names = Array.isArray(opts.body) ? opts.body : [];
          state.domains = state.domains.filter((d) => !names.includes(d.domain_name));
          for (const relay of state.relayhosts) {
            const used = String(relay.used_by_domains ?? "")
              .split(",")
              .map((item) => item.trim())
              .filter((item) => item && !names.includes(item));
            relay.used_by_domains = used.join(", ");
          }
          if (typeof state.afterDomainDelete === "function") state.afterDomainDelete(state);
        }
        if (state.failAfterDomainDelete) state.failPath = state.failAfterDomainDelete;
        return body;
      }
      if (path === "/api/v1/delete/dkim" && method === "POST") {
        const body = state.deleteDkimBody;
        const failed =
          (Array.isArray(body) && body.some((item) => item && (item.type === "danger" || item.type === "error"))) ||
          (body && typeof body === "object" && !Array.isArray(body) && (body.type === "error" || body.type === "danger"));
        if (!failed) {
          const names = Array.isArray(opts.body) ? opts.body : [];
          for (const name of names) delete state.dkim[name];
        }
        return body;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };

  return { client, calls, state };
}

function cfg(domains = [{ name: OTHER }]) {
  return {
    hostname: "mail.example.invalid",
    domains,
  };
}

function writes(calls) {
  return calls.filter((c) => c.method !== "GET");
}

function outputBlob(result, logs) {
  return `${JSON.stringify(result)}\n${logs.join("\n")}`;
}

async function run(state, extra = {}) {
  const mock = createMockClient(state);
  /** @type {string[]} */
  const logs = [];
  const result = await removeMailcowDomain({
    client: mock.client,
    domain: extra.domain ?? DOMAIN,
    mailcowCfg: extra.mailcowCfg ?? cfg(),
    hostname: extra.hostname ?? "mail.example.invalid",
    dryRun: Boolean(extra.dryRun),
    secrets: [API_KEY, DKIM_PRIV, RELAY_PASS, RELAY_USER],
    log: (line) => logs.push(line),
  });
  return { result, logs, calls: mock.calls, state: mock.state };
}

describe("mailcow maintain argv", () => {
  it("prints help without requiring other flags", () => {
    const parsed = parseMailcowMaintainArgv(["--help"]);
    expect(parsed.help).toBe(true);
    expect(parsed.ok).toBe(true);
  });

  it("rejects unknown flags", () => {
    const parsed = parseMailcowMaintainArgv(["--not-a-flag"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/unknown flag --not-a-flag/);
  });

  it("refuses a full maintain dry run", () => {
    const parsed = parseMailcowMaintainArgv(["--dry-run"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/refuses to start|refused/);
  });

  it("accepts targeted remove-domain dry run", () => {
    const parsed = parseMailcowMaintainArgv([
      "--only",
      "remove-domain",
      "--domain",
      "Dead.Example.Invalid",
      "--dry-run",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.only).toBe("remove-domain");
    expect(parsed.dryRun).toBe(true);
  });

  it("leaves ordinary maintain flags accepted", () => {
    const parsed = parseMailcowMaintainArgv(["--skip-upgrade", "--skip-baseline"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.only).toBe(null);
  });
});

describe("domain name matching", () => {
  it("lowercases and rejects wildcards and empty names", () => {
    expect(normalizeRemoveDomainName("Dead.Example.Invalid")).toEqual({
      ok: true,
      domain: "dead.example.invalid",
    });
    expect(normalizeRemoveDomainName("").ok).toBe(false);
    expect(normalizeRemoveDomainName("*.example.invalid").ok).toBe(false);
    expect(normalizeRemoveDomainName("not a domain").ok).toBe(false);
  });

  it("never treats a parent suffix as the same domain", () => {
    expect(addressDomainEquals("user@mail.example.invalid", "example.invalid")).toBe(false);
    expect(addressDomainEquals("user@example.invalid", "example.invalid")).toBe(true);
    expect(addressDomainEquals("@example.invalid", "example.invalid")).toBe(true);
  });
});

describe("removeMailcowDomain", () => {
  it("removes a clean domain then its DKIM key", async () => {
    const { result, calls, logs } = await run(baseState());
    expect(result.ok).toBe(true);
    expect(result.deleted).toEqual([`domain ${DOMAIN}`, `DKIM key for ${DOMAIN}`]);
    const writePaths = writes(calls).map((c) => c.path);
    expect(writePaths).toEqual(["/api/v1/delete/domain", "/api/v1/delete/dkim"]);
    expect(writes(calls)[0].body).toEqual([DOMAIN]);
    const domainDeleteAt = calls.findIndex((c) => c.path === "/api/v1/delete/domain");
    const domainReadBackAt = calls.findIndex(
      (c, i) => i > domainDeleteAt && c.path === `/api/v1/get/domain/${DOMAIN}`,
    );
    const dkimDeleteAt = calls.findIndex((c) => c.path === "/api/v1/delete/dkim");
    expect(domainReadBackAt).toBeGreaterThan(domainDeleteAt);
    expect(dkimDeleteAt).toBeGreaterThan(domainReadBackAt);
    expect(outputBlob(result, logs)).not.toContain(API_KEY);
    expect(outputBlob(result, logs)).not.toContain(DKIM_PRIV);
    expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
    expect(outputBlob(result, logs)).not.toContain(RELAY_USER);
    expect(result.other_domains).toEqual(["live.example.invalid", "mail.dead.example.invalid"]);
    expect(logs.join("\n")).toContain("other mailcow domains: live.example.invalid, mail.dead.example.invalid");
    expect(result.message).toContain(DKIM_UNRECOVERABLE);
  });

  it("does not match a sibling subdomain", async () => {
    const state = baseState({
      mailboxes: [{ username: "user@mail.dead.example.invalid", domain: "mail.dead.example.invalid", active: 0 }],
      aliases: [{ address: "@mail.dead.example.invalid", domain: "mail.dead.example.invalid", active: 1 }],
    });
    const { result, calls } = await run(state);
    expect(result.ok).toBe(true);
    expect(writes(calls).map((c) => c.path)).toEqual([
      "/api/v1/delete/domain",
      "/api/v1/delete/dkim",
    ]);
  });

  const blockers = [
    {
      name: "mailboxes",
      patch: { mailboxes: [{ username: `user@${DOMAIN}`, domain: DOMAIN, active: 0 }] },
      match: /mailboxes/,
    },
    {
      name: "aliases",
      patch: { aliases: [{ address: `info@${DOMAIN}`, domain: DOMAIN, active: 0 }] },
      match: /aliases/,
    },
    {
      name: "catch-all aliases",
      patch: { aliases: [{ address: `@${DOMAIN}`, domain: DOMAIN, is_catch_all: 1, active: 1 }] },
      match: /aliases/,
    },
    {
      name: "alias domains pointing from it",
      patch: { aliasDomains: [{ alias_domain: DOMAIN, target_domain: OTHER, active: 1 }] },
      match: /alias domains/,
    },
    {
      name: "alias domains pointing to it",
      patch: { aliasDomains: [{ alias_domain: "alias.example.invalid", target_domain: DOMAIN, active: 0 }] },
      match: /alias domains/,
    },
    {
      name: "resources",
      patch: { resources: [{ name: `Room@${DOMAIN}`, domain: DOMAIN, active: 0 }] },
      match: /resources/,
    },
    {
      name: "sync jobs",
      patch: { syncjobs: [{ id: 9, user2: `user@${DOMAIN}`, active: 0 }] },
      match: /sync jobs/,
    },
    {
      name: "exclusive domain admins",
      patch: { admins: [{ username: "only-dead", selected_domains: [DOMAIN], active: 0 }] },
      match: /domain admins/,
    },
    {
      name: "relayhost listed for this domain without a matching assignment",
      patch: {
        relayhosts: [
          {
            id: 1,
            hostname: "[smtp.example.invalid]:587",
            username: RELAY_USER,
            password: RELAY_PASS,
            used_by_domains: DOMAIN,
            used_by_mailboxes: "",
          },
        ],
      },
      match: /sender-dependent transport/,
    },
    {
      name: "transports",
      patch: { transports: [{ id: 4, destination: DOMAIN, active: 1, password: RELAY_PASS }] },
      match: /transports/,
    },
  ];

  for (const blocker of blockers) {
    it(`refuses ${blocker.name} with zero writes`, async () => {
      const { result, calls, logs } = await run(baseState(blocker.patch));
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(blocker.match);
      expect(writes(calls)).toEqual([]);
      expect(outputBlob(result, logs)).not.toContain(API_KEY);
      expect(outputBlob(result, logs)).not.toContain(DKIM_PRIV);
      expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
      expect(outputBlob(result, logs)).not.toContain(RELAY_USER);
    });
  }

  it("refuses a failed check with zero writes", async () => {
    const { result, calls } = await run(baseState({ failPath: "/api/v1/get/mailbox/all" }));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/mailboxes check failed/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an odd check shape with zero writes", async () => {
    const { result, calls } = await run(
      baseState({ oddPath: "/api/v1/get/alias/all", oddBody: { type: "error", msg: "nope" } }),
    );
    expect(result.ok).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a non-list object that is not empty", async () => {
    const { result, calls } = await run(
      baseState({ oddPath: "/api/v1/get/resource/all", oddBody: { name: "unexpected" } }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/unexpected shape/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a domain still declared in config", async () => {
    const { result, calls } = await run(baseState(), {
      mailcowCfg: cfg([{ name: DOMAIN }]),
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/still declared/);
    expect(calls).toEqual([]);
  });

  it("refuses the server hostname domain", async () => {
    const { result, calls } = await run(baseState(), { hostname: `mail.${DOMAIN}` });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/hostname domain/);
    expect(calls).toEqual([]);
  });

  it("reports already gone and changes nothing", async () => {
    const state = baseState({
      domains: [{ domain_name: OTHER, active: 1, relayhost: "0" }],
      dkim: {},
    });
    const { result, calls } = await run(state);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.message).toMatch(/already gone/);
    expect(writes(calls)).toEqual([]);
  });

  it("deletes only the leftover DKIM key", async () => {
    const state = baseState({
      domains: [{ domain_name: OTHER, active: 1, relayhost: "0" }],
    });
    const { result, calls } = await run(state);
    expect(result.ok).toBe(true);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v1/delete/dkim"]);
    expect(result.deleted).toEqual([`DKIM key for ${DOMAIN}`]);
  });

  it("treats HTTP 200 with an error body as failure and leaves the key", async () => {
    const { result, calls, state } = await run(
      baseState({
        deleteDomainBody: [{ type: "danger", msg: ["domain_not_empty", DOMAIN] }],
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/domain delete failed/);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v1/delete/domain"]);
    expect(state.dkim[DOMAIN]).toBeTruthy();
  });

  it("dry run makes no write and names the selector", async () => {
    const { result, calls, logs } = await run(baseState(), { dryRun: true });
    expect(result.ok).toBe(true);
    expect(result.dry_run).toBe(true);
    expect(result.dkim_selector).toBe("dkim");
    expect(result.would_delete).toEqual([`domain ${DOMAIN}`, `DKIM key for ${DOMAIN} (selector dkim)`]);
    expect(writes(calls)).toEqual([]);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(result.message).toContain(DKIM_UNRECOVERABLE);
    expect(outputBlob(result, logs)).not.toContain(DKIM_PRIV);
  });

  it("never prints secrets when a check throws", async () => {
    const { result, logs } = await run(baseState({ failPath: "/api/v1/get/dkim/" + DOMAIN }));
    expect(result.ok).toBe(false);
    expect(outputBlob(result, logs)).not.toContain(API_KEY);
    expect(outputBlob(result, logs)).not.toContain(DKIM_PRIV);
  });

  function relayOnlyState(extra = {}) {
    return baseState({
      domains: [
        { domain_name: DOMAIN, active: 0, relayhost: "1" },
        { domain_name: OTHER, active: 1, relayhost: "1" },
        { domain_name: "mail.dead.example.invalid", active: 1, relayhost: "0" },
      ],
      relayhosts: [
        {
          id: 1,
          hostname: "[smtp.example.invalid]:587",
          username: RELAY_USER,
          password: RELAY_PASS,
          password_short: "sen...",
          active: 1,
          used_by_domains: `${DOMAIN}, ${OTHER}`,
          used_by_mailboxes: "",
        },
      ],
      ...extra,
    });
  }

  it("allows removal when the only relay tie is this domain's relayhost", async () => {
    const { result, calls, logs, state } = await run(relayOnlyState(), { dryRun: true });
    expect(result.ok).toBe(true);
    expect(writes(calls)).toEqual([]);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(logs.join("\n")).toContain("relayhost 1 is assigned to this domain and will be kept");
    expect(logs.join("\n")).toContain("Leftover mail files cannot be checked through the API");
    expect(result.other_domains).toEqual(["live.example.invalid", "mail.dead.example.invalid"]);
    expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
    expect(outputBlob(result, logs)).not.toContain(RELAY_USER);
    expect(JSON.stringify(result)).not.toContain("[smtp.example.invalid]");

    const live = await run(relayOnlyState());
    expect(live.result.ok).toBe(true);
    expect(live.state.relayhosts).toHaveLength(1);
    expect(live.state.relayhosts[0].id).toBe(1);
    expect(live.state.domains.find((row) => row.domain_name === OTHER)?.relayhost).toBe("1");
    expect(writes(live.calls).map((call) => call.path)).toEqual([
      "/api/v1/delete/domain",
      "/api/v1/delete/dkim",
    ]);
    expect(outputBlob(live.result, live.logs)).not.toContain(RELAY_PASS);
    expect(outputBlob(live.result, live.logs)).not.toContain(RELAY_USER);
    expect(state.relayhosts[0].password).toBe(RELAY_PASS);
  });

  const relayPlus = [
    {
      name: "mailboxes",
      patch: { mailboxes: [{ username: `user@${DOMAIN}`, domain: DOMAIN, active: 0 }] },
      match: /mailboxes/,
    },
    {
      name: "aliases",
      patch: { aliases: [{ address: `info@${DOMAIN}`, domain: DOMAIN, active: 0 }] },
      match: /aliases/,
    },
    {
      name: "alias domains",
      patch: { aliasDomains: [{ alias_domain: "alias.example.invalid", target_domain: DOMAIN, active: 1 }] },
      match: /alias domains/,
    },
    {
      name: "resources",
      patch: { resources: [{ name: `Room@${DOMAIN}`, domain: DOMAIN, active: 0 }] },
      match: /resources/,
    },
    {
      name: "sync jobs",
      patch: { syncjobs: [{ id: 9, user2: `user@${DOMAIN}`, active: 0 }] },
      match: /sync jobs/,
    },
    {
      name: "transports",
      patch: { transports: [{ id: 4, destination: DOMAIN, active: 1, password: RELAY_PASS }] },
      match: /transports/,
    },
  ];

  for (const tie of relayPlus) {
    it(`refuses relayhost plus ${tie.name} with zero writes`, async () => {
      const { result, calls, logs } = await run(relayOnlyState(tie.patch));
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(tie.match);
      expect(writes(calls)).toEqual([]);
      expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
      expect(outputBlob(result, logs)).not.toContain(RELAY_USER);
    });
  }

  it("refuses a sender-dependent transport assigned to a mailbox", async () => {
    const { result, calls, logs } = await run(
      relayOnlyState({
        relayhosts: [
          {
            id: 1,
            hostname: "[smtp.example.invalid]:587",
            username: RELAY_USER,
            password: RELAY_PASS,
            password_short: "sen...",
            active: 1,
            used_by_domains: `${DOMAIN}, ${OTHER}`,
            used_by_mailboxes: `user@${DOMAIN}`,
          },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/assigned to mailbox/);
    expect(writes(calls)).toEqual([]);
    expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
    expect(outputBlob(result, logs)).not.toContain(RELAY_USER);
  });

  it("fails if the relayhost is missing after the domain delete", async () => {
    const { result, calls, logs } = await run(
      relayOnlyState({
        afterDomainDelete: (state) => {
          state.relayhosts = [];
        },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.message).toMatch(/relayhost 1 is missing/);
    expect(result.message).toMatch(/delete already happened/);
    expect(writes(calls).map((call) => call.path)).toEqual(["/api/v1/delete/domain"]);
    expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
  });

  it("fails if another domain's relayhost assignment changed", async () => {
    const { result, calls } = await run(
      relayOnlyState({
        afterDomainDelete: (state) => {
          const other = state.domains.find((row) => row.domain_name === OTHER);
          if (other) other.relayhost = "0";
        },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/live\.example\.invalid relayhost assignment changed/);
    expect(result.message).toMatch(/delete already happened/);
    expect(writes(calls).map((call) => call.path)).toEqual(["/api/v1/delete/domain"]);
  });

  it("fails if the relayhost read-back fails after delete", async () => {
    const { result, calls, logs } = await run(
      relayOnlyState({ failAfterDomainDelete: "/api/v1/get/relayhost/all" }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/relayhost read-back failed/);
    expect(result.message).toMatch(/delete already happened/);
    expect(writes(calls).map((call) => call.path)).toEqual(["/api/v1/delete/domain"]);
    expect(outputBlob(result, logs)).not.toContain(API_KEY);
    expect(outputBlob(result, logs)).not.toContain(RELAY_PASS);
  });

  it("is a clean no-op when the domain is already absent", async () => {
    const state = relayOnlyState({
      domains: [
        { domain_name: OTHER, active: 1, relayhost: "1" },
        { domain_name: "mail.dead.example.invalid", active: 1, relayhost: "0" },
      ],
      dkim: {},
      relayhosts: [
        {
          id: 1,
          hostname: "[smtp.example.invalid]:587",
          username: RELAY_USER,
          password: RELAY_PASS,
          password_short: "sen...",
          active: 1,
          used_by_domains: OTHER,
          used_by_mailboxes: "",
        },
      ],
    });
    const first = await run(state);
    expect(first.result.ok).toBe(true);
    expect(first.result.changed).toBe(false);
    expect(writes(first.calls)).toEqual([]);
    const second = await run(first.state);
    expect(second.result.ok).toBe(true);
    expect(second.result.changed).toBe(false);
    expect(second.result.message).toMatch(/already gone/);
    expect(writes(second.calls)).toEqual([]);
    expect(second.result.other_domains).toEqual(["live.example.invalid", "mail.dead.example.invalid"]);
  });
});
