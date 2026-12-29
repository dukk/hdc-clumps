import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createConfigureExec } from "../../postfix-relay/lib/postfix-relay-configure.mjs";
import { resolveSiteAccessSettings } from "./deployments.mjs";
import { AUTH_BEARER_HASH_SCRIPT, groupUsesModsecurity, modsecurityProfilePath } from "./nginx-waf-policies.mjs";
import {
  DEFAULT_SELF_SIGNED_CERT,
  DEFAULT_SELF_SIGNED_KEY,
  DEFAULT_SITE_ROOT,
  MODSECURITY_RULES_FILE,
  WAF_MAPS_FILE,
  ACME_PEERS_FILE,
  renderAcmePeersUpstream,
  renderDefaultCatchAllVhost,
  renderHdcNginxInclude,
  renderHdcNginxMaps,
  renderModsecurityMainConf,
  renderSiteVhost,
  isCertificateOnlySite,
  hostNames,
  siteId,
  sitesNeedWebsocketMap,
  retryAfterMapForSite,
} from "./nginx-waf-render.mjs";
import { certExistsOnHost } from "./letsencrypt.mjs";
import { toUnixText } from "./unix-text.mjs";

const packageLibDir = dirname(fileURLToPath(import.meta.url));
const DEFAULT_404_ASSET = join(packageLibDir, "..", "assets", "default-404.html");

export { createConfigureExec };

/**
 * @param {string} s
 */
function shellQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {ReturnType<typeof createConfigureExec>} exec
 * @param {string} cmd
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} log
 */
function runChecked(exec, cmd, log) {
  log.info(`${exec.label}: ${cmd.split("\n")[0].slice(0, 120)}`);
  const r = exec.run(cmd, { capture: true });
  if (r.status !== 0) {
    const detail = `${r.stderr}${r.stdout}`.trim() || `exit ${r.status}`;
    throw new Error(detail);
  }
  return r;
}

/**
 * @param {ReturnType<typeof createConfigureExec>} exec
 * @param {string} remotePath
 * @param {string} content
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} log
 */
function uploadFile(exec, remotePath, content, log) {
  const b64 = Buffer.from(toUnixText(content), "utf8").toString("base64");
  runChecked(exec, `echo ${shellQuote(b64)} | base64 -d > ${shellQuote(remotePath)}`, log);
}

/**
 * Upload hdc-waf.conf with OWASP CRS includes and verify CRS paths on the host.
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGlobalSettings>} opts.global
 * @param {boolean} [opts.verifyPackages]
 */
