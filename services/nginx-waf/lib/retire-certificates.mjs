/**
 * Apply declared certificate retirements on WAF hosts.
 *
 * Full maintain calls this only after vhost pruning and nginx reload.
 * `--retire-certs` calls it without a site push, and refuses first if any host
 * nginx config still references the lineage.
 */
import { readFileSync } from "node:fs";

import { uploadNginxWafFile } from "./nginx-waf-upload.mjs";
import {
  CERT_HA_TOOL_PATH,
  certHaInstalled,
} from "./cert-ha.mjs";
import { CERT_SYNC_SCRIPT_PATH } from "./cert-sync.mjs";
import { renderCertSyncScript } from "./nginx-waf-render.mjs";
import { findPeerDeployment, sshTargetFromDeployment } from "./deployments.mjs";
import {
  RETIRED_CERTS_PATH,
  collectRetiredCertificatePlan,
  findRetiredCertificateConflicts,
  lineagePaths,
  lineageProbeCommands,
  renderRetiredCertsFile,
  renderRetireLineageScript,
  retiredCertificatesForHost,
  shellQuote,
} from "./retired-certificates.mjs";

const CERT_HA_TOOL_ASSET = new URL("../assets/hdc-nginx-waf-certs.py", import.meta.url);

/**
 * @param {{ run: Function, label?: string }} exec
 * @param {string} cmd
 */
function runCapture(exec, cmd) {
  try {
    const r = exec.run(cmd, { capture: true });
    return {
      status: r?.status ?? 1,
      stdout: String(r?.stdout ?? ""),
      stderr: String(r?.stderr ?? ""),
      offline: false,
    };
  } catch (e) {
    return {
      status: 1,
      stdout: "",
      stderr: String(/** @type {Error} */ (e).message || e),
      offline: true,
    };
  }
}

/**
 * @param {{ run: Function }} exec
 * @param {string} remotePath
 * @param {string} content
 */
function uploadFile(exec, remotePath, content, mode = "644") {
  try {
    uploadNginxWafFile(exec, remotePath, content, null, { mode });
  } catch (e) {
    const message = String(/** @type {Error} */ (e).message || e);
    if (/timed out|Connection timed out|Could not resolve|No route to host|Connection refused/i.test(message)) {
      throw new Error(message);
    }
    throw new Error(message || `upload failed: ${remotePath}`);
  }
}

/**
 * Probe one host for one lineage. Read-only.
 * @param {{ run: Function, label?: string }} exec
 * @param {string} name
 */
export function probeLineageOnHost(exec, name) {
  const cmds = lineageProbeCommands(name);
  const live = runCapture(exec, cmds.live);
  if (live.offline) {
    return { offline: true, message: live.stderr || "host unreachable", paths: [], already_gone: false, refused: null };
  }
  const archive = runCapture(exec, cmds.archive);
  const renewal = runCapture(exec, cmds.renewal);
  if (archive.offline || renewal.offline) {
    return { offline: true, message: archive.stderr || renewal.stderr || "host unreachable", paths: [], already_gone: false, refused: null };
  }
  const ref = runCapture(exec, cmds.nginxRef);
  if (ref.offline) {
    return { offline: true, message: ref.stderr || "host unreachable", paths: [], already_gone: false, refused: null };
  }
  const paths = lineagePaths(name);
  /** @type {string[]} */
  const present = [];
  if (live.status === 0) present.push(paths.live);
  if (archive.status === 0) present.push(paths.archive);
  if (renewal.status === 0) present.push(paths.renewal);
  const refused =
    ref.status === 0
      ? `nginx config still references ${`/etc/letsencrypt/live/${name}/`}${ref.stdout.trim() ? `: ${ref.stdout.trim().split("\n").join(", ")}` : ""}`
      : null;
  return {
    offline: false,
    message: "",
    paths: present,
    already_gone: present.length === 0,
    refused,
  };
}

/**
 * @param {object} opts
 * @param {Record<string, unknown>} opts.cfg
 * @param {{ groupId: string, deployments: { systemId: string }[] }[]} opts.groupContexts
 * @param {(deployment: Record<string, any>) => { run: Function, label?: string }} opts.makeExec
 * @param {boolean} opts.readHost
 * @param {boolean} opts.requireNoNginxRef refuse the whole plan if any reachable host still references a lineage
 * @param {string[]} [opts.groupIds]
 */
