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
 * Rules (or legacy groups) whose id is not in config.
 * An empty desired set does not prune: that would delete every rule when config has no groups.
 * @param {Record<string, unknown>[]} rows
 * @param {string} idKey `rule` or `group`
 * @param {Set<string>} desiredIds
 * @returns {{ skip: boolean, reason?: string, stale: { id: string, row: Record<string, unknown> }[] }}
 */
export function planHaIdPrune(rows, idKey, desiredIds) {
  if (!desiredIds || desiredIds.size === 0) {
    return {
      skip: true,
      reason: "no HA groups in config — not pruning rules",
      stale: [],
    };
  }
  /** @type {{ id: string, row: Record<string, unknown> }[]} */
  const stale = [];
  for (const row of rows) {
    const id = typeof row[idKey] === "string" ? String(row[idKey]).trim() : "";
    if (!id || desiredIds.has(id)) continue;
    stale.push({ id, row });
  }
  return { skip: false, stale };
}
