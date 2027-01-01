#!/usr/bin/env node
/**
 * UniFi Network maintain: apply config port_forwards[], HDC IP blocks,
 * and optional Proxmox guest client alias sync.
 *
 * Usage: hdc run infrastructure unifi-network maintain --
 *   [--dry-run] [--prune] [--rule <id>] [--only ssids|networks|firewall|ssids,networks] [--ssid <id-or-name>] [--network <id-or-name>] [--allow-readdress] [--allow-lockout-risk] [--help]
 *   [--block <ip> --days 30 --reason <text>] [--unblock <ip>] [--prune-expired]
 *   [--skip-client-aliases] [--skip-port-forwards] [--with-port-forwards]
 *   [--no-report] [--report <path>]
 *
 * Operator one-time: create a UniFi WAN_IN DROP firewall policy whose source
 * matches the hdc-auto-block address group (hdc creates/updates the group).
 */
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stderr as errout } from "node:process";

import { parseArgvFlags, flagGet } from "hdc/package/parse-argv-flags.mjs";
import { parseUnifiMaintainArgv, UNIFI_MAINTAIN_USAGE } from "hdc/package/unifi-argv.mjs";
import { createLiveSsidApi, fetchLiveSsidDetails } from "hdc/package/unifi-ssid-live.mjs";
import { applySsidSync, planSsidSync } from "hdc/package/unifi-ssid.mjs";
import {
  createLiveNetworkApi,
  fetchLiveNetworkDetails,
  knownClientAddresses,
  localIpv4Addresses,
  ssidNetworkRefs,
} from "hdc/package/unifi-networks-live.mjs";
import { applyNetworkSync, liveNetworkView, planNetworkSync } from "hdc/package/unifi-networks.mjs";
import { classicSetClientReservation } from "hdc/package/unifi-api.mjs";
import { applyReservationSync, listReservations, mapClassicNetworks, planReservationSync } from "hdc/package/unifi-reservations.mjs";
import { createLiveSwitchPortApi, fetchSwitchPortSnapshot } from "hdc/package/unifi-switch-ports-live.mjs";
import { applySwitchPortSync, planSwitchPortSync } from "hdc/package/unifi-switch-ports.mjs";
import { resolveControllerAddress } from "hdc/package/unifi-netaddr.mjs";
import { createLiveFirewallApi, fetchFirewallOrdering } from "hdc/package/unifi-firewall-live.mjs";
import { applyFirewallSync, assertNatWritable, planFirewallSync } from "hdc/package/unifi-firewall.mjs";
import { networksContainingAddress } from "hdc/package/unifi-networks.mjs";
import { createUnifiVaultAccess } from "hdc/package/vault-deps.mjs";
import {
  createOperationReportContext,
  recordStep,
  runOperationReportTail,
  setOutcome,
  setStdoutPayload,
  pushWarning,
} from "hdc/package/operation-report.mjs";
import { repoRoot } from "hdc/cli/paths.mjs";
import { createUnifiRunContext, fetchLivePortForwards } from "hdc/package/unifi-collect.mjs";
import { portForwardPassesFilter } from "hdc/package/unifi-config.mjs";
import { applyPortForwardSync, planPortForwardSync } from "hdc/package/unifi-port-forward-sync.mjs";
import {
  DEFAULT_NEVER_BLOCK_CIDRS,
  activeBlockIps,
  ensureFirewallAddressGroup,
  loadIpBlocksLedger,
  planBlockIp,
  planUnblockIp,
  pruneExpiredBlocks,
  resolveIpBlocksPath,
  saveIpBlocksLedger,
} from "hdc/package/unifi-ip-block.mjs";
import {
  applyClientAliasSync,
  fetchLiveClientsForAliasSync,
  loadProxmoxGuestDesired,
  planClientAliasSync,
} from "hdc/package/unifi-client-alias-sync.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const verb = basename(here);
const clumpRoot = join(here, "..");

const MANIFEST_NEXT_STEPS = [
  "Run `hdc run infrastructure unifi-network query --` to verify diffs after maintain.",
  "Bootstrap from live: `query -- --import-port-forwards --yes`.",
  "IP blocks: ensure a WAN_IN DROP policy uses the hdc-auto-block address group.",
  "Client aliases: set client_aliases.enabled in config; skip with --skip-client-aliases.",
];

/**
 * @param {string} line
 */
function log(line) {
  errout.write(`[unifi-network] ${line}\n`);
}

