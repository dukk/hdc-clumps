/**
 * Scoped BIND zone publish: rewrite selected zone files and named.conf.local.
 * Does not touch named options, dnscrypt-proxy, or guest setup.
 */
import { namedModeCommand, plannedNamedLocal, SECONDARY_ZONE_DIR } from "./bind-configure.mjs";
import { querySoa } from "./bind-query-remote.mjs";
import {
  readRemoteFileChecked,
  removeUploadTemps,
  shellQuote,
  uploadZoneTemp,
} from "./bind-record-upload.mjs";
import { renderMasterZoneFile, zoneFileName } from "./bind-render.mjs";
import { nextSoaSerial, parseZoneFile, soaSerialOf } from "./bind-zonefile.mjs";
import { buildZoneBundle, doubledPtrOwnerWarnings, soaSerialFromTimestamp } from "./bind-zones.mjs";

const LOCAL_CONF = "/etc/bind/hdc/local.conf";
const STAGED_LOCAL = "/etc/bind/hdc/local.conf.hdc-new";
const CHECK_CONF = "/etc/bind/hdc/named-check.hdc-new.conf";
const SOA_WAIT_MS = 15000;
const SOA_INTERVAL_MS = 500;

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function capture(exec, cmd) {
  return exec.run(cmd, { capture: true });
}

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function captureOk(exec, cmd) {
  const r = capture(exec, cmd);
  if (!r || r.status !== 0) {
    const detail = `${r?.stderr ?? ""}${r?.stdout ?? ""}`.trim() || `exit ${r?.status ?? 1}`;
    throw new Error(detail);
  }
  return r;
}

/**
 * @param {{ run: Function }} exec
 * @param {string} path
 */
function remoteExists(exec, path) {
  const r = capture(exec, `if [ -f ${shellQuote(path)} ]; then echo YES; else echo NO; fi`);
  return String(r.stdout ?? "").includes("YES");
}

/**
 * @param {{ run: Function }} exec
 * @param {string} path
 */
function readIfPresent(exec, path) {
  if (!remoteExists(exec, path)) return "";
  return readRemoteFileChecked(exec, path);
}

/**
 * @param {string} zone
 * @param {"primary" | "secondary"} role
 */
export function zonePathForRole(zone, role) {
  const file = `${zoneFileName(zone)}.zone`;
  return role === "secondary" ? `/var/lib/bind/secondary/${file}` : `/var/lib/bind/zones/${file}`;
}

/**
 * @param {string} before
 * @param {string} after
 * @param {string} label
 */
