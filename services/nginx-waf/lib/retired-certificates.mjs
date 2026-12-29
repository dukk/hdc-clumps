/**
 * Explicit Let's Encrypt lineage retirement for nginx-waf.
 *
 * Retirement is never inferred from a missing site. Only names listed in
 * `deployment_groups[].acme.retired_certificates` (legacy: `letsencrypt.retired_certificates`)
 * are candidates, and only as an exact lineage name.
 */
import { spawnSync } from "node:child_process";

import { hostNames, isCertificateOnlySite } from "./nginx-waf-render.mjs";
import { normalizeNginxWafConfig } from "./deployments.mjs";

export const RETIRED_CERTS_PATH = "/etc/hdc/nginx-waf-retired-certs.json";
export const LE_DIR = "/etc/letsencrypt";
export const NGINX_DIR = "/etc/nginx";

/** Lineage names: start with a letter or digit; then letters, digits, dot, underscore, hyphen. */
const LINEAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** @param {string} s */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {unknown} name
 * @returns {string | null} error message, or null when the name is acceptable
 */
export function retiredCertificateNameError(name) {
  if (typeof name !== "string") return `retired certificate name must be a string (got ${JSON.stringify(name)})`;
  if (name.length === 0) return "retired certificate name is empty";
  if (name !== name.trim() || /\s/.test(name)) {
    return `retired certificate name ${JSON.stringify(name)} contains whitespace`;
  }
  if (name.includes("/") || name.includes("\\")) {
    return `retired certificate name ${JSON.stringify(name)} contains a slash`;
  }
  if (name.includes("..")) return `retired certificate name ${JSON.stringify(name)} contains '..'`;
  if (name.startsWith(".") || name.startsWith("-")) {
    return `retired certificate name ${JSON.stringify(name)} has a leading dot or dash`;
  }
  if (/[*?[\]]/.test(name)) return `retired certificate name ${JSON.stringify(name)} contains a wildcard`;
  if (!LINEAGE_NAME_RE.test(name)) {
    return `retired certificate name ${JSON.stringify(name)} is not an exact lineage name`;
  }
  return null;
}

/**
 * @param {unknown} raw
 * @param {string} where
 * @returns {string[]}
 */
