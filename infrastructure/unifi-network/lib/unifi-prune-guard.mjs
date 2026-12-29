/**
 * Shared prune guards for UniFi declared-vs-live sync.
 * Undeclared live items survive unless --prune is set. Built-in / system-managed
 * items (metadata.origin DERIVED or ORCHESTRATED) are never pruned.
 */

/**
 * @param {unknown} row
 * @returns {string}
 */
export function metadataOrigin(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "";
  const meta = /** @type {Record<string, unknown>} */ (row).metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return "";
  const origin = /** @type {Record<string, unknown>} */ (meta).origin;
  return typeof origin === "string" ? origin.trim().toUpperCase() : "";
}

/**
 * Official Integration API metadata.origin values: USER_DEFINED, DERIVED, ORCHESTRATED.
 * DERIVED and ORCHESTRATED are treated as built-in / system-managed.
 *
 * @param {unknown} row
 */
export function isSystemManagedUniFiItem(row) {
  const origin = metadataOrigin(row);
  return origin === "DERIVED" || origin === "ORCHESTRATED";
}

/**
 * @param {object} opts
 * @param {boolean} opts.prune
 * @param {number} opts.declaredCount
 * @param {string} opts.kind label for errors (e.g. "SSID")
 */
export function assertPruneAllowed(opts) {
  if (!opts.prune) return;
  if (!opts.declaredCount) {
    throw new Error(
      `Refusing --prune: declared ${opts.kind} list is empty. Add entries or omit --prune.`,
    );
  }
}

/**
 * @template {{ id: string }} T
 * @param {object} opts
 * @param {boolean} opts.prune
 * @param {T[]} opts.live
 * @param {Set<string>} opts.matchedIds
 * @param {(row: T) => boolean} [opts.isProtected]
 * @returns {T[]}
 */
export function planPruneDeletes(opts) {
  if (!opts.prune) return [];
  const isProtected = opts.isProtected ?? isSystemManagedUniFiItem;
  return opts.live.filter((row) => !opts.matchedIds.has(row.id) && !isProtected(row));
}
