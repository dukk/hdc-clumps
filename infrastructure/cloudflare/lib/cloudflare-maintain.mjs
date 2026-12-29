import { resolveAccessAccount } from "./cloudflare-access-account.mjs";
import { applyAccessSync, planAccessSync } from "./cloudflare-access-sync.mjs";
import { collectCloudflareDnsState } from "./cloudflare-collect.mjs";
import {
  normalizeRecordFqdn,
  normalizeZoneName,
  recordFqdn,
  zonePassesFilter,
} from "./cloudflare-config.mjs";
import {
  applyCatchAllSync,
  applyEmailRoutingRuleSync,
  planCatchAllSync,
  planEmailRoutingRuleSync,
} from "./cloudflare-email-routing-sync.mjs";
import { maintainSectionEnabled } from "./cloudflare-maintain-args.mjs";
import { applyPageRuleSync, planPageRuleSync } from "./cloudflare-page-rules-sync.mjs";
import { applyZoneSync, planZoneSync } from "./cloudflare-sync.mjs";

/**
 * @typedef {object} MaintainReportHooks
 * @property {(warning: string) => void} [pushWarning]
 * @property {(step: { id: string; title: string; ran: boolean; skipReason?: string; ok: boolean; notes?: string[] }) => void} [recordStep]
 */

/**
 * Plan and optionally apply Cloudflare maintain sections.
 *
 * @param {object} opts
 * @param {ReturnType<import('./cloudflare-api.mjs').createCloudflareClient>} opts.api
 * @param {ReturnType<import('./cloudflare-config.mjs').normalizeCloudflareConfig>} opts.config
 * @param {string | undefined} [opts.zoneName]
 * @param {boolean} [opts.prune]
 * @param {boolean} [opts.dryRun]
 * @param {boolean} [opts.skipDns]
 * @param {boolean} [opts.skipPageRules]
 * @param {boolean} [opts.skipEmailRouting]
 * @param {boolean} [opts.skipAccess]
 * @param {Set<string> | null} [opts.only]
 * @param {string[]} [opts.records]
 * @param {(line: string) => void} [opts.log]
 * @param {MaintainReportHooks} [opts.report]
 */
