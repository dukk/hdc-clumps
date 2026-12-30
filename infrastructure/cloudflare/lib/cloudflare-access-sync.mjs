import {
  accessAppInZone,
  canonicalizeAccessCidr,
  managedIdFromName,
  managedAccessName,
} from "./cloudflare-access-config.mjs";

/** @typedef {import('./cloudflare-access-config.mjs').ConfigAccessApp} ConfigAccessApp */
/** @typedef {import('./cloudflare-access-config.mjs').ConfigAccessIdp} ConfigAccessIdp */
/** @typedef {import('./cloudflare-access-config.mjs').ConfigAccessPolicy} ConfigAccessPolicy */

/**
 * @typedef {object} LiveIdp
 * @property {string} id
 * @property {string} type
 * @property {string} name
 */
/**
 * @typedef {object} LivePolicy
 * @property {string} id
 * @property {string} name
 * @property {string} decision
 * @property {unknown[]} include
 */
/**
 * @typedef {object} LiveApp
 * @property {string} id
 * @property {string} name
 * @property {string} domain
 * @property {string} [aud]
 * @property {string} [session_duration]
 * @property {string[]} [allowed_idps]
 * @property {boolean} [app_launcher_visible]
 * @property {boolean} [auto_redirect_to_identity]
 * @property {{ id?: string; precedence?: number }[]} [policies]
 * @property {{ type?: string; uri?: string }[]} [destinations]
 */

/**
 * @param {ConfigAccessPolicy} policy
 */
export function policyIncludeBody(policy) {
  /** @type {Record<string, unknown>[]} */
  const include = [];
  if (policy.everyone) include.push({ everyone: {} });
  for (const email of policy.emails) include.push({ email: { email } });
  for (const cidr of policy.ip_ranges ?? []) include.push({ ip: { ip: cidr } });
  return include;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function liveIpCidr(value) {
  if (typeof value === "string" && value.trim()) {
    try {
      return canonicalizeAccessCidr(value);
    } catch {
      return value.trim().toLowerCase();
    }
  }
  if (value && typeof value === "object") {
    const ip = /** @type {{ ip?: unknown }} */ (value).ip;
    if (typeof ip === "string" && ip.trim()) return liveIpCidr(ip);
  }
  return "";
}

/**
 * @param {unknown} include
 */
export function normalizeLiveInclude(include) {
  const rows = Array.isArray(include) ? include : [];
  let everyone = false;
  /** @type {string[]} */
  const emails = [];
  /** @type {string[]} */
  const ip_ranges = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = /** @type {Record<string, unknown>} */ (row);
    if (r.everyone && typeof r.everyone === "object") everyone = true;
    if (r.email && typeof r.email === "object") {
      const email = /** @type {{ email?: string }} */ (r.email).email;
      if (typeof email === "string" && email.trim()) emails.push(email.trim().toLowerCase());
    }
    if (r.ip !== undefined) {
      const cidr = liveIpCidr(r.ip);
      if (cidr) ip_ranges.push(cidr);
    }
  }
  emails.sort();
  ip_ranges.sort();
  return { everyone, emails, ip_ranges: [...new Set(ip_ranges)] };
}

/**
 * @param {string[]} a
 * @param {string[]} b
 */
function sameSortedStrings(a, b) {
  if (a.length !== b.length) return false;
  return a.every((value, i) => value === b[i]);
}

/**
 * @param {ConfigAccessPolicy} desired
 * @param {LivePolicy} live
 */
export function policyNeedsUpdate(desired, live) {
  if (String(live.decision ?? "").toLowerCase() !== desired.decision) return true;
  if (String(live.name ?? "") !== desired.name) return true;
  const liveInc = normalizeLiveInclude(live.include);
  if (liveInc.everyone !== desired.everyone) return true;
  const wantEmails = [...desired.emails].sort();
  if (!sameSortedStrings(wantEmails, liveInc.emails)) return true;
  const wantIps = [...(desired.ip_ranges ?? [])].sort();
  return !sameSortedStrings(wantIps, liveInc.ip_ranges);
}

/**
 * @param {LiveApp} live
 */
