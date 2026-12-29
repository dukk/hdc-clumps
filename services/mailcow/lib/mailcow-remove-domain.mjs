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
 * @param {unknown} value
 */
function relayhostAssigned(value) {
  if (value === undefined || value === null) return false;
  const text = String(value).trim();
  return text !== "" && text !== "0";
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
  if (!relayhosts.ok) return failResult(relayhosts.error, { dryRun, domain, checks, secrets, log });
  const relayHits = [];
  if (liveDomain && relayhostAssigned(liveDomain.relayhost)) {
    relayHits.push(`domain relayhost ${String(liveDomain.relayhost)}`);
  }
  if (domainGet.row && relayhostAssigned(domainGet.row.relayhost) && !relayHits.length) {
    relayHits.push(`domain relayhost ${String(domainGet.row.relayhost)}`);
  }
  for (const row of relayhosts.rows) {
    const used = typeof row.used_by_domains === "string" ? row.used_by_domains : "";
    const names = used
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (names.includes(domain)) relayHits.push(`relayhost ${String(row.id ?? row.hostname ?? "")}`);
  }
  checks.relay = relayHits;
  if (relayHits.length) blockers.push(`relay settings: ${relayHits.join(", ")}`);

  const transports = await readList(opts.client, "/api/v1/get/transport/all", "transports");
  if (!transports.ok) return failResult(transports.error, { dryRun, domain, checks, secrets, log });
  const transportHits = transports.rows.filter((row) => domainNameEquals(row.destination, domain));
  checks.transports = transportHits.map((row) => String(row.id ?? row.destination ?? ""));
  if (transportHits.length) blockers.push(`transports: ${checks.transports.join(", ")}`);

  const dkim = await readDkim(opts.client, domain);
  if (!dkim.ok) return failResult(dkim.error, { dryRun, domain, checks, secrets, log });
  checks.dkim_present = dkim.present;
  checks.dkim_selector = dkim.selector;

  if (blockers.length) {
    return failResult(`refusing to remove ${domain}: ${blockers.join("; ")}`, {
      dryRun,
      domain,
      checks,
      blockers,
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
      dkim_selector: dkim.selector,
      would_delete: [],
      deleted: [],
      message,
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
      dkim_selector: dkim.selector,
      would_delete: wouldDelete,
      deleted: [],
      message,
      dkim_private_key_unrecoverable: true,
    };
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
      return failResult(`domain read-back failed: ${afterDomain.error}`, {
        dryRun,
        domain,
        checks,
        secrets,
        log,
      });
    }
    if (afterDomain.present) {
      return failResult(`domain ${domain} is still present after delete; DKIM key left in place`, {
        dryRun,
        domain,
        checks,
        secrets,
        log,
      });
    }
    deleted.push(`domain ${domain}`);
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
    dkim_selector: dkim.selector,
    would_delete: wouldDelete,
    deleted,
    message,
    dkim_private_key_unrecoverable: true,
  };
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
    changed: false,
    checks: ctx.checks ?? {},
    blockers: ctx.blockers ?? [],
    deleted: ctx.deleted ?? [],
    would_delete: [],
    message: safe,
    dkim_private_key_unrecoverable: true,
  };
}
