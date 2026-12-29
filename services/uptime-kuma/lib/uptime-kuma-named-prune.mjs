import {
  resolveDeploymentConfigSlice,
  resolveDeploymentConfigSlicesForSync,
} from "./deployments.mjs";
import { parseUptimeKumaId, tagNamesFromRow } from "./uptime-kuma-config.mjs";
import { resolveSliceApiUrl } from "./uptime-kuma-monitor-sync-runner.mjs";
import { createUptimeKumaClient } from "./uptime-kuma-api.mjs";
import { resolveUptimeKumaCredentials } from "./vault-deps.mjs";
import { withUptimeKumaSshTunnelIfNeeded } from "./uptime-kuma-ssh-tunnel.mjs";
import { normalizeUptimeKumaMonitorConfig } from "./uptime-kuma-config.mjs";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {Record<string, unknown>} row
 */
function rowName(row) {
  return typeof row.name === "string" ? row.name : "";
}

/**
 * @param {Record<string, unknown>} row
 */
function rowType(row) {
  return typeof row.type === "string" ? row.type : "";
}

/**
 * @param {Record<string, unknown>} row
 * @param {Map<number, Record<string, unknown>>} byId
 */
function groupNameForRow(row, byId) {
  const parentId = parseUptimeKumaId(row.parent);
  if (parentId == null) return null;
  const parent = byId.get(parentId);
  if (!parent || rowType(parent) !== "group") return null;
  const name = rowName(parent).trim();
  return name || null;
}

/**
 * @param {Record<string, unknown>[]} rows
 * @param {number} groupId
 */
function childrenOfGroup(rows, groupId) {
  return rows.filter((row) => parseUptimeKumaId(row.parent) === groupId);
}

/**
 * @param {{ slug: string; title: string; publicGroupList: Record<string, unknown>[] }[]} pages
 * @param {number} monitorId
 */
function statusPagesIncluding(pages, monitorId) {
  /** @type {string[]} */
  const hits = [];
  for (const page of pages) {
    for (const group of page.publicGroupList) {
      const list = Array.isArray(group.monitorList) ? group.monitorList : [];
      for (const monitor of list) {
        if (!isObject(monitor)) continue;
        if (parseUptimeKumaId(monitor.id) === monitorId) {
          hits.push(page.slug || page.title);
          break;
        }
      }
    }
  }
  return [...new Set(hits)];
}

/**
 * @param {Record<string, unknown>} slice
 */
function declaredMonitorNames(slice) {
  const cfg = normalizeUptimeKumaMonitorConfig(slice);
  return new Set(cfg.monitors.map((m) => m.name));
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createUptimeKumaClient>} opts.client
 * @param {string} opts.systemId
 * @param {Record<string, unknown>} opts.slice
 * @param {string[]} opts.monitors
 * @param {number[]} opts.monitorIds
 * @param {boolean} opts.dryRun
 * @param {(line: string) => void} opts.log
 */
