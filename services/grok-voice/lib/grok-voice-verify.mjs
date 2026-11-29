/**
 * grok-voice end-to-end checks (read-only). No secrets are read or printed.
 */
import https from "node:https";
import http from "node:http";

import { loadClumpConfigFromClumpRoot } from "hdc/package/clump-run-config.mjs";
import { flagGet, flagNumber } from "hdc/package/parse-argv-flags.mjs";
import { loadNginxWafEdge } from "hdc/package/service-health/resolve-endpoints.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";

const CLUMP_CONFIG_EXAMPLE = "clumps/services/grok-voice/config.example.json";
const WAF_DEFAULT_CERT_CN = "hdc-waf-default";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** @param {string} clumpRoot */
export function loadGrokVoiceConfig(clumpRoot) {
  const loaded = loadClumpConfigFromClumpRoot(clumpRoot, { exampleRel: CLUMP_CONFIG_EXAMPLE });
  const data = isObject(loaded?.data) ? loaded.data : {};
  const defaults = isObject(data.defaults) ? data.defaults : {};
  const svc = isObject(defaults.grok_voice) ? defaults.grok_voice : {};
  const deployments = Array.isArray(data.deployments) ? data.deployments.filter(isObject) : [];
  return { svc, deployments, configPath: loaded?.path ?? null };
}

/**
 * @param {Record<string, unknown>[]} deployments
 * @param {Record<string, string>} flags
 */
export function selectDeployments(deployments, flags) {
  const sys = flagGet(flags, "system-id", "system_id");
  const inst = flagGet(flags, "instance");
  return deployments.filter((d) => {
    const id = String(d.system_id ?? "");
    if (sys) return id === sys;
    if (inst) return id.endsWith(`-${inst}`);
    return true;
  });
}

/** @param {Record<string, unknown>} dep */
export function guestIp(dep) {
  const lxc = isObject(dep.proxmox) && isObject(dep.proxmox.lxc) ? dep.proxmox.lxc : {};
  if (typeof lxc.ip === "string" && lxc.ip) return lxc.ip.split("/")[0];
  const ssh = isObject(dep.configure) && isObject(dep.configure.ssh) ? dep.configure.ssh : {};
  return typeof ssh.host === "string" ? ssh.host : null;
}

/**
 * GET a URL. Options: connect to `connectIp` with SNI/Host of the URL, strict or insecure TLS.
 * @param {{ url: string; connectIp?: string; insecure?: boolean; timeoutMs: number }} o
 * @returns {Promise<{ status: number|null; body: string; cert: { subject_cn?: string; issuer?: string; valid_to?: string } | null; error?: string }>}
 */
function get(o) {
  return new Promise((resolve) => {
    const u = new URL(o.url);
    const isHttps = u.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        method: "GET",
        host: o.connectIp || u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        headers: { Host: u.host, "User-Agent": "hdc-grok-voice-verify" },
        servername: isHttps ? u.hostname : undefined,
        rejectUnauthorized: isHttps ? !o.insecure : undefined,
        timeout: o.timeoutMs,
      },
      (res) => {
        let cert = null;
        if (isHttps && res.socket && typeof res.socket.getPeerCertificate === "function") {
          const c = res.socket.getPeerCertificate();
          if (c && Object.keys(c).length) {
            cert = {
              subject_cn: c.subject?.CN,
              issuer: [c.issuer?.O, c.issuer?.CN].filter(Boolean).join(" / "),
              valid_to: c.valid_to,
            };
          }
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          if (body.length < 4096) body += d;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? null, body, cert }));
      },
    );
    req.on("timeout", () => req.destroy(new Error(`timeout after ${o.timeoutMs}ms`)));
    req.on("error", (e) => resolve({ status: null, body: "", cert: null, error: e.message }));
    req.end();
  });
}

/** @param {string} body */
function healthJson(body) {
  try {
    const j = JSON.parse(body);
    return isObject(j) ? j : null;
  } catch {
    return null;
  }
}

/**
 * @param {Awaited<ReturnType<typeof get>>} r
 * @param {{ requireRealCert?: boolean }} [opts]
 */
