/**
 * UniFi Wi-Fi SSID (Integration API wifi broadcasts) plan/apply/query helpers.
 * Official API: /proxy/network/integration/v1/sites/{siteId}/wifi/broadcasts
 */

import {
  cloneJson,
  diffDeclaredFields,
  formatFieldChanges,
  mergeDeclaredFields,
  wifiBroadcastWriteBody,
} from "./unifi-declared-diff.mjs";
import { assertPruneAllowed, isSystemManagedUniFiItem, planPruneDeletes } from "./unifi-prune-guard.mjs";
import { pollReadback, readbackPollOptions } from "./unifi-readback.mjs";
import { passphraseIsSet, redactSecrets, redactSecretValues, safeErrorMessage } from "./unifi-secrets.mjs";

export const SSID_QUERY_FIELDS = [
  "id",
  "name",
  "network",
  "bands",
  "client_isolation",
  "security",
  "pmf",
  "hidden",
  "enabled",
  "passphrase_set",
];

const DISCONNECT_FIELDS = new Set(["security", "bands", "network", "name", "enabled"]);

const SECURITY_TO_API = {
  wpa2: "WPA2_PERSONAL",
  "wpa2-wpa3": "WPA2_WPA3_PERSONAL",
  wpa3: "WPA3_PERSONAL",
};

const API_TO_SECURITY = {
  WPA2_PERSONAL: "wpa2",
  WPA2_WPA3_PERSONAL: "wpa2-wpa3",
  WPA3_PERSONAL: "wpa3",
};

const PMF_TO_API = {
  disabled: null,
  optional: "OPTIONAL",
  required: "REQUIRED",
};

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {unknown} v
 */
function strField(v) {
  return typeof v === "string" ? v.trim() : v !== undefined && v !== null ? String(v).trim() : "";
}

/**
 * @param {string} name
 */
export function ssidNameByteLength(name) {
  return Buffer.byteLength(String(name ?? ""), "utf8");
}

/**
 * @param {unknown} raw
 * @returns {"2.4" | "5" | "6"}
 */
export function normalizeBand(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/ghz$/i, "")
    .trim();
  if (s === "2.4" || s === "2.4g" || s === "2") return "2.4";
  if (s === "5" || s === "5g") return "5";
  if (s === "6" || s === "6g") return "6";
  throw new Error(`unknown band ${JSON.stringify(raw)} (expected 2.4, 5, or 6)`);
}

/**
 * @param {unknown} raw
 */
export function normalizeSecurityMode(raw) {
  const s = strField(raw).toLowerCase().replace(/[/_]/g, "-").replace(/\s+/g, "");
  if (s === "wpa2" || s === "wpa2-personal") return "wpa2";
  if (s === "wpa2-wpa3" || s === "wpa2wpa3" || s === "wpa2-wpa3-transition" || s === "wpa2/wpa3") {
    return "wpa2-wpa3";
  }
  if (s === "wpa3" || s === "wpa3-personal") return "wpa3";
  throw new Error(`unknown security mode ${JSON.stringify(raw)} (expected wpa2, wpa2-wpa3, or wpa3)`);
}

/**
 * @param {unknown} raw
 */
export function normalizePmf(raw) {
  const s = strField(raw).toLowerCase();
  if (s === "disabled" || s === "off" || s === "disable") return "disabled";
  if (s === "optional") return "optional";
  if (s === "required" || s === "mandatory") return "required";
  throw new Error(`unknown PMF mode ${JSON.stringify(raw)} (expected disabled, optional, or required)`);
}

/**
 * @param {unknown} raw
 * @returns {import('./unifi-ssid.mjs').ConfigSsid[]}
 */