export async function pruneNamedMonitorsOnClient(opts) {
  const rows = await opts.client.getMonitorList();
  /** @type {Map<number, Record<string, unknown>>} */
  const byId = new Map();
  for (const row of rows) {
    const id = parseUptimeKumaId(row.id);
    if (id != null) byId.set(id, row);
  }

  /** @type {{ slug: string; title: string; publicGroupList: Record<string, unknown>[] }[]} */
  const pages = [];
  const pageRows = await opts.client.getStatusPageList();
  for (const page of pageRows) {
    const slug = typeof page.slug === "string" ? page.slug : "";
    if (!slug) continue;
    try {
      const resp = await opts.client.getStatusPage(slug);
      pages.push({
        slug,
        title: typeof page.title === "string" ? page.title : slug,
        publicGroupList: Array.isArray(resp.publicGroupList) ? resp.publicGroupList : [],
      });
    } catch (e) {
      opts.log(
        `${opts.systemId}: could not read status page ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  const declared = declaredMonitorNames(opts.slice);
  /** @type {Record<string, unknown>[]} */
  const found = [];
  /** @type {string[]} */
  const alreadyGone = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {Set<number>} */
  const selectedIds = new Set();

  for (const name of opts.monitors) {
    const matches = rows.filter((row) => rowName(row) === name);
    if (matches.length === 0) {
      alreadyGone.push(name);
      opts.log(`${opts.systemId}: monitor ${JSON.stringify(name)} already gone`);
      continue;
    }
    if (matches.length > 1) {
      const ids = matches.map((row) => parseUptimeKumaId(row.id)).filter((id) => id != null);
      errors.push(
        `${opts.systemId}: monitor name ${JSON.stringify(name)} matches ${matches.length} monitors (ids ${ids.join(", ")}); pass --monitor-id`,
      );
      continue;
    }
    const id = parseUptimeKumaId(matches[0].id);
    if (id != null) selectedIds.add(id);
    found.push({ requested: name, row: matches[0] });
    opts.log(`${opts.systemId}: found monitor ${JSON.stringify(name)} id=${id}`);
  }

  for (const id of opts.monitorIds) {
    const row = byId.get(id);
    if (!row) {
      alreadyGone.push(`id:${id}`);
      opts.log(`${opts.systemId}: monitor id ${id} already gone`);
      continue;
    }
    if (!selectedIds.has(id)) {
      selectedIds.add(id);
      found.push({ requested: `id:${id}`, row });
    }
    opts.log(`${opts.systemId}: found monitor id=${id} name=${JSON.stringify(rowName(row))}`);
  }

  /** @type {Record<string, unknown>[]} */
  const planned = [];
  for (const item of found) {
    const row = /** @type {Record<string, unknown>} */ (item.row);
    const id = parseUptimeKumaId(row.id);
    const name = rowName(row);
    const type = rowType(row);
    if (declared.has(name)) {
      errors.push(
        `${opts.systemId}: refuse to delete ${JSON.stringify(name)} (id=${id}): still declared in config; the next maintain would recreate it`,
      );
      continue;
    }
    if (type === "group" && id != null) {
      const kids = childrenOfGroup(rows, id);
      if (kids.length) {
        errors.push(
          `${opts.systemId}: refuse to delete group ${JSON.stringify(name)} (id=${id}): it still has ${kids.length} child monitor(s)`,
        );
        continue;
      }
    }
    const detail = {
      id,
      name,
      type,
      url: typeof row.url === "string" && row.url.trim() ? row.url.trim() : null,
      hostname: typeof row.hostname === "string" && row.hostname.trim() ? row.hostname.trim() : null,
      group: groupNameForRow(row, byId),
      tags: tagNamesFromRow(row),
      status_pages: id != null ? statusPagesIncluding(pages, id) : [],
    };
    planned.push(detail);
    opts.log(
      `${opts.systemId}: ${opts.dryRun ? "would delete" : "delete"} id=${detail.id} name=${JSON.stringify(detail.name)} type=${detail.type} url=${detail.url ?? ""} host=${detail.hostname ?? ""} group=${detail.group ?? ""} tags=${detail.tags.join(",") || "-"} status_pages=${detail.status_pages.join(",") || "-"}`,
    );
  }

  if (errors.length) {
    for (const err of errors) opts.log(err);
    return {
      ok: false,
      system_id: opts.systemId,
      found: planned,
      already_gone: alreadyGone,
      deleted: [],
      errors,
    };
  }

  opts.log("deleting a monitor also deletes its history");

  if (opts.dryRun) {
    return {
      ok: true,
      dry_run: true,
      system_id: opts.systemId,
      found: planned,
      already_gone: alreadyGone,
      deleted: [],
      errors: [],
    };
  }

  /** @type {Record<string, unknown>[]} */
  const deleted = [];
  for (const detail of planned) {
    const id = Number(detail.id);
    await opts.client.deleteMonitor(id);
    deleted.push(detail);
  }

  const after = await opts.client.getMonitorList();
  const remaining = new Set(
    after.map((row) => parseUptimeKumaId(row.id)).filter((id) => id != null),
  );
  const stillPresent = deleted.filter((detail) => remaining.has(Number(detail.id)));
  if (stillPresent.length) {
    const msg = `${opts.systemId}: readback still shows ${stillPresent.map((d) => d.id).join(", ")}`;
    opts.log(msg);
    return {
      ok: false,
      system_id: opts.systemId,
      found: planned,
      already_gone: alreadyGone,
      deleted,
      errors: [msg],
    };
  }
  opts.log(`${opts.systemId}: readback confirmed ${deleted.length} monitor(s) gone`);

  return {
    ok: true,
    system_id: opts.systemId,
    found: planned,
    already_gone: alreadyGone,
    deleted,
    errors: [],
  };
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.cfg
 * @param {Record<string, string>} opts.flags
 * @param {string[]} opts.monitors
 * @param {number[]} opts.monitorIds
 * @param {boolean} opts.dryRun
 * @param {unknown} opts.vaultAccess
 * @param {(line: string) => void} opts.log
 * @param {Record<string, unknown>} [opts.deps]
 */
export async function runNamedMonitorPrune(opts) {
  const deps = opts.deps ?? {};
  const slices = resolveDeploymentConfigSlicesForSync(opts.cfg, opts.flags);
  if (!slices.length) {
    return { ok: false, message: "no deployments selected", results: [] };
  }

  const resolveCreds =
    typeof deps.resolveCredentials === "function"
      ? deps.resolveCredentials
      : resolveUptimeKumaCredentials;
  const withTunnel =
    typeof deps.withTunnel === "function" ? deps.withTunnel : withUptimeKumaSshTunnelIfNeeded;
  const createClient =
    typeof deps.createClient === "function" ? deps.createClient : createUptimeKumaClient;

  /** @type {Record<string, unknown>[]} */
  const results = [];
  for (const entry of slices) {
    const slice = entry.slice ?? resolveDeploymentConfigSlice(opts.cfg, entry.deployment);
    const apiUrl = resolveSliceApiUrl(slice, entry.defaults, entry.deployment);
    const monitorCfg = normalizeUptimeKumaMonitorConfig(slice);
    const creds = await resolveCreds(opts.vaultAccess, {
      usernameEnv: monitorCfg.usernameEnv,
      passwordVaultKey: monitorCfg.passwordVaultKey,
    });
    opts.log(
      `${entry.systemId}: named prune on ${apiUrl} (mode ${slice.mode ?? "unknown"}; no guest upgrade or baseline)`,
    );
    try {
      const result = await withTunnel(
        { apiUrl, configure: slice.configure, log: opts.log },
        async ({ apiUrl: effectiveApiUrl }) => {
          const client = createClient(effectiveApiUrl, {
            username: creds.username,
            password: creds.password,
          });
          try {
            await client.login();
            return await pruneNamedMonitorsOnClient({
              client,
              systemId: entry.systemId,
              slice,
              monitors: opts.monitors,
              monitorIds: opts.monitorIds,
              dryRun: opts.dryRun,
              log: opts.log,
            });
          } finally {
            await client.disconnect();
          }
        },
      );
      results.push(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      opts.log(`${entry.systemId}: named prune failed: ${msg}`);
      results.push({ ok: false, system_id: entry.systemId, errors: [msg], found: [], deleted: [] });
    }
  }

  return {
    ok: results.every((r) => r.ok !== false),
    results,
  };
}