function judge(r, opts = {}) {
  const j = healthJson(r.body);
  const isGrokVoice = !!j && j.ok === true && j.service === "grok-voice";
  const defaultCert = r.cert?.subject_cn === WAF_DEFAULT_CERT_CN;
  let ok = r.status === 200 && isGrokVoice;
  /** @type {string} */
  let detail;
  if (r.error) detail = r.error;
  else if (r.status !== 200) detail = `http ${r.status}`;
  else if (!isGrokVoice) detail = /No site matches/i.test(r.body) ? "nginx-waf default site (vhost not deployed)" : "200 but not grok-voice JSON";
  else detail = "grok-voice healthz ok";
  if (opts.requireRealCert && defaultCert) {
    ok = false;
    detail += `; cert is ${WAF_DEFAULT_CERT_CN} (no cert for host)`;
  }
  return {
    ok,
    http_code: r.status,
    detail,
    cert: r.cert,
    health: isGrokVoice
      ? { service: j.service, llm_configured: j.llm_configured, twilio_configured: j.twilio_configured, channels: j.channels }
      : null,
  };
}

/**
 * @param {{ clumpRoot: string; flags: Record<string, string> }} o
 */
export async function runVerify(o) {
  const { svc, deployments, configPath } = loadGrokVoiceConfig(o.clumpRoot);
  const timeoutMs = flagNumber(flagGet(o.flags, "timeout"), 10) * 1000;
  const port = Number(svc.port) > 0 ? Number(svc.port) : 8080;
  const publicUrl = typeof svc.public_url === "string" ? svc.public_url.replace(/\/+$/, "") : "";
  const host = publicUrl ? new URL(publicUrl).hostname : "";

  /** @type {Record<string, unknown>} */
  const layers = {};

  const lan = [];
  for (const dep of selectDeployments(deployments, o.flags)) {
    const ip = guestIp(dep);
    if (!ip) {
      lan.push({ system_id: dep.system_id, ok: false, detail: "no guest ip in config" });
      continue;
    }
    const r = await get({ url: `http://${ip}:${port}/healthz`, timeoutMs });
    lan.push({ system_id: dep.system_id, url: `http://${ip}:${port}/healthz`, ...judge(r) });
  }
  layers.lan = { ok: lan.length > 0 && lan.every((x) => x.ok), instances: lan };

  let wafIps = [];
  let wafSiteDeclared = null;
  try {
    const edge = loadNginxWafEdge(repoRoot());
    wafIps = Array.isArray(edge?.ips) ? edge.ips : [];
    if (host && edge?.sitesByHost instanceof Map) wafSiteDeclared = edge.sitesByHost.has(host.toLowerCase());
  } catch (e) {
    layers.waf_config_error = String(e?.message ?? e);
  }
  if (!wafIps.length && Array.isArray(svc.trust_proxy)) wafIps = svc.trust_proxy.map(String);
  if (host && wafIps.length) {
    const nodes = [];
    for (const ip of wafIps) {
      const r = await get({ url: `https://${host}/healthz`, connectIp: ip, insecure: true, timeoutMs });
      nodes.push({ ip, ...judge(r, { requireRealCert: true }) });
    }
    // Pass when at least one node serves the site with a real cert; report every node.
    layers.waf = { ok: nodes.some((n) => n.ok), all_nodes_ok: nodes.every((n) => n.ok), site_in_nginx_waf_config: wafSiteDeclared, nodes };
  } else {
    layers.waf = { ok: null, skipped: true, detail: !host ? "no public_url" : "no waf ips" };
  }

  if (flagGet(o.flags, "skip-public", "skip_public") !== undefined || !publicUrl) {
    layers.public = { ok: null, skipped: true, detail: publicUrl ? "--skip-public" : "no public_url" };
  } else {
    const r = await get({ url: `${publicUrl}/healthz`, timeoutMs: Math.max(timeoutMs, 30000) });
    const j = judge(r, { requireRealCert: true });
    if (r.status === 522) j.detail = "cloudflare 522: origin unreachable (waf node down?)";
    if (r.status === 526) j.detail = "cloudflare 526: origin cert invalid for host (vhost/cert not deployed on a waf node)";
    layers.public = { url: `${publicUrl}/healthz`, ...j };
  }

  const ok = Object.values(layers).every((l) => !isObject(l) || l.skipped || l.ok === true || !("ok" in l));
  return { target: "grok-voice", verb: "query", ok, config: configPath, public_url: publicUrl || null, layers };
}