export function planCertificateRetirement(opts) {
  const conflicts = findRetiredCertificateConflicts(opts.cfg, opts.groupIds);
  const { groups } = collectRetiredCertificatePlan(opts.cfg);
  const wanted = opts.groupIds ? new Set(opts.groupIds) : null;
  /** @type {Record<string, unknown>[]} */
  const hosts = [];
  let ok = conflicts.length === 0;

  for (const ctx of opts.groupContexts) {
    if (wanted && !wanted.has(ctx.groupId)) continue;
    const group = groups.find((g) => g.groupId === ctx.groupId);
    const names = group?.names ?? [];
    if (!names.length) continue;
    for (const deployment of ctx.deployments) {
      /** @type {Record<string, unknown>} */
      const entry = {
        system_id: deployment.systemId,
        deployment_group: ctx.groupId,
        retired_certificates: names,
        host_state_checked: opts.readHost,
      };
      if (!opts.readHost) {
        entry.message = "host state wasn't checked";
        entry.would_remove = names.map((name) => ({ name, paths: Object.values(lineagePaths(name)), host_state: "not checked" }));
        hosts.push(entry);
        continue;
      }
      const exec = opts.makeExec(deployment);
      /** @type {Record<string, unknown>[]} */
      const lineages = [];
      for (const name of names) {
        const probe = probeLineageOnHost(exec, name);
        if (probe.offline) {
          ok = false;
          lineages.push({ name, offline: true, message: `offline: ${probe.message}` });
          continue;
        }
        if (probe.refused) {
          ok = false;
          lineages.push({ name, refused: probe.refused, would_remove: [] });
          continue;
        }
        lineages.push({
          name,
          already_gone: probe.already_gone,
          would_remove: probe.paths,
          message: probe.already_gone ? "already gone" : undefined,
        });
      }
      entry.lineages = lineages;
      if (lineages.some((l) => l.offline || l.refused)) entry.ok = false;
      hosts.push(entry);
    }
  }

  if (opts.requireNoNginxRef && opts.readHost) {
    for (const host of hosts) {
      const lineages = Array.isArray(host.lineages) ? host.lineages : [];
      if (lineages.some((l) => l && typeof l === "object" && l.refused)) ok = false;
    }
  }

  return { ok, conflicts, hosts };
}

/**
 * Write the retired-name file, and refresh the on-host tool / legacy sync script so a retired
 * name cannot be copied back. Does not delete lineages.
 * @param {object} opts
 * @param {{ run: Function, label?: string }} opts.exec
 * @param {string[]} opts.names
 * @param {{ info?: Function }} [opts.log]
 * @param {Record<string, any>} [opts.deployment]
 * @param {Record<string, any> | null} [opts.peer]
 */
export function deliverRetiredCertificateList(opts) {
  const { exec, names, log } = opts;

  // Tool first. A failed upload must not write the retired list or delete a lineage.
  const ha = runCapture(exec, `test -x ${shellQuote(CERT_HA_TOOL_PATH)}`);
  if (ha.offline) throw new Error(ha.stderr || "host unreachable");
  if (ha.status === 0) {
    const tool = readFileSync(CERT_HA_TOOL_ASSET, "utf8");
    uploadFile(exec, CERT_HA_TOOL_PATH, tool, "755");
  }

  const sync = runCapture(exec, `test -x ${shellQuote(CERT_SYNC_SCRIPT_PATH)}`);
  if (sync.offline) throw new Error(sync.stderr || "host unreachable");
  if (sync.status === 0 && opts.peer) {
    const peerTarget = sshTargetFromDeployment(opts.peer);
    uploadFile(
      exec,
      CERT_SYNC_SCRIPT_PATH,
      renderCertSyncScript({ peerUser: peerTarget.user, peerHost: peerTarget.host }),
      "755",
    );
  }

  runCapture(exec, "install -d -m 755 /etc/hdc");
  uploadFile(exec, RETIRED_CERTS_PATH, renderRetiredCertsFile(names), "644");
  log?.info?.(`${exec.label ?? "host"}: wrote ${RETIRED_CERTS_PATH}`);
  return { path: RETIRED_CERTS_PATH, names };
}