export function normalizeSsidConfigList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("ssids must be an array");
  /** @type {ConfigSsid[]} */
  const out = [];
  const ids = new Set();
  const names = new Set();
  for (const item of raw) {
    const entry = normalizeSsidConfigEntry(item);
    if (entry.id) {
      if (ids.has(entry.id)) throw new Error(`Duplicate ssids[].id in config: ${entry.id}`);
      ids.add(entry.id);
    }
    if (entry.name) {
      const key = entry.name;
      if (names.has(key)) throw new Error(`Duplicate ssids[].name in config: ${entry.name}`);
      names.add(key);
    }
    out.push(entry);
  }
  return out;
}

/**
 * @typedef {object} ConfigSsid
 * @property {string} [id]
 * @property {string} [name]
 * @property {string} [network]
 * @property {Array<"2.4"|"5"|"6">} [bands]
 * @property {boolean} [client_isolation]
 * @property {"wpa2"|"wpa2-wpa3"|"wpa3"} [security]
 * @property {"disabled"|"optional"|"required"} [pmf]
 * @property {boolean} [hidden]
 * @property {boolean} [enabled]
 * @property {string} [passphrase_vault_key]
 * @property {boolean} [create]
 */

/**
 * @param {unknown} raw
 * @returns {ConfigSsid}
 */
export function normalizeSsidConfigEntry(raw) {
  if (!isObject(raw)) throw new Error("ssids[] entry must be an object");
  const o = /** @type {Record<string, unknown>} */ (raw);
  /** @type {ConfigSsid} */
  const entry = {};
  const id = strField(o.id);
  if (id) entry.id = id;
  if (o.name !== undefined) {
    const name = strField(o.name);
    if (!name) throw new Error("ssids[].name must be a non-empty string when declared");
    if (ssidNameByteLength(name) > 32) {
      throw new Error(`SSID name exceeds 32 bytes: ${JSON.stringify(name)}`);
    }
    entry.name = name;
  }
  if (o.network !== undefined) {
    const network = strField(o.network);
    if (!network) throw new Error("ssids[].network must be a non-empty name or id when declared");
    entry.network = network;
  }
  if (o.bands !== undefined) {
    if (!Array.isArray(o.bands) || o.bands.length === 0) {
      throw new Error("ssids[].bands must be a non-empty array when declared");
    }
    entry.bands = [...new Set(o.bands.map((b) => normalizeBand(b)))];
  }
  if (o.client_isolation !== undefined) {
    if (typeof o.client_isolation !== "boolean") throw new Error("ssids[].client_isolation must be a boolean");
    entry.client_isolation = o.client_isolation;
  }
  if (o.security !== undefined) entry.security = normalizeSecurityMode(o.security);
  if (o.pmf !== undefined) entry.pmf = normalizePmf(o.pmf);
  if (o.hidden !== undefined) {
    if (typeof o.hidden !== "boolean") throw new Error("ssids[].hidden must be a boolean");
    entry.hidden = o.hidden;
  }
  if (o.enabled !== undefined) {
    if (typeof o.enabled !== "boolean") throw new Error("ssids[].enabled must be a boolean");
    entry.enabled = o.enabled;
  }
  const vaultKey = strField(o.passphrase_vault_key);
  if (vaultKey) entry.passphrase_vault_key = vaultKey;
  if (o.create !== undefined) {
    if (typeof o.create !== "boolean") throw new Error("ssids[].create must be a boolean");
    entry.create = o.create;
  }
  if (!entry.id && !entry.name) {
    throw new Error("ssids[] entry needs id or name");
  }
  return entry;
}

/**
 * @param {Record<string, unknown>} detail
 */
