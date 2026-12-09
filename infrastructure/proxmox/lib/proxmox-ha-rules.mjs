/**
 * PVE 9 HA rules do not have a `nofailback` property (the API rejects unknown fields).
 * Group `nofailback: true` is preserved as resource `failback: 0` (PVE default failback is 1).
 */

/**
 * @param {boolean | number | undefined} nofailback
 * @returns {0 | 1}
 */
export function pve9ResourceFailback(nofailback) {
  return nofailback === true || nofailback === 1 ? 0 : 1;
}

/**
 * Absent live `failback` means the PVE default, which is on (1).
 * @param {unknown} value
 * @returns {0 | 1}
 */
export function normalizeHaFailback(value) {
  if (value === undefined || value === null || value === "") return 1;
  return value === 1 || value === true || value === "1" ? 1 : 0;
}

/**
 * @param {unknown} desired
 * @param {unknown} live
 */
export function haFailbackMatches(desired, live) {
  return normalizeHaFailback(desired) === normalizeHaFailback(live);
}

/**
 * Node-affinity rule body. `nofailback` is intentionally omitted.
 * @param {{ groupId: string, nodes: string, resourceSids: string[], restricted?: boolean, comment?: string }} spec
 */
export function buildPve9NodeAffinityRule(spec) {
  const resources = [...spec.resourceSids].sort().join(",");
  return {
    type: "node-affinity",
    rule: spec.groupId,
    nodes: spec.nodes,
    resources,
    strict: spec.restricted ? 1 : 0,
    comment: spec.comment ?? `hdc-managed group ${spec.groupId}`,
  };
}

/**
 * Scoped HA (`--only ha`) still prunes when config lists nothing.
 * A full maintain keeps the empty-set skip so a missing groups object does not delete every rule.
 * @param {boolean} pruneWhenEmpty
 * @param {number} targetCount
 * @param {number} groupCount
 */
export function haMaintainSkipsEmptyConfig(pruneWhenEmpty, targetCount, groupCount) {
  if (pruneWhenEmpty) return false;
  return targetCount === 0 && groupCount === 0;
}

/**
 * Dry-run line for one planned HA removal. Live deletes use a different log line.
 * @param {string} kind `resource`, `rule`, or `group`
 * @param {string} id
 */
export function haPruneDryRunMessage(kind, id) {
  if (kind === "rule") return `would remove rule ${id}`;
  if (kind === "group") return `would remove ha group ${id}`;
  return `would remove ha resource ${id}`;
}

/**
 * hdc-managed HA resources whose sid is not in the desired set.
 * An empty desired set means every managed resource is stale. Unmanaged resources are left.
 * @param {Record<string, unknown>[]} rows
 * @param {Set<string>} desiredSids
 * @returns {{ kind: "resource", id: string, row: Record<string, unknown> }[]}
 */
export function planHaResourcePrune(rows, desiredSids) {
  const wanted = desiredSids instanceof Set ? desiredSids : new Set();
  /** @type {{ kind: "resource", id: string, row: Record<string, unknown> }[]} */
  const removals = [];
  for (const row of rows ?? []) {
    if (!row || typeof row !== "object") continue;
    const sid = typeof row.sid === "string" ? row.sid.trim() : "";
    const comment = typeof row.comment === "string" ? row.comment.trim() : "";
    if (!sid || !comment.startsWith("hdc-managed:")) continue;
    if (wanted.has(sid)) continue;
    removals.push({ kind: "resource", id: sid, row });
  }
  return removals;
}

/**
 * Rules (or legacy groups) whose id is not in config.
 * An empty desired set skips unless `pruneWhenEmpty` (the `--only ha` path).
 * @param {Record<string, unknown>[]} rows
 * @param {string} idKey `rule` or `group`
 * @param {Set<string>} desiredIds
 * @param {{ pruneWhenEmpty?: boolean }} [opts]
 * @returns {{ skip: boolean, reason?: string, stale: { id: string, row: Record<string, unknown> }[] }}
 */
export function planHaIdPrune(rows, idKey, desiredIds, opts = {}) {
  const pruneWhenEmpty = opts.pruneWhenEmpty === true;
  if ((!desiredIds || desiredIds.size === 0) && !pruneWhenEmpty) {
    return {
      skip: true,
      reason: "no HA groups in config — not pruning rules",
      stale: [],
    };
  }
  const wanted = desiredIds instanceof Set ? desiredIds : new Set();
  /** @type {{ id: string, row: Record<string, unknown> }[]} */
  const stale = [];
  for (const row of rows ?? []) {
    const id = typeof row[idKey] === "string" ? String(row[idKey]).trim() : "";
    if (!id || wanted.has(id)) continue;
    stale.push({ id, row });
  }
  return { skip: false, stale };
}

/**
 * Print each planned removal. Dry-run does not call `remove`.
 * @param {object} opts
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} [opts.warn]
 * @param {{ kind: string, id: string, nodes?: string, resources?: string }[]} opts.removals
 * @param {(item: { kind: string, id: string }) => Promise<void> | void} [opts.remove]
 */
export async function applyHaRemovals(opts) {
  const { dryRun = false, log, warn = log, removals, remove } = opts;
  /** @type {Record<string, unknown>[]} */
  const results = [];
  let ok = true;
  for (const item of removals) {
    if (dryRun) {
      log(haPruneDryRunMessage(item.kind, item.id));
      results.push({ ...item, action: "prune", ok: true, dryRun: true });
      continue;
    }
    try {
      if (remove) await remove(item);
      const label = item.kind === "resource" ? "resource" : item.kind;
      log(`HA ${label} ${JSON.stringify(item.id)} pruned.`);
      results.push({ ...item, action: "prune", ok: true });
    } catch (e) {
      ok = false;
      const err = /** @type {Error} */ (e).message || String(e);
      warn(`HA ${item.kind} ${JSON.stringify(item.id)} prune failed: ${err}`);
      results.push({ ...item, action: "prune", ok: false, error: err });
    }
  }
  return { ok, results };
}