export function configureModsecurityProfiles(opts) {
  const { exec, log, global, verifyPackages = true, pruneStale = false } = opts;
  const profiles = global.groupPolicyPlan?.modsecurityProfiles || [];
  if (!profiles.length) {
    return { configured: false, profiles: [] };
  }

  if (verifyPackages && profiles.length) {
    const sample = profiles[0];
    runChecked(exec, `test -f ${shellQuote(sample.crsSetup)}`, log);
    const rulesCheck = exec.run(
      `sh -c 'ls ${String(sample.crsRulesGlob).replace(/'/g, `'\\''`)} 2>/dev/null | head -1'`,
      { capture: true },
    );
    if (rulesCheck.status !== 0 || !rulesCheck.stdout.trim()) {
      throw new Error(
        `OWASP CRS rules not found at ${sample.crsRulesGlob} — install modsecurity-crs package`,
      );
    }
  }

  runChecked(exec, "mkdir -p /etc/modsecurity /var/log/nginx", log);
  /** @type {string[]} */
  const written = [];
  for (const profile of profiles) {
    if (profile.enabled === false) continue;
    const profileId = String(profile.profileId);
    const path = modsecurityProfilePath(profileId);
    const conf = renderModsecurityMainConf({
      ruleEngine: String(profile.ruleEngine),
      crsSetup: String(profile.crsSetup),
      crsRulesGlob: String(profile.crsRulesGlob),
      unicodeMap: typeof profile.unicodeMap === "string" ? profile.unicodeMap : "",
      auditLog: String(profile.auditLog),
      auditLogFormat:
        typeof profile.auditLogFormat === "string" ? profile.auditLogFormat : "json",
      profileId,
    });
    uploadFile(exec, path, conf, log);
    runChecked(exec, `chmod 644 ${shellQuote(path)}`, log);
    written.push(path);
    runChecked(
      exec,
      `touch ${shellQuote(profile.auditLog)} && chown www-data:adm ${shellQuote(profile.auditLog)} 2>/dev/null || chown www-data:www-data ${shellQuote(profile.auditLog)} 2>/dev/null || true`,
      log,
    );
  }

  // Legacy default file for global include fallback
  const primary = profiles.find((p) => p.enabled !== false) || profiles[0];
  if (primary) {
    uploadFile(
      exec,
      MODSECURITY_RULES_FILE,
      renderModsecurityMainConf({
        ruleEngine: String(primary.ruleEngine),
        crsSetup: String(primary.crsSetup),
        crsRulesGlob: String(primary.crsRulesGlob),
        unicodeMap: typeof primary.unicodeMap === "string" ? primary.unicodeMap : "",
        auditLog: String(primary.auditLog),
        auditLogFormat:
          typeof primary.auditLogFormat === "string" ? primary.auditLogFormat : "json",
        profileId: String(primary.profileId),
      }),
      log,
    );
  }

  if (pruneStale) {
    const list = runChecked(
      exec,
      "ls -1 /etc/modsecurity/hdc-waf-*.conf 2>/dev/null || true",
      log,
    );
    for (const p of list.stdout.trim().split("\n").filter(Boolean)) {
      if (p === MODSECURITY_RULES_FILE) continue;
      if (!written.includes(p)) {
        runChecked(exec, `rm -f ${shellQuote(p)}`, log);
      }
    }
  }

  return { configured: true, profiles: written };
}

/** @deprecated Use configureModsecurityProfiles */
export function configureModsecurityCrs(opts) {
  const { exec, log, global, verifyPackages = true } = opts;
  if (!global.modsecurityEnabled) return { configured: false };
  return configureModsecurityProfiles({ exec, log, global, verifyPackages });
}

/**
 * Upload /etc/nginx/hdc/waf-global.conf and waf-maps.conf
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGroupSettings>} opts.global
 * @param {Record<string, unknown>[]} opts.allSites
 */

/**
 * Install ngx_http_perl_module and upload the Authorization SHA-256 helper (never logs the token).
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 */
export function ensureAuthBearerHashSupport(opts) {
  const { exec, log } = opts;
  runChecked(
    exec,
    "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y libnginx-mod-http-perl",
    log,
  );
  const scriptPath = join(packageLibDir, "..", "assets", "auth_bearer_hash.pl");
  const script = readFileSync(scriptPath, "utf8");
  runChecked(exec, "mkdir -p /etc/nginx/hdc", log);
  uploadFile(exec, AUTH_BEARER_HASH_SCRIPT, script, log);
}

/** nginx -V is the capability probe for the built-in auth_request module. */
export const NGINX_VERSION_CMD = "nginx -V 2>&1";

/**
 * Ubuntu 24.04 nginx 1.24 builds http_auth_request_module in.
 * @param {string} output
 */
export function nginxConfigureHasAuthRequest(output) {
  const text = String(output ?? "");
  if (/--without-http_auth_request_module(?:\s|$)/.test(text)) return false;
  return /(?:^|\s)--with-http_auth_request_module(?:\s|$)/.test(text);
}

/**
 * Fail before any nginx-waf file is written when Access jwt mode needs auth_request.
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 */
export function assertNginxAuthRequestModule(opts) {
  const { exec, log } = opts;
  log.info(`${exec.label}: ${NGINX_VERSION_CMD}`);
  const r = exec.run(NGINX_VERSION_CMD, { capture: true });
  const detail = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim();
  if ((r.status ?? 1) !== 0) {
    throw new Error(
      `cloudflare_access mode jwt requires nginx with http_auth_request_module; ${NGINX_VERSION_CMD} failed: ${detail || `exit ${r.status}`}`,
    );
  }
  if (!nginxConfigureHasAuthRequest(detail)) {
    throw new Error(
      "cloudflare_access mode jwt requires nginx built with --with-http_auth_request_module (nginx -V). Ubuntu 24.04 nginx 1.24 includes this module.",
    );
  }
}

/**
 * Install the localhost Access JWT verifier. auth_request is built into Ubuntu nginx.
 * Called only when a site opts into cloudflare_access mode jwt.
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {{ aud: string; teamDomain: string }[]} opts.apps
 */
export function ensureAccessJwtSupport(opts) {
  const { exec, log, apps } = opts;
  assertNginxAuthRequestModule({ exec, log });
  runChecked(
    exec,
    "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y python3 openssl",
    log,
  );
  const scriptPath = join(packageLibDir, "..", "assets", "hdc-nginx-waf-access-jwt.py");
  const script = readFileSync(scriptPath, "utf8");
  runChecked(exec, "mkdir -p /etc/hdc /usr/local/sbin", log);
  uploadFile(exec, "/usr/local/sbin/hdc-nginx-waf-access-jwt", script, log);
  runChecked(exec, "chmod 755 /usr/local/sbin/hdc-nginx-waf-access-jwt", log);
  const config = JSON.stringify(
    {
      apps: apps.map((a) => ({
        aud: a.aud,
        team_domain: a.teamDomain.startsWith("https://")
          ? a.teamDomain
          : `https://${a.teamDomain.replace(/^https?:\/\//, "")}`,
      })),
    },
    null,
    2,
  );
  uploadFile(exec, "/etc/hdc/nginx-waf-access-jwt.json", `${config}\n`, log);
  runChecked(exec, "chmod 755 /etc/hdc && chmod 644 /etc/hdc/nginx-waf-access-jwt.json", log);
  const unit = `[Unit]
Description=hdc nginx-waf Cloudflare Access JWT verifier
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 /usr/local/sbin/hdc-nginx-waf-access-jwt
Restart=on-failure
User=www-data
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
`;
  uploadFile(exec, "/etc/systemd/system/hdc-nginx-waf-access-jwt.service", unit, log);
  runChecked(
    exec,
    "systemctl daemon-reload && systemctl enable --now hdc-nginx-waf-access-jwt.service && systemctl restart hdc-nginx-waf-access-jwt.service",
    log,
  );
}