export function liveSsidView(detail) {
  const security =
    detail.securityConfiguration && isObject(detail.securityConfiguration)
      ? /** @type {Record<string, unknown>} */ (detail.securityConfiguration)
      : {};
  const apiType = strField(security.type);
  const securityMode = API_TO_SECURITY[apiType] ?? apiType.toLowerCase();
  let pmf = "disabled";
  if (security.pmfMode === "REQUIRED") pmf = "required";
  else if (security.pmfMode === "OPTIONAL") pmf = "optional";
  else if (apiType === "WPA3_PERSONAL" && security.pmfMode === undefined) {
    // Official WPA3_PERSONAL schema has no pmfMode; absent means the controller treats PMF as required.
    pmf = "required";
  } else pmf = "disabled";

  const bands = Array.isArray(detail.broadcastingFrequenciesGHz)
    ? detail.broadcastingFrequenciesGHz.map((n) => String(n))
    : [];

  const networkRef =
    detail.network && isObject(detail.network) ? /** @type {Record<string, unknown>} */ (detail.network) : null;
  const networkId =
    networkRef && typeof networkRef.networkId === "string"
      ? networkRef.networkId
      : networkRef && networkRef.type === "NATIVE"
        ? "NATIVE"
        : "";

  return {
    id: strField(detail.id),
    name: strField(detail.name),
    network: networkId,
    bands,
    client_isolation: detail.clientIsolationEnabled === true,
    security: securityMode,
    pmf,
    hidden: detail.hideName === true,
    enabled: detail.enabled !== false,
    passphrase_set: passphraseIsSet(security) ? "yes" : "no",
    type: strField(detail.type) || "STANDARD",
    origin:
      detail.metadata && isObject(detail.metadata)
        ? strField(/** @type {Record<string, unknown>} */ (detail.metadata).origin)
        : "",
  };
}

/**
 * Query record: declared fields only, passphrase as yes/no.
 * @param {Record<string, unknown>} detail
 * @param {Map<string, string>} [networkNames]
 */
export function ssidQueryRecord(detail, networkNames = new Map()) {
  const view = liveSsidView(detail);
  const networkName = view.network && networkNames.has(view.network) ? networkNames.get(view.network) : view.network;
  return {
    id: view.id,
    name: view.name,
    network: networkName || view.network || null,
    network_id: view.network || null,
    bands: view.bands,
    client_isolation: view.client_isolation,
    security: view.security,
    pmf: view.pmf,
    hidden: view.hidden,
    enabled: view.enabled,
    passphrase_set: view.passphrase_set,
  };
}

/**
 * @param {ReturnType<typeof liveSsidView>} merged
 */
export function validateSsidCombinations(merged) {
  if (!merged.bands.length) {
    throw new Error(`SSID ${merged.name || merged.id}: bands list is empty`);
  }
  for (const b of merged.bands) {
    if (b !== "2.4" && b !== "5" && b !== "6") {
      throw new Error(`SSID ${merged.name || merged.id}: unknown band ${JSON.stringify(b)}`);
    }
  }
  if (ssidNameByteLength(merged.name) > 32) {
    throw new Error(`SSID ${merged.name || merged.id}: name exceeds 32 bytes`);
  }
  if (merged.security === "wpa3" && merged.pmf !== "required") {
    throw new Error(
      `SSID ${merged.name || merged.id}: WPA3 needs PMF required (live/merged pmf is ${merged.pmf})`,
    );
  }
  if (merged.security === "wpa2-wpa3" && merged.pmf !== "optional" && merged.pmf !== "required") {
    throw new Error(
      `SSID ${merged.name || merged.id}: WPA2/WPA3 transition needs PMF optional or required (live/merged pmf is ${merged.pmf})`,
    );
  }
  if (merged.bands.includes("6") && merged.security !== "wpa3") {
    throw new Error(
      `SSID ${merged.name || merged.id}: 6 GHz needs WPA3 (live/merged security is ${merged.security})`,
    );
  }
}

/**
 * @param {string} ref
 * @param {{ id: string; name: string }[]} networks
 */
export function resolveNetworkRef(ref, networks) {
  const want = strField(ref);
  if (!want) throw new Error("network reference is empty");
  const byId = networks.filter((n) => n.id === want);
  if (byId.length === 1) return byId[0];
  const byName = networks.filter((n) => n.name === want);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`network name ${JSON.stringify(want)} is not unique`);
  throw new Error(`network ${JSON.stringify(want)} was not found`);
}