export function parseRetiredCertificates(raw, where) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${where}: retired_certificates must be an array of exact lineage names`);
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const err = retiredCertificateNameError(entry);
    if (err) throw new Error(`${where}: ${err}`);
    const name = /** @type {string} */ (entry);
    if (seen.has(name)) throw new Error(`${where}: duplicate retired certificate ${JSON.stringify(name)}`);
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * @param {Record<string, unknown>} site
 * @returns {string | null}
 */
export function siteCertName(site) {
  const tls = isObject(site.tls) ? site.tls : {};
  if (typeof tls.cert_name === "string" && tls.cert_name.trim()) return tls.cert_name.trim();
  try {
    return hostNames(site)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * A site still uses a lineage when it is certificate-only, or TLS is not disabled.
 * @param {Record<string, unknown>} site
 */
export function siteUsesCertificate(site) {
  if (isCertificateOnlySite(site)) return true;
  const tls = isObject(site.tls) ? site.tls : {};
  return tls.enabled !== false;
}

/**
 * @param {Record<string, unknown>} cfg
 */
export function collectRetiredCertificatePlan(cfg) {
  const normalized = normalizeNginxWafConfig(cfg);
  /** @type {{ groupId: string, names: string[], keyPresent: boolean, systemIds: string[] }[]} */
  const groups = [];
  for (const group of normalized.deploymentGroups) {
    const acme = isObject(group.acme) ? group.acme : {};
    const keyPresent = Object.prototype.hasOwnProperty.call(acme, "retired_certificates");
    const names = parseRetiredCertificates(acme.retired_certificates, `deployment group ${group.id}`);
    const systemIds = group.deployments
      .map((d) => (typeof d.system_id === "string" ? d.system_id : typeof d.systemId === "string" ? d.systemId : ""))
      .filter(Boolean);
    groups.push({ groupId: group.id, names, keyPresent, systemIds });
  }
  return { groups, normalized };
}

/**
 * Groups whose hosts overlap this group's hosts, including the group itself (cert HA is per group).
 * @param {ReturnType<typeof collectRetiredCertificatePlan>["groups"]} groups
 * @param {string} groupId
 */
export function groupsSharingHosts(groups, groupId) {
  const self = groups.find((g) => g.groupId === groupId);
  if (!self) return [];
  const hosts = new Set(self.systemIds);
  return groups.filter((g) => g.groupId === groupId || g.systemIds.some((id) => hosts.has(id)));
}

/**
 * Refuse when any site that shares these hosts still uses the lineage as its cert name.
 * @param {Record<string, unknown>} cfg
 * @param {string[]} [groupIds] limit to these declaring groups; default all
 */
export function findRetiredCertificateConflicts(cfg, groupIds) {
  const { groups, normalized } = collectRetiredCertificatePlan(cfg);
  const wanted = groupIds ? new Set(groupIds) : null;
  /** @type {string[]} */
  const conflicts = [];
  for (const group of groups) {
    if (wanted && !wanted.has(group.groupId)) continue;
    if (!group.names.length) continue;
    const related = groupsSharingHosts(groups, group.groupId);
    const relatedIds = new Set(related.map((g) => g.groupId));
    for (const name of group.names) {
      for (const other of normalized.deploymentGroups) {
        if (!relatedIds.has(other.id)) continue;
        for (const site of other.sites) {
          if (!siteUsesCertificate(site)) continue;
          const certName = siteCertName(site);
          if (certName !== name) continue;
          const siteId = typeof site.id === "string" ? site.id : "(unnamed)";
          const how = isCertificateOnlySite(site)
            ? "certificate_only"
            : isObject(site.tls) && typeof site.tls.cert_name === "string" && site.tls.cert_name.trim()
              ? "cert_name"
              : "derived cert_name";
          conflicts.push(
            `retired certificate ${JSON.stringify(name)} is still used by site ${JSON.stringify(siteId)} in group ${JSON.stringify(other.id)} (${how} ${JSON.stringify(certName)})`,
          );
        }
      }
    }
  }
  return conflicts;
}

/**
 * Names that must be skipped on a host: union of retired lists from every group that includes it.
 * @param {Record<string, unknown>} cfg
 * @param {string} systemId
 */
export function retiredCertificatesForHost(cfg, systemId) {
  const { groups } = collectRetiredCertificatePlan(cfg);
  /** @type {string[]} */
  const names = [];
  let keyPresent = false;
  for (const group of groups) {
    if (!group.systemIds.includes(systemId)) continue;
    if (group.keyPresent) keyPresent = true;
    for (const name of group.names) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return { names, keyPresent };
}

/** @param {string[]} names */
export function renderRetiredCertsFile(names) {
  return `${JSON.stringify({ retired_certificates: names }, null, 2)}\n`;
}

/** @param {string} name */
export function lineagePaths(name) {
  return {
    live: `${LE_DIR}/live/${name}`,
    archive: `${LE_DIR}/archive/${name}`,
    renewal: `${LE_DIR}/renewal/${name}.conf`,
  };
}

/** @param {string} name */
export function nginxReferenceNeedle(name) {
  return `${LE_DIR}/live/${name}/`;
}

/** Read-only probes used by dry-run --read-host and by the live preflight. */
export function lineageProbeCommands(name) {
  const err = retiredCertificateNameError(name);
  if (err) throw new Error(err);
  const paths = lineagePaths(name);
  return {
    live: `test -e ${shellQuote(paths.live)}`,
    archive: `test -e ${shellQuote(paths.archive)}`,
    renewal: `test -f ${shellQuote(paths.renewal)}`,
    nginxRef: `grep -R -F -l --dereference-recursive -- ${shellQuote(nginxReferenceNeedle(name))} ${shellQuote(NGINX_DIR)}`,
  };
}

/**
 * Host script: refuse if nginx still references the lineage, otherwise delete that exact name.
 * Names are passed as a single-quoted literal. No glob, no regex.
 * @param {string} name
 */
export function renderRetireLineageScript(name) {
  const err = retiredCertificateNameError(name);
  if (err) throw new Error(err);
  return `#!/bin/bash
