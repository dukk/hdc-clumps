import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parsePiHoleMaintainArgv, parsePiHoleQueryArgv } from "./pi-hole-argv.mjs";
import {
  fullMaintainDryRunRefusal,
  parseClientIdentity,
  parseGroupSyncConfig,
  queryApiSectionRequired,
  queryPiHoleGroups,
  syncPiHoleGroups,
  unavailableApiSection,
} from "./pi-hole-group-sync.mjs";

const PASSWORD = "sentinel-pihole-password-do-not-log";
const SID_A = "sentinel-sid-instance-a";
const SID_B = "sentinel-sid-instance-b";

/**
 * In-memory Pi-hole v6 API. Records every request.
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.sid
 * @param {any[]} opts.groups
 * @param {any[]} opts.lists
 * @param {any[]} opts.clients
 * @param {boolean} [opts.unreachable]
 * @param {boolean} [opts.failWrites]
 */
function createMockInstance(opts) {
  const state = {
    groups: structuredClone(opts.groups),
    lists: structuredClone(opts.lists),
    clients: structuredClone(opts.clients),
    nextGroupId: Math.max(0, ...opts.groups.map((g) => g.id)) + 1,
    sessions: 0,
    gravity: 0,
  };
  /** @type {{ method: string, path: string, body: unknown }[]} */
  const calls = [];

  function json(status, data) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  async function fetchImpl(url, init = {}) {
    const parsed = new URL(String(url));
    if (parsed.origin !== new URL(opts.baseUrl).origin) {
      throw new Error(`unexpected origin ${parsed.origin}`);
    }
    if (opts.unreachable) throw new Error("connect ECONNREFUSED");
    const method = String(init.method || "GET").toUpperCase();
    const path = `${parsed.pathname}${parsed.search}`;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body });

    if (method === "POST" && parsed.pathname === "/api/auth") {
      if (!body || body.password !== PASSWORD) {
        return json(401, { session: { valid: false, sid: null } });
      }
      state.sessions += 1;
      return json(200, { session: { valid: true, sid: opts.sid, csrf: "csrf", validity: 300 } });
    }
    if (method === "DELETE" && parsed.pathname === "/api/auth") {
      state.sessions = Math.max(0, state.sessions - 1);
      return new Response(null, { status: 204 });
    }

    const sid = init.headers?.["X-FTL-SID"];
    if (sid !== opts.sid) return json(401, { error: { key: "unauthorized", message: "Unauthorized" } });

    if (opts.failWrites && method !== "GET") {
      return json(500, { error: { key: "database_error", message: "write failed", hint: PASSWORD } });
    }

    if (method === "GET" && parsed.pathname === "/api/groups") return json(200, { groups: state.groups });
    if (method === "GET" && parsed.pathname === "/api/lists") return json(200, { lists: state.lists });
    if (method === "GET" && parsed.pathname === "/api/clients") return json(200, { clients: state.clients });

    if (method === "POST" && parsed.pathname === "/api/groups") {
      const id = state.nextGroupId++;
      state.groups.push({
        id,
        name: body.name,
        enabled: body.enabled !== false,
        comment: body.comment ?? null,
      });
      return json(201, { groups: state.groups });
    }
    if (method === "PUT" && parsed.pathname.startsWith("/api/groups/")) {
      const name = decodeURIComponent(parsed.pathname.slice("/api/groups/".length));
      const row = state.groups.find((g) => g.name === name);
      if (!row) return json(404, { error: { message: "missing" } });
      // FTL: omitted or empty comment becomes NULL; omitted enabled becomes true.
      // Omitted name leaves the current name. A different name renames the group.
      if (typeof body?.name === "string" && body.name) row.name = body.name;
      row.enabled = typeof body?.enabled === "boolean" ? body.enabled : true;
      row.comment = typeof body?.comment === "string" && body.comment.length > 0 ? body.comment : null;
      return json(200, { groups: [row] });
    }
    if (method === "DELETE" && parsed.pathname.startsWith("/api/groups/")) {
      const name = decodeURIComponent(parsed.pathname.slice("/api/groups/".length));
      state.groups = state.groups.filter((g) => g.name !== name);
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && parsed.pathname === "/api/lists") {
      const type = parsed.searchParams.get("type");
      state.lists.push({
        id: state.lists.length + 1,
        address: body.address,
        type,
        enabled: body.enabled !== false,
        comment: body.comment ?? null,
        groups: body.groups ?? [0],
      });
      return json(201, { lists: state.lists });
    }
    if (method === "PUT" && parsed.pathname.startsWith("/api/lists/")) {
      const address = decodeURIComponent(parsed.pathname.slice("/api/lists/".length));
      const type = parsed.searchParams.get("type");
      const row = state.lists.find((l) => l.address === address && l.type === type);
      if (!row) return json(404, { error: { message: "missing" } });
      row.enabled = typeof body?.enabled === "boolean" ? body.enabled : true;
      row.comment = typeof body?.comment === "string" && body.comment.length > 0 ? body.comment : null;
      if (typeof body?.type === "string" && body.type) row.type = body.type;
      // Omitted groups stay as they are.
      if (Array.isArray(body?.groups)) row.groups = body.groups;
      return json(200, { lists: [row] });
    }
    if (method === "DELETE" && parsed.pathname.startsWith("/api/lists/")) {
      const address = decodeURIComponent(parsed.pathname.slice("/api/lists/".length));
      const type = parsed.searchParams.get("type");
      state.lists = state.lists.filter((l) => !(l.address === address && l.type === type));
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && parsed.pathname === "/api/clients") {
      state.clients.push({
        id: state.clients.length + 10,
        client: body.client,
        comment: body.comment ?? null,
        groups: [0],
      });
      return json(201, { clients: state.clients });
    }
    if (method === "PUT" && parsed.pathname.startsWith("/api/clients/")) {
      const client = decodeURIComponent(parsed.pathname.slice("/api/clients/".length));
      const row = state.clients.find((c) => c.client === client);
      if (!row) return json(404, { error: { message: "missing" } });
      row.comment = typeof body?.comment === "string" && body.comment.length > 0 ? body.comment : null;
      if (Array.isArray(body?.groups)) row.groups = body.groups;
      return json(200, { clients: [row] });
    }
    if (method === "DELETE" && parsed.pathname.startsWith("/api/clients/")) {
      const client = decodeURIComponent(parsed.pathname.slice("/api/clients/".length));
      state.clients = state.clients.filter((c) => c.client !== client);
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && parsed.pathname === "/api/action/gravity") {
      state.gravity += 1;
      return new Response("gravity ok", { status: 200 });
    }

    return json(404, { error: { message: `unhandled ${method} ${path}` } });
  }

  return { fetchImpl, calls, state };
}