/**
 * @param {Record<string, unknown>} live
 * @param {ConfigSsid} declared
 * @param {{ id: string; name: string }[]} networks
 * @param {string | null} passphrase
 */
export function mergeDeclaredSsid(live, declared, networks, passphrase) {
  /** @type {Record<string, unknown>} */
  const overlay = {};
  if (declared.name !== undefined) overlay.name = declared.name;
  if (declared.enabled !== undefined) overlay.enabled = declared.enabled;
  if (declared.hidden !== undefined) overlay.hideName = declared.hidden;
  if (declared.client_isolation !== undefined) overlay.clientIsolationEnabled = declared.client_isolation;
  if (declared.bands !== undefined) {
    overlay.broadcastingFrequenciesGHz = declared.bands.map((b) => (b === "2.4" ? 2.4 : Number(b)));
  }
  if (declared.network !== undefined) {
    const net = resolveNetworkRef(declared.network, networks);
    overlay.network = { type: "SPECIFIC", networkId: net.id };
  }

  const liveSec =
    live.securityConfiguration && isObject(live.securityConfiguration)
      ? /** @type {Record<string, unknown>} */ (cloneJson(live.securityConfiguration))
      : { type: "WPA2_PERSONAL" };

  if (declared.security !== undefined) {
    liveSec.type = SECURITY_TO_API[declared.security];
  }
  if (declared.pmf !== undefined) {
    if (declared.pmf === "disabled") {
      liveSec.pmfMode = null;
    } else {
      liveSec.pmfMode = PMF_TO_API[declared.pmf];
    }
  }
  if (passphrase !== null) {
    liveSec.passphrase = passphrase;
  }
  if (liveSec.type === "WPA3_PERSONAL" || liveSec.type === "WPA2_WPA3_PERSONAL") {
    if (!liveSec.saeConfiguration) {
      liveSec.saeConfiguration = { anticloggingThresholdSeconds: 1, syncTimeSeconds: 1 };
    }
    if (liveSec.wpa3FastRoamingEnabled === undefined) liveSec.wpa3FastRoamingEnabled = false;
  }
  overlay.securityConfiguration = liveSec;
  return mergeDeclaredFields(live, overlay);
}

/**
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown>} merged
 * @param {boolean} passphraseWillChange
 */
export function ssidFieldDiff(live, merged, passphraseWillChange) {
  const before = liveSsidView(live);
  const after = liveSsidView(merged);
  const changes = diffDeclaredFields(
    { ...before, passphraseWillChange: false },
    { ...after, passphraseWillChange },
    ["name", "network", "client_isolation", "security", "pmf", "hidden", "enabled", "passphrase"],
  );
  if (!bandsEqual(before.bands, after.bands)) {
    changes.push({ field: "bands", from: before.bands, to: after.bands });
  }
  return changes.filter((c) => c.field !== "passphrase" || passphraseWillChange || c.to === "unchanged");
}

/**
 * Band membership ignores order. 5 and "5" are the same band.
 * @param {unknown} left
 * @param {unknown} right
 */