export async function runCloudflareMaintain(opts) {
  const api = opts.api;
  const config = opts.config;
  const prune = Boolean(opts.prune);
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  const pushWarning = opts.report?.pushWarning ?? (() => {});
  const recordStep = opts.report?.recordStep ?? (() => {});
  const only = opts.only ?? null;

  const runDns = maintainSectionEnabled("dns", Boolean(opts.skipDns), only);
  const runPageRules = maintainSectionEnabled("page-rules", Boolean(opts.skipPageRules), only);
  const runEmailRouting = maintainSectionEnabled(
    "email-routing",
    Boolean(opts.skipEmailRouting),
    only
  );
  const runAccess = maintainSectionEnabled("access", Boolean(opts.skipAccess), only);
  const runZoneSections = runDns || runPageRules || runEmailRouting;
  const takeDnsSnapshot = runZoneSections;

  const zoneName = opts.zoneName;
  const onlyZone = zoneName ? normalizeZoneName(zoneName) : null;
  /** @type {string[]} */
  const zonesToApply = config.zones
    .map((z) => z.name)
    .filter((name) => !onlyZone || name === onlyZone);

  if (runZoneSections && !zonesToApply.length) {
    throw new Error(
      onlyZone
        ? `Zone not in config zones[]: ${onlyZone}`
        : "No zones defined in config zones[]"
    );
  }
  if (!runZoneSections && onlyZone && !config.zonesByName.has(onlyZone) && runAccess) {
    throw new Error(`Zone not in config zones[]: ${onlyZone}`);
  }

  /** @type {Set<string> | null} */
  let recordFqdns = null;
  const rawRecords = Array.isArray(opts.records) ? opts.records : [];
  if (rawRecords.length) {
    if (!runDns) {
      throw new Error("--record requires DNS maintain; DNS is skipped");
    }
    if (runPageRules || runEmailRouting || runAccess) {
      throw new Error(
        "--record can change DNS only; add --only dns (or --skip-page-rules --skip-email-routing --skip-access)"
      );
    }
    recordFqdns = new Set();
    /** @type {string[]} */
    const unmatched = [];
    for (const raw of rawRecords) {
      const fqdn = normalizeRecordFqdn(raw);
      if (!fqdn) {
        throw new Error("--record needs a non-empty FQDN");
      }
      recordFqdns.add(fqdn === "@" && onlyZone ? onlyZone : fqdn);
    }
    for (const fqdn of recordFqdns) {
      const matched = zonesToApply.some((zoneName) => {
        const zone = config.zonesByName.get(zoneName);
        if (!zone) return false;
        return zone.records.some((rec) => recordFqdn(rec.name, zoneName) === fqdn);
      });
      if (!matched) unmatched.push(fqdn);
    }
    if (unmatched.length) {
      throw new Error(
        `--record ${unmatched.map((n) => JSON.stringify(n)).join(", ")} matches no configured record in the selected zones`
      );
    }
    log(`DNS record filter: ${[...recordFqdns].join(", ")}`);
  }

  log("listing Cloudflare zones");
  const allZones = await api.listZones();
  const zoneByName = new Map(allZones.map((z) => [z.name, z]));

  let overallOk = true;

  if (runZoneSections) {
    for (const name of zonesToApply) {
      const configZone = config.zonesByName.get(name);
      if (!configZone) continue;

      const cfZone = zoneByName.get(name);
      if (!cfZone) {
        pushWarning(`Configured zone not in Cloudflare account: ${name}`);
        recordStep({
          id: `zone-${name}-dns`,
          title: `Sync DNS: ${name}`,
          ran: false,
          skipReason: "zone not in account",
          ok: false,
        });
        overallOk = false;
        continue;
      }

      if (!zonePassesFilter(name, config.zoneFilter)) {
        pushWarning(`Zone excluded by zone_filter: ${name}`);
        recordStep({
          id: `zone-${name}-dns`,
          title: `Sync DNS: ${name}`,
          ran: false,
          skipReason: "zone_filter",
          ok: false,
        });
        overallOk = false;
        continue;
      }

      if (runDns) {
        log(`zone ${name}: planning DNS sync (${configZone.records.length} desired records)`);
        const liveDns = await api.listDnsRecords(cfZone.id);
        let dnsPlan;
        try {
          dnsPlan = planZoneSync({
            desired: configZone.records,
            live: liveDns,
            zoneName: name,
            prune,
            recordFqdns,
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          pushWarning(`${name} DNS: ${msg}`);
          recordStep({
            id: `zone-${name}-dns`,
            title: `Sync DNS: ${name}`,
            ran: true,
            ok: false,
            notes: [msg],
          });
          overallOk = false;
          dnsPlan = null;
        }

        if (dnsPlan) {
          log(
            `zone ${name}: DNS plan create=${dnsPlan.summary.create} update=${dnsPlan.summary.update} delete=${dnsPlan.summary.delete}`
          );

          const dnsApply = await applyZoneSync(api, cfZone.id, name, dnsPlan, {
            dryRun,
            log,
          });

          recordStep({
            id: `zone-${name}-dns`,
            title: `Sync DNS: ${name}`,
            ran: true,
            ok: dnsApply.ok,
            notes: [
              `create ${dnsPlan.summary.create}, update ${dnsPlan.summary.update}, delete ${dnsPlan.summary.delete}`,
              ...(dnsApply.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.key}: ${r.error}`)),
            ],
          });
          if (!dnsApply.ok) overallOk = false;
        }
      }

      if (runPageRules && configZone.manages_page_rules) {
        log(`zone ${name}: planning page rules sync (${(configZone.page_rules ?? []).length} desired)`);
        let pagePlan;
        try {
          const livePageRules = await api.listPageRules(cfZone.id);
          pagePlan = planPageRuleSync(configZone.page_rules ?? [], livePageRules, prune);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          pushWarning(`${name} page rules: ${msg}`);
          recordStep({
            id: `zone-${name}-page-rules`,
            title: `Sync page rules: ${name}`,
            ran: true,
            ok: false,
            notes: [msg],
          });
          overallOk = false;
          pagePlan = null;
        }

        if (pagePlan) {
          log(
            `zone ${name}: page rules plan create=${pagePlan.summary.create} update=${pagePlan.summary.update} delete=${pagePlan.summary.delete}`
          );
          const pageApply = await applyPageRuleSync(api, cfZone.id, pagePlan, {
            dryRun,
            log,
          });
          recordStep({
            id: `zone-${name}-page-rules`,
            title: `Sync page rules: ${name}`,
            ran: true,
            ok: pageApply.ok,
            notes: [
              `create ${pagePlan.summary.create}, update ${pagePlan.summary.update}, delete ${pagePlan.summary.delete}`,
              ...(pageApply.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.key}: ${r.error}`)),
            ],
          });
          if (!pageApply.ok) overallOk = false;
        }
      }

      if (
        runEmailRouting &&
        (configZone.manages_email_routing_rules || configZone.manages_email_routing_catch_all)
      ) {
        let emailOk = true;
        /** @type {string[]} */
        const emailNotes = [];

        if (configZone.manages_email_routing_rules) {
          log(
            `zone ${name}: planning email routing rules sync (${(configZone.email_routing_rules ?? []).length} desired)`
          );
          try {
            const liveEmailRules = await api.listEmailRoutingRules(cfZone.id);
            const emailPlan = planEmailRoutingRuleSync(
              configZone.email_routing_rules ?? [],
              liveEmailRules,
              prune
            );
            log(
              `zone ${name}: email rules plan create=${emailPlan.summary.create} update=${emailPlan.summary.update} delete=${emailPlan.summary.delete}`
            );
            const emailApply = await applyEmailRoutingRuleSync(api, cfZone.id, emailPlan, {
              dryRun,
              log,
            });
            emailNotes.push(
              `rules create ${emailPlan.summary.create}, update ${emailPlan.summary.update}, delete ${emailPlan.summary.delete}`
            );
            emailNotes.push(
              ...emailApply.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.key}: ${r.error}`)
            );
            if (!emailApply.ok) emailOk = false;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            emailNotes.push(msg);
            emailOk = false;
          }
        }

        if (configZone.manages_email_routing_catch_all && configZone.email_routing?.catch_all) {
          log(`zone ${name}: planning email routing catch-all sync`);
          try {
            const liveCatchAll = await api.getEmailRoutingCatchAll(cfZone.id);
            const catchPlan = planCatchAllSync(configZone.email_routing.catch_all, liveCatchAll);
            if (catchPlan.update) {
              const catchApply = await applyCatchAllSync(api, cfZone.id, catchPlan, {
                dryRun,
                log,
              });
              emailNotes.push(`catch-all update ${catchPlan.summary.update}`);
              emailNotes.push(
                ...catchApply.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.key}: ${r.error}`)
              );
              if (!catchApply.ok) emailOk = false;
            } else {
              emailNotes.push("catch-all unchanged");
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            emailNotes.push(`catch-all: ${msg}`);
            emailOk = false;
          }
        }

        recordStep({
          id: `zone-${name}-email-routing`,
          title: `Sync email routing: ${name}`,
          ran: true,
          ok: emailOk,
          notes: emailNotes,
        });
        if (!emailOk) overallOk = false;
      }
    }
  }

  if (runAccess && config.manages_access) {
    log(
      `planning Access sync (${config.access.applications.length} app(s), ${config.access.identity_providers.length} IdP(s))`
    );
    try {
      const resolved = resolveAccessAccount({
        accessAccountId: config.access.account_id,
        fallbackAccountId: config.accountId,
        applications: config.access.applications,
        zones: allZones,
        zoneName: onlyZone,
      });
      const accountId = resolved.accountId;
      log(`Access account id ${accountId} (${resolved.source})`);
      const [liveIdps, livePolicies, liveApps] = await Promise.all([
        api.listAccessIdentityProviders(accountId),
        api.listAccessPolicies(accountId),
        api.listAccessApps(accountId),
      ]);
      const accessPlan = planAccessSync({
        desiredIdps: config.access.identity_providers,
        desiredApps: config.access.applications,
        liveIdps,
        livePolicies,
        liveApps,
        prune,
        zoneName: onlyZone,
      });
      log(
        `Access plan create=${accessPlan.summary.create} update=${accessPlan.summary.update} delete=${accessPlan.summary.delete}`
      );
      const accessApply = await applyAccessSync(api, accountId, accessPlan, {
        dryRun,
        log,
      });
      if (!dryRun) {
        const appsAfter = await api.listAccessApps(accountId);
        for (const app of appsAfter) {
          if (app.aud && app.name.startsWith("hdc-managed:")) {
            log(`Access app ${app.name} AUD ${app.aud}`);
          }
        }
        try {
          const org = await api.getAccessOrganization(accountId);
          if (org?.auth_domain) log(`Access team domain ${org.auth_domain}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          pushWarning(`Access organization read failed: ${msg}`);
        }
      } else {
        log("dry-run: AUD and team domain are read after a live maintain; nginx-waf does not fetch them");
      }
      recordStep({
        id: "access",
        title: "Sync Cloudflare Access",
        ran: true,
        ok: accessApply.ok,
        notes: [
          `create ${accessPlan.summary.create}, update ${accessPlan.summary.update}, delete ${accessPlan.summary.delete}`,
          ...(accessApply.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.key}: ${r.error}`)),
        ],
      });
      if (!accessApply.ok) overallOk = false;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      pushWarning(`Access: ${msg}`);
      recordStep({
        id: "access",
        title: "Sync Cloudflare Access",
        ran: true,
        ok: false,
        notes: [msg],
      });
      overallOk = false;
    }
  }

  /** @type {Awaited<ReturnType<typeof collectCloudflareDnsState>> | null} */
  let snapshot = null;
  if (takeDnsSnapshot) {
    log("collecting post-plan DNS snapshot");
    snapshot = await collectCloudflareDnsState({
      config,
      api,
      zoneFilterName: zoneName,
    });
    if (snapshot.missing_configured_zones.length) {
      for (const z of snapshot.missing_configured_zones) {
        pushWarning(`Configured zone not in account: ${z}`);
      }
      overallOk = false;
    }
  } else {
    log("skipping post-plan DNS snapshot (no DNS, page-rule, or email-routing sections)");
  }

  return {
    ok: overallOk,
    snapshot,
    sections: {
      dns: runDns,
      pageRules: runPageRules,
      emailRouting: runEmailRouting,
      access: runAccess,
      snapshot: takeDnsSnapshot,
    },
  };
}
