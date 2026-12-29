import { spawnSync } from "node:child_process";
import { zoneFileName } from "./bind-render.mjs";
import {
  assertOnlyOwnerAndSerialChanged,
  desiredRecordsForOwner,
  formatOwnerRecordList,
  planOwnerUpdate,
  resolveRecordOwner,
} from "./bind-record-update.mjs";
import { querySoa } from "./bind-query-remote.mjs";
import {
  readRemoteFileChecked,
  removeUploadTemps,
  shellQuote,
  uploadZoneTemp,
} from "./bind-record-upload.mjs";

const ZONE_DIR = "/var/lib/bind/zones";
const PRIMARY_SERIAL_WAIT_MS = 15000;
const PRIMARY_SERIAL_INTERVAL_MS = 500;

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
  if (r.status !== 0) {
    const detail = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim() || `exit ${r.status}`;
    throw new Error(detail);
  }
  return r;
}

/**
 * Local named-checkzone -D from stdin. Returns dump or null when the tool is missing.
 * @param {string} zone
 * @param {string} text
 */
export function localCanonicalDump(zone, text) {
  const r = spawnSync("named-checkzone", ["-D", zone, "-"], {
    input: text,
    encoding: "utf8",
  });
  if (r.error && /** @type {NodeJS.ErrnoException} */ (r.error).code === "ENOENT") {
    return { ok: false, skipped: true, dump: "", message: "named-checkzone is not installed locally" };
  }
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status !== 0) {
    return { ok: false, skipped: false, dump: out, message: out.trim() || `named-checkzone exit ${r.status}` };
  }
  return { ok: true, skipped: false, dump: r.stdout ?? "", message: "ok" };
}

/**
 * @param {string} zone
 */
export function primaryZonePath(zone) {
  return `${ZONE_DIR}/${zoneFileName(zone)}.zone`;
}

/**
 * @param {{ run: Function }} exec
 * @param {string} zone
 */
export function inspectLiveZone(exec, zone) {
  const path = primaryZonePath(zone);
  const jnl = `${path}.jnl`;
  const stat = capture(
    exec,
    `if [ -f ${shellQuote(path)} ]; then echo FILE_OK; else echo FILE_MISSING; fi; ` +
      `if [ -f ${shellQuote(jnl)} ]; then echo JNL_YES; else echo JNL_NO; fi; ` +
      `stat -c '%U:%G %a' ${shellQuote(path)} 2>/dev/null || true`,
  );
  const lines = String(stat.stdout ?? "")
    .split(/\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.includes("FILE_OK")) {
    throw new Error(`live zone file missing on primary: ${path}`);
  }
  const journal = lines.includes("JNL_YES");
  const modeLine = lines.find((l) => /^[^:]+:[^ ]+ \d+$/.test(l)) ?? "";
  const zonestatus = capture(exec, `rndc zonestatus ${shellQuote(zone)} 2>/dev/null || true`);
  const statusText = `${zonestatus.stdout ?? ""}${zonestatus.stderr ?? ""}`;
  const dynamicYes = /dynamic:\s*yes/i.test(statusText);
  const dynamicNo = /dynamic:\s*no/i.test(statusText);
  const zonestatusMissing = !statusText.trim();
  const dynamic = journal || dynamicYes || (!dynamicNo && zonestatusMissing);
  const text = readRemoteFileChecked(exec, path);
  return { path, journalPath: jnl, journal, dynamic, modeLine, text, statusText };
}

/**
 * @param {object} opts
 * @param {{ run: Function; label?: string }} opts.primaryExec
 * @param {{ run: Function; label?: string }} [opts.secondaryExec]
 * @param {string} opts.zone
 * @param {string} opts.name
 * @param {string[]} opts.zoneIds
 * @param {Record<string, Record<string, unknown>>} opts.zoneDefinitions
 * @param {{ primaryNs: string; secondaryNs: string; primaryIp: string; secondaryIp: string; hostmaster: string }} opts.ns
 * @param {string} [opts.repoRoot]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} [opts.log]
 * @param {number} [opts.secondaryWaitMs]
 * @param {number} [opts.secondaryIntervalMs]
 * @param {string} [opts.dateSerial]
 * @param {() => string} [opts.nowStamp]
 * @param {number} [opts.primaryWaitMs]
 * @param {number} [opts.primaryIntervalMs]
 */