export function bandsEqual(left, right) {
  const a = bandKeys(left);
  const b = bandKeys(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * @param {unknown} bands
 */
function bandKeys(bands) {
  if (!Array.isArray(bands)) return [];
  return bands
    .map((band) => {
      try {
        return normalizeBand(band);
      } catch {
        return String(band ?? "").trim();
      }
    })
    .sort();
}

/**
 * @param {import('./unifi-declared-diff.mjs').FieldChange[]} changes
 */
export function disconnectWarning(changes) {
  const hit = changes.filter((c) => DISCONNECT_FIELDS.has(c.field) || (c.field === "enabled" && c.to === false));
  if (!hit.length) return "";
  const fields = hit.map((c) => c.field).join(", ");
  return `change may disconnect clients (${fields}); connected client count is not available from the Integration API client schema`;
}

/**
 * @param {ConfigSsid} declared
 * @param {Record<string, unknown>[]} liveDetails
 */
export function matchLiveSsid(declared, liveDetails) {
  if (declared.id) {
    const found = liveDetails.filter((row) => strField(row.id) === declared.id);
    if (found.length > 1) throw new Error(`Duplicate live SSID id ${declared.id}`);
    if (!found.length) {
      throw new Error(`Declared SSID id ${declared.id} does not exist live; refusing to create`);
    }
    return found[0];
  }
  const name = declared.name ?? "";
  const found = liveDetails.filter((row) => strField(row.name) === name);
  if (found.length > 1) throw new Error(`SSID name ${JSON.stringify(name)} is not unique on the controller`);
  if (found.length === 1) return found[0];
  if (declared.create === true) return null;
  throw new Error(
    `No live SSID named ${JSON.stringify(name)}; set create: true to create, or fix the name`,
  );
}

/**
 * @param {string} passphrase
 * @param {string} vaultKey
 */
export function assertPassphraseLength(passphrase, vaultKey) {
  const n = String(passphrase ?? "").length;
  if (n < 8 || n > 63) {
    throw new Error(`Vault key ${vaultKey} passphrase must be 8-63 characters`);
  }
}

/**
 * @param {object} opts
 * @param {ConfigSsid[]} opts.declared
 * @param {Record<string, unknown>[]} opts.liveDetails
 * @param {{ id: string; name: string }[]} opts.networks
 * @param {boolean} opts.prune
 * @param {string[]} [opts.ssidFilters]
 * @param {(key: string) => Promise<string>} opts.readVaultKey
 */
export async function planSsidSync(opts) {
  const declaredAll = opts.declared;
  const filters = (opts.ssidFilters ?? []).map((s) => strField(s)).filter(Boolean);
  let declared = declaredAll;
  if (filters.length) {
    declared = declaredAll.filter((d) => filters.includes(d.id ?? "") || filters.includes(d.name ?? ""));
    for (const f of filters) {
      const hitDecl = declaredAll.some((d) => d.id === f || d.name === f);
      const hitLive = opts.liveDetails.some((row) => strField(row.id) === f || strField(row.name) === f);
      if (!hitDecl && !hitLive) {
        throw new Error(`--ssid ${JSON.stringify(f)} matched nothing`);
      }
    }
    if (!declared.length) {
      throw new Error(`--ssid filter matched no declared SSID`);
    }
  }

  assertPruneAllowed({ prune: opts.prune && !filters.length, declaredCount: declaredAll.length, kind: "SSID" });
  if (opts.prune && !declaredAll.length) {
    throw new Error("Refusing --prune: declared SSID list is empty. Add entries or omit --prune.");
  }

  /** @type {Map<string, string>} */
  const vaultCache = new Map();
  async function passphraseFor(entry) {
    if (!entry.passphrase_vault_key) return null;
    if (vaultCache.has(entry.passphrase_vault_key)) return vaultCache.get(entry.passphrase_vault_key) ?? "";
    const value = await opts.readVaultKey(entry.passphrase_vault_key);
    if (!value) {
      throw new Error(`Vault key ${entry.passphrase_vault_key} is missing or empty`);
    }
    assertPassphraseLength(value, entry.passphrase_vault_key);
    vaultCache.set(entry.passphrase_vault_key, value);
    return value;
  }

  /** @type {object[]} */
  const create = [];
  /** @type {object[]} */
  const update = [];
  /** @type {object[]} */
  const unchanged = [];
  /** @type {Set<string>} */
  const matchedIds = new Set();

  for (const entry of declared) {
    const live = matchLiveSsid(entry, opts.liveDetails);
    const passphrase = await passphraseFor(entry);
    if (!live) {
      if (!entry.passphrase_vault_key) {
        throw new Error(`Create of SSID ${JSON.stringify(entry.name)} requires passphrase_vault_key`);
      }
      if (!entry.name) throw new Error("Create requires ssids[].name");
      if (!entry.network) throw new Error(`Create of SSID ${JSON.stringify(entry.name)} requires network`);
      if (!entry.bands) throw new Error(`Create of SSID ${JSON.stringify(entry.name)} requires bands`);
      if (!entry.security) throw new Error(`Create of SSID ${JSON.stringify(entry.name)} requires security`);
      const createdLive = defaultCreateBroadcast(entry, opts.networks, passphrase ?? "");
      const view = liveSsidView(createdLive);
      validateSsidCombinations(view);
      create.push({ declared: entry, body: wifiBroadcastWriteBody(createdLive), view });
      continue;
    }
    matchedIds.add(strField(live.id));
    const livePass =
      live.securityConfiguration && isObject(live.securityConfiguration)
        ? strField(/** @type {Record<string, unknown>} */ (live.securityConfiguration).passphrase)
        : "";
    let passphraseWillChange = false;
    if (passphrase !== null) {
      passphraseWillChange = !livePass || livePass !== passphrase;
    }
    if (!livePass && passphrase === null) {
      // Keep going for planning; apply will fail if a write is required and passphrase cannot be preserved.
    }
    const merged = mergeDeclaredSsid(live, entry, opts.networks, passphraseWillChange ? passphrase : null);
    if (passphrase !== null && !passphraseWillChange && livePass) {
      /** @type {Record<string, unknown>} */ (merged.securityConfiguration).passphrase = livePass;
    }
    const mergedView = liveSsidView(merged);
    try {
      validateSsidCombinations(mergedView);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`${msg}. Declared fields did not override the conflicting live value.`);
    }
    const changes = ssidFieldDiff(live, merged, passphraseWillChange).filter(
      (c) => !(c.field === "passphrase" && c.to === "unchanged"),
    );
    const item = {
      declared: entry,
      live,
      merged,
      body: wifiBroadcastWriteBody(merged),
      changes,
      warning: disconnectWarning(changes),
      passphraseWillChange,
      needsPassphrasePreserve: !livePass && passphrase === null,
    };
    if (!changes.length) unchanged.push(item);
    else {
      if (item.needsPassphrasePreserve) {
        throw new Error(
          `SSID ${strField(live.id)}: cannot preserve live passphrase because the controller did not return it; declare passphrase_vault_key`,
        );
      }
      update.push(item);
    }
  }

  const pruneLive = opts.liveDetails
    .map((row) => ({ ...row, id: strField(row.id) }))
    .filter((row) => row.id);
  const deletes =
    opts.prune && !filters.length
      ? planPruneDeletes({
          prune: true,
          live: pruneLive,
          matchedIds,
          isProtected: isSystemManagedUniFiItem,
        })
      : [];

  return {
    create,
    update,
    unchanged,
    delete: deletes,
    summary: {
      create: create.length,
      update: update.length,
      delete: deletes.length,
      unchanged: unchanged.length,
    },
  };
}

/**
 * Create defaults for required STANDARD Integration API fields that config does not declare.
 * Boolean defaults other than enabled/hideName/clientIsolationEnabled are unconfirmed on a live controller.
 *
 * @param {ConfigSsid} entry
 * @param {{ id: string; name: string }[]} networks
 * @param {string} passphrase
 */
export function defaultCreateBroadcast(entry, networks, passphrase) {
  const net = resolveNetworkRef(entry.network ?? "", networks);
  const security = entry.security ?? "wpa2";
  const pmf = entry.pmf ?? (security === "wpa3" ? "required" : security === "wpa2-wpa3" ? "optional" : "disabled");
  /** @type {Record<string, unknown>} */
  const securityConfiguration = {
    type: SECURITY_TO_API[security],
    passphrase,
  };
  if (security !== "wpa3") {
    securityConfiguration.pmfMode = pmf === "disabled" ? null : PMF_TO_API[pmf];
  }
  if (security !== "wpa2") {
    securityConfiguration.saeConfiguration = {
      anticloggingThresholdSeconds: 1,
      syncTimeSeconds: 1,
    };
    securityConfiguration.wpa3FastRoamingEnabled = false;
  }
  return {
    type: "STANDARD",
    name: entry.name,
    enabled: entry.enabled !== false,
    hideName: entry.hidden === true,
    clientIsolationEnabled: entry.client_isolation === true,
    broadcastingFrequenciesGHz: (entry.bands ?? []).map((b) => (b === "2.4" ? 2.4 : Number(b))),
    network: { type: "SPECIFIC", networkId: net.id },
    securityConfiguration,
    advertiseDeviceName: false,
    arpProxyEnabled: false,
    bandSteeringEnabled: false,
    bssTransitionEnabled: false,
    channel2gLockedTo6: false,
    dtimPeriod2gLockedTo3: false,
    mloEnabled: false,
    multicastToUnicastConversionEnabled: false,
    uapsdEnabled: true,
  };
}

/**
 * @param {Record<string, unknown>} live
 * @param {ConfigSsid} declared
 * @param {{ id: string; name: string }[]} networks
 */
export function readbackDeclaredFields(live, declared, networks) {
  const view = liveSsidView(live);
  /** @type {string[]} */
  const mismatches = [];
  if (declared.name !== undefined && view.name !== declared.name) mismatches.push("name");
  if (declared.enabled !== undefined && view.enabled !== declared.enabled) mismatches.push("enabled");
  if (declared.hidden !== undefined && view.hidden !== declared.hidden) mismatches.push("hidden");
  if (declared.client_isolation !== undefined && view.client_isolation !== declared.client_isolation) {
    mismatches.push("client_isolation");
  }
  if (declared.security !== undefined && view.security !== declared.security) mismatches.push("security");
  if (declared.pmf !== undefined && view.pmf !== declared.pmf) mismatches.push("pmf");
  if (declared.bands !== undefined && !bandsEqual(view.bands, declared.bands)) mismatches.push("bands");
  if (declared.network !== undefined) {
    const net = resolveNetworkRef(declared.network, networks);
    if (view.network !== net.id) mismatches.push("network");
  }
  if (declared.passphrase_vault_key && view.passphrase_set !== "yes") mismatches.push("passphrase");
  return mismatches;
}

/**
 * @param {object} api
 * @param {Awaited<ReturnType<typeof planSsidSync>>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void; networks: { id: string; name: string }[]; readbackDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> }} opts
 */
export async function applySsidSync(api, plan, opts) {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  /** @type {{ action: string; id: string; name: string; ok: boolean; error?: string }[]} */
  const results = [];
  /** @type {string[]} */
  const applied = [];

  /** @type {string[]} */
  const secrets = [];
  for (const item of [...plan.update, ...plan.create]) {
    const sec = item.body?.securityConfiguration ?? item.merged?.securityConfiguration;
    if (sec && typeof sec === "object" && typeof sec.passphrase === "string") secrets.push(sec.passphrase);
  }
  const safeLog = (line) => log(redactSecretValues(String(line), secrets));

  const fail = (action, id, name, error) => {
    results.push({ action, id, name, ok: false, error: redactSecretValues(String(error), secrets) });
    return { ok: false, results, applied, stopped: true };
  };

  for (const item of plan.update) {
    const id = strField(item.live.id);
    const name = strField(item.merged.name) || strField(item.live.name);
    safeLog(`SSID ${id} ${JSON.stringify(name)}:`);
    for (const line of formatFieldChanges(item.changes)) safeLog(line);
    if (item.warning) safeLog(`WARN: ${item.warning}`);
    if (item.needsPassphrasePreserve) {
      return fail(
        "update",
        id,
        name,
        "cannot preserve live passphrase because the controller did not return it; declare passphrase_vault_key",
      );
    }
    try {
      if (dryRun) {
        safeLog(`dry-run: would update SSID ${id}`);
      } else {
        await api.updateBroadcast(id, item.body);
        applied.push(`update ${id}`);
        const polled = await pollReadback({
          ...readbackPollOptions(opts),
          read: () => api.getBroadcast(id),
          problem: (back) => {
            const mismatches = readbackDeclaredFields(back, item.declared, opts.networks);
            return mismatches.length ? `readback mismatch: ${mismatches.join(", ")}` : "";
          },
        });
        if (!polled.ok) {
          safeLog(`applied, readback not confirmed: update ${id}`);
          return fail("update", id, name, `${polled.error}; applied, readback not confirmed`);
        }
        safeLog(`updated SSID ${id}`);
      }
      results.push({ action: "update", id, name, ok: true });
    } catch (e) {
      return fail("update", id, name, safeErrorMessage(e, secrets));
    }
  }

  for (const item of plan.create) {
    const name = strField(item.declared.name);
    safeLog(`SSID (create) ${JSON.stringify(name)}:`);
    safeLog(`  create: true`);
    try {
      if (dryRun) {
        safeLog(`dry-run: would create SSID ${JSON.stringify(name)}`);
        results.push({ action: "create", id: "", name, ok: true });
      } else {
        const created = await api.createBroadcast(item.body);
        const id = strField(created && typeof created === "object" ? created.id : "");
        if (!id) return fail("create", "", name, "create returned no id");
        applied.push(`create ${id}`);
        const polled = await pollReadback({
          ...readbackPollOptions(opts),
          read: () => api.getBroadcast(id),
          problem: (back) => {
            const mismatches = readbackDeclaredFields(back, item.declared, opts.networks);
            return mismatches.length ? `readback mismatch: ${mismatches.join(", ")}` : "";
          },
        });
        if (!polled.ok) {
          safeLog(`applied, readback not confirmed: create ${id}`);
          return fail("create", id, name, `${polled.error}; applied, readback not confirmed`);
        }
        safeLog(`created SSID ${id}`);
        results.push({ action: "create", id, name, ok: true });
      }
    } catch (e) {
      return fail("create", "", name, safeErrorMessage(e, secrets));
    }
  }

  for (const row of plan.delete) {
    const id = strField(row.id);
    const name = strField(row.name);
    safeLog(`SSID ${id} ${JSON.stringify(name)}: would delete (prune)`);
    try {
      if (dryRun) {
        safeLog(`dry-run: would delete SSID ${id}`);
      } else {
        await api.deleteBroadcast(id);
        safeLog(`deleted SSID ${id}`);
        applied.push(`delete ${id}`);
      }
      results.push({ action: "delete", id, name, ok: true });
    } catch (e) {
      return fail("delete", id, name, safeErrorMessage(e, secrets));
    }
  }

  for (const item of plan.unchanged) {
    const id = strField(item.live.id);
    const name = strField(item.live.name);
    safeLog(`SSID ${id} ${JSON.stringify(name)}: unchanged`);
    results.push({ action: "unchanged", id, name, ok: true });
  }

  return { ok: true, results, applied, stopped: false };
}

/**
 * @param {Record<string, unknown>} detail
 */
export function formatSsidQueryBlock(detail, networkNames = new Map()) {
  const rec = ssidQueryRecord(detail, networkNames);
  return [
    `— ${rec.name} (${rec.enabled ? "enabled" : "disabled"})`,
    `  id: ${rec.id}`,
    `  network: ${rec.network ?? ""} (${rec.network_id ?? ""})`,
    `  bands: ${(rec.bands || []).join(", ")}`,
    `  client_isolation: ${rec.client_isolation}`,
    `  security: ${rec.security}`,
    `  pmf: ${rec.pmf}`,
    `  hidden: ${rec.hidden}`,
    `  enabled: ${rec.enabled}`,
    `  passphrase_set: ${rec.passphrase_set}`,
    "",
  ].join("\n");
}

/**
 * Strip secrets from any SSID payload before logs or stdout.
 * @param {unknown} value
 */
export function sanitizeSsidPayload(value) {
  return redactSecrets(value);
}