function baseLive(groupIds) {
  return {
    groups: [
      { id: 0, name: "Default", enabled: true, comment: "The default group" },
      { id: groupIds.kids, name: "Kids", enabled: true, comment: "kids vlan" },
      { id: groupIds.lab, name: "Lab", enabled: true, comment: null },
    ],
    lists: [
      {
        id: 1,
        address: "https://lists.example.invalid/default.txt",
        type: "block",
        enabled: true,
        comment: "default list",
        groups: [0],
      },
      {
        id: 2,
        address: "https://lists.example.invalid/manual.txt",
        type: "block",
        enabled: true,
        comment: "left by hand",
        groups: [0],
      },
    ],
    clients: [
      { id: 4, client: "192.0.2.10", comment: "manual client", groups: [0] },
      { id: 5, client: "192.0.2.20", comment: "tablet", groups: [0, groupIds.kids] },
    ],
  };
}

function writes(calls) {
  return calls.filter((c) => c.method !== "GET" && !(c.method === "POST" && c.path === "/api/auth") && !(c.method === "DELETE" && c.path === "/api/auth"));
}

describe("pi-hole group sync", () => {
  it("resolves group names to different ids on each instance", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const b = createMockInstance({
      baseUrl: "http://192.0.2.5",
      sid: SID_B,
      ...baseLive({ kids: 11, lab: 2 }),
    });
    const fetchImpl = async (url, init) => {
      const host = new URL(String(url)).host;
      return host === "192.0.2.4" ? a.fetchImpl(url, init) : b.fetchImpl(url, init);
    };
    const result = await syncPiHoleGroups({
      pihole: {
        groups: [{ name: "Kids" }],
        clients: [{ client: "192.0.2.20", groups: ["Kids"] }],
      },
      instances: [
        { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
        { systemId: "pi-hole-b", baseUrl: "http://192.0.2.5", password: PASSWORD },
      ],
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    const putA = a.calls.find((c) => c.method === "PUT" && c.path.startsWith("/api/clients/"));
    const putB = b.calls.find((c) => c.method === "PUT" && c.path.startsWith("/api/clients/"));
    expect(putA.body.groups).toEqual([3]);
    expect(putB.body.groups).toEqual([11]);
    expect(a.state.clients.find((c) => c.client === "192.0.2.20").groups).toEqual([3]);
    expect(b.state.clients.find((c) => c.client === "192.0.2.20").groups).toEqual([11]);
  });

  it("moves a client off Default when the declared groups omit Default", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const logs = [];
    const result = await syncPiHoleGroups({
      pihole: {
        clients: [{ client: "192.0.2.20", groups: ["Kids"] }],
      },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(logs.join("\n")).toMatch(/leaves the Default group/);
    expect(writes(a.calls)).toEqual([]);
  });

  it("makes no writes and no gravity update when live state already matches", async () => {
    const live = baseLive({ kids: 3, lab: 8 });
    const a = createMockInstance({ baseUrl: "http://192.0.2.4", sid: SID_A, ...live });
    const result = await syncPiHoleGroups({
      pihole: {
        groups: [{ name: "Kids", enabled: true, comment: "kids vlan" }],
        lists: [
          {
            address: "https://lists.example.invalid/default.txt",
            type: "block",
            enabled: true,
            comment: "default list",
            groups: ["Default"],
          },
        ],
        clients: [{ client: "192.0.2.20", comment: "tablet", groups: ["Default", "Kids"] }],
      },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(writes(a.calls)).toEqual([]);
    expect(a.state.gravity).toBe(0);
  });

  it("leaves undeclared items in place without --prune", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const result = await syncPiHoleGroups({
      pihole: {
        groups: [{ name: "Kids", comment: "kids vlan" }],
        lists: [
          {
            address: "https://lists.example.invalid/default.txt",
            type: "block",
            groups: ["Default"],
          },
        ],
        clients: [{ client: "192.0.2.20", groups: ["Default", "Kids"] }],
      },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(a.state.groups.some((g) => g.name === "Lab")).toBe(true);
    expect(a.state.lists.some((l) => l.address === "https://lists.example.invalid/manual.txt")).toBe(true);
    expect(a.state.clients.some((c) => c.client === "192.0.2.10")).toBe(true);
    expect(a.calls.some((c) => c.method === "DELETE" && c.path !== "/api/auth")).toBe(false);
  });

  it("refuses to prune an empty declared section and shows prune targets on dry-run", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const refused = await syncPiHoleGroups({
      pihole: { lists: [] },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
      prune: true,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/empty/);
    expect(writes(a.calls)).toEqual([]);

    const logs = [];
    const dry = await syncPiHoleGroups({
      pihole: {
        lists: [
          {
            address: "https://lists.example.invalid/default.txt",
            type: "block",
            groups: ["Default"],
          },
        ],
      },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
      prune: true,
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(dry.ok).toBe(true);
    expect(logs.join("\n")).toMatch(/delete lists block https:\/\/lists.example.invalid\/manual.txt/);
    expect(writes(a.calls)).toEqual([]);
    expect(a.state.groups.some((g) => g.id === 0)).toBe(true);
  });

  it("makes zero writes on both instances when validation fails", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const b = createMockInstance({
      baseUrl: "http://192.0.2.5",
      sid: SID_B,
      ...baseLive({ kids: 11, lab: 2 }),
    });
    const fetchImpl = async (url, init) =>
      new URL(String(url)).host === "192.0.2.4" ? a.fetchImpl(url, init) : b.fetchImpl(url, init);

    const badCidr = await syncPiHoleGroups({
      pihole: { clients: [{ client: "192.0.2.1/24", groups: ["Default"] }] },
      instances: [
        { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
        { systemId: "pi-hole-b", baseUrl: "http://192.0.2.5", password: PASSWORD },
      ],
      fetchImpl,
    });
    expect(badCidr.ok).toBe(false);
    expect(a.calls).toEqual([]);
    expect(b.calls).toEqual([]);

    const unknown = await syncPiHoleGroups({
      pihole: { clients: [{ client: "192.0.2.30", groups: ["NoSuchGroup"] }] },
      instances: [
        { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
        { systemId: "pi-hole-b", baseUrl: "http://192.0.2.5", password: PASSWORD },
      ],
      fetchImpl,
    });
    expect(unknown.ok).toBe(false);
    expect(writes(a.calls)).toEqual([]);
    expect(writes(b.calls)).toEqual([]);
  });

  it("does not touch the second instance after the first fails", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      failWrites: true,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const b = createMockInstance({
      baseUrl: "http://192.0.2.5",
      sid: SID_B,
      ...baseLive({ kids: 11, lab: 2 }),
    });
    const fetchImpl = async (url, init) =>
      new URL(String(url)).host === "192.0.2.4" ? a.fetchImpl(url, init) : b.fetchImpl(url, init);
    const result = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Guest", enabled: true, comment: "guest" }] },
      instances: [
        { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
        { systemId: "pi-hole-b", baseUrl: "http://192.0.2.5", password: PASSWORD },
      ],
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    expect(result.stopped_before).toEqual(["pi-hole-b"]);
    expect(writes(b.calls)).toEqual([]);
    expect(b.state.groups.some((g) => g.name === "Guest")).toBe(false);
  });

  it("fails before writing when one instance is unreachable", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const b = createMockInstance({
      baseUrl: "http://192.0.2.5",
      sid: SID_B,
      unreachable: true,
      ...baseLive({ kids: 11, lab: 2 }),
    });
    const fetchImpl = async (url, init) =>
      new URL(String(url)).host === "192.0.2.4" ? a.fetchImpl(url, init) : b.fetchImpl(url, init);
    const result = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Guest" }] },
      instances: [
        { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
        { systemId: "pi-hole-b", baseUrl: "http://192.0.2.5", password: PASSWORD },
      ],
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/unreachable|authentication failed/);
    expect(writes(a.calls)).toEqual([]);
    expect(a.state.groups.some((g) => g.name === "Guest")).toBe(false);
  });

  it("dry-run writes nothing and reports instance differences", async () => {
    const liveA = baseLive({ kids: 3, lab: 8 });
    const liveB = baseLive({ kids: 11, lab: 2 });
    liveB.clients.push({ id: 9, client: "192.0.2.40", comment: "only b", groups: [0] });
    const a = createMockInstance({ baseUrl: "http://192.0.2.4", sid: SID_A, ...liveA });
    const b = createMockInstance({ baseUrl: "http://192.0.2.5", sid: SID_B, ...liveB });
    const fetchImpl = async (url, init) =>
      new URL(String(url)).host === "192.0.2.4" ? a.fetchImpl(url, init) : b.fetchImpl(url, init);
    const logs = [];
    const result = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Kids", comment: "changed" }] },
      instances: [
        { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
        { systemId: "pi-hole-b", baseUrl: "http://192.0.2.5", password: PASSWORD },
      ],
      fetchImpl,
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(true);
    expect(result.dry_run).toBe(true);
    expect(writes(a.calls)).toEqual([]);
    expect(writes(b.calls)).toEqual([]);
    expect(logs.join("\n")).toMatch(/comment: "kids vlan" -> "changed"/);
    expect(logs.join("\n")).toMatch(/differ in clients/);
  });

  it("never prints the password or session id, including on error bodies", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      failWrites: true,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const logs = [];
    const result = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Guest" }] },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
      log: (line) => logs.push(line),
    });
    const blob = `${JSON.stringify(result)}\n${logs.join("\n")}`;
    expect(blob).not.toContain(PASSWORD);
    expect(blob).not.toContain(SID_A);
    expect(result.ok).toBe(false);
  });

  it("closes API sessions after success and after an error", async () => {
    const okInst = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const ok = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Kids", comment: "kids vlan" }] },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: okInst.fetchImpl,
    });
    expect(ok.ok).toBe(true);
    expect(okInst.state.sessions).toBe(0);
    expect(okInst.calls.some((c) => c.method === "DELETE" && c.path === "/api/auth")).toBe(true);

    const bad = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      failWrites: true,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const failed = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Guest" }] },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: bad.fetchImpl,
    });
    expect(failed.ok).toBe(false);
    expect(bad.state.sessions).toBe(0);
    expect(bad.calls.some((c) => c.method === "DELETE" && c.path === "/api/auth")).toBe(true);
  });

  it("lists membership by group name", async () => {
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const listed = await queryPiHoleGroups({
      instance: { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
      fetchImpl: a.fetchImpl,
    });
    expect(listed.ok).toBe(true);
    expect(listed.clients.find((c) => c.client === "192.0.2.20").groups).toEqual(["Default", "Kids"]);
    expect(writes(a.calls)).toEqual([]);
    expect(a.state.sessions).toBe(0);
  });

  it("rejects host bits, bad prefixes, non-http lists, and duplicate names before any call", () => {
    expect(parseClientIdentity("192.0.2.1/24").ok).toBe(false);
    expect(parseClientIdentity("192.0.2.0/33").ok).toBe(false);
    expect(parseClientIdentity("192.0.2.0/24").ok).toBe(true);
    const parsed = parseGroupSyncConfig({
      groups: [{ name: "Kids" }, { name: "Kids" }],
      lists: [{ address: "ftp://lists.example.invalid/x", type: "block" }],
      clients: [
        { client: "192.0.2.0/24", groups: ["Kids"] },
        { client: "192.0.2.0/25", groups: ["Kids"] },
      ],
    });
    expect(parsed.ok).toBe(false);
    expect(parsed.warnings.some((w) => w.includes("overlapping"))).toBe(true);
  });

  it("rejects unknown flags and prints help without treating help as a run", () => {
    expect(parsePiHoleMaintainArgv(["--nope"]).ok).toBe(false);
    expect(parsePiHoleMaintainArgv(["--help"]).help).toBe(true);
    expect(parsePiHoleMaintainArgv(["--only", "groups,lists,clients"]).only).toEqual(
      new Set(["groups", "lists", "clients"]),
    );
    expect(parsePiHoleQueryArgv(["--wat"]).ok).toBe(false);
    expect(parsePiHoleQueryArgv(["--help"]).help).toBe(true);
  });

  it("refuses a full maintain dry-run before any instance call", () => {
    const full = parsePiHoleMaintainArgv(["--dry-run"]);
    expect(fullMaintainDryRunRefusal(full)).toMatch(/--only groups,lists,clients or --only webpassword/);
    const scoped = parsePiHoleMaintainArgv(["--dry-run", "--only", "groups,lists,clients"]);
    expect(fullMaintainDryRunRefusal(scoped)).toBeNull();
    expect(parsePiHoleMaintainArgv(["--apply-network", "--dry-run"]).dryRun).toBe(true);
    expect(fullMaintainDryRunRefusal(parsePiHoleMaintainArgv(["--apply-network", "--dry-run"]))).toMatch(
      /guest baseline/,
    );
  });

  it("keeps an undeclared comment and enabled false when membership changes", async () => {
    const live = baseLive({ kids: 3, lab: 8 });
    live.lists[0].enabled = false;
    live.lists[0].comment = "kept list comment";
    live.clients[1].comment = "kept client comment";
    live.groups[1].enabled = false;
    live.groups[1].comment = "kept group comment";
    const a = createMockInstance({ baseUrl: "http://192.0.2.4", sid: SID_A, ...live });
    const result = await syncPiHoleGroups({
      pihole: {
        groups: [{ name: "Kids" }],
        lists: [
          {
            address: "https://lists.example.invalid/default.txt",
            type: "block",
            groups: ["Kids"],
          },
        ],
        clients: [{ client: "192.0.2.20", groups: ["Kids"] }],
      },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
    });
    expect(result.ok).toBe(true);
    const list = a.state.lists.find((row) => row.address === "https://lists.example.invalid/default.txt");
    expect(list.comment).toBe("kept list comment");
    expect(list.enabled).toBe(false);
    expect(list.groups).toEqual([3]);
    const client = a.state.clients.find((row) => row.client === "192.0.2.20");
    expect(client.comment).toBe("kept client comment");
    expect(client.groups).toEqual([3]);
    const listPut = a.calls.find((call) => call.method === "PUT" && call.path.startsWith("/api/lists/"));
    expect(listPut.body).toEqual({
      type: "block",
      enabled: false,
      comment: "kept list comment",
      groups: [3],
    });
    const clientPut = a.calls.find((call) => call.method === "PUT" && call.path.startsWith("/api/clients/"));
    expect(clientPut.body).toEqual({ comment: "kept client comment", groups: [3] });

    const renamed = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    renamed.state.groups[1].enabled = false;
    renamed.state.groups[1].comment = "kept group comment";
    const groupResult = await syncPiHoleGroups({
      pihole: { groups: [{ name: "Kids", comment: "updated group comment" }] },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: renamed.fetchImpl,
    });
    expect(groupResult.ok).toBe(true);
    const groupPut = renamed.calls.find((call) => call.method === "PUT" && call.path.startsWith("/api/groups/"));
    expect(groupPut.body).toEqual({ name: "Kids", enabled: false, comment: "updated group comment" });
    expect(renamed.state.groups.find((row) => row.name === "Kids").enabled).toBe(false);
  });

  it("does not fail query status when the API section is unavailable unless required", async () => {
    expect(queryApiSectionRequired({}, {})).toBe(false);
    expect(queryApiSectionRequired({ groups: [] }, {})).toBe(true);
    expect(queryApiSectionRequired({}, { api: "1" })).toBe(true);
    expect(unavailableApiSection("connect ECONNREFUSED")).toEqual({
      ok: false,
      available: false,
      message: "connect ECONNREFUSED",
    });
    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      unreachable: true,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const listed = await queryPiHoleGroups({
      instance: { systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD },
      fetchImpl: a.fetchImpl,
    });
    expect(listed.ok).toBe(false);
    expect(queryApiSectionRequired({}, {})).toBe(false);
  });

  it("does not enable sync from the example config and does not prune an empty list", async () => {
    const example = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "config.example.json"), "utf8"),
    );
    expect(example.defaults.pihole.groups).toBeUndefined();
    expect(example.defaults.pihole.lists).toBeUndefined();
    expect(example.defaults.pihole.clients).toBeUndefined();

    const a = createMockInstance({
      baseUrl: "http://192.0.2.4",
      sid: SID_A,
      ...baseLive({ kids: 3, lab: 8 }),
    });
    const empty = await syncPiHoleGroups({
      pihole: { lists: [] },
      instances: [{ systemId: "pi-hole-a", baseUrl: "http://192.0.2.4", password: PASSWORD }],
      fetchImpl: a.fetchImpl,
    });
    expect(empty.ok).toBe(true);
    expect(writes(a.calls)).toEqual([]);
    expect(a.state.lists).toHaveLength(2);
    expect(a.calls.some((call) => call.method === "DELETE" && call.path !== "/api/auth")).toBe(false);
  });
});
