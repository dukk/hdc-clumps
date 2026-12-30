import {
  resolveDeploymentConfigSlice,
  resolveDeploymentConfigSlicesForSync,
} from "./deployments.mjs";
import { parseUptimeKumaId, normalizeUptimeKumaMonitorConfig } from "./uptime-kuma-config.mjs";
import { resolveSliceApiUrl } from "./uptime-kuma-monitor-sync-runner.mjs";
import { createUptimeKumaClient } from "./uptime-kuma-api.mjs";
import { resolveUptimeKumaCredentials } from "./vault-deps.mjs";
import { withUptimeKumaSshTunnelIfNeeded } from "./uptime-kuma-ssh-tunnel.mjs";

/**
 * @param {Record<string, unknown>} row
 */
function rowName(row) {
  return typeof row.name === "string" ? row.name : "";
}

/**
 * Uptime Kuma stores pause as active false. Missing active is treated as active.
 * @param {Record<string, unknown>} row
 */
export function monitorIsActive(row) {
  return row.active !== false && row.active !== 0;
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createUptimeKumaClient>} opts.client
 * @param {string} opts.systemId
 * @param {number[]} opts.monitorIds
 * @param {"pause" | "resume" | "delete"} opts.action
 * @param {boolean} opts.dryRun
 * @param {(line: string) => void} opts.log
 */
export async function actOnMonitorsOnClient(opts) {
  const rows = await opts.client.getMonitorList();
  /** @type {Map<number, Record<string, unknown>>} */
  const byId = new Map();
  for (const row of rows) {
    const id = parseUptimeKumaId(row.id);
    if (id != null) byId.set(id, row);
  }

  /** @type {string[]} */
  const missing = [];
  /** @type {{ id: number; name: string; active: boolean; row: Record<string, unknown> }[]} */
  const found = [];
  for (const id of opts.monitorIds) {
    const row = byId.get(id);
    if (!row) {
      missing.push(String(id));
      continue;
    }
    const active = monitorIsActive(row);
    const name = rowName(row);
    found.push({ id, name, active, row });
    opts.log(
      `${opts.systemId}: monitor ${id} name=${JSON.stringify(name)} active=${active ? "true" : "false"}`,
    );
  }

  if (missing.length) {
    const message = `${opts.systemId}: unknown monitor id ${missing.join(", ")}; refusing before any write`;
    opts.log(message);
    return {
      ok: false,
      system_id: opts.systemId,
      action: opts.action,
      found: found.map(({ id, name, active }) => ({ id, name, active })),
      changed: [],
      skipped: [],
      errors: [message],
    };
  }

  /** @type {{ id: number; name: string; active: boolean }[]} */
  const planned = [];
  /** @type {{ id: number; name: string; active: boolean; reason: string }[]} */
  const skipped = [];
  for (const item of found) {
    if (opts.action === "pause" && !item.active) {
      skipped.push({ id: item.id, name: item.name, active: item.active, reason: "already paused" });
      opts.log(`${opts.systemId}: monitor ${item.id} already paused — skip`);
      continue;
    }
    if (opts.action === "resume" && item.active) {
      skipped.push({ id: item.id, name: item.name, active: item.active, reason: "already active" });
      opts.log(`${opts.systemId}: monitor ${item.id} already active — skip`);
      continue;
    }
    planned.push({ id: item.id, name: item.name, active: item.active });
    if (opts.action === "delete") {
      opts.log(
        `${opts.systemId}: ${opts.dryRun ? "would delete" : "delete"} id=${item.id} name=${JSON.stringify(item.name)} active=${item.active ? "true" : "false"}`,
      );
    } else {
      opts.log(
        `${opts.systemId}: ${opts.dryRun ? "would " : ""}${opts.action} id=${item.id} name=${JSON.stringify(item.name)}`,
      );
    }
  }

  if (opts.dryRun) {
    return {
      ok: true,
      dry_run: true,
      system_id: opts.systemId,
      action: opts.action,
      found: found.map(({ id, name, active }) => ({ id, name, active })),
      planned,
      changed: [],
      skipped,
      errors: [],
    };
  }

  /** @type {{ id: number; name: string }[]} */
  const changed = [];
  for (const item of planned) {
    if (opts.action === "pause") await opts.client.pauseMonitor(item.id);
    else if (opts.action === "resume") await opts.client.resumeMonitor(item.id);
    else await opts.client.deleteMonitor(item.id);
    changed.push({ id: item.id, name: item.name });
  }

  return {
    ok: true,
    system_id: opts.systemId,
    action: opts.action,
    found: found.map(({ id, name, active }) => ({ id, name, active })),
    planned,
    changed,
    skipped,
    errors: [],
  };
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.cfg
 * @param {Record<string, string>} opts.flags
 * @param {number[]} opts.monitorIds
 * @param {"pause" | "resume" | "delete"} opts.action
 * @param {boolean} opts.dryRun
 * @param {unknown} opts.vaultAccess
 * @param {(line: string) => void} opts.log
 * @param {Record<string, unknown>} [opts.deps]
 */
export async function runMonitorAction(opts) {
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
      `${entry.systemId}: monitor ${opts.action} on ${apiUrl} (ids ${opts.monitorIds.join(",")}; no notifications, groups, tags, status pages, or other monitors)`,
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
            return await actOnMonitorsOnClient({
              client,
              systemId: entry.systemId,
              monitorIds: opts.monitorIds,
              action: opts.action,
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
      opts.log(`${entry.systemId}: monitor action failed: ${msg}`);
      results.push({ ok: false, system_id: entry.systemId, errors: [msg], found: [], changed: [] });
    }
  }

  return {
    ok: results.every((r) => r.ok !== false),
    results,
  };
}