export async function runBindRecordMaintain(opts) {
  const log = opts.log ?? (() => {});
  const owner = resolveRecordOwner(opts.name, opts.zone);
  if (!opts.zoneIds.map((z) => z.toLowerCase()).includes(owner.zone)) {
    throw new Error(`unknown zone ${JSON.stringify(opts.zone)}`);
  }
  const desired = desiredRecordsForOwner({
    zoneIds: opts.zoneIds,
    zoneDefinitions: opts.zoneDefinitions,
    zone: owner.zone,
    ownerCanon: owner.ownerCanon,
    repoRoot: opts.repoRoot,
    ns: opts.ns,
  });

  log(`reading live zone ${owner.zone} from primary ${opts.primaryExec.label ?? ""}`.trim());
  const live = inspectLiveZone(opts.primaryExec, owner.zone);
  if (live.journal || live.dynamic) {
    log(
      live.journal
        ? `zone ${owner.zone} has a journal (${live.journalPath})`
        : `zone ${owner.zone} accepts dynamic updates`,
    );
  }

  if (opts.dryRun) {
    if (live.journal) {
      const printed = capture(
        opts.primaryExec,
        `named-journalprint ${shellQuote(live.journalPath)} 2>/dev/null || true`,
      );
      if (String(printed.stdout ?? "").trim()) {
        throw new Error(
          `zone ${owner.zone} has a journal with pending updates; dry-run cannot freeze. Re-run without --dry-run to freeze, edit, and thaw.`,
        );
      }
    }
    return dryRunRecordUpdate({
      ...opts,
      owner,
      desired,
      live,
      log,
    });
  }

  return liveRecordUpdate({
    ...opts,
    owner,
    desired,
    live,
    log,
  });
}

/**
 * @param {any} opts
 */
function dryRunRecordUpdate(opts) {
  const { live, owner, desired, log } = opts;
  const plan = planOwnerUpdate({
    liveText: live.text,
    zone: owner.zone,
    ownerCanon: owner.ownerCanon,
    desired,
    dateSerial: opts.dateSerial,
  });

  log(`records at ${owner.fqdn} before:`);
  log(formatOwnerRecordList(plan.beforeRecords));
  log(`records at ${owner.fqdn} after:`);
  log(formatOwnerRecordList(plan.afterRecords));
  if (!plan.changed) {
    log("records already match; serial stays unchanged");
  } else {
    log(`SOA serial ${plan.liveSerial} -> ${plan.newSerial}`);
  }

  const beforeDump = localCanonicalDump(owner.zone, live.text);
  const afterDump = localCanonicalDump(owner.zone, plan.newText);
  let canonical = "skipped";
  if (beforeDump.skipped || afterDump.skipped) {
    log("named-checkzone is not available locally; canonical comparison skipped");
    canonical = "skipped";
  } else if (!beforeDump.ok) {
    throw new Error(`live zone failed named-checkzone: ${beforeDump.message}`);
  } else if (!afterDump.ok) {
    throw new Error(`planned zone failed named-checkzone: ${afterDump.message}`);
  } else {
    if (plan.changed) {
      assertOnlyOwnerAndSerialChanged(beforeDump.dump, afterDump.dump, owner.zone, owner.ownerCanon);
    }
    log("canonical zone comparison: only this name's records and the SOA serial may differ");
    canonical = "ok";
  }

  log("dry-run: wrote nothing on any host");
  return {
    ok: true,
    dry_run: true,
    changed: plan.changed,
    zone: owner.zone,
    name: owner.ownerCanon,
    fqdn: owner.fqdn,
    live_serial: plan.liveSerial,
    new_serial: plan.newSerial,
    before: plan.beforeRecords.map(summarizeLive),
    after: desired,
    canonical,
    journal: live.journal,
    dynamic: live.dynamic,
  };
}

