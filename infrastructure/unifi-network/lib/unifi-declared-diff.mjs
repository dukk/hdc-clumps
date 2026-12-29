/**
 * Declared-field merge and field-by-field diffs for UniFi objects.
 * PUT bodies start from the live object so undeclared and unknown keys survive.
 */

import { SECRET_KEY_RE, redactSecrets } from "./unifi-secrets.mjs";

/**
 * Deep clone JSON-compatible values.
 * @param {unknown} value
 */
export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
export function jsonEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Overlay declared keys onto a clone of the live object. Nested objects merge
 * one level of declared keys; arrays and scalars replace.
 *
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown>} declared
 * @returns {Record<string, unknown>}
 */
export function mergeDeclaredFields(live, declared) {
  const out = /** @type {Record<string, unknown>} */ (cloneJson(live) ?? {});
  for (const [key, value] of Object.entries(declared)) {
    if (value === undefined) continue;
    const prev = out[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      prev &&
      typeof prev === "object" &&
      !Array.isArray(prev)
    ) {
      out[key] = mergeDeclaredFields(
        /** @type {Record<string, unknown>} */ (prev),
        /** @type {Record<string, unknown>} */ (value),
      );
      continue;
    }
    out[key] = cloneJson(value);
  }
  return out;
}

/**
 * @typedef {object} FieldChange
 * @property {string} field
 * @property {unknown} from
 * @property {unknown} to
 */

/**
 * Compare declared paths on old vs new views. Secret fields become
 * "will change" / "unchanged" and never include values.
 *
 * @param {Record<string, unknown>} before
 * @param {Record<string, unknown>} after
 * @param {string[]} fields
 * @returns {FieldChange[]}
 */
export function diffDeclaredFields(before, after, fields) {
  /** @type {FieldChange[]} */
  const changes = [];
  for (const field of fields) {
    const from = before[field];
    const to = after[field];
    if (SECRET_KEY_RE.test(field) || field === "passphrase") {
      const changed = Boolean(after.passphraseWillChange);
      changes.push({
        field: "passphrase",
        from: "unchanged",
        to: changed ? "will change" : "unchanged",
      });
      continue;
    }
    if (!jsonEqual(from, to)) {
      changes.push({ field, from, to });
    }
  }
  return changes;
}

/**
 * @param {FieldChange[]} changes
 * @returns {string[]}
 */
export function formatFieldChanges(changes) {
  return changes.map((c) => {
    if (c.field === "passphrase") {
      return `  passphrase: ${c.to}`;
    }
    return `  ${c.field}: ${formatDiffValue(c.from)} → ${formatDiffValue(c.to)}`;
  });
}

/**
 * @param {unknown} value
 */
export function formatDiffValue(value) {
  if (value === undefined) return "(unset)";
  if (typeof value === "string") return JSON.stringify(value);
  return JSON.stringify(redactSecrets(value));
}

/**
 * Strip read-only Integration API fields before PUT/POST.
 * @param {Record<string, unknown>} detail
 */
export function wifiBroadcastWriteBody(detail) {
  const body = /** @type {Record<string, unknown>} */ (cloneJson(detail) ?? {});
  delete body.id;
  delete body.metadata;
  return body;
}