/**
 * Delete declared lineages on one host. Caller must already have pruned vhosts when required.
 * @param {object} opts
 * @param {{ run: Function, label?: string }} opts.exec
 * @param {string[]} opts.names
 * @param {{ info?: Function }} [opts.log]
 */
export function retireCertificatesOnHost(opts) {
  const { exec, names, log } = opts;
  /** @type {Record<string, unknown>[]} */
  const lineages = [];
  let changed = false;
  let ok = true;
  for (const name of names) {
    const script = renderRetireLineageScript(name);
    const remote = `/tmp/hdc-retire-${name}.sh`;
    try {
      uploadFile(exec, remote, script, "700");
    } catch (e) {
      const message = String(/** @type {Error} */ (e).message || e);
      if (/timed out|Connection timed out|Could not resolve|No route to host|Connection refused|host unreachable/i.test(message)) {
        ok = false;
        lineages.push({ name, offline: true, changed: false, message: `offline: ${message}` });
        break;
      }
      ok = false;
      lineages.push({ name, changed: false, message: message || "upload failed" });
      continue;
    }
    const ran = runCapture(exec, `bash ${shellQuote(remote)}; rc=$?; rm -f ${shellQuote(remote)}; exit $rc`);
    const text = `${ran.stdout}\n${ran.stderr}`;
    if (ran.offline) {
      ok = false;
      lineages.push({ name, offline: true, changed: false, message: `offline: ${ran.stderr || "host unreachable"}` });
      break;
    }
    if (text.includes("REFUSED")) {
      ok = false;
      lineages.push({
        name,
        changed: false,
        refused: text.trim(),
        message: `refused on ${exec.label ?? "host"}: nginx config still references /etc/letsencrypt/live/${name}/`,
      });
      continue;
    }
    if (ran.status !== 0) {
      ok = false;
      lineages.push({ name, changed: false, message: text.trim() || `exit ${ran.status}` });
      continue;
    }
    if (text.includes("ALREADY_GONE")) {
      lineages.push({ name, changed: false, already_gone: true, message: "already gone" });
      continue;
    }
    changed = true;
    const removed = text
      .split("\n")
      .filter((line) => line.startsWith("REMOVED "))
      .map((line) => line.slice("REMOVED ".length));
    lineages.push({ name, changed: true, removed });
    log?.info?.(`${exec.label ?? "host"}: retired ${name}`);
  }
  return { ok, changed, lineages };
}

/**
 * Live retirement for the selected groups. Config conflicts must already have been checked.
 * @param {object} opts
 * @param {Record<string, unknown>} opts.cfg
 * @param {{ groupId: string, deployments: Record<string, any>[], global: { certPrimarySystemId?: string } }[]} opts.groupContexts
 * @param {{ groupId: string, deployments: Record<string, any>[] }[]} opts.allGroups
 * @param {(deployment: Record<string, any>) => { run: Function, label?: string }} opts.makeExec
 * @param {{ info?: Function, warn?: Function }} opts.log
 * @param {boolean} opts.requireNoNginxRef
 * @param {(line: string) => void} [opts.progress]
 */