export function uploadHdcNginxGlobalInclude(opts) {
  const { exec, log, global, allSites } = opts;
  runChecked(exec, "mkdir -p /etc/nginx/hdc", log);
  const plan = global.groupPolicyPlan || {
    blockCommonExploits: false,
    rateLimitZones: [],
  };
  if (plan.authBearerHash) {
    ensureAuthBearerHashSupport({ exec, log });
  }
  if (plan.accessJwt) {
    ensureAccessJwtSupport({ exec, log, apps: plan.accessJwtApps || [] });
  }
  const maps = renderHdcNginxMaps({
    websocketMapEnabled: sitesNeedWebsocketMap(allSites),
    blockCommonExploits: plan.blockCommonExploits,
    rateLimitZones: plan.rateLimitZones || [],
    connLimitZones: plan.connLimitZones || [],
    authBearerHash: plan.authBearerHash === true,
    retryAfterMaps: (allSites || []).map(retryAfterMapForSite).filter(Boolean),
  });
  uploadFile(exec, WAF_MAPS_FILE, maps, log);
  const include = renderHdcNginxInclude({
    modsecurityEnabled: global.modsecurityEnabled && groupUsesModsecurity(plan),
  });
  uploadFile(exec, "/etc/nginx/hdc/waf-global.conf", include, log);
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGlobalSettings>} opts.global
 * @param {boolean} [opts.dns01]
 * @param {Record<string, unknown>[]} [opts.allSites]
 */
export function installNginxWafBase(opts) {
  const { exec, log, global, dns01, allSites = [], rootCaContent = "" } = opts;
  const pkgs = [
    "nginx",
    "libmodsecurity3",
    "libnginx-mod-http-modsecurity",
    "modsecurity-crs",
    "certbot",
    "python3-certbot-nginx",
    "rsync",
    "openssh-client",
  ];
  if (dns01) pkgs.push("python3-certbot-dns-rfc2136");
  if (global.groupPolicyPlan?.authBearerHash) pkgs.push("libnginx-mod-http-perl");
  runChecked(
    exec,
    `export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y ${pkgs.join(" ")}`,
    log,
  );
  if (global.groupPolicyPlan?.accessJwt) {
    assertNginxAuthRequestModule({ exec, log });
  }
  runChecked(exec, "mkdir -p /etc/nginx/hdc /var/www/letsencrypt", log);
  uploadHdcNginxGlobalInclude({ exec, log, global, allSites });
  runChecked(
    exec,
    `grep -q 'hdc/waf-global.conf' /etc/nginx/nginx.conf || ` +
      `sed -i '/http {/a\\    include /etc/nginx/hdc/waf-global.conf;' /etc/nginx/nginx.conf`,
    log,
  );
  runChecked(
    exec,
    "test -f /etc/letsencrypt/options-ssl-nginx.conf || " +
      "cp /usr/lib/python3/dist-clumps/certbot_nginx/_internal/tls_configs/options-ssl-nginx.conf " +
      "/etc/letsencrypt/options-ssl-nginx.conf 2>/dev/null || true",
    log,
  );
  runChecked(
    exec,
    "test -f /etc/letsencrypt/ssl-dhparams.pem || " +
      "openssl dhparam -out /etc/letsencrypt/ssl-dhparams.pem 2048 2>/dev/null || true",
    log,
  );

  if (global.modsecurityEnabled) {
    configureModsecurityProfiles({ exec, log, global, verifyPackages: true });
  }
  installAcmeRootCa({ exec, log, global, rootCaContent });
  ensureDefaultSiteInfrastructure({ exec, log, global });
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGroupSettings>} opts.global
 */