/**
 * @param {ReturnType<typeof parseArgvFlags>} flags
 */
function parseDays(flags) {
  const raw = flagGet(flags, "days");
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function main() {
  const argv = process.argv.slice(2);
  const parsed = parseUnifiMaintainArgv(argv);
  if (parsed.help && parsed.ok) {
    errout.write(`${UNIFI_MAINTAIN_USAGE}\n`);
    return;
  }
  if (!parsed.ok) {
    for (const err of parsed.errors) log(`maintain: ${err}`);
    errout.write(`${UNIFI_MAINTAIN_USAGE}\n`);
    process.exitCode = 1;
    return;
  }

  const flags = parseArgvFlags(argv);
  const ruleId = flagGet(flags, "rule");
  const prune = flags.prune === "1";
  const pruneReservations = parsed.flags["prune-reservations"] === "1";
  const blockIp = flagGet(flags, "block");
  const unblockIp = flagGet(flags, "unblock");
  const pruneExpired = flags["prune-expired"] === "1";
  const skipClientAliases = flags["skip-client-aliases"] === "1";
  const skipPortForwards = flags["skip-port-forwards"] === "1";
  const reason = flagGet(flags, "reason") ?? undefined;
  const daysFlag = parseDays(flags);
  const only = parsed.only;
  const onlySsids = Boolean(only && only.has("ssids") && !only.has("networks"));
  const ssidFilters = parsed.ssids;
  const networkFilters = parsed.networks;
  const allowReaddress = parsed.flags["allow-readdress"] === "1";
  const allowLockoutRisk = parsed.flags["allow-lockout-risk"] === "1";
  const selectiveDeclared =
    Boolean(only) || ssidFilters.length > 0 || networkFilters.length > 0;

  if (blockIp && unblockIp) {
    throw new Error("use only one of --block / --unblock");
  }

  const ipBlockMode = Boolean(blockIp || unblockIp || pruneExpired);

  const reportCtx = createOperationReportContext({
    clumpId: "unifi-network",
    clumpTitle: "UniFi Network",
    verb,
    argv,
    manifestNextSteps: MANIFEST_NEXT_STEPS,
    extraFlags: {
      prune,
      rule: ruleId ?? null,
      block: blockIp ?? null,
      unblock: unblockIp ?? null,
      prune_expired: pruneExpired,
      skip_client_aliases: skipClientAliases,
      skip_port_forwards: skipPortForwards,
    },
  });

  log(
    `${verb}: starting${reportCtx.dryRun ? " (dry-run)" : ""}${prune ? " (prune)" : ""}${ipBlockMode ? " (ip-block)" : ""}`,
  );

  const ctx = await createUnifiRunContext({ clumpRoot, log });
  log(`config loaded (${ctx.configSource})`);

  /** @type {Record<string, unknown>} */
  const stdoutPayload = { site_id: ctx.siteId };
  let overallOk = true;

  const declaredFirewall = ctx.config.firewall ?? { zones: [], policies: [], policyOrder: [], natDnsRedirect: null };
  const firewallDeclared =
    declaredFirewall.zones.length > 0 ||
    declaredFirewall.policies.length > 0 ||
    declaredFirewall.policyOrder.length > 0 ||
    Boolean(declaredFirewall.natDnsRedirect);
  const declaredNetworks = Array.isArray(ctx.config.networks) ? ctx.config.networks : [];
  const reservationsDeclared = declaredNetworks.some((entry) => Array.isArray(entry.reservations));
  const runReservations =
    Boolean(only && only.has("reservations")) ||
    pruneReservations ||
    (!only && !networkFilters.length && !ssidFilters.length && reservationsDeclared);
  const runNetworks =
    Boolean(only && only.has("networks")) ||
    networkFilters.length > 0 ||
    (!only && !ssidFilters.length && declaredNetworks.length > 0);
  const needReservationRead = runNetworks || runReservations || (prune && (!only || only.has("networks")));
  if ((Boolean(only && only.has("networks")) || networkFilters.length) && !declaredNetworks.length) {
    throw new Error("No networks[] entries in config");
  }

  const runFirewall =
    Boolean(only && only.has("firewall")) ||
    (!only && !networkFilters.length && !ssidFilters.length && firewallDeclared);
  if (runFirewall) assertNatWritable(declaredFirewall);

  /** @type {Record<string, unknown>[]} */
  let classicUsersForReservations = [];
  /** @type {Record<string, unknown>[]} */
  let classicNetworksForReservations = [];
  let reservationsReadable = false;
  /** @type {ReturnType<typeof listReservations>} */
  let liveReservations = [];
  if (needReservationRead && !ipBlockMode && !ruleId) {
    const networkApi = createLiveNetworkApi(ctx);
    try {
      classicNetworksForReservations = await networkApi.listClassicNetworks();
      classicUsersForReservations = await networkApi.listClassicUsers();
      liveReservations = listReservations(classicUsersForReservations, mapClassicNetworks(classicNetworksForReservations));
      reservationsReadable = true;
      log(`Reservations read: ${liveReservations.length} active`);
    } catch (e) {
      reservationsReadable = false;
      log(`Reservations unreadable: ${e instanceof Error ? e.message : String(e)}`);
      if (runReservations) throw e;
    }
  }

  if (runNetworks && !ipBlockMode && !ruleId) {
    log(
      `Network maintain${only && only.has("networks") ? " (--only networks)" : ""}${networkFilters.length ? ` filter=${networkFilters.join(",")}` : ""}`,
    );
    const networkApi = createLiveNetworkApi(ctx);
    const liveNetworks = await fetchLiveNetworkDetails(networkApi, log);
    const classicNetworks = await networkApi.listClassicNetworks();
    const integrationClients = await networkApi.listClients();
    const classicUsers = await networkApi.listClassicUsers();
    const broadcasts = await networkApi.listBroadcasts();
    /** @type {Record<string, Record<string, unknown>>} */
    const references = {};
    if (prune && !networkFilters.length) {
      for (const row of liveNetworks) {
        const id = typeof row.id === "string" ? row.id : "";
        if (!id) continue;
        references[id] = await networkApi.getReferences(id);
      }
    }
    const controller = await resolveControllerAddress({
      override: ctx.config.controllerAddress,
      baseUrl: ctx.base,
    });
    if (controller.address) {
      log(`Controller address ${controller.address} (source ${controller.source})`);
    } else {
      log(`Controller address unresolved: ${controller.error}`);
    }
    const plan = planNetworkSync({
      declared: declaredNetworks,
      liveDetails: liveNetworks,
      classicNetworks,
      clients: knownClientAddresses(integrationClients, classicUsers),
      ssids: ssidNetworkRefs(broadcasts),
      references,
      controllerAddress: controller.address,
      controllerResolveError: controller.error,
      localAddresses: localIpv4Addresses(),
      prune: prune && !networkFilters.length,
      allowReaddress,
      networkFilters,
      reservationsReadable,
      reservations: liveReservations,
    });
    log(
      `Network plan: create=${plan.summary.create} update=${plan.summary.update} delete=${plan.summary.delete} unchanged=${plan.summary.unchanged}`,
    );
    const networkResult = await applyNetworkSync(networkApi, plan, {
      dryRun: reportCtx.dryRun,
      log,
    });
    recordStep(reportCtx, {
      id: "network-sync",
      title: "Sync networks",
      ran: true,
      ok: networkResult.ok,
      notes: [
        `create ${plan.summary.create}, update ${plan.summary.update}, delete ${plan.summary.delete}, unchanged ${plan.summary.unchanged}`,
        ...networkResult.applied.map((s) => `applied ${s}`),
        ...networkResult.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.id || r.name}: ${r.error}`),
      ],
    });
    stdoutPayload.network_plan = plan.summary;
    stdoutPayload.network_results = networkResult.results;
    stdoutPayload.network_applied = networkResult.applied;
    if (networkResult.ok && runReservations) {
      classicNetworksForReservations = await networkApi.listClassicNetworks();
      classicUsersForReservations = await networkApi.listClassicUsers();
      liveReservations = listReservations(classicUsersForReservations, mapClassicNetworks(classicNetworksForReservations));
      reservationsReadable = true;
    }
    if (!networkResult.ok) {
      overallOk = false;
      pushWarning(reportCtx, "Network maintain stopped at the first failure");
      setOutcome(reportCtx, { ok: false, dryRun: reportCtx.dryRun, exitCode: 1 });
      setStdoutPayload(reportCtx, stdoutPayload);
      await runOperationReportTail({
        ctx: reportCtx,
        clumpRoot,
        repoRoot: repoRoot(),
        verb,
        argv,
        log,
        ok: false,
        payload: reportCtx.stdoutPayload,
      });
      log(`${verb}: completed with errors`);
      process.exitCode = 1;
      return;
    }
  } else if (Boolean(only && only.has("networks")) || networkFilters.length) {
    throw new Error("Network maintain cannot combine with --block/--unblock/--rule");
  }

  if (runReservations && !ipBlockMode && !ruleId) {
    log(`Reservation maintain${only && only.has("reservations") ? " (--only reservations)" : ""}${pruneReservations ? " (prune-reservations)" : ""}`);
    const reservationNetworkApi = createLiveNetworkApi(ctx);
    const reservationLiveNetworks = (await fetchLiveNetworkDetails(reservationNetworkApi, log)).map((row) => liveNetworkView(row));
    const reservationClients = knownClientAddresses(
      await reservationNetworkApi.listClients(),
      classicUsersForReservations,
    );
    const reservationPlan = planReservationSync({
      declared: declaredNetworks,
      users: classicUsersForReservations,
      classicNetworks: classicNetworksForReservations,
      clients: reservationClients,
      liveNetworks: reservationLiveNetworks,
      pruneReservations,
      networkFilters,
    });
    for (const note of reservationPlan.notes) log(`NOTE: ${note}`);
    const reservationApi = {
      async putUser(body) {
        return classicSetClientReservation(ctx.base, ctx.apiKey, ctx.classicSiteKey, body, ctx.rejectUnauthorized);
      },
      async listUsers() {
        const networkApi = createLiveNetworkApi(ctx);
        return networkApi.listClassicUsers();
      },
    };
    const reservationResult = await applyReservationSync(reservationApi, reservationPlan, {
      dryRun: reportCtx.dryRun,
      log,
    });
    stdoutPayload.reservation_plan = reservationPlan.summary;
    stdoutPayload.reservation_applied = reservationResult.applied;
    if (!reservationResult.ok) {
      log(reservationResult.error);
      setOutcome(reportCtx, { ok: false, dryRun: reportCtx.dryRun, exitCode: 1 });
      setStdoutPayload(reportCtx, stdoutPayload);
      await runOperationReportTail({
        ctx: reportCtx,
        clumpRoot,
        repoRoot: repoRoot(),
        verb,
        argv,
        log,
        ok: false,
        payload: reportCtx.stdoutPayload,
      });
      process.exitCode = 1;
      return;
    }
  } else if (Boolean(only && only.has("reservations")) || pruneReservations) {
    throw new Error("Reservation maintain cannot combine with --block/--unblock/--rule");
  }

  const declaredSwitchPorts = Array.isArray(ctx.config.switchPorts) ? ctx.config.switchPorts : [];
  const runSwitchPorts =
    Boolean(only && only.has("switch-ports")) ||
    (!only && !networkFilters.length && !ssidFilters.length && declaredSwitchPorts.length > 0);
  if (Boolean(only && only.has("switch-ports")) && !declaredSwitchPorts.length) {
    throw new Error("No switch_ports[] entries in config");
  }
  if (runSwitchPorts && !ipBlockMode && !ruleId) {
    log(`Switch port maintain${only && only.has("switch-ports") ? " (--only switch-ports)" : ""}`);
    const switchApi = createLiveSwitchPortApi(ctx);
    const snapshot = await fetchSwitchPortSnapshot(switchApi, log);
    const switchPlan = planSwitchPortSync({
      desired: declaredSwitchPorts,
      devices: snapshot.devices,
      profiles: snapshot.profiles,
      networks: snapshot.networks,
      stations: snapshot.stations,
      protectedClients: ctx.config.protectedClients ?? [],
      controllerAddress: ctx.config.controllerAddress ?? "",
    });
    const switchResult = await applySwitchPortSync(switchApi, switchPlan, {
      dryRun: reportCtx.dryRun,
      log,
    });
    stdoutPayload.switch_port_plan = { diffs: switchPlan.diffs, refusals: switchPlan.refusals };
    stdoutPayload.switch_port_applied = switchResult.applied;
    if (!switchResult.ok) {
      log(switchResult.error);
      setOutcome(reportCtx, { ok: false, dryRun: reportCtx.dryRun, exitCode: 1 });
      setStdoutPayload(reportCtx, stdoutPayload);
      await runOperationReportTail({
        ctx: reportCtx,
        clumpRoot,
        repoRoot: repoRoot(),
        verb,
        argv,
        log,
        ok: false,
        payload: reportCtx.stdoutPayload,
      });
      process.exitCode = 1;
      return;
    }
  } else if (Boolean(only && only.has("switch-ports"))) {
    throw new Error("Switch port maintain cannot combine with --block/--unblock/--rule");
  }

  if (Boolean(only && only.has("firewall")) && !firewallDeclared) {
    throw new Error("No firewall zones or policies in config");
  }
  if (runFirewall && !ipBlockMode && !ruleId) {
    log(`Firewall maintain${only && only.has("firewall") ? " (--only firewall)" : ""}`);
    const firewallApi = createLiveFirewallApi(ctx);
    const networkApi = createLiveNetworkApi(ctx);
    const liveNetworks = await fetchLiveNetworkDetails(networkApi, log);
    log("Listing firewall zones, policies, and zone-pair ordering");
    const zones = await firewallApi.listZones();
    const policies = await firewallApi.listPolicies();
    const ordering = await fetchFirewallOrdering(firewallApi, policies);
    log(`Firewall live: ${zones.length} zone(s), ${policies.length} policy(ies), ${Object.keys(ordering).length} ordered pair(s)`);
    const controller = await resolveControllerAddress({
      override: ctx.config.controllerAddress,
      baseUrl: ctx.base,
    });
    const controllerHits = controller.address
      ? networksContainingAddress(liveNetworks.map((row) => liveNetworkView(row)), controller.address)
      : [];
    const plan = planFirewallSync({
      firewall: declaredFirewall,
      zones,
      policies,
      networks: liveNetworks.map((row) => {
        const view = liveNetworkView(row);
        return { id: view.id, name: view.name, subnet: view.subnet };
      }),
      ordering,
      controllerNetworkId: controllerHits.length === 1 ? controllerHits[0].id : "",
      controllerKnown: controllerHits.length === 1,
      localAddresses: localIpv4Addresses(),
      prune: prune && (!only || only.has("firewall")),
      allowLockoutRisk,
    });
    log(
      `Firewall plan: zones +${plan.summary.zone_create}/~${plan.summary.zone_update}, policies +${plan.summary.policy_create}/~${plan.summary.policy_update}/-${plan.summary.policy_delete}, reorder ${plan.summary.reorder}`,
    );
    const firewallResult = await applyFirewallSync(firewallApi, plan, { dryRun: reportCtx.dryRun, log });
    recordStep(reportCtx, {
      id: "firewall-sync",
      title: "Sync firewall zones and policies",
      ran: true,
      ok: firewallResult.ok,
      notes: [
        `zones +${plan.summary.zone_create}/~${plan.summary.zone_update}, policies +${plan.summary.policy_create}/~${plan.summary.policy_update}/-${plan.summary.policy_delete}, reorder ${plan.summary.reorder}`,
        ...firewallResult.applied.map((step) => `applied ${step}`),
        firewallResult.error,
      ].filter(Boolean),
    });
    stdoutPayload.firewall_plan = plan.summary;
    stdoutPayload.firewall_applied = firewallResult.applied;
    if (!firewallResult.ok) {
      log(firewallResult.error);
      pushWarning(reportCtx, firewallResult.error);
      setOutcome(reportCtx, { ok: false, dryRun: reportCtx.dryRun, exitCode: 1 });
      setStdoutPayload(reportCtx, stdoutPayload);
      await runOperationReportTail({
        ctx: reportCtx,
        clumpRoot,
        repoRoot: repoRoot(),
        verb,
        argv,
        log,
        ok: false,
        payload: reportCtx.stdoutPayload,
      });
      process.exitCode = 1;
      return;
    }
  } else if (Boolean(only && only.has("firewall"))) {
    throw new Error("Firewall maintain cannot combine with --block/--unblock/--rule");
  }

  const declaredSsids = Array.isArray(ctx.config.ssids) ? ctx.config.ssids : [];
  const runSsids =
    Boolean(only && only.has("ssids")) ||
    ssidFilters.length > 0 ||
    (!only && !networkFilters.length && declaredSsids.length > 0);
  if ((Boolean(only && only.has("ssids")) || ssidFilters.length) && !declaredSsids.length) {
    throw new Error("No ssids[] entries in config");
  }

  if (runSsids && !ipBlockMode && !ruleId) {
    log(
      `SSID maintain${onlySsids ? " (--only ssids)" : ""}${ssidFilters.length ? ` filter=${ssidFilters.join(",")}` : ""}`,
    );
    const ssidApi = createLiveSsidApi(ctx);
    const liveDetails = await fetchLiveSsidDetails(ssidApi, log);
    const networks = await ssidApi.listNetworks();
    const vault = createUnifiVaultAccess();
    const plan = await planSsidSync({
      declared: declaredSsids,
      liveDetails,
      networks,
      prune: prune && ((only && only.has("ssids") && !only.has("networks")) || !ruleId) && !ssidFilters.length,
      ssidFilters,
      readVaultKey: async (key) => {
        const value = await vault.getSecret(key, { optional: true });
        return typeof value === "string" ? value : "";
      },
    });
    log(
      `SSID plan: create=${plan.summary.create} update=${plan.summary.update} delete=${plan.summary.delete} unchanged=${plan.summary.unchanged}`,
    );
    const ssidResult = await applySsidSync(ssidApi, plan, {
      dryRun: reportCtx.dryRun,
      log,
      networks,
    });
    recordStep(reportCtx, {
      id: "ssid-sync",
      title: "Sync Wi-Fi SSIDs",
      ran: true,
      ok: ssidResult.ok,
      notes: [
        `create ${plan.summary.create}, update ${plan.summary.update}, delete ${plan.summary.delete}, unchanged ${plan.summary.unchanged}`,
        ...ssidResult.applied.map((s) => `applied ${s}`),
        ...ssidResult.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.id || r.name}: ${r.error}`),
      ],
    });
    stdoutPayload.ssid_plan = plan.summary;
    stdoutPayload.ssid_results = ssidResult.results;
    stdoutPayload.ssid_applied = ssidResult.applied;
    if (!ssidResult.ok) {
      overallOk = false;
      pushWarning(reportCtx, "SSID maintain stopped at the first failure");
      setOutcome(reportCtx, { ok: false, dryRun: reportCtx.dryRun, exitCode: 1 });
      setStdoutPayload(reportCtx, stdoutPayload);
      await runOperationReportTail({
        ctx: reportCtx,
        clumpRoot,
        repoRoot: repoRoot(),
        verb,
        argv,
        log,
        ok: false,
        payload: reportCtx.stdoutPayload,
      });
      log(`${verb}: completed with errors`);
      process.exitCode = 1;
      return;
    }
  } else if ((only && only.has("ssids")) || ssidFilters.length) {
    throw new Error("SSID maintain cannot combine with --block/--unblock/--rule");
  }

  if (selectiveDeclared) {
    setOutcome(reportCtx, {
      ok: overallOk,
      dryRun: reportCtx.dryRun,
      exitCode: overallOk ? 0 : 1,
    });
    setStdoutPayload(reportCtx, stdoutPayload);
    await runOperationReportTail({
      ctx: reportCtx,
      clumpRoot,
      repoRoot: repoRoot(),
      verb,
      argv,
      log,
      ok: overallOk,
      payload: reportCtx.stdoutPayload,
    });
    log(overallOk ? `${verb}: completed successfully` : `${verb}: completed with errors`);
    process.exitCode = overallOk ? 0 : 1;
    return;
  }

  if (ipBlockMode) {
    const ledgerPath = resolveIpBlocksPath(repoRoot());
    let ledger = loadIpBlocksLedger(ledgerPath);
    const ipCfg = ctx.config.ipBlock ?? { groupName: "hdc-auto-block", neverBlockCidrs: [], defaultDays: 30 };
    ledger = { ...ledger, group_name: ipCfg.groupName || ledger.group_name };
    const neverCidrs =
      ipCfg.neverBlockCidrs && ipCfg.neverBlockCidrs.length
        ? ipCfg.neverBlockCidrs
        : DEFAULT_NEVER_BLOCK_CIDRS;

    if (pruneExpired) {
      const pruned = pruneExpiredBlocks(ledger);
      ledger = pruned.ledger;
      log(`prune-expired: removed ${pruned.removed.length} expired block(s)`);
      recordStep(reportCtx, {
        id: "ip-block-prune-expired",
        title: "Prune expired IP blocks",
        ran: true,
        ok: true,
        notes: pruned.removed.map((b) => `expired ${b.ip}`),
      });
    }

    if (blockIp) {
      const planned = planBlockIp({
        ip: blockIp,
        days: daysFlag ?? ipCfg.defaultDays,
        reason,
        neverBlockCidrs: neverCidrs,
        ledger,
      });
      if (!planned.ok) {
        throw new Error(planned.error ?? "block failed");
      }
      ledger = planned.ledger;
      log(
        `block ${planned.entry.ip} until ${planned.entry.expires_at}${reason ? ` (${reason})` : ""}`,
      );
      recordStep(reportCtx, {
        id: "ip-block-add",
        title: `Block ${planned.entry.ip}`,
        ran: true,
        ok: true,
        notes: [`expires ${planned.entry.expires_at}`, reason ? `reason: ${reason}` : ""].filter(Boolean),
      });
    }

    if (unblockIp) {
      const planned = planUnblockIp({ ip: unblockIp, ledger });
      ledger = planned.ledger;
      log(`unblock ${unblockIp} (removed ${planned.removed})`);
      recordStep(reportCtx, {
        id: "ip-block-remove",
        title: `Unblock ${unblockIp}`,
        ran: true,
        ok: true,
        notes: [`removed ${planned.removed}`],
      });
    }

    const members = activeBlockIps(ledger);
    const groupResult = await ensureFirewallAddressGroup({
      base: ctx.base,
      apiKey: ctx.apiKey,
      classicSiteKey: ctx.classicSiteKey,
      rejectUnauthorized: ctx.rejectUnauthorized,
      groupName: ledger.group_name,
      members,
      dryRun: reportCtx.dryRun,
      log,
    });

    if (!reportCtx.dryRun) {
      saveIpBlocksLedger(ledgerPath, ledger);
      log(`wrote ${ledgerPath}`);
    } else {
      log(`dry-run: would write ${ledgerPath}`);
    }

    stdoutPayload.ip_block = {
      group_name: ledger.group_name,
      active_members: members,
      ledger_path: ledgerPath,
      group: groupResult,
    };
    recordStep(reportCtx, {
      id: "ip-block-sync-group",
      title: "Sync UniFi address group",
      ran: true,
      ok: true,
      notes: [
        `group ${ledger.group_name}`,
        `members ${members.length}`,
        groupResult.action,
        "Ensure a WAN_IN DROP policy uses this address group.",
      ],
    });
  }

  // Default: IP-block-only invocations skip port-forward sync unless --with-port-forwards.
  // Full maintain (no block flags) still syncs port forwards unless --skip-port-forwards.
  const runPortForwards = skipPortForwards
    ? false
    : ipBlockMode
      ? flags["with-port-forwards"] === "1"
      : true;

  if (runPortForwards) {
    const desired = ctx.config.managedPortForwards.filter((p) => portForwardPassesFilter(p, ruleId));
    if (!desired.length) {
      throw new Error(
        ruleId
          ? `No managed port_forwards[] entry with id ${ruleId}`
          : "No managed port_forwards[] entries in config",
      );
    }

    log(
      `Applying ${desired.length} managed port forward rule(s) (integration site ${ctx.siteId}, classic site ${ctx.classicSiteKey})`,
    );
    const liveRows = await fetchLivePortForwards(ctx, log);
    log(`Using classic site key "${ctx.classicSiteKey}" for writes`);

    let plan;
    try {
      plan = planPortForwardSync(desired, liveRows, prune);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`plan failed: ${msg}`);
    }

    log(
      `plan: create=${plan.summary.create} update=${plan.summary.update} (disable-first) delete=${plan.summary.delete} unchanged=${plan.summary.unchanged}`,
    );

    const applyResult = await applyPortForwardSync(ctx, plan, {
      dryRun: reportCtx.dryRun,
      log,
    });

    recordStep(reportCtx, {
      id: "port-forward-sync",
      title: "Sync port forwards",
      ran: true,
      ok: applyResult.ok,
      notes: [
        `create ${plan.summary.create}, update ${plan.summary.update}, delete ${plan.summary.delete}, unchanged ${plan.summary.unchanged}`,
        ...(applyResult.results.filter((r) => !r.ok).map((r) => `${r.action} ${r.key}: ${r.error}`)),
      ],
    });

    if (!applyResult.ok) {
      overallOk = false;
      pushWarning(reportCtx, "One or more port forward changes failed");
    }
    stdoutPayload.plan = plan.summary;
    stdoutPayload.results = applyResult.results;
  } else if (skipPortForwards) {
    log("Skipping port-forward sync (--skip-port-forwards)");
  } else {
    log("Skipping port-forward sync (IP-block mode; pass --with-port-forwards to include)");
  }

  // Client aliases: full maintain when enabled; skip in IP-block-only / --rule-only /
  // --skip-client-aliases modes (selective maintain must not surprise-rename clients).
  const aliasesEnabled = ctx.config.clientAliases?.enabled === true;
  const selectivePortForward = Boolean(ruleId);
  const runClientAliases =
    aliasesEnabled && !skipClientAliases && !ipBlockMode && !selectivePortForward;

  if (runClientAliases) {
    const root = repoRoot();
    log("Syncing UniFi client aliases from Proxmox guest inventory system ids…");
    const desired = loadProxmoxGuestDesired(root);
    for (const w of desired.warnings) {
      log(`WARN: ${w}`);
      pushWarning(reportCtx, w);
    }
    log(`Inventory Proxmox guests with IP/MAC: ${desired.guests.length}`);
    const liveClients = await fetchLiveClientsForAliasSync(ctx, log);
    const aliasPlan = planClientAliasSync(desired.byIp, desired.byMac, liveClients);
    log(
      `client aliases plan: update=${aliasPlan.summary.update} unchanged=${aliasPlan.summary.unchanged} skipped=${aliasPlan.summary.skipped}`,
    );
    for (const u of aliasPlan.update) {
      log(
        `  rename ${u.mac}${u.ip ? ` (${u.ip})` : ""} → ${u.systemId} (was ${JSON.stringify(u.currentName ?? "")})`,
      );
    }
    const aliasResult = await applyClientAliasSync(ctx, aliasPlan, {
      dryRun: reportCtx.dryRun,
      log,
    });
    recordStep(reportCtx, {
      id: "client-alias-sync",
      title: "Sync client aliases (Proxmox guests)",
      ran: true,
      ok: aliasResult.ok,
      notes: [
        `update ${aliasPlan.summary.update}, unchanged ${aliasPlan.summary.unchanged}, skipped ${aliasPlan.summary.skipped}`,
        ...aliasPlan.skipped.slice(0, 20).map((s) => `skip ${s.systemId ?? "?"}: ${s.reason}`),
        ...aliasResult.results.filter((r) => !r.ok).map((r) => `${r.systemId}: ${r.error}`),
      ],
    });
    if (!aliasResult.ok) {
      overallOk = false;
      pushWarning(reportCtx, "One or more client alias renames failed");
    }
    if (!reportCtx.dryRun && Array.isArray(stdoutPayload.reservation_applied) && stdoutPayload.reservation_applied.length) {
      const networkApi = createLiveNetworkApi(ctx);
      const usersAfterAlias = await networkApi.listClassicUsers();
      for (const label of stdoutPayload.reservation_applied) {
        if (!String(label).startsWith("set reservation ")) continue;
        const mac = String(label).split(" ").at(-1) ?? "";
        const user = usersAfterAlias.find((row) => String(row.mac ?? "").toLowerCase() === mac);
        if (!user || user.use_fixedip !== true) {
          overallOk = false;
          pushWarning(reportCtx, `Alias sync changed reservation state for ${mac}`);
          log(`FAILED reservation ${mac} after alias sync`);
        }
      }
    }
    stdoutPayload.client_aliases = {
      summary: aliasPlan.summary,
      results: aliasResult.results,
      skipped: aliasPlan.skipped,
    };
  } else if (aliasesEnabled && skipClientAliases) {
    log("Skipping client alias sync (--skip-client-aliases)");
  } else if (aliasesEnabled && (ipBlockMode || selectivePortForward)) {
    log(
      "Skipping client alias sync (selective maintain; omit --block/--rule or run full maintain)",
    );
  } else if (!aliasesEnabled) {
    log("Client alias sync disabled (set client_aliases.enabled in config.json)");
  }

  setOutcome(reportCtx, {
    ok: overallOk,
    dryRun: reportCtx.dryRun,
    exitCode: overallOk ? 0 : 1,
  });
  setStdoutPayload(reportCtx, stdoutPayload);

  await runOperationReportTail({
    ctx: reportCtx,
    clumpRoot,
    repoRoot: repoRoot(),
    verb,
    argv,
    log,
    ok: overallOk,
    payload: reportCtx.stdoutPayload,
  });

  log(overallOk ? `${verb}: completed successfully` : `${verb}: completed with errors`);
  process.exitCode = overallOk ? 0 : 1;
}

main().catch(async (e) => {
  log(`failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