/**
 * @param {any} rec
 */
function summarizeLive(rec) {
  return { type: rec.type, name: rec.ownerCanon, data: rec.rdata, ttl: rec.ttl };
}

/**
 * @param {any} opts
 */
async function liveRecordUpdate(opts) {
  const { live, owner, desired, log, primaryExec } = opts;
  const stamp = (opts.nowStamp ?? defaultStamp)();
  let frozen = false;
  const thawIfNeeded = () => {
    if (!frozen) return { ok: true };
    try {
      const r = capture(primaryExec, `rndc thaw ${shellQuote(owner.zone)}`);
      if (r.status === 0) frozen = false;
      return { ok: r.status === 0, detail: `${r.stderr ?? ""}${r.stdout ?? ""}`.trim() };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, detail };
    }
  };

  try {
    if (live.journal || live.dynamic) {
      log(`freezing zone ${owner.zone} before edit`);
      const fr = capture(primaryExec, `rndc freeze ${shellQuote(owner.zone)}`);
      if (fr.status !== 0) {
        const detail = `${fr.stderr ?? ""}${fr.stdout ?? ""}`.trim() || `exit ${fr.status}`;
        if (/not dynamic/i.test(detail) && !live.journal) {
          log(`zone ${owner.zone} is not dynamic; continuing without freeze`);
        } else {
          throw new Error(
            `zone ${owner.zone} is dynamic or has a journal, and rndc freeze failed: ${detail}`,
          );
        }
      } else {
        frozen = true;
      }
    }

    const fresh = inspectLiveZone(primaryExec, owner.zone);
    const plan = planOwnerUpdate({
      liveText: fresh.text,
      zone: owner.zone,
      ownerCanon: owner.ownerCanon,
      desired,
      dateSerial: opts.dateSerial,
    });

    log(`records at ${owner.fqdn} before:`);
    log(formatOwnerRecordList(plan.beforeRecords));
    log(`records at ${owner.fqdn} after:`);
    log(formatOwnerRecordList(plan.afterRecords));

    if (!plan.changed) {
      log("records already match; leaving the zone and serial unchanged");
      const thaw = thawIfNeeded();
      if (!thaw.ok) throw new Error(`rndc thaw failed: ${thaw.detail}`);
      return {
        ok: true,
        dry_run: false,
        changed: false,
        zone: owner.zone,
        name: owner.ownerCanon,
        live_serial: plan.liveSerial,
        new_serial: plan.liveSerial,
      };
    }

    const tmp = `${fresh.path}.hdc-new.${stamp}`;
    const bak = `${fresh.path}.bak.${stamp}`;
    try {
      uploadZoneTemp(primaryExec, tmp, plan.newText);
      captureOk(primaryExec, `named-checkzone ${shellQuote(owner.zone)} ${shellQuote(tmp)}`);
      const beforeDump = captureOk(
        primaryExec,
        `named-checkzone -D ${shellQuote(owner.zone)} ${shellQuote(fresh.path)}`,
      ).stdout;
      const afterDump = captureOk(
        primaryExec,
        `named-checkzone -D ${shellQuote(owner.zone)} ${shellQuote(tmp)}`,
      ).stdout;
      assertOnlyOwnerAndSerialChanged(beforeDump, afterDump, owner.zone, owner.ownerCanon);

      captureOk(primaryExec, `cp -a ${shellQuote(fresh.path)} ${shellQuote(bak)}`);
      captureOk(
        primaryExec,
        `chown --reference=${shellQuote(fresh.path)} ${shellQuote(tmp)} && ` +
          `chmod --reference=${shellQuote(fresh.path)} ${shellQuote(tmp)} && ` +
          `mv -f ${shellQuote(tmp)} ${shellQuote(fresh.path)}`,
      );
    } catch (e) {
      removeUploadTemps(primaryExec, tmp, `${tmp}.b64`);
      throw e;
    }

    const reloadCmd = frozen
      ? `rndc thaw ${shellQuote(owner.zone)}`
      : `rndc reload ${shellQuote(owner.zone)}`;
    const reload = capture(primaryExec, reloadCmd);
    if (reload.status === 0) frozen = false;
    if (reload.status !== 0) {
      const rollback = await rollbackPrimary({
        primaryExec,
        zone: owner.zone,
        path: fresh.path,
        bak,
        oldSerial: plan.liveSerial,
        dynamic: live.dynamic || live.journal,
        waitMs: opts.primaryWaitMs ?? PRIMARY_SERIAL_WAIT_MS,
        intervalMs: opts.primaryIntervalMs ?? PRIMARY_SERIAL_INTERVAL_MS,
        log,
      });
      const detail = `${reload.stderr ?? ""}${reload.stdout ?? ""}`.trim() || `exit ${reload.status}`;
      throw new Error(
        `install/reload failed (rndc error: ${detail}); ` +
          `rollback ${rollback.ok ? "succeeded" : "FAILED"}: ${rollback.detail}`,
      );
    }
    const served = await waitForPrimarySerial({
      primaryExec,
      zone: owner.zone,
      serial: plan.newSerial,
      waitMs: opts.primaryWaitMs ?? PRIMARY_SERIAL_WAIT_MS,
      intervalMs: opts.primaryIntervalMs ?? PRIMARY_SERIAL_INTERVAL_MS,
      log,
    });
    if (!served.ok || served.serial !== plan.newSerial) {
      const rollback = await rollbackPrimary({
        primaryExec,
        zone: owner.zone,
        path: fresh.path,
        bak,
        oldSerial: plan.liveSerial,
        dynamic: live.dynamic || live.journal,
        waitMs: opts.primaryWaitMs ?? PRIMARY_SERIAL_WAIT_MS,
        intervalMs: opts.primaryIntervalMs ?? PRIMARY_SERIAL_INTERVAL_MS,
        log,
      });
      throw new Error(
        `install/reload failed (reload=${reload.status}, served serial ${served.serial || "(none)"}, expected ${plan.newSerial}); ` +
          `rollback ${rollback.ok ? "succeeded" : "FAILED"}: ${rollback.detail}`,
      );
    }
    log(`primary serves serial ${served.serial}`);

    if (opts.secondaryExec) {
      const wait = await waitForSecondaryRecords({
        secondaryExec: opts.secondaryExec,
        zone: owner.zone,
        fqdn: owner.fqdn,
        serial: plan.newSerial,
        desired,
        maxMs: opts.secondaryWaitMs ?? 30000,
        intervalMs: opts.secondaryIntervalMs ?? 2000,
        log,
      });
      if (!wait.ok) {
        throw Object.assign(
          new Error(
            `primary is already updated to serial ${plan.newSerial}; secondary did not serve the new serial and records in time`,
          ),
          { primaryUpdated: true, secondary: wait },
        );
      }
    }

    return {
      ok: true,
      dry_run: false,
      changed: true,
      zone: owner.zone,
      name: owner.ownerCanon,
      live_serial: plan.liveSerial,
      new_serial: plan.newSerial,
      backup: bak,
    };
  } catch (e) {
    const thaw = thawIfNeeded();
    if (!thaw.ok) {
      log(`rndc thaw after failure also failed: ${thaw.detail}`);
    }
    throw e;
  }
}

function defaultStamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * @param {object} opts
 */
async function rollbackPrimary(opts) {
  const { primaryExec, zone, path, bak, oldSerial, dynamic, log } = opts;
  log(`rolling back ${path} from ${bak}`);
  const restore = capture(
    primaryExec,
    `if [ -f ${shellQuote(bak)} ]; then cp -a ${shellQuote(bak)} ${shellQuote(path)}; else echo missing-backup; exit 1; fi`,
  );
  if (restore.status !== 0) {
    return { ok: false, detail: `${restore.stderr ?? ""}${restore.stdout ?? ""}`.trim() || "restore failed" };
  }
  if (dynamic) {
    capture(primaryExec, `rndc freeze ${shellQuote(zone)} 2>/dev/null || true`);
  }
  const reload = capture(
    primaryExec,
    dynamic ? `rndc thaw ${shellQuote(zone)}` : `rndc reload ${shellQuote(zone)}`,
  );
  if (reload.status !== 0) {
    const detail = `${reload.stderr ?? ""}${reload.stdout ?? ""}`.trim() || `exit ${reload.status}`;
    return { ok: false, detail: `rndc error: ${detail}` };
  }
  const served = await waitForPrimarySerial({
    primaryExec,
    zone,
    serial: oldSerial,
    waitMs: opts.waitMs ?? PRIMARY_SERIAL_WAIT_MS,
    intervalMs: opts.intervalMs ?? PRIMARY_SERIAL_INTERVAL_MS,
    log,
  });
  const ok = served.ok && served.serial === oldSerial;
  return {
    ok,
    detail: ok
      ? `restored serial ${oldSerial}`
      : `reload=${reload.status} served=${served.serial || "(none)"} expected=${oldSerial}`,
  };
}