export function ensureDefaultSiteInfrastructure(opts) {
  const { exec, log } = opts;
  runChecked(exec, `mkdir -p ${shellQuote(DEFAULT_SITE_ROOT)} /etc/nginx/hdc`, log);
  runChecked(
    exec,
    `test -f ${shellQuote(DEFAULT_SELF_SIGNED_CERT)} || openssl req -x509 -nodes -days 3650 -newkey rsa:2048 ` +
      `-keyout ${shellQuote(DEFAULT_SELF_SIGNED_KEY)} -out ${shellQuote(DEFAULT_SELF_SIGNED_CERT)} ` +
      `-subj ${shellQuote("/CN=hdc-waf-default")}`,
    log,
  );
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGroupSettings>} opts.global
 * @param {string} [opts.rootCaContent] PEM content for custom ACME trust
 */
export function installAcmeRootCa(opts) {
  const { exec, log, global, rootCaContent } = opts;
  if (global.acmeProvider !== "custom" || !global.rootCaPath) return { installed: false };
  if (!rootCaContent || !rootCaContent.trim()) {
    log.info(`custom ACME root CA not provided — ensure ${global.rootCaPath} exists on host`);
    return { installed: false, skipped: true };
  }
  runChecked(exec, `mkdir -p $(dirname ${shellQuote(global.rootCaPath)})`, log);
  uploadFile(exec, global.rootCaPath, rootCaContent.trim() + "\n", log);
  runChecked(exec, `chmod 644 ${shellQuote(global.rootCaPath)}`, log);
  return { installed: true, path: global.rootCaPath };
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGroupSettings>} opts.global
 */
export function configureDefaultCatchAllSite(opts) {
  const { exec, log, global, acmeChallengeProxy = "", acmePeers = [] } = opts;
  if (!global.defaultSiteEnabled) {
    runChecked(
      exec,
      `rm -f /etc/nginx/sites-enabled/hdc-default.conf /etc/nginx/sites-available/hdc-default.conf`,
      log,
    );
    return { enabled: false };
  }
  const html = readFileSync(DEFAULT_404_ASSET, "utf8");
  uploadFile(exec, `${DEFAULT_SITE_ROOT}/index.html`, html, log);
  const http01 = global.challenge === "http-01";
  const vhost = renderDefaultCatchAllVhost({
    webroot: DEFAULT_SITE_ROOT,
    acmeWebroot: http01 && (!acmeChallengeProxy || acmePeers.length) ? global.webroot : "",
    acmeChallengeProxy: http01 ? acmeChallengeProxy : "",
    acmePeers: http01 ? acmePeers : [],
  });
  const avail = "/etc/nginx/sites-available/hdc-default.conf";
  uploadFile(exec, avail, vhost, log);
  runChecked(exec, `ln -sf ${shellQuote(avail)} /etc/nginx/sites-enabled/hdc-default.conf`, log);
  runChecked(
    exec,
    "rm -f /etc/nginx/sites-enabled/default /etc/nginx/sites-available/default 2>/dev/null || true",
    log,
  );
  return { enabled: true, path: avail };
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGlobalSettings>} opts.global
 * @param {Record<string, unknown>[]} opts.sites
 * @param {Record<string, unknown>[]} [opts.allSites] Full site list for global WebSocket map (defaults to sites)
 * @param {boolean} [opts.pruneStaleSites] Remove hdc-* vhosts on host not in sites[] (default true)
 * @param {string} [opts.wafNodeId] deployment.system_id baked into upstream headers
 * @param {string} [opts.acmeChallengeProxy] peer only: "http://<cert-primary-ip>" for :80 ACME challenges
 * @param {string[]} [opts.acmePeers] cert HA: other WAF nodes (host[:port]); serve own webroot, fall back to peers
 */
