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
    comment: spec.comment ?? hdcManagedRuleComment(spec.groupId),
  };
}

/** Comment written on a rule or legacy group when config does not set one. */
export function hdcManagedRuleComment(groupId) {
  return `hdc-managed group ${groupId}`;
}

/**
 * True when the live comment is the marker hdc writes (`hdc-managed group <id>`,
 * or any comment that starts with `hdc-managed`). A custom group comment is not managed.
 * @param {unknown} comment
 */
export function isHdcManagedHaRuleComment(comment) {
  return String(comment ?? "").trim().startsWith("hdc-managed");
}

/**
 * Optional `provision.ha.prune_rules`: rule ids absent from `provision.ha.groups`
 * that maintain may delete even when they lack the hdc-managed comment.
 * @param {unknown} cfg
 * @returns {string[]}
 */
export function haPruneRuleIdsFromConfig(cfg) {
  const ha = cfg && typeof cfg === "object" ? /** @type {{ provision?: { ha?: { prune_rules?: unknown } } }} */ (cfg).provision?.ha : undefined;
  const raw = ha && typeof ha === "object" ? ha.prune_rules : undefined;
  if (!Array.isArray(raw)) return [];
  /** @type {string[]} */
  const ids = [];
  const seen = new Set();
  for (const item of raw) {
    const id = String(item ?? "").trim();
    if (!id || seen.has(id) || /[\r\n]/.test(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * @param {"rule" | "group"} kind
 * @param {string} id
 */
export function haSkipEmptyMembersMessage(kind, id) {
  return kind === "group" ? `skip group ${id}: no members` : `skip rule ${id}: no members`;
}

/**
 * @param {"rule" | "group"} kind
 * @param {string} id
 */
export function haLeaveUnmanagedMessage(kind, id) {
  return kind === "group" ? `leave unmanaged group ${id}` : `leave unmanaged rule ${id}`;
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
 * Raw id diff. Maintain does not use this for rule prune: `planHaRuleOps` keeps
 * unmarked rules and skips empty member lists.
 * An empty desired set skips unless `pruneWhenEmpty`.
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
      if (haDeleteAlreadyGone(e)) {
        const label = item.kind === "resource" ? "resource" : item.kind;
        log(`HA ${label} ${JSON.stringify(item.id)} already gone.`);
        results.push({ ...item, action: "prune", ok: true, alreadyGone: true });
        continue;
      }
      ok = false;
      const err = /** @type {Error} */ (e).message || String(e);
      warn(`HA ${item.kind} ${JSON.stringify(item.id)} prune failed: ${err}`);
      results.push({ ...item, action: "prune", ok: false, error: err });
    }
  }
  return { ok, results };
}

/**
 * A DELETE that finds nothing is success. PVE 9 deletes a rule when its last resource goes.
 * @param {unknown} err
 */
export function haDeleteAlreadyGone(err) {
  const msg = String(/** @type {{ message?: unknown }} */ (err)?.message ?? err ?? "");
  if (/\b404\b/.test(msg)) return true;
  if (/does not exist|no such|not found|already gone/i.test(msg)) return true;
  const status = /** @type {{ statusCode?: unknown, status?: unknown }} */ (err)?.statusCode
    ?? /** @type {{ status?: unknown }} */ (err)?.status;
  return status === 404;
}

/**
 * Decide skip / leave / ensure / remove for HA rules or legacy groups.
 * An empty member list is never ensured. A live empty configured id is removed when pruning.
 * Ids that are not in `groups` are removed only when the live comment is hdc-managed,
 * or when the id is listed in `pruneRuleIds`. Other live ids are left.
 * @param {object} opts
 * @param {{ id: string, resourceSids?: string[] }[]} opts.groups
 * @param {Record<string, unknown>[]} [opts.liveRows]
 * @param {"rule" | "group"} [opts.idKey]
 * @param {string[]} [opts.pruneRuleIds]
 * @param {boolean} [opts.prune]
 * @returns {{ action: "skip" | "leave" | "ensure" | "remove", id: string, kind: "rule" | "group", message?: string, members?: string[] }[]}
 */
export function planHaRuleOps(opts) {
  const idKey = opts.idKey === "group" ? "group" : "rule";
  const prune = opts.prune !== false;
  const explicit = new Set((opts.pruneRuleIds ?? []).map((s) => String(s).trim()).filter(Boolean));
  /** @type {Map<string, Record<string, unknown>>} */
  const liveById = new Map();
  for (const row of opts.liveRows ?? []) {
    if (!row || typeof row !== "object") continue;
    const id = typeof row[idKey] === "string" ? row[idKey].trim() : "";
    if (id) liveById.set(id, row);
  }

  /** @type {{ action: "skip" | "leave" | "ensure" | "remove", id: string, kind: "rule" | "group", message?: string, members?: string[] }[]} */
  const ops = [];
  const configured = new Set();
  for (const group of opts.groups ?? []) {
    const id = String(group?.id ?? "").trim();
    if (!id) continue;
    configured.add(id);
    const members = (group.resourceSids ?? []).map((s) => String(s).trim()).filter(Boolean);
    if (!members.length) {
      ops.push({
        action: "skip",
        id,
        kind: idKey,
        message: haSkipEmptyMembersMessage(idKey, id),
      });
      if (prune && liveById.has(id)) {
        ops.push({ action: "remove", id, kind: idKey });
      }
      continue;
    }
    ops.push({ action: "ensure", id, kind: idKey, members });
  }

  if (!prune) return ops;

  for (const [id, row] of liveById) {
    if (configured.has(id)) continue;
    const comment = typeof row.comment === "string" ? row.comment : "";
    if (isHdcManagedHaRuleComment(comment) || explicit.has(id)) {
      ops.push({ action: "remove", id, kind: idKey });
      continue;
    }
    ops.push({
      action: "leave",
      id,
      kind: idKey,
      message: haLeaveUnmanagedMessage(idKey, id),
    });
  }
  return ops;
}

/**
 * Resource removals, then rule/group ensures, then rule/group removals.
 * @param {{ kind: string, id: string }[]} resourceRemovals
 * @param {{ action: string, id: string, kind: string }[]} ruleOps
 * @returns {{ phase: "resource-remove" | "ensure" | "rule-remove", kind: string, id: string }[]}
 */
export function sequenceHaClusterMutations(resourceRemovals, ruleOps) {
  return [
    ...(resourceRemovals ?? []).map((item) => ({
      phase: /** @type {const} */ ("resource-remove"),
      kind: item.kind,
      id: item.id,
    })),
    ...(ruleOps ?? [])
      .filter((op) => op.action === "ensure")
      .map((op) => ({
        phase: /** @type {const} */ ("ensure"),
        kind: op.kind,
        id: op.id,
      })),
    ...(ruleOps ?? [])
      .filter((op) => op.action === "remove")
      .map((op) => ({
        phase: /** @type {const} */ ("rule-remove"),
        kind: op.kind,
        id: op.id,
      })),
  ];
}