# hdc nginx-waf — retire one Let's Encrypt lineage (exact name only)
set -euo pipefail
NAME=${shellQuote(name)}
LE="\${HDC_LE_DIR:-/etc/letsencrypt}"
NGINX_DIR="\${HDC_NGINX_DIR:-/etc/nginx}"
REF="/etc/letsencrypt/live/\${NAME}/"
LIVE="\${LE}/live/\${NAME}"
ARCHIVE="\${LE}/archive/\${NAME}"
RENEWAL="\${LE}/renewal/\${NAME}.conf"

if [ -d "\${NGINX_DIR}" ]; then
  set +e
  refs=$(grep -R -F -l --dereference-recursive -- "\${REF}" "\${NGINX_DIR}" 2>/dev/null)
  grep_rc=$?
  set -e
  if [ "\${grep_rc}" -eq 0 ]; then
    echo "REFUSED nginx config still references \${REF}"
    printf '%s\\n' "\${refs}"
    exit 3
  fi
fi

present=0
live_present=0
archive_present=0
renewal_present=0
if [ -e "\${LIVE}" ] || [ -L "\${LIVE}" ]; then live_present=1; present=1; fi
if [ -e "\${ARCHIVE}" ] || [ -L "\${ARCHIVE}" ]; then archive_present=1; present=1; fi
if [ -e "\${RENEWAL}" ] || [ -L "\${RENEWAL}" ]; then renewal_present=1; present=1; fi

if [ "\${present}" -eq 0 ]; then
  echo "ALREADY_GONE \${NAME}"
  exit 0
fi

if command -v certbot >/dev/null 2>&1; then
  certbot delete --cert-name "\${NAME}" --non-interactive || true
fi

if [ -e "\${LIVE}" ] || [ -L "\${LIVE}" ]; then
  rm -rf -- "\${LIVE}"
  echo "REMOVED live \${LIVE}"
elif [ "\${live_present}" -eq 1 ]; then
  echo "REMOVED live \${LIVE}"
fi
if [ -e "\${ARCHIVE}" ] || [ -L "\${ARCHIVE}" ]; then
  rm -rf -- "\${ARCHIVE}"
  echo "REMOVED archive \${ARCHIVE}"
elif [ "\${archive_present}" -eq 1 ]; then
  echo "REMOVED archive \${ARCHIVE}"
fi
if [ -e "\${RENEWAL}" ] || [ -L "\${RENEWAL}" ]; then
  rm -f -- "\${RENEWAL}"
  echo "REMOVED renewal \${RENEWAL}"
elif [ "\${renewal_present}" -eq 1 ]; then
  echo "REMOVED renewal \${RENEWAL}"
fi

if [ -e "\${LIVE}" ] || [ -L "\${LIVE}" ] || [ -e "\${ARCHIVE}" ] || [ -L "\${ARCHIVE}" ] || [ -e "\${RENEWAL}" ] || [ -L "\${RENEWAL}" ]; then
  echo "FAILED leftover remains for \${NAME}"
  exit 4
fi

nginx -t
echo "RETIRED \${NAME}"
`;
}

/**
 * Run a retirement script locally. Used by tests; live maintain runs the same script over SSH.
 * @param {string} script
 * @param {NodeJS.ProcessEnv} env
 */
export function runLocalScript(script, env) {
  const r = spawnSync("bash", ["-s"], {
    input: script,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