export function unifiedDiff(before, after, label) {
  const a = String(before).replace(/\n$/, "").split("\n");
  const b = String(after).replace(/\n$/, "").split("\n");
  if (before === "" && after === "") return "";
  if (before === after) return "";
  const lines = [`--- ${label}`, `+++ ${label}`];
  const max = Math.max(a.length, b.length);
  let i = 0;
  while (i < max) {
    if (a[i] === b[i]) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < max && a[i] !== b[i]) i += 1;
    lines.push(`@@ -${start + 1},${i - start} +${start + 1},${i - start} @@`);
    for (let j = start; j < i; j++) {
      if (j < a.length && before !== "") lines.push(`-${a[j]}`);
      if (j < b.length) lines.push(`+${b[j]}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * @param {string} liveText
 * @param {string} zone
 * @param {string} dateSerial
 */
function bumpedSerial(liveText, zone, dateSerial) {
  if (!String(liveText).trim()) return dateSerial;
  const parsed = parseZoneFile(liveText, zone);
  if (!parsed.soa) return dateSerial;
  return nextSoaSerial(soaSerialOf(parsed.soa), dateSerial);
}

/**
 * @param {{ run: Function }} exec
 * @param {string} zone
 */
function zoneStatus(exec, zone, path) {
  const status = capture(exec, `rndc zonestatus ${shellQuote(zone)} 2>/dev/null || true`);
  const text = `${status.stdout ?? ""}${status.stderr ?? ""}`;
  return {
    dynamic: remoteExists(exec, `${path}.jnl`) || /dynamic:\s*yes/i.test(text),
    frozen: /frozen:\s*yes/i.test(text),
  };
}

/**
 * @param {{ run: Function }} exec
 * @param {string} path
 */
function remoteMode(exec, path) {
  const r = capture(exec, `stat -c '%U:%G %a' ${shellQuote(path)} 2>/dev/null || echo missing`);
  return String(r.stdout ?? "").trim() || "missing";
}

/**
 * Run a named check as the bind user so a root-only mode fails before reload.
 * Guest SSH already runs the command as root.
 * @param {string} command
 */
function bindReadableCheck(command) {
  return `sudo -u bind ${command}`;
}

/**
 * @param {object} server
 * @param {string[]} zones
 */
function rndcCommands(server, zones) {
  /** @type {string[]} */
  const cmds = ["rndc reconfig"];
  for (const zone of zones) cmds.push(`rndc reload ${shellQuote(zone)}`);
  return cmds;
}

/**
 * @param {{ run: Function }} exec
 * @param {string} zone
 */
function freezeZone(exec, zone) {
  const r = capture(exec, `rndc freeze ${shellQuote(zone)}`);
  const detail = `${r?.stderr ?? ""}${r?.stdout ?? ""}`.trim();
  if (r && r.status === 0) return;
  if (/already frozen/i.test(detail)) return;
  throw new Error(detail || `rndc freeze ${zone} failed`);
}

/**
 * @param {{ zone: string; exec: { run: Function } }[]} frozen
 * @param {(line: string) => void} log
 */
function thawFrozenZones(frozen, log) {
  /** @type {string[]} */
  const errors = [];
  while (frozen.length) {
    const item = frozen.pop();
    if (!item) break;
    const r = capture(item.exec, `rndc thaw ${shellQuote(item.zone)}`);
    if (!r || r.status !== 0) {
      const detail = `${r?.stderr ?? ""}${r?.stdout ?? ""}`.trim() || `exit ${r?.status ?? 1}`;
      errors.push(`${item.zone}: ${detail}`);
      log(`rndc thaw ${item.zone} failed: ${detail}`);
    } else {
      log(`rndc thaw ${item.zone}`);
    }
  }
  return errors;
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {object} opts
 * @param {{ systemId: string; role: "primary" | "secondary"; exec: { run: Function; label?: string } }[]} opts.servers
 * @param {string[]} opts.zoneIds All configured zones, written into every local.conf.
 * @param {string[]} [opts.selectedZones] Zones to publish. Empty means every configured zone.
 * @param {Record<string, Record<string, unknown>>} opts.zoneDefinitions
 * @param {{ primaryNs: string; secondaryNs: string; primaryIp: string; secondaryIp: string; hostmaster: string }} opts.ns
 * @param {string} [opts.repoRoot]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} [opts.log]
 * @param {string} [opts.dateSerial]
 * @param {number} [opts.soaWaitMs]
 * @param {number} [opts.soaIntervalMs]
 */
export async function runBindZonesMaintain(opts) {
  const log = opts.log ?? (() => {});
  const primary = opts.servers.find((s) => s.role === "primary");
  if (!primary) throw new Error("bind zones maintain needs a primary server");
  const configured = opts.zoneIds.map((z) => z.replace(/\.$/, "").toLowerCase());
  const selected = (opts.selectedZones?.length ? opts.selectedZones : configured).map((z) =>
    z.replace(/\.$/, "").toLowerCase(),
  );
  for (const zone of selected) {
    if (!configured.includes(zone)) throw new Error(`unknown zone ${JSON.stringify(zone)}`);
  }

  const dateSerial = opts.dateSerial ?? soaSerialFromTimestamp();
  const { bundles } = buildZoneBundle(selected, opts.zoneDefinitions, opts.ns, {
    serial: dateSerial,
    repoRoot: opts.repoRoot,
  });

  /** @type {{ zone: string; serial: string; text: string; live: string; path: string; dynamic: boolean; frozen: boolean }[]} */
  const plannedZones = [];
  for (const zone of selected) {
    const bundle = bundles.find((b) => b.id === zone || b.id.toLowerCase() === zone);
    if (!bundle) throw new Error(`zone ${JSON.stringify(zone)} was not rendered`);
    for (const warning of doubledPtrOwnerWarnings(bundle.records, zone)) log(warning);
    const path = zonePathForRole(zone, "primary");
    const live = readIfPresent(primary.exec, path);
    const serial = bumpedSerial(live, zone, dateSerial);
    const text = renderMasterZoneFile({
      zone,
      serial,
      primaryNs: opts.ns.primaryNs,
      secondaryNs: opts.ns.secondaryNs,
      primaryIp: opts.ns.primaryIp,
      secondaryIp: opts.ns.secondaryIp,
      hostmaster: opts.ns.hostmaster,
      records: bundle.records,
    });
    const status = zoneStatus(primary.exec, zone, path);
    plannedZones.push({
      zone,
      serial,
      text,
      live,
      path,
      dynamic: status.dynamic || status.frozen,
      frozen: status.frozen,
    });
  }

  const servers = opts.servers.map((server) => {
    const liveLocal = readIfPresent(server.exec, LOCAL_CONF);
    const plannedLocal = plannedNamedLocal(
      liveLocal,
      server.role,
      configured,
      opts.ns.primaryIp,
      opts.ns.secondaryIp,
    );
    const zoneFiles = plannedZones.map((planned) => {
      const path = zonePathForRole(planned.zone, server.role);
      const live = server.role === "primary" ? planned.live : readIfPresent(server.exec, path);
      return { zone: planned.zone, path, live, text: planned.text };
    });
    return {
      ...server,
      liveLocal,
      plannedLocal,
      zoneFiles,
      dynamicZones: plannedZones.filter((z) => z.dynamic).map((z) => z.zone),
    };
  });

  if (opts.dryRun) {
    for (const server of servers) {
      log(`server ${server.systemId} (${server.role})`);
      if (server.role === "secondary") {
        log(`mode ${SECONDARY_ZONE_DIR} ${remoteMode(server.exec, SECONDARY_ZONE_DIR)} -> bind:bind 775`);
      }
      for (const file of server.zoneFiles) {
        const diff = unifiedDiff(file.live, file.text, `${server.systemId}:${file.path}`);
        log(diff || `${file.path}: no change`);
        if (server.role === "primary") {
          log(`mode ${file.path} ${remoteMode(server.exec, file.path)} -> bind:bind 644`);
        }
      }
      const localDiff = unifiedDiff(server.liveLocal, server.plannedLocal, `${server.systemId}:${LOCAL_CONF}`);
      log(localDiff || `${LOCAL_CONF}: no change`);
      log(`mode ${LOCAL_CONF} ${remoteMode(server.exec, LOCAL_CONF)} -> root:bind 640`);
      if (server.role === "primary") {
        for (const planned of plannedZones) {
          if (!planned.dynamic) continue;
          log(planned.frozen ? `rndc freeze ${planned.zone} (already frozen)` : `rndc freeze ${planned.zone}`);
        }
      }
      for (const cmd of rndcCommands(server, selected)) log(cmd);
      if (server.role === "primary") {
        for (const planned of plannedZones) {
          if (planned.dynamic) log(`rndc thaw ${planned.zone}`);
        }
      }
    }
    log("dry-run: wrote nothing on any host");
    return {
      ok: true,
      dry_run: true,
      zones: plannedZones.map((z) => ({ zone: z.zone, serial: z.serial })),
    };
  }

  /** @type {{ zone: string; exec: { run: Function } }[]} */
  const frozen = [];
  const thawOnExit = () => {
    thawFrozenZones(frozen, log);
    process.exit(1);
  };
  process.on("SIGINT", thawOnExit);
  process.on("SIGTERM", thawOnExit);

  // Zones already frozen before this run must thaw even if staging fails.
  for (const planned of plannedZones) {
    if (planned.frozen) frozen.push({ zone: planned.zone, exec: primary.exec });
  }

  /** @type {{ server: typeof servers[number]; temps: string[] }[]} */
  const staged = [];
  try {
    for (const server of servers) {
      if (server.role === "secondary") {
        captureOk(server.exec, `install -d -o bind -g bind -m 0775 ${shellQuote(SECONDARY_ZONE_DIR)}`);
      }
      if (remoteExists(server.exec, LOCAL_CONF)) {
        captureOk(server.exec, namedModeCommand(LOCAL_CONF, "root", "bind", "0640"));
      }
      if (server.role === "primary") {
        captureOk(server.exec, "install -d -o bind -g bind -m 0775 /var/lib/bind/zones");
        for (const planned of plannedZones) {
          if (remoteExists(server.exec, planned.path)) {
            captureOk(server.exec, namedModeCommand(planned.path, "bind", "bind", "0644"));
          }
        }
      }
      const temps = [];
      staged.push({ server, temps });
      if (server.role === "primary") {
        captureOk(server.exec, "install -d -o bind -g bind -m 0775 /var/lib/bind/zones");
        for (const planned of plannedZones) {
          const tmp = `${planned.path}.hdc-new`;
          uploadZoneTemp(server.exec, tmp, planned.text);
          temps.push(tmp, `${tmp}.b64`);
          captureOk(server.exec, namedModeCommand(tmp, "bind", "bind", "0644"));
          captureOk(
            server.exec,
            bindReadableCheck(`named-checkzone ${shellQuote(planned.zone)} ${shellQuote(tmp)}`),
          );
        }
      }
      captureOk(server.exec, "mkdir -p /etc/bind/hdc");
      uploadZoneTemp(server.exec, STAGED_LOCAL, server.plannedLocal);
      temps.push(STAGED_LOCAL, `${STAGED_LOCAL}.b64`);
      captureOk(server.exec, namedModeCommand(STAGED_LOCAL, "root", "bind", "0640"));
      const checkBody = [
        'include "/etc/bind/hdc/tsig.key";',
        'include "/etc/bind/named.conf.options";',
        'include "/etc/bind/hdc/logging.conf";',
        `include "${STAGED_LOCAL}";`,
        "",
      ].join("\n");
      uploadZoneTemp(server.exec, CHECK_CONF, checkBody);
      temps.push(CHECK_CONF, `${CHECK_CONF}.b64`);
      captureOk(server.exec, namedModeCommand(CHECK_CONF, "root", "bind", "0640"));
      captureOk(server.exec, bindReadableCheck(`named-checkconf ${shellQuote(CHECK_CONF)}`));
    }
  } catch (err) {
    for (const item of staged) {
      for (const tmp of item.temps) removeUploadTemps(item.server.exec, tmp, `${tmp}.b64`);
    }
    thawFrozenZones(frozen, log);
    process.off("SIGINT", thawOnExit);
    process.off("SIGTERM", thawOnExit);
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`zone publish check failed; live files were not replaced: ${detail}`);
  }

  /** @type {unknown} */
  let failure = null;
  try {
    for (const planned of plannedZones) {
      if (!planned.dynamic) continue;
      freezeZone(primary.exec, planned.zone);
      if (!frozen.some((item) => item.zone === planned.zone)) {
        frozen.push({ zone: planned.zone, exec: primary.exec });
      }
      log(`rndc freeze ${planned.zone}${planned.frozen ? " (already frozen)" : ""}`);
    }

    for (const server of servers) {
      if (server.role === "primary") {
        for (const planned of plannedZones) {
          captureOk(server.exec, `mv -f ${shellQuote(`${planned.path}.hdc-new`)} ${shellQuote(planned.path)}`);
          captureOk(server.exec, namedModeCommand(planned.path, "bind", "bind", "0644"));
          captureOk(server.exec, `rm -f ${shellQuote(`${planned.path}.jnl`)}`);
          captureOk(
            server.exec,
            bindReadableCheck(`named-checkzone ${shellQuote(planned.zone)} ${shellQuote(planned.path)}`),
          );
        }
        captureOk(server.exec, "chown bind:bind /var/lib/bind/zones && chmod 0775 /var/lib/bind/zones");
      }
      captureOk(server.exec, `mv -f ${shellQuote(STAGED_LOCAL)} ${shellQuote(LOCAL_CONF)}`);
      captureOk(server.exec, namedModeCommand(LOCAL_CONF, "root", "bind", "0640"));
      capture(server.exec, `rm -f ${shellQuote(CHECK_CONF)}`);
      captureOk(server.exec, bindReadableCheck("named-checkconf"));
    }

    for (const server of servers) {
      for (const cmd of rndcCommands(server, selected)) {
        captureOk(server.exec, cmd);
      }
    }
  } catch (err) {
    failure = err;
  } finally {
    const thawErrors = thawFrozenZones(frozen, log);
    process.off("SIGINT", thawOnExit);
    process.off("SIGTERM", thawOnExit);
    if (thawErrors.length && !failure) {
      failure = new Error(`rndc thaw failed: ${thawErrors.join("; ")}`);
    }
  }
  if (failure) throw failure;

  const waitMs = opts.soaWaitMs ?? SOA_WAIT_MS;
  const intervalMs = opts.soaIntervalMs ?? SOA_INTERVAL_MS;
  /** @type {{ server: string; zone: string; serial: string }[]} */
  const served = [];
  for (const planned of plannedZones) {
    for (const server of servers) {
      let serial = "";
      const until = Date.now() + waitMs;
      for (;;) {
        const soa = querySoa(server.exec, planned.zone);
        serial = soa.serial;
        if (soa.ok && serial === planned.serial) break;
        if (Date.now() >= until) break;
        await sleep(intervalMs);
      }
      if (serial !== planned.serial) {
        throw new Error(
          `${server.systemId} is serving SOA serial ${serial || "(none)"} for ${planned.zone}, expected ${planned.serial}`,
        );
      }
      served.push({ server: server.systemId, zone: planned.zone, serial });
      log(`${server.systemId} serves ${planned.zone} serial ${serial}`);
    }
  }

  return {
    ok: true,
    dry_run: false,
    zones: plannedZones.map((z) => ({ zone: z.zone, serial: z.serial })),
    served,
  };
}