/**
 * Poll until the primary serves the expected SOA serial. Zone reload is asynchronous.
 * @param {object} opts
 */
async function waitForPrimarySerial(opts) {
  const deadline = Date.now() + opts.waitMs;
  let last = querySoa(opts.primaryExec, opts.zone);
  while (true) {
    if (last.ok && last.serial === opts.serial) {
      return last;
    }
    if (Date.now() >= deadline) {
      return last;
    }
    opts.log?.(
      `waiting for primary serial ${opts.serial} (now ${last.serial || "(none)"})`,
    );
    await sleep(opts.intervalMs);
    last = querySoa(opts.primaryExec, opts.zone);
  }
}

/**
 * @param {object} opts
 */
async function waitForSecondaryRecords(opts) {
  const deadline = Date.now() + opts.maxMs;
  let last = { serial: "", records_match: false };
  while (Date.now() <= deadline) {
    const soa = querySoa(opts.secondaryExec, opts.zone);
    const recs = queryOwnerRecords(opts.secondaryExec, opts.fqdn, opts.desired);
    last = { serial: soa.serial, records_match: recs.ok };
    if (soa.ok && soa.serial === opts.serial && recs.ok) {
      opts.log(`secondary serves serial ${soa.serial} and matching records`);
      return { ok: true, serial: soa.serial, records_match: true };
    }
    opts.log(
      `waiting for secondary (serial ${soa.serial || "(none)"}, records ${recs.ok ? "match" : "differ"})`,
    );
    await sleep(opts.intervalMs);
  }
  return { ok: false, serial: last.serial, records_match: last.records_match };
}

/**
 * @param {{ run: Function }} exec
 * @param {string} fqdn
 * @param {{ type: string; data: string }[]} desired
 */
function queryOwnerRecords(exec, fqdn, desired) {
  const types = [...new Set(desired.map((r) => r.type.toUpperCase()))];
  for (const type of types) {
    const r = capture(exec, `dig +short ${shellQuote(fqdn)} ${type} @127.0.0.1 2>/dev/null`);
    const got = String(r.stdout ?? "")
      .split(/\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.replace(/\.$/, "").toLowerCase())
      .sort();
    const want = desired
      .filter((d) => d.type.toUpperCase() === type)
      .map((d) => String(d.data).replace(/\.$/, "").toLowerCase())
      .sort();
    if (got.join("|") !== want.join("|")) return { ok: false, type, got, want };
  }
  return { ok: true };
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