export function applyCertificateRetirements(opts) {
  const conflicts = findRetiredCertificateConflicts(
    opts.cfg,
    opts.groupContexts.map((g) => g.groupId),
  );
  if (conflicts.length) {
    return { ok: false, changed: false, conflicts, hosts: [], message: conflicts.join("; ") };
  }

  const { groups } = collectRetiredCertificatePlan(opts.cfg);
  /** @type {Record<string, unknown>[]} */
  const hosts = [];
  let ok = true;
  let changed = false;

  /** @type {{ deployment: Record<string, any>, groupId: string, names: string[], keyPresent: boolean }[]} */
  const targets = [];
  const seen = new Set();
  for (const ctx of opts.groupContexts) {
    const groupAll = opts.allGroups.find((g) => g.groupId === ctx.groupId)?.deployments ?? ctx.deployments;
    for (const deployment of groupAll) {
      if (seen.has(deployment.systemId)) continue;
      seen.add(deployment.systemId);
      const hostList = retiredCertificatesForHost(opts.cfg, deployment.systemId);
      targets.push({
        deployment,
        groupId: ctx.groupId,
        names: hostList.names,
        keyPresent: hostList.keyPresent,
      });
    }
  }

  // Preflight every reachable host before deleting anything.
  /** @type {Map<string, ReturnType<typeof probeLineageOnHost>>} */
  const probes = new Map();
  for (const target of targets) {
    if (!target.names.length && !target.keyPresent) continue;
    const exec = opts.makeExec(target.deployment);
    for (const name of target.names) {
      const probe = probeLineageOnHost(exec, name);
      probes.set(`${target.deployment.systemId}\0${name}`, probe);
      if (probe.offline) {
        ok = false;
        opts.progress?.(`${target.deployment.systemId}: offline, retirement not confirmed (${probe.message})`);
      } else if (probe.refused && opts.requireNoNginxRef) {
        ok = false;
        opts.progress?.(`${target.deployment.systemId}: ${probe.refused}`);
      }
    }
  }

  if (opts.requireNoNginxRef) {
    const blocked = [...probes.values()].some((p) => p.offline || p.refused);
    if (blocked) {
      for (const target of targets) {
        hosts.push({
          system_id: target.deployment.systemId,
          deployment_group: target.groupId,
          ok: false,
          changed: false,
          lineages: target.names.map((name) => {
            const probe = probes.get(`${target.deployment.systemId}\0${name}`);
            if (!probe) return { name, changed: false };
            if (probe.offline) return { name, offline: true, changed: false, message: `offline: ${probe.message}` };
            if (probe.refused) return { name, refused: probe.refused, changed: false };
            return { name, changed: false, would_remove: probe.paths, already_gone: probe.already_gone };
          }),
        });
      }
      return {
        ok: false,
        changed: false,
        conflicts: [],
        hosts,
        message: "retirement refused before any deletion",
      };
    }
  }

  for (const target of targets) {
    if (!target.names.length && !target.keyPresent) continue;
    const exec = opts.makeExec(target.deployment);
    const groupAll = opts.allGroups.find((g) => g.groupId === target.groupId)?.deployments ?? [];
    const peer = findPeerDeployment(groupAll, target.deployment);
    /** @type {Record<string, unknown>} */
    const entry = {
      system_id: target.deployment.systemId,
      deployment_group: target.groupId,
      ok: true,
      changed: false,
    };
    const offlineProbe = target.names.some((name) => probes.get(`${target.deployment.systemId}\0${name}`)?.offline);
    if (offlineProbe) {
      entry.ok = false;
      entry.offline = true;
      entry.message = "offline: retirement not confirmed";
      entry.lineages = target.names.map((name) => ({ name, offline: true, changed: false }));
      hosts.push(entry);
      ok = false;
      continue;
    }
    try {
      if (target.keyPresent) {
        deliverRetiredCertificateList({
          exec,
          names: target.names,
          log: opts.log,
          deployment: target.deployment,
          peer,
        });
      }
    } catch (e) {
      entry.ok = false;
      entry.message = String(/** @type {Error} */ (e).message || e);
      hosts.push(entry);
      ok = false;
      continue;
    }

    const hostRefused = target.names.some((name) => probes.get(`${target.deployment.systemId}\0${name}`)?.refused);
    if (hostRefused) {
      entry.ok = false;
      entry.changed = false;
      entry.lineages = target.names.map((name) => {
        const probe = probes.get(`${target.deployment.systemId}\0${name}`);
        if (probe?.refused) {
          return {
            name,
            changed: false,
            refused: probe.refused,
            message: `refused on ${target.deployment.systemId}: nginx config still references /etc/letsencrypt/live/${name}/`,
          };
        }
        return { name, changed: false, skipped: "another lineage on this host was refused" };
      });
      hosts.push(entry);
      ok = false;
      continue;
    }

    const retired = retireCertificatesOnHost({ exec, names: target.names, log: opts.log });
    entry.ok = retired.ok;
    entry.changed = retired.changed;
    entry.lineages = retired.lineages;
    if (!retired.ok) ok = false;
    if (retired.changed) changed = true;
    hosts.push(entry);
  }

  return { ok, changed, conflicts: [], hosts, groups: groups.map((g) => ({ id: g.groupId, names: g.names })) };
}

export { certHaInstalled };