export function configureNginxWafSites(opts) {
  const {
    exec,
    log,
    global,
    sites,
    allSites = sites,
    pruneStaleSites = true,
    wafNodeId,
    acmeChallengeProxy = "",
    acmePeers = [],
  } = opts;
  if (global.groupPolicyPlan?.accessJwt) {
    assertNginxAuthRequestModule({ exec, log });
  }
  runChecked(exec, "mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled", log);
  uploadHdcNginxGlobalInclude({ exec, log, global, allSites });
  const peersUpstream = global.challenge === "http-01" ? renderAcmePeersUpstream(acmePeers) : "";
  if (peersUpstream) {
    uploadFile(exec, ACME_PEERS_FILE, `# Managed by hdc nginx-waf (cert HA) — do not edit manually\n${peersUpstream}\n`, log);
  } else {
    runChecked(exec, `rm -f ${shellQuote(ACME_PEERS_FILE)}`, log);
  }

  /** @type {string[]} */
  const enabledIds = [];

  configureDefaultCatchAllSite({ exec, log, global, acmeChallengeProxy, acmePeers: peersUpstream ? acmePeers : [] });

  for (const site of sites) {
    if (isCertificateOnlySite(site)) continue;
    const id = siteId(site);
    const tls = site.tls && typeof site.tls === "object" ? site.tls : {};
    const certName =
      typeof tls.cert_name === "string" && tls.cert_name.trim()
        ? tls.cert_name.trim()
        : hostNames(site)[0];
    const deferTls = tls.enabled !== false && !certExistsOnHost(exec, certName);
    const access = resolveSiteAccessSettings(site, global);
    const vhost = renderSiteVhost({
      site,
      modsecurityEnabled: global.modsecurityEnabled,
      http01Acme: global.challenge === "http-01",
      webroot: global.webroot,
      deferTlsUntilCertExists: deferTls,
      clientIp: access.clientIp,
      cloudflareIpv4: access.cloudflareIpv4,
      wafNodeId,
      acmeChallengeProxy,
      acmePeers: peersUpstream ? acmePeers : [],
      policyCatalog: global.policyDefinitions,
    });
    const avail = `/etc/nginx/sites-available/hdc-${id}.conf`;
    uploadFile(exec, avail, vhost, log);
    runChecked(exec, `ln -sf ${shellQuote(avail)} /etc/nginx/sites-enabled/hdc-${id}.conf`, log);
    enabledIds.push(id);
  }

  if (pruneStaleSites) {
    const list = runChecked(
      exec,
      "ls -1 /etc/nginx/sites-enabled/hdc-*.conf 2>/dev/null || true",
      log,
    );
    const existing = list.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((p) => {
        const m = p.match(/hdc-([^.]+)\.conf$/);
        return m ? m[1] : null;
      })
      .filter(Boolean);

    for (const oldId of existing) {
      if (oldId === "default") continue;
      if (!enabledIds.includes(/** @type {string} */ (oldId))) {
        runChecked(
          exec,
          `rm -f /etc/nginx/sites-enabled/hdc-${oldId}.conf /etc/nginx/sites-available/hdc-${oldId}.conf`,
          log,
        );
        log.info(`removed stale site ${oldId}`);
      }
    }
  }

  runChecked(exec, "nginx -t", log);
  runChecked(
    exec,
    "systemctl enable nginx && (systemctl is-active --quiet nginx && systemctl reload nginx || systemctl start nginx)",
    log,
  );
  return { enabled_site_ids: enabledIds, prune_stale_sites: pruneStaleSites };
}

/**
 * Full configure: base + sites.
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGlobalSettings>} opts.global
 * @param {Record<string, unknown>[]} opts.sites
 * @param {boolean} [opts.skipBaseInstall]
 * @param {string} [opts.wafNodeId]
 */
export function configureNginxWaf(opts) {
  const {
    exec,
    log,
    global,
    sites,
    skipBaseInstall,
    wafNodeId,
    rootCaContent = "",
    acmeChallengeProxy = "",
    acmePeers = [],
  } = opts;
  if (!skipBaseInstall) {
    installNginxWafBase({
      exec,
      log,
      global,
      dns01: global.challenge === "dns-01",
      allSites: sites,
      rootCaContent,
    });
  } else if (global.modsecurityEnabled) {
    configureModsecurityProfiles({ exec, log, global, verifyPackages: false });
  }
  const sitesResult = configureNginxWafSites({
    exec,
    log,
    global,
    sites,
    allSites: sites,
    wafNodeId,
    acmeChallengeProxy,
    acmePeers,
  });
  return { ...sitesResult };
}

/**
 * Re-apply OWASP CRS ModSecurity config without apt (maintain default path).
 * @param {object} opts
 * @param {ReturnType<typeof createConfigureExec>} opts.exec
 * @param {import("../../../lib/host-provisioner.mjs").ProvisionLog} opts.log
 * @param {ReturnType<typeof import("./deployments.mjs").nginxWafGlobalSettings>} opts.global
 */
export function maintainModsecurityCrs(opts) {
  const { exec, log, global } = opts;
  if (!global.modsecurityEnabled) return { configured: false };
  return configureModsecurityProfiles({
    exec,
    log,
    global,
    verifyPackages: false,
    pruneStale: true,
  });
}
