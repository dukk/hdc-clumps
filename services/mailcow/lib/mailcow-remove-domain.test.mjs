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
        password: RELAY_PASS,
        used_by_domains: OTHER,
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
        }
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
    secrets: [API_KEY, DKIM_PRIV, RELAY_PASS],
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
      name: "domain relayhost",
      patch: {
        domains: [
          { domain_name: DOMAIN, active: 1, relayhost: "1" },
          { domain_name: OTHER, active: 1, relayhost: "0" },
        ],
      },
      match: /relay/,
    },
    {
      name: "relayhost used_by_domains",
      patch: {
        relayhosts: [
          {
            id: 1,
            hostname: "[smtp.example.invalid]:587",
            password: RELAY_PASS,
            used_by_domains: `${OTHER}, ${DOMAIN}`,
          },
        ],
      },
      match: /relay/,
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
    expect(result.message).toContain(DKIM_UNRECOVERABLE);
    expect(outputBlob(result, logs)).not.toContain(DKIM_PRIV);
  });

  it("never prints secrets when a check throws", async () => {
    const { result, logs } = await run(baseState({ failPath: "/api/v1/get/dkim/" + DOMAIN }));
    expect(result.ok).toBe(false);
    expect(outputBlob(result, logs)).not.toContain(API_KEY);
    expect(outputBlob(result, logs)).not.toContain(DKIM_PRIV);
  });
});
