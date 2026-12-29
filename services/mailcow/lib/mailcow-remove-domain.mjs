/**
 * Targeted removal of one mailcow domain and its DKIM key.
 * Safety checks run before any write. An error never counts as empty.
 */

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const DOMAIN_RE =
  /^(?=.{1,253}$)(?!-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?!-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const SECRET_KEY_RE = /privkey|private|password|passwd|secret|token|api[_-]?key|authorization/i;

export const DKIM_UNRECOVERABLE =
  "The DKIM private key cannot be recovered after deletion.";

export const LEFTOVER_MAIL_UNCHECKED =
  "Leftover mail files cannot be checked through the API; this check relies on the mailbox count.";

/**
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (!isObject(value)) return value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SECRET_KEY_RE.test(key) ? "[redacted]" : redactSecrets(val);
  }
  return out;
}

/**
 * @param {string} text
 * @param {string[]} secrets
 */
export function redactSecretText(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {{ ok: true, domain: string } | { ok: false, error: string }}
 */
export function normalizeRemoveDomainName(raw) {
  if (typeof raw !== "string") return { ok: false, error: "domain name is required" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "domain name is empty" };
  if (/[*?,;\s@/]/.test(trimmed) || trimmed.includes("..")) {
    return { ok: false, error: `invalid domain ${JSON.stringify(raw)}` };
  }
  const domain = trimmed.toLowerCase();
  if (domain.endsWith(".")) return { ok: false, error: `invalid domain ${JSON.stringify(raw)}` };
  if (!DOMAIN_RE.test(domain)) return { ok: false, error: `invalid domain ${JSON.stringify(raw)}` };
  return { ok: true, domain };
}

/**
 * Exact domain-part match. example.com never matches mail.example.com.
 * @param {unknown} value
 * @param {string} domain
 */
export function addressDomainEquals(value, domain) {
  if (typeof value !== "string") return false;
  const address = value.trim().toLowerCase();
  if (!address) return false;
  if (address === `@${domain}`) return true;
  const at = address.lastIndexOf("@");
  if (at < 0) return address === domain;
  return address.slice(at + 1) === domain;
}

/**
 * @param {unknown} value
 * @param {string} domain
 */
export function domainNameEquals(value, domain) {
  return typeof value === "string" && value.trim().toLowerCase() === domain;
}

/**
 * @param {unknown} data
 * @param {string} label
 * @returns {{ ok: true, rows: Record<string, unknown>[] } | { ok: false, error: string }}
 */
export function expectMailcowList(data, label) {
  if (Array.isArray(data)) {
    /** @type {Record<string, unknown>[]} */
    const rows = [];
    for (const item of data) {
      if (!isObject(item)) {
        return { ok: false, error: `${label} returned a non-object list item` };
      }
      if (item.type === "error" || item.type === "danger") {
        return { ok: false, error: `${label} returned an error object` };
      }
      rows.push(item);
    }
    return { ok: true, rows };
  }
  if (isObject(data) && Object.keys(data).length === 0) {
    return { ok: true, rows: [] };
  }
  if (isObject(data) && (data.type === "error" || data.type === "danger")) {
    return { ok: false, error: `${label} returned an error object` };
  }
  return { ok: false, error: `${label} returned an unexpected shape` };
}

/**
 * @param {unknown} data
 * @returns {{ ok: true, present: boolean, selector: string | null } | { ok: false, error: string }}
 */
export function parseDkimGet(data) {
  if (Array.isArray(data) && data.length === 0) {
    return { ok: true, present: false, selector: null };
  }
  if (isObject(data) && Object.keys(data).length === 0) {
    return { ok: true, present: false, selector: null };
  }
  if (!isObject(data)) return { ok: false, error: "dkim get returned an unexpected shape" };
  if (data.type === "error" || data.type === "danger") {
    return { ok: false, error: "dkim get returned an error object" };
  }
  const selector = typeof data.dkim_selector === "string" ? data.dkim_selector.trim() : "";
  const txt = typeof data.dkim_txt === "string" ? data.dkim_txt.trim() : "";
  const pubkey = typeof data.pubkey === "string" ? data.pubkey.trim() : "";
  if (!selector && !txt && !pubkey) {
    return { ok: true, present: false, selector: null };
  }
  return { ok: true, present: true, selector: selector || null };
}

/**
 * @param {unknown} data
 * @param {string} domain
 * @returns {{ ok: true, present: boolean, row: Record<string, unknown> | null } | { ok: false, error: string }}
 */
export function parseDomainGet(data, domain) {
  if (Array.isArray(data) && data.length === 0) {
    return { ok: true, present: false, row: null };
  }
  if (isObject(data) && Object.keys(data).length === 0) {
    return { ok: true, present: false, row: null };
  }
  if (!isObject(data)) return { ok: false, error: "domain get returned an unexpected shape" };
  if (data.type === "error" || data.type === "danger") {
    return { ok: false, error: "domain get returned an error object" };
  }
  const name =
    typeof data.domain_name === "string"
      ? data.domain_name
      : typeof data.domain === "string"
        ? data.domain
        : "";
  if (!name) return { ok: false, error: "domain get returned an object without a domain name" };
  if (!domainNameEquals(name, domain)) {
    return {
      ok: false,
      error: `domain get for ${domain} returned ${name.trim().toLowerCase()} (alias-domain lookup is not an exact match)`,
    };
  }
  return { ok: true, present: true, row: data };
}

/**
 * @param {unknown} response
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function parseWriteResult(response) {
  if (Array.isArray(response)) {
    if (!response.length) return { ok: false, error: "write returned an empty list" };
    for (const item of response) {
      if (!isObject(item) || typeof item.type !== "string") {
        return { ok: false, error: "write returned an unexpected message" };
      }
      if (item.type === "danger" || item.type === "error") {
        const msg = Array.isArray(item.msg) ? item.msg.join(" ") : String(item.msg ?? "error");
        return { ok: false, error: `write failed: ${msg}` };
      }
    }
    const success = response.some((item) => isObject(item) && item.type === "success");
    if (!success) return { ok: false, error: "write returned no success message" };
    return { ok: true };
  }
  if (isObject(response) && response.type === "success") return { ok: true };
  if (isObject(response) && (response.type === "error" || response.type === "danger")) {
    return { ok: false, error: `write failed: ${String(response.msg ?? "error")}` };
  }
  return { ok: false, error: "write returned an unexpected body" };
}

/**
 * @param {Record<string, unknown>} mailcowCfg
 * @param {string} domain
 */
export function domainDeclaredInConfig(mailcowCfg, domain) {
  const domains = Array.isArray(mailcowCfg.domains) ? mailcowCfg.domains : [];
  for (const item of domains) {
    if (!isObject(item)) continue;
    if (domainNameEquals(item.name, domain)) return true;
    const mailboxes = Array.isArray(item.mailboxes) ? item.mailboxes : [];
    for (const mb of mailboxes) {
      if (isObject(mb) && domainNameEquals(mb.domain, domain)) return true;
    }
    const aliases = Array.isArray(item.aliases) ? item.aliases : [];
    for (const alias of aliases) {
      if (!isObject(alias)) continue;
      if (addressDomainEquals(alias.address, domain)) return true;
    }
  }
  return false;
}

/**
 * @param {string} hostname
 * @param {string} domain
 */
export function isServerHostnameDomain(hostname, domain) {
  const host = String(hostname ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  if (!host) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * @param {Record<string, unknown>} row
 */
function selectedDomainsOf(row) {
  const raw = row.selected_domains;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === "string" ? item.trim().toLowerCase() : ""))
      .filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }
  return null;
}

/**
 * Domain and mailbox relayhost "0" or empty means no sender-dependent transport.
 * @param {unknown} value
 * @returns {{ ok: true, id: string | null } | { ok: false, error: string }}
 */
export function parseRelayhostId(value) {
  if (value === undefined || value === null) return { ok: true, id: null };
  const text = String(value).trim();
  if (text === "" || text === "0") return { ok: true, id: null };
  if (!/^[1-9][0-9]*$/.test(text)) {
    return { ok: false, error: "relayhost id has an unexpected shape" };
  }
  return { ok: true, id: text };
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {{ ok: true, names: string[] } | { ok: false, error: string }}
 */
function parseCsvNames(value, label) {
  if (value === undefined || value === null || value === "") return { ok: true, names: [] };
  if (typeof value !== "string") return { ok: false, error: `${label} has an unexpected shape` };
  return {
    ok: true,
    names: value
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  };
}

/**
 * @param {Record<string, unknown>} row
 */
function mailboxRelayhostValue(row) {
  if (row.relayhost !== undefined) return row.relayhost;
  if (isObject(row.attributes) && row.attributes.relayhost !== undefined) return row.attributes.relayhost;
  return "0";
}

/**
 * Snapshot kept in memory only. Never log or return the raw relayhost rows.
 * @param {Record<string, unknown>[]} domainRows
 * @param {Record<string, unknown>[]} relayRows
 * @param {string} domain
 */
function snapshotRelayState(domainRows, relayRows, domain) {
  /** @type {Record<string, string | null>} */
  const assignments = {};
  for (const row of domainRows) {
    const name = typeof row.domain_name === "string" ? row.domain_name.trim().toLowerCase() : "";
    if (!name || name === domain) continue;
    const parsed = parseRelayhostId(row.relayhost);
    if (!parsed.ok) return { ok: false, error: `domain ${name} relayhost assignment has an unexpected shape` };
    assignments[name] = parsed.id;
  }
  /** @type {Record<string, { id: string, hostname: string, active: string, username: string, password: string, password_short: string, used_by_mailboxes: string }>} */
  const relayhosts = {};
  /** @type {Record<string, string[]>} */
  const usedByDomains = {};
  for (const row of relayRows) {
    const parsed = parseRelayhostId(row.id);
    if (!parsed.ok || !parsed.id) return { ok: false, error: "relayhost entry has an unexpected id" };
    const used = usedDomainSet(row.used_by_domains ?? "");
    if (!used) return { ok: false, error: "relayhost used_by_domains has an unexpected shape" };
    relayhosts[parsed.id] = {
      id: parsed.id,
      hostname: String(row.hostname ?? ""),
      active: String(row.active ?? ""),
      username: String(row.username ?? ""),
      password: String(row.password ?? ""),
      password_short: String(row.password_short ?? ""),
      used_by_mailboxes: String(row.used_by_mailboxes ?? ""),
    };
    usedByDomains[parsed.id] = used;
  }
  return { ok: true, assignments, relayhosts, usedByDomains };
}

/**
 * @param {unknown} value
 * @returns {string[] | null}
 */
function usedDomainSet(value) {
  const parsed = parseCsvNames(value, "relayhost used_by_domains");
  if (!parsed.ok) return null;
  return [...new Set(parsed.names)].sort();
}

/**
 * @param {{ assignments: Record<string, string | null>, relayhosts: Record<string, Record<string, string>>, usedByDomains: Record<string, string[]> }} before
 * @param {Record<string, unknown>[]} domainRows
 * @param {Record<string, unknown>[]} relayRows
 * @param {string} domain
 */
function compareRelayState(before, domainRows, relayRows, domain) {
  const after = snapshotRelayState(domainRows, relayRows, domain);
  if (!after.ok) return after;
  for (const name of Object.keys(before.assignments).sort()) {
    if (!(name in after.assignments)) {
      return { ok: false, error: `other domain ${name} is missing` };
    }
    if (after.assignments[name] !== before.assignments[name]) {
      return { ok: false, error: `domain ${name} relayhost assignment changed` };
    }
  }
  for (const name of Object.keys(after.assignments)) {
    if (!(name in before.assignments)) {
      return { ok: false, error: `other domain ${name} appeared` };
    }
  }
  for (const id of Object.keys(before.relayhosts)) {
    const prev = before.relayhosts[id];
    const next = after.relayhosts[id];
    if (!next) return { ok: false, error: `relayhost ${id} is missing` };
    for (const field of ["hostname", "active", "username", "password", "password_short", "used_by_mailboxes"]) {
      if (prev[field] !== next[field]) {
        return { ok: false, error: `relayhost ${id} changed: ${field}` };
      }
    }
    const row = relayRows.find((item) => String(item.id ?? "").trim() === id);
    const used = row ? usedDomainSet(row.used_by_domains) : null;
    if (!used) return { ok: false, error: `relayhost ${id} used_by_domains has an unexpected shape` };
    const expected = before.usedByDomains[id].filter((name) => name !== domain);
    if (used.join("\n") !== expected.join("\n")) {
      return { ok: false, error: `relayhost ${id} changed: used_by_domains` };
    }
  }
  for (const id of Object.keys(after.relayhosts)) {
    if (!(id in before.relayhosts)) return { ok: false, error: `relayhost ${id} appeared` };
  }
  return { ok: true };
}

/**
 * The domain row's relayhost and the relayhost row's used_by_domains are the same assignment.
 * mailcow builds used_by_domains from `domain.relayhost`.
 * @param {{
 *   domain: string,
 *   liveDomain: Record<string, unknown> | null,
 *   domainRow: Record<string, unknown> | null,
 *   relayRows: Record<string, unknown>[],
 *   mailboxRows: Record<string, unknown>[],
 * }} input
 * @returns {{ ok: true, keptId: string | null, blockers: string[] } | { ok: false, error: string }}
 */
function classifyDomainRelay(input) {
  /** @type {string[]} */
  const blockers = [];
  const listId = input.liveDomain ? parseRelayhostId(input.liveDomain.relayhost) : { ok: true, id: null };
  const getId = input.domainRow ? parseRelayhostId(input.domainRow.relayhost) : { ok: true, id: null };
  if (!listId.ok || !getId.ok) return { ok: false, error: "domain relayhost assignment has an unexpected shape" };
  if (input.liveDomain && input.domainRow && listId.id !== getId.id) {
    return { ok: false, error: "domain list and domain get disagree on the relayhost assignment" };
  }
  const assignedId = listId.id ?? getId.id;

  /** @type {Map<string, { usedDomains: string[], usedMailboxes: string[] }>} */
  const relays = new Map();
  for (const row of input.relayRows) {
    const id = parseRelayhostId(row.id);
    if (!id.ok || !id.id) return { ok: false, error: "relayhost entry has an unexpected id" };
    const usedDomains = parseCsvNames(row.used_by_domains ?? "", "relayhost used_by_domains");
    const usedMailboxes = parseCsvNames(row.used_by_mailboxes ?? "", "relayhost used_by_mailboxes");
    if (!usedDomains.ok) return usedDomains;
    if (!usedMailboxes.ok) return usedMailboxes;
    relays.set(id.id, { usedDomains: usedDomains.names, usedMailboxes: usedMailboxes.names });
  }

  if (assignedId && !relays.has(assignedId)) {
    return { ok: false, error: `domain relayhost ${assignedId} is not in the relayhost list` };
  }

  for (const [id, relay] of relays) {
    if (relay.usedDomains.includes(input.domain) && id !== assignedId) {
      blockers.push(`sender-dependent transport ${id} lists this domain`);
    }
    const mailboxTies = relay.usedMailboxes.filter((address) => addressDomainEquals(address, input.domain));
    if (mailboxTies.length) {
      blockers.push(`relayhost ${id} is assigned to mailbox ${mailboxTies.join(", ")}`);
    }
  }

  if (assignedId) {
    const relay = relays.get(assignedId);
    if (!relay || !relay.usedDomains.includes(input.domain)) {
      return { ok: false, error: `relayhost ${assignedId} does not list this domain` };
    }
  }

  for (const row of input.mailboxRows) {
    const onDomain = domainNameEquals(row.domain, input.domain) || addressDomainEquals(row.username, input.domain);
    if (!onDomain) continue;
    const mailboxRelay = parseRelayhostId(mailboxRelayhostValue(row));
    if (!mailboxRelay.ok) {
      return { ok: false, error: "mailbox relayhost assignment has an unexpected shape" };
    }
    if (mailboxRelay.id) {
      blockers.push(`relayhost ${mailboxRelay.id} is assigned to mailbox ${String(row.username ?? "")}`);
    }
  }

  return { ok: true, keptId: assignedId, blockers };
}

/**
 * @param {import("./mailcow-api.mjs").MailcowApiClient} client
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [opts]
 */
async function call(client, path, opts) {
  return client.request(path, opts);
}

/**
 * @param {{
 *   client: { request: (path: string, opts?: { method?: string, body?: unknown }) => Promise<unknown> },
 *   domain: string,
 *   mailcowCfg: Record<string, unknown>,
 *   hostname: string,
 *   dryRun?: boolean,
 *   log?: (line: string) => void,
 *   secrets?: string[],
 * }} opts
 */
export async function removeMailcowDomain(opts) {
  const log = opts.log ?? (() => {});
  const secrets = opts.secrets ?? [];
  const dryRun = Boolean(opts.dryRun);
  const client = {
    request: async (path, reqOpts) => {
      try {
        return await opts.client.request(path, reqOpts);
      } catch (e) {
        throw new Error(redactSecretText(String(/** @type {Error} */ (e).message || e), secrets));
      }
    },
  };
  const normalized = normalizeRemoveDomainName(opts.domain);
  if (!normalized.ok) {
    return failResult(normalized.error, { dryRun, secrets, log });
  }
  const domain = normalized.domain;

  log(`remove-domain ${domain}${dryRun ? " (dry-run)" : ""}`);
  log(DKIM_UNRECOVERABLE);
  log(LEFTOVER_MAIL_UNCHECKED);

  if (domainDeclaredInConfig(opts.mailcowCfg, domain)) {
    return failResult(
      `domain ${domain} is still declared in this clump config; remove it from config before deleting it from mailcow`,
      { dryRun, domain, secrets, log },
    );
  }
  if (isServerHostnameDomain(opts.hostname, domain)) {
    return failResult(`domain ${domain} is the server hostname domain (${opts.hostname})`, {
      dryRun,
      domain,
      secrets,
      log,
    });
  }

  /** @type {Record<string, unknown>} */
  const checks = {};
  /** @type {string[]} */
  const blockers = [];

  const domainsListed = await readList(opts.client, "/api/v1/get/domain/all", "domains");
  if (!domainsListed.ok) return failResult(domainsListed.error, { dryRun, domain, checks, secrets, log });
  const liveDomain = domainsListed.rows.find((row) => domainNameEquals(row.domain_name, domain)) ?? null;
  checks.domain_present = Boolean(liveDomain);
  /** @type {string[]} */
  const otherDomains = [];
  for (const row of domainsListed.rows) {
    if (typeof row.domain_name !== "string" || !row.domain_name.trim()) {
      return failResult("domain list returned a row without a domain name", {
        dryRun,
        domain,
        checks,
        secrets,
        log,
      });
    }
    const name = row.domain_name.trim().toLowerCase();
    if (name !== domain) otherDomains.push(name);
  }
  otherDomains.sort();
  checks.other_domains = otherDomains;
  log(`other mailcow domains: ${otherDomains.length ? otherDomains.join(", ") : "(none)"}`);

  const domainGet = await readDomain(opts.client, domain);
  if (!domainGet.ok) return failResult(domainGet.error, { dryRun, domain, checks, secrets, log });
  if (Boolean(liveDomain) !== domainGet.present) {
    return failResult("domain list and domain get disagree", { dryRun, domain, checks, secrets, log });
  }

  const aliasDomains = await readList(opts.client, "/api/v1/get/alias-domain/all", "alias domains");
  if (!aliasDomains.ok) return failResult(aliasDomains.error, { dryRun, domain, checks, secrets, log });
  const aliasDomainHits = aliasDomains.rows.filter(
    (row) => domainNameEquals(row.alias_domain, domain) || domainNameEquals(row.target_domain, domain),
  );
  checks.alias_domains = aliasDomainHits.map((row) => ({
    alias_domain: row.alias_domain ?? null,
    target_domain: row.target_domain ?? null,
    active: row.active ?? null,
  }));
  if (aliasDomainHits.length) {
    blockers.push(
      `alias domains: ${aliasDomainHits
        .map((row) => `${row.alias_domain} -> ${row.target_domain}`)
        .join(", ")}`,
    );
  }

  const mailboxes = await readList(opts.client, "/api/v1/get/mailbox/all", "mailboxes");
  if (!mailboxes.ok) return failResult(mailboxes.error, { dryRun, domain, checks, secrets, log });
  const mailboxHits = mailboxes.rows.filter(
    (row) => domainNameEquals(row.domain, domain) || addressDomainEquals(row.username, domain),
  );
  checks.mailboxes = mailboxHits.map((row) => String(row.username ?? row.domain ?? ""));
  if (mailboxHits.length) blockers.push(`mailboxes: ${checks.mailboxes.join(", ")}`);

  const aliases = await readList(opts.client, "/api/v1/get/alias/all", "aliases");
  if (!aliases.ok) return failResult(aliases.error, { dryRun, domain, checks, secrets, log });
  const aliasHits = aliases.rows.filter(
    (row) => domainNameEquals(row.domain, domain) || addressDomainEquals(row.address, domain),
  );
  checks.aliases = aliasHits.map((row) => String(row.address ?? ""));
  if (aliasHits.length) blockers.push(`aliases: ${checks.aliases.join(", ")}`);

  const resources = await readList(opts.client, "/api/v1/get/resource/all", "resources");
  if (!resources.ok) return failResult(resources.error, { dryRun, domain, checks, secrets, log });
  const resourceHits = resources.rows.filter(
    (row) => domainNameEquals(row.domain, domain) || addressDomainEquals(row.name, domain),
  );
  checks.resources = resourceHits.map((row) => String(row.name ?? ""));
  if (resourceHits.length) blockers.push(`resources: ${checks.resources.join(", ")}`);

  const syncjobs = await readList(opts.client, "/api/v1/get/syncjobs/all/no_log", "sync jobs");
  if (!syncjobs.ok) return failResult(syncjobs.error, { dryRun, domain, checks, secrets, log });
  const syncHits = syncjobs.rows.filter(
    (row) => addressDomainEquals(row.user2, domain) || domainNameEquals(row.domain2, domain),
  );
  checks.sync_jobs = syncHits.map((row) => String(row.user2 ?? row.id ?? ""));
  if (syncHits.length) blockers.push(`sync jobs: ${checks.sync_jobs.join(", ")}`);

  const admins = await readList(opts.client, "/api/v1/get/domain-admin/all", "domain admins");
  if (!admins.ok) return failResult(admins.error, { dryRun, domain, checks, secrets, log });
  /** @type {string[]} */
  const exclusiveAdmins = [];
  for (const row of admins.rows) {
    const selected = selectedDomainsOf(row);
    if (!selected) {
      return failResult("domain admin selected_domains has an unexpected shape", {
        dryRun,
        domain,
        checks,
        secrets,
        log,
      });
    }
    if (selected.length === 1 && selected[0] === domain) {
      exclusiveAdmins.push(String(row.username ?? ""));
    }
  }
  checks.exclusive_domain_admins = exclusiveAdmins;
  if (exclusiveAdmins.length) {
    blockers.push(`domain admins that only manage this domain: ${exclusiveAdmins.join(", ")}`);
  }

  const relayhosts = await readList(opts.client, "/api/v1/get/relayhost/all", "relayhosts");
  if (!relayhosts.ok) return failResult(relayhosts.error, { dryRun, domain, checks, otherDomains, secrets, log });
  const relayClass = classifyDomainRelay({
    domain,
    liveDomain,
    domainRow: domainGet.row,
    relayRows: relayhosts.rows,
    mailboxRows: mailboxes.rows,
  });
  if (!relayClass.ok) {
    return failResult(relayClass.error, { dryRun, domain, checks, otherDomains, secrets, log });
  }
  checks.relayhost_assigned = relayClass.keptId;
  checks.relay = relayClass.blockers;
  if (relayClass.keptId) {
    log(`relayhost ${relayClass.keptId} is assigned to this domain and will be kept`);
  }
  if (relayClass.blockers.length) blockers.push(...relayClass.blockers);

  const transports = await readList(opts.client, "/api/v1/get/transport/all", "transports");
  if (!transports.ok) return failResult(transports.error, { dryRun, domain, checks, otherDomains, secrets, log });
  const transportHits = transports.rows.filter((row) => domainNameEquals(row.destination, domain));
  checks.transports = transportHits.map((row) => String(row.id ?? row.destination ?? ""));
  if (transportHits.length) blockers.push(`transports: ${checks.transports.join(", ")}`);

  const dkim = await readDkim(opts.client, domain);
  if (!dkim.ok) return failResult(dkim.error, { dryRun, domain, checks, otherDomains, secrets, log });
  checks.dkim_present = dkim.present;
  checks.dkim_selector = dkim.selector;

  if (blockers.length) {
    return failResult(`refusing to remove ${domain}: ${blockers.join("; ")}`, {
      dryRun,
      domain,
      checks,
      blockers,
      otherDomains,
      secrets,
      log,
    });
  }

  const domainPresent = Boolean(liveDomain);
  const dkimPresent = dkim.present;
  /** @type {string[]} */
  const wouldDelete = [];
  if (domainPresent) wouldDelete.push(`domain ${domain}`);
  if (dkimPresent) wouldDelete.push(`DKIM key for ${domain}${dkim.selector ? ` (selector ${dkim.selector})` : ""}`);

  if (!domainPresent && !dkimPresent) {
    const message = `domain ${domain} and its DKIM key are already gone; nothing to change`;
    log(message);
    return {
      ok: true,
      dry_run: dryRun,
      domain,
      changed: false,
      checks,
      other_domains: otherDomains,
      dkim_selector: dkim.selector,
      would_delete: [],
      deleted: [],
      message,
      leftover_mail_unchecked: LEFTOVER_MAIL_UNCHECKED,
      dkim_private_key_unrecoverable: true,
    };
  }

  if (dryRun) {
    const message = `dry-run: would delete ${wouldDelete.join(" then ")}. ${DKIM_UNRECOVERABLE}`;
    log(message);
    return {
      ok: true,
      dry_run: true,
      domain,
      changed: false,
      checks,
      other_domains: otherDomains,
      dkim_selector: dkim.selector,
      would_delete: wouldDelete,
      deleted: [],
      message,
      leftover_mail_unchecked: LEFTOVER_MAIL_UNCHECKED,
      dkim_private_key_unrecoverable: true,
    };
  }

  const snapshot = snapshotRelayState(domainsListed.rows, relayhosts.rows, domain);
  if (!snapshot.ok) {
    return failResult(snapshot.error, { dryRun, domain, checks, otherDomains, secrets, log });
  }

  /** @type {string[]} */
  const deleted = [];

  if (domainPresent) {
    log(`deleting domain ${domain}`);
    let write;
    try {
      write = await call(opts.client, "/api/v1/delete/domain", { method: "POST", body: [domain] });
    } catch (e) {
      return failResult(`domain delete failed: ${safeError(e, secrets)}`, {
        dryRun,
        domain,
        checks,
        secrets,
        log,
      });
    }
    const parsedWrite = parseWriteResult(write);
    if (!parsedWrite.ok) {
      return failResult(`domain delete failed: ${parsedWrite.error}`, {
        dryRun,
        domain,
        checks,
        secrets,
        log,
      });
    }
    const afterDomain = await readDomain(opts.client, domain);
    if (!afterDomain.ok) {
      return failResult(`domain read-back failed: ${afterDomain.error}; the domain delete already happened`, {
        dryRun,
        domain,
        checks,
        otherDomains,
        deleted,
        changed: true,
        secrets,
        log,
      });
    }
    if (afterDomain.present) {
      return failResult(`domain ${domain} is still present after delete; DKIM key left in place`, {
        dryRun,
        domain,
        checks,
        otherDomains,
        secrets,
        log,
      });
    }
    deleted.push(`domain ${domain}`);
    const relayCheck = await verifyRelayState(opts.client, snapshot, domain);
    if (!relayCheck.ok) {
      return failResult(`${relayCheck.error}; the domain delete already happened`, {
        dryRun,
        domain,
        checks,
        otherDomains,
        deleted,
        changed: true,
        secrets,
        log,
      });
    }
  }

  const dkimAfterDomain = await readDkim(opts.client, domain);
  if (!dkimAfterDomain.ok) {
    return failResult(`DKIM read-back failed: ${dkimAfterDomain.error}`, {
      dryRun,
      domain,
      checks,
      deleted,
      secrets,
      log,
    });
  }

  if (dkimAfterDomain.present) {
    log(`deleting DKIM key for ${domain}`);
    let write;
    try {
      write = await call(opts.client, "/api/v1/delete/dkim", { method: "POST", body: [domain] });
    } catch (e) {
      return failResult(`DKIM delete failed: ${safeError(e, secrets)}`, {
        dryRun,
        domain,
        checks,
        deleted,
        secrets,
        log,
      });
    }
    const parsedWrite = parseWriteResult(write);
    if (!parsedWrite.ok) {
      return failResult(`DKIM delete failed: ${parsedWrite.error}`, {
        dryRun,
        domain,
        checks,
        deleted,
        secrets,
        log,
      });
    }
    const afterKey = await readDkim(opts.client, domain);
    if (!afterKey.ok) {
      return failResult(`DKIM read-back failed: ${afterKey.error}`, {
        dryRun,
        domain,
        checks,
        deleted,
        secrets,
        log,
      });
    }
    if (afterKey.present) {
      return failResult(`DKIM key for ${domain} is still present after delete`, {
        dryRun,
        domain,
        checks,
        deleted,
        secrets,
        log,
      });
    }
    deleted.push(`DKIM key for ${domain}`);
    if (!domainPresent) {
      const relayCheck = await verifyRelayState(opts.client, snapshot, domain);
      if (!relayCheck.ok) {
        return failResult(`${relayCheck.error}; the DKIM delete already happened`, {
          dryRun,
          domain,
          checks,
          otherDomains,
          deleted,
          changed: true,
          secrets,
          log,
        });
      }
    }
  } else if (domainPresent) {
    log(`DKIM key for ${domain} was already gone after domain delete`);
  }

  const message = `removed ${deleted.join(" and ")}. ${DKIM_UNRECOVERABLE}`;
  log(message);
  return {
    ok: true,
    dry_run: false,
    domain,
    changed: deleted.length > 0,
    checks,
    other_domains: otherDomains,
    dkim_selector: dkim.selector,
    would_delete: wouldDelete,
    deleted,
    message,
    leftover_mail_unchecked: LEFTOVER_MAIL_UNCHECKED,
    dkim_private_key_unrecoverable: true,
  };
}

/**
 * @param {{ request: (path: string, opts?: { method?: string, body?: unknown }) => Promise<unknown> }} client
 * @param {{ assignments: Record<string, string | null>, relayhosts: Record<string, Record<string, string>>, usedByDomains: Record<string, string[]> }} snapshot
 * @param {string} domain
 */
async function verifyRelayState(client, snapshot, domain) {
  const domains = await readList(client, "/api/v1/get/domain/all", "domains");
  if (!domains.ok) return { ok: false, error: `domain read-back failed: ${domains.error}` };
  const relays = await readList(client, "/api/v1/get/relayhost/all", "relayhosts");
  if (!relays.ok) return { ok: false, error: `relayhost read-back failed: ${relays.error}` };
  return compareRelayState(snapshot, domains.rows, relays.rows, domain);
}

/**
 * @param {{ request: (path: string, opts?: { method?: string, body?: unknown }) => Promise<unknown> }} client
 * @param {string} path
 * @param {string} label
 */
async function readList(client, path, label) {
  try {
    const data = await client.request(path);
    return expectMailcowList(data, label);
  } catch (e) {
    return { ok: false, error: `${label} check failed: ${String(/** @type {Error} */ (e).message || e)}` };
  }
}

/**
 * @param {{ request: (path: string, opts?: { method?: string, body?: unknown }) => Promise<unknown> }} client
 * @param {string} domain
 */
async function readDomain(client, domain) {
  try {
    const data = await client.request(`/api/v1/get/domain/${encodeURIComponent(domain)}`);
    return parseDomainGet(data, domain);
  } catch (e) {
    return { ok: false, error: `domain get failed: ${String(/** @type {Error} */ (e).message || e)}` };
  }
}

/**
 * @param {{ request: (path: string, opts?: { method?: string, body?: unknown }) => Promise<unknown> }} client
 * @param {string} domain
 */
async function readDkim(client, domain) {
  try {
    const data = await client.request(`/api/v1/get/dkim/${encodeURIComponent(domain)}`);
    return parseDkimGet(data);
  } catch (e) {
    return { ok: false, error: `dkim get failed: ${String(/** @type {Error} */ (e).message || e)}` };
  }
}

/**
 * @param {unknown} e
 * @param {string[]} secrets
 */
function safeError(e, secrets) {
  return redactSecretText(String(/** @type {Error} */ (e).message || e), secrets);
}

/**
 * @param {string} message
 * @param {{
 *   dryRun: boolean,
 *   domain?: string,
 *   checks?: Record<string, unknown>,
 *   blockers?: string[],
 *   deleted?: string[],
 *   changed?: boolean,
 *   otherDomains?: string[],
 *   secrets: string[],
 *   log: (line: string) => void,
 * }} ctx
 */
function failResult(message, ctx) {
  const safe = redactSecretText(message, ctx.secrets);
  ctx.log(safe);
  return {
    ok: false,
    dry_run: ctx.dryRun,
    domain: ctx.domain ?? null,
    changed: Boolean(ctx.changed),
    checks: ctx.checks ?? {},
    other_domains: ctx.otherDomains ?? [],
    blockers: ctx.blockers ?? [],
    deleted: ctx.deleted ?? [],
    would_delete: [],
    message: safe,
    leftover_mail_unchecked: LEFTOVER_MAIL_UNCHECKED,
    dkim_private_key_unrecoverable: true,
  };
}