export function normalizeAccessUri(uri) {
  return String(uri ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");
}

/**
 * @param {LiveApp} live
 * @returns {string[]}
 */
export function liveAppDestinations(live) {
  const dest = Array.isArray(live.destinations) ? live.destinations : [];
  const uris = dest.map((d) => normalizeAccessUri(d?.uri)).filter(Boolean);
  if (uris.length) return [...new Set(uris)].sort();
  const domain = normalizeAccessUri(live.domain);
  return domain ? [domain] : [];
}

/**
 * @param {LiveApp} live
 */
export function liveAppUri(live) {
  return liveAppDestinations(live).join(",");
}

/**
 * @param {unknown} idp
 */
function liveIdpId(idp) {
  if (typeof idp === "string") return idp;
  if (idp && typeof idp === "object" && typeof (/** @type {{ id?: string }} */ (idp).id) === "string") {
    return /** @type {{ id: string }} */ (idp).id;
  }
  return "";
}

/**
 * @param {ConfigAccessApp} desired
 * @param {LiveApp} live
 * @param {Map<string, string>} idpIdByRef resolved Cloudflare IdP ids
 * @param {Map<string, string>} policyIdByKey `${appId}/${policyId}` → live policy id
 */
export function appNeedsUpdate(desired, live, idpIdByRef, policyIdByKey) {
  if (String(live.name ?? "") !== desired.name) return true;
  const wantUris = [...new Set(desired.destinations.map((uri) => normalizeAccessUri(uri)).filter(Boolean))].sort();
  const liveUris = liveAppDestinations(live);
  if (wantUris.length !== liveUris.length || wantUris.some((uri, i) => uri !== liveUris[i])) return true;
  if (String(live.session_duration ?? "24h") !== desired.session_duration) return true;
  if (Boolean(live.app_launcher_visible) !== desired.app_launcher_visible) return true;
  if (Boolean(live.auto_redirect_to_identity) !== desired.auto_redirect_to_identity) return true;
  const wantIdps = desired.allowed_idp_ids
    .map((ref) => idpIdByRef.get(ref) ?? ref)
    .filter(Boolean)
    .sort();
  const liveIdps = Array.isArray(live.allowed_idps)
    ? live.allowed_idps.map(liveIdpId).filter(Boolean).sort()
    : [];
  if (wantIdps.length) {
    if (wantIdps.length !== liveIdps.length || wantIdps.some((id, i) => id !== liveIdps[i])) return true;
  }
  const livePolicies = (Array.isArray(live.policies) ? live.policies : [])
    .map((row, index) => ({
      id: String(row?.id ?? ""),
      precedence: Number(row?.precedence ?? index + 1),
    }))
    .sort((a, b) => a.precedence - b.precedence || a.id.localeCompare(b.id));
  if (livePolicies.length !== desired.policies.length) return true;
  const ordered = [...desired.policies].sort((a, b) => a.precedence - b.precedence);
  for (let i = 0; i < ordered.length; i++) {
    const wantId = policyIdByKey.get(`${desired.id}/${ordered[i].id}`);
    const liveRow = livePolicies[i];
    if (!wantId || liveRow.id !== wantId) return true;
    if (liveRow.precedence !== ordered[i].precedence) return true;
  }
  return false;
}

/**
 * @param {object} opts
 * @param {ConfigAccessIdp[]} opts.desiredIdps
 * @param {ConfigAccessApp[]} opts.desiredApps
 * @param {LiveIdp[]} opts.liveIdps
 * @param {LivePolicy[]} opts.livePolicies
 * @param {LiveApp[]} opts.liveApps
 * @param {boolean} [opts.prune]
 * @param {string | null} [opts.zoneName]
 */
export function planAccessSync(opts) {
  const prune = Boolean(opts.prune);
  const zoneName = opts.zoneName ?? null;
  const desiredApps = opts.desiredApps.filter((a) => accessAppInZone(a, zoneName));

  /** @type {{ key: string; desired: ConfigAccessIdp }[]} */
  const idpCreate = [];
  /** @type {string[]} */
  const idpUnchanged = [];
  /** @type {Map<string, string>} */
  const idpIdByRef = new Map();

  for (const idp of opts.desiredIdps) {
    const live =
      opts.liveIdps.find((l) => l.type === idp.type && l.name === idp.name) ??
      opts.liveIdps.find((l) => l.type === idp.type);
    if (!live) {
      idpCreate.push({ key: idp.id, desired: idp });
    } else {
      idpIdByRef.set(idp.id, live.id);
      idpUnchanged.push(idp.id);
    }
  }

  const managedLivePolicies = opts.livePolicies.filter((p) => managedIdFromName(p.name));
  const managedLiveApps = opts.liveApps.filter((a) => managedIdFromName(a.name));
  const unmanagedApps = opts.liveApps.filter((a) => !managedIdFromName(a.name));

  for (const app of desiredApps) {
    const clash = unmanagedApps.find((u) => {
      const uri = liveAppUri(u);
      return app.destinations.some((d) => uri === d || uri.split(",").includes(d));
    });
    if (clash) {
      throw new Error(
        `Access destination ${app.uri} is already used by unmanaged app ${JSON.stringify(clash.name)}; refusing to take it over`
      );
    }
  }

  /** @type {{ key: string; desired: ConfigAccessPolicy; appId: string }[]} */
  const policyCreate = [];
  /** @type {{ key: string; desired: ConfigAccessPolicy; live: LivePolicy; appId: string }[]} */
  const policyUpdate = [];
  /** @type {{ key: string; live: LivePolicy }[]} */
  const policyDelete = [];
  /** @type {string[]} */
  const policyUnchanged = [];
  /** @type {Map<string, string>} */
  const policyIdByKey = new Map();

  const desiredPolicyKeys = new Set();
  for (const app of desiredApps) {
    for (const policy of app.policies) {
      const key = `${app.id}/${policy.id}`;
      desiredPolicyKeys.add(key);
      const live = managedLivePolicies.find((p) => managedIdFromName(p.name) === key);
      if (!live) {
        policyCreate.push({ key, desired: policy, appId: app.id });
      } else {
        policyIdByKey.set(key, live.id);
        if (policyNeedsUpdate(policy, live)) policyUpdate.push({ key, desired: policy, live, appId: app.id });
        else policyUnchanged.push(key);
      }
    }
  }

  /** @type {{ key: string; desired: ConfigAccessApp }[]} */
  const appCreate = [];
  /** @type {{ key: string; desired: ConfigAccessApp; live: LiveApp }[]} */
  const appUpdate = [];
  /** @type {{ key: string; live: LiveApp }[]} */
  const appDelete = [];
  /** @type {string[]} */
  const appUnchanged = [];

  for (const app of desiredApps) {
    const live = managedLiveApps.find((a) => managedIdFromName(a.name) === app.id);
    if (!live) {
      appCreate.push({ key: app.id, desired: app });
    } else if (
      policyCreate.some((p) => p.appId === app.id) ||
      appNeedsUpdate(app, live, idpIdByRef, policyIdByKey)
    ) {
      appUpdate.push({ key: app.id, desired: app, live });
    } else {
      appUnchanged.push(app.id);
    }
  }

  if (prune) {
    const desiredAppIds = new Set(desiredApps.map((a) => a.id));
    for (const live of managedLiveApps) {
      const id = managedIdFromName(live.name);
      if (!id || desiredAppIds.has(id)) continue;
      if (zoneName) {
        const domain = String(live.domain ?? "").toLowerCase();
        if (!(domain === zoneName || domain.endsWith(`.${zoneName}`) || domain.startsWith(`${zoneName}/`))) {
          continue;
        }
      }
      appDelete.push({ key: id, live });
    }
    for (const live of managedLivePolicies) {
      const id = managedIdFromName(live.name);
      if (!id || desiredPolicyKeys.has(id)) continue;
      if (zoneName) {
        const appId = id.split("/")[0];
        const stillDesired = desiredApps.some((a) => a.id === appId);
        const liveApp = managedLiveApps.find((a) => managedIdFromName(a.name) === appId);
        if (!stillDesired && liveApp) {
          const domain = String(liveApp.domain ?? "").toLowerCase();
          if (!(domain === zoneName || domain.endsWith(`.${zoneName}`) || domain.includes(zoneName))) {
            continue;
          }
        } else if (!stillDesired && !liveApp) {
          continue;
        }
      }
      policyDelete.push({ key: id, live });
    }
  }

  return {
    idpCreate,
    idpUnchanged,
    idpIdByRef,
    policyCreate,
    policyUpdate,
    policyDelete,
    policyUnchanged,
    policyIdByKey,
    appCreate,
    appUpdate,
    appDelete,
    appUnchanged,
    summary: {
      create: idpCreate.length + policyCreate.length + appCreate.length,
      update: policyUpdate.length + appUpdate.length,
      delete: policyDelete.length + appDelete.length,
      unchanged: idpUnchanged.length + policyUnchanged.length + appUnchanged.length,
    },
  };
}

/**
 * @param {ConfigAccessApp} app
 * @param {Map<string, string>} idpIdByRef
 * @param {Map<string, string>} policyIdByKey
 */
export function accessAppBody(app, idpIdByRef, policyIdByKey) {
  const allowed = app.allowed_idp_ids.map((ref) => idpIdByRef.get(ref) ?? ref).filter(Boolean);
  return {
    name: app.name,
    type: "self_hosted",
    domain: app.uri,
    destinations: app.destinations.map((uri) => ({ type: "public", uri })),
    session_duration: app.session_duration,
    app_launcher_visible: app.app_launcher_visible,
    auto_redirect_to_identity: app.auto_redirect_to_identity && allowed.length === 1,
    allowed_idps: allowed.length ? allowed : undefined,
    policies: app.policies
      .slice()
      .sort((a, b) => a.precedence - b.precedence)
      .map((p) => ({
        id: policyIdByKey.get(`${app.id}/${p.id}`),
        precedence: p.precedence,
      }))
      .filter((p) => p.id),
  };
}

/**
 * @param {ConfigAccessPolicy} policy
 * @param {string} key `${appId}/${policyId}`
 */
export function accessPolicyBody(policy, key) {
  return {
    name: managedAccessName(key),
    decision: policy.decision,
    include: policyIncludeBody(policy),
  };
}

/**
 * @param {ReturnType<typeof planAccessSync>} plan
 */
export function accessPlanIsNoop(plan) {
  return plan.summary.create === 0 && plan.summary.update === 0 && plan.summary.delete === 0;
}

/**
 * @param {object} api
 * @param {string} accountId
 * @param {ReturnType<typeof planAccessSync>} plan
 * @param {{ dryRun?: boolean; log?: (line: string) => void }} [opts]
 */
export async function applyAccessSync(api, accountId, plan, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  /** @type {{ action: string; key: string; ok: boolean; error?: string }[]} */
  const results = [];
  const idpIdByRef = new Map(plan.idpIdByRef);
  const policyIdByKey = new Map(plan.policyIdByKey);

  /**
   * @param {string} action
   * @param {string} key
   * @param {() => Promise<void>} fn
   */
  async function run(action, key, fn) {
    try {
      if (dryRun) log(`dry-run: would ${action} ${key}`);
      else await fn();
      if (!dryRun) log(`${action} ${key}`);
      results.push({ action, key, ok: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`failed ${action} ${key}: ${msg}`);
      results.push({ action, key, ok: false, error: msg });
    }
  }

  for (const item of plan.idpCreate) {
    await run("create identity provider", item.key, async () => {
      const id = await api.createAccessIdentityProvider(accountId, {
        name: item.desired.name,
        type: item.desired.type,
        config: {},
      });
      if (!id) throw new Error("Cloudflare did not return an identity provider id");
      idpIdByRef.set(item.desired.id, id);
    });
    if (dryRun) idpIdByRef.set(item.desired.id, `dry-run-${item.desired.id}`);
  }

  for (const item of plan.policyCreate) {
    await run("create access policy", item.key, async () => {
      const id = await api.createAccessPolicy(accountId, accessPolicyBody(item.desired, item.key));
      if (!id) throw new Error("Cloudflare did not return an access policy id");
      policyIdByKey.set(item.key, id);
    });
    if (dryRun) policyIdByKey.set(item.key, `dry-run-${item.key}`);
  }

  for (const item of plan.policyUpdate) {
    await run("update access policy", item.key, async () => {
      await api.updateAccessPolicy(accountId, item.live.id, accessPolicyBody(item.desired, item.key));
    });
  }

  for (const item of plan.appCreate) {
    await run("create access app", item.key, async () => {
      await api.createAccessApp(accountId, accessAppBody(item.desired, idpIdByRef, policyIdByKey));
    });
  }

  for (const item of plan.appUpdate) {
    await run("update access app", item.key, async () => {
      await api.updateAccessApp(
        accountId,
        item.live.id,
        accessAppBody(item.desired, idpIdByRef, policyIdByKey)
      );
    });
  }

  for (const item of plan.appDelete) {
    await run("delete access app", item.key, async () => {
      await api.deleteAccessApp(accountId, item.live.id);
    });
  }

  for (const item of plan.policyDelete) {
    await run("delete access policy", item.key, async () => {
      await api.deleteAccessPolicy(accountId, item.live.id);
    });
  }

  return { results, ok: results.every((r) => r.ok), idpIdByRef, policyIdByKey };
}
