import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  buildHaNodeAffinityRuleBody,
  buildHaResourceBody,
  haResourcesMatch,
  resolveHaSpec,
} from "./proxmox-ha-maintain.mjs";
import {
  MAINTAIN_ONLY_SCOPES,
  maintainPruneEnabled,
  maintainReportShouldNotify,
  maintainStepSkipped,
  validateProxmoxMaintainArgv,
} from "./proxmox-maintain-argv.mjs";
import {
  STORAGE_DESTRUCTION_RE,
  assertNoStorageDestruction,
  createDryRunExecGuard,
  isProxmoxMaintainReadCommand,
} from "./proxmox-maintain-exec.mjs";
import { runScopedMaintainExec } from "./proxmox-maintain-scopes.mjs";
import {
  applyHaRemovals,
  buildPve9NodeAffinityRule,
  haDeleteAlreadyGone,
  haMaintainSkipsEmptyConfig,
  haPruneDryRunMessage,
  haPruneRuleIdsFromConfig,
  isHdcManagedHaRuleComment,
  planHaResourcePrune,
  planHaRuleOps,
  pve9ResourceFailback,
  sequenceHaClusterMutations,
} from "./proxmox-ha-rules.mjs";
import { storageIdsForApiEnsure, storageSpecForNodes } from "./proxmox-storage-maintain.mjs";
import {
  PVESTATD_READ_CMD,
  PVESTATD_RELOAD_CMD,
  PVESTATD_START_CMD,
  PVESTATD_STATE_CMD,
  planPvestatdActions,
  pvestatdNeedsStart,
  runProxmoxPvestatdMaintain,
} from "./proxmox-pvestatd-maintain.mjs";
import {
  LOCAL_LVM_DATA_STORAGE_ID,
  STORAGE_CFG_READ_CMD,
  localLvmDataNodesFromConfig,
  pvesmSetNodesCommand,
  runLocalLvmDataNodesMaintain,
} from "./proxmox-storage-nodes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DROP_IN = readFileSync(join(here, "..", "files", "pvestatd.service.d", "restart.conf"), "utf8");
const NODES = ["pve-a", "pve-b", "pve-d"];
const SET_NODES = `pvesm set ${LOCAL_LVM_DATA_STORAGE_ID} --nodes ${NODES.join(",")}`;

const cfg = {
  provision: {
    storage: {
      targets: [{ storage: LOCAL_LVM_DATA_STORAGE_ID, type: "lvmthin", nodes: NODES }],
      pvestatd: { enabled: true, drop_in: "files/pvestatd.service.d/restart.conf" },
    },
    ha: {
      groups: {
        "hdc-dns": { nodes: ["pve-b", "pve-c"], nofailback: true },
      },
    },
  },
};

const STORAGE_CFG_OPEN = `dir: local
\tpath /var/lib/vz

lvmthin: local-lvm-data
\tthinpool data
\tvgname pve-data
\tcontent images,rootdir

lvmthin: local-lvm
\tthinpool data
\tvgname pve
`;

const STORAGE_CFG_RESTRICTED = `dir: local
\tpath /var/lib/vz

lvmthin: local-lvm-data
\tthinpool data
\tvgname pve-data
\tcontent images,rootdir
\tnodes pve-d,pve-a,pve-b

lvmthin: local-lvm
\tthinpool data
\tvgname pve
`;

/**
 * @param {{ state?: string, dropIn?: string, storageCfg?: string }} [answers]
 */
function fakeExec(answers = {}) {
  const calls = [];
  const exec = {
    calls,
    run: vi.fn((node, cmd) => {
      calls.push({ node, cmd });
      if (cmd === PVESTATD_STATE_CMD) {
        return { status: 0, stdout: `${answers.state ?? "active"}\n`, stderr: "" };
      }
      if (cmd === PVESTATD_READ_CMD) {
        return { status: 0, stdout: answers.dropIn ?? DROP_IN, stderr: "" };
      }
      if (cmd === STORAGE_CFG_READ_CMD) {
        return { status: 0, stdout: answers.storageCfg ?? STORAGE_CFG_OPEN, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    }),
  };
  return exec;
}

function cmds(exec) {
  return exec.calls.map((c) => c.cmd);
}

describe("validateProxmoxMaintainArgv", () => {
  it("accepts documented flags and scopes", () => {
    expect(validateProxmoxMaintainArgv([]).ok).toBe(true);
    expect(validateProxmoxMaintainArgv(["--dry-run", "--no-prune", "--no-discord-notify"]).ok).toBe(true);
    const scoped = validateProxmoxMaintainArgv(["--only", "ha,storage,pvestatd,access", "--dry-run"]);
    expect(scoped.ok).toBe(true);
    expect([...scoped.only]).toEqual(["ha", "storage", "pvestatd", "access"]);
    expect(MAINTAIN_ONLY_SCOPES).toEqual(["ha", "storage", "pvestatd", "access", "power", "startup"]);
    expect(validateProxmoxMaintainArgv(["--only", "power", "--vmid", "507,513,516", "--power", "shutdown"]).ok).toBe(true);
    expect(validateProxmoxMaintainArgv(["--only", "startup", "--vmid", "507"]).ok).toBe(true);
    expect(validateProxmoxMaintainArgv(["--migrate", "--vmid", "153", "--target-host", "pve-a", "--target-storage", "local-lvm-data"]).ok).toBe(true);
    expect(validateProxmoxMaintainArgv(["--only", "access", "--skip-access"]).ok).toBe(false);
    expect(validateProxmoxMaintainArgv(["--skip-access"]).ok).toBe(true);
  });

  it("rejects unknown flags, unknown scopes, and conflicting skips", () => {
    for (const argv of [
      ["--dryrun"],
      ["--dry_run"],
      ["--skip-haa"],
      ["--only"],
      ["--only", "backups"],
      ["--only", "ha,firewall"],
      ["--only=ha"],
      ["--only", "ha", "--skip-ha"],
      ["--only", "storage", "--thin-overmap"],
      ["--only", "power"],
      ["--only", "power", "--vmid", "507"],
      ["--only", "power", "--vmid", "507", "--power", "reboot"],
      ["--only", "ha", "--vmid", "507"],
      ["--only", "access", "--vmid", "100"],
      ["--vmid", "507", "--power", "shutdown"],
      ["--force-stop"],
      ["--online"],
      ["--target-storage", "local-lvm-data"],
      ["extra"],
    ]) {
      expect(validateProxmoxMaintainArgv(argv).ok, JSON.stringify(argv)).toBe(false);
    }
  });
});

describe("scope and notify gates", () => {
  it("skips every step outside --only and limits prune to the selected scope", () => {
    const only = new Set(["ha"]);
    expect(maintainStepSkipped("ha", false, only)).toBe(false);
    expect(maintainStepSkipped("storage", false, only)).toBe(true);
    expect(maintainStepSkipped("pvestatd", false, only)).toBe(true);
    expect(maintainStepSkipped("backups", false, only)).toBe(true);
    expect(maintainStepSkipped("local-lvm", false, only)).toBe(true);
    expect(maintainStepSkipped("mail-relay", false, only)).toBe(true);
    expect(maintainStepSkipped("host-firewall", false, only)).toBe(true);
    expect(maintainPruneEnabled("ha", { only, noPrune: false })).toBe(true);
    expect(maintainPruneEnabled("backups", { only, noPrune: false })).toBe(false);
    expect(maintainPruneEnabled("ha", { only, noPrune: true })).toBe(false);
    expect(maintainPruneEnabled("backups", { only: null, noPrune: false })).toBe(true);
  });

  it("dry-run never notifies", () => {
    expect(maintainReportShouldNotify({ dryRun: true, flags: { dryRun: true, noDiscordNotify: false } })).toBe(false);
    expect(maintainReportShouldNotify({ dryRun: false, flags: { noDiscordNotify: true } })).toBe(false);
    expect(maintainReportShouldNotify({ dryRun: false, flags: { dryRun: false, noDiscordNotify: false } })).toBe(true);
  });
});

describe("scoped exec", () => {
  const selected = ["pve-a", "pve-b", "pve-c", "pve-d", "pve-h"];

  it("pvestatd scope only reads when the unit is active and the drop-in matches", async () => {
    const exec = fakeExec({ state: "active", dropIn: DROP_IN });
    const out = await runScopedMaintainExec({
      scopes: new Set(["pvestatd"]),
      exec,
      cfg,
      nodes: selected,
      dropInText: DROP_IN,
    });
    expect(cmds(exec)).toEqual(
      selected.flatMap(() => [PVESTATD_STATE_CMD, PVESTATD_READ_CMD]),
    );
    expect(cmds(exec).some((c) => /systemctl\s+(re)?start\b/.test(c))).toBe(false);
    expect(cmds(exec).some((c) => c.includes("pvesm"))).toBe(false);
    expect(out.results.pvestatd.results.every((r) => r.action === "unchanged")).toBe(true);
  });

  it("starts a failed pvestatd and never restarts an active one", async () => {
    const failed = fakeExec({ state: "failed", dropIn: DROP_IN });
    await runScopedMaintainExec({
      scopes: new Set(["pvestatd"]),
      exec: failed,
      cfg,
      nodes: ["pve-c"],
      dropInText: DROP_IN,
    });
    expect(cmds(failed)).toContain(PVESTATD_START_CMD);
    expect(cmds(failed).some((c) => /systemctl\s+restart\b/.test(c))).toBe(false);
    expect(cmds(failed).some((c) => c.includes("daemon-reload"))).toBe(false);

    const active = fakeExec({ state: "active", dropIn: "# old\n" });
    await runScopedMaintainExec({
      scopes: new Set(["pvestatd"]),
      exec: active,
      cfg,
      nodes: ["pve-c"],
      dropInText: DROP_IN,
    });
    expect(cmds(active)).toContain(PVESTATD_RELOAD_CMD);
    expect(cmds(active)).not.toContain(PVESTATD_START_CMD);
    expect(cmds(active).some((c) => /systemctl\s+restart\b/.test(c))).toBe(false);
  });

  it("storage scope sets local-lvm-data nodes and never removes or shrinks", async () => {
    const exec = fakeExec({ storageCfg: STORAGE_CFG_OPEN });
    const out = await runScopedMaintainExec({
      scopes: new Set(["storage"]),
      exec,
      cfg,
      nodes: selected,
    });
    const issued = cmds(exec);
    expect(issued).toContain(STORAGE_CFG_READ_CMD);
    expect(issued).toContain(SET_NODES);
    expect(issued.some((c) => c.includes("systemctl"))).toBe(false);
    for (const cmd of issued) {
      expect(STORAGE_DESTRUCTION_RE.test(cmd), cmd).toBe(false);
      assertNoStorageDestruction(cmd);
    }
    expect(out.results.storage.results.some((r) => r.command === SET_NODES)).toBe(true);
    expect(pvesmSetNodesCommand(LOCAL_LVM_DATA_STORAGE_ID, NODES)).toBe(SET_NODES);
    expect(
      storageSpecForNodes(
        { storage: LOCAL_LVM_DATA_STORAGE_ID, nodes: NODES },
        ["pve-a", "pve-b", "pve-c", "pve-d", "pve-h"],
      ).nodes,
    ).toBe(NODES.join(","));
  });

  it("leaves local-lvm-data unchanged when the node set already matches", async () => {
    const exec = fakeExec({ storageCfg: STORAGE_CFG_RESTRICTED });
    await runLocalLvmDataNodesMaintain({
      cfg,
      exec,
      dryRun: false,
      log: () => {},
      sshNodes: selected,
    });
    expect(cmds(exec)).toEqual([STORAGE_CFG_READ_CMD]);
  });

  it("does not create local-lvm-data when the section is missing", async () => {
    const exec = fakeExec({ storageCfg: "dir: local\n\tpath /var/lib/vz\n" });
    const result = await runLocalLvmDataNodesMaintain({
      cfg,
      exec,
      log: () => {},
      sshNodes: selected,
    });
    expect(result.skipped).toBe(true);
    expect(cmds(exec)).toEqual([STORAGE_CFG_READ_CMD]);
  });

  it("skips storage nodes when config is missing", async () => {
    const exec = fakeExec();
    const lines = [];
    const result = await runLocalLvmDataNodesMaintain({
      cfg: null,
      exec,
      log: (line) => lines.push(line),
    });
    expect(result.skipped).toBe(true);
    expect(lines.join("\n")).toMatch(/missing config/);
    expect(exec.calls).toEqual([]);
  });

  it("ha scope issues no host commands and can prune a stale rule", async () => {
    const exec = fakeExec();
    const runHa = vi.fn(async () => ({ ok: true, results: [{ kind: "rule", action: "prune", rule: "prefer-pve-c" }] }));
    const out = await runScopedMaintainExec({
      scopes: new Set(["ha"]),
      exec,
      cfg,
      nodes: selected,
      dropInText: DROP_IN,
      runHa,
      pruneHa: true,
    });
    expect(exec.calls).toEqual([]);
    expect(runHa).toHaveBeenCalledWith(expect.objectContaining({ prune: true, dryRun: false }));
    expect(out.results.ha.results[0].rule).toBe("prefer-pve-c");
  });

  it("dry-run issues no mutations and no notification", async () => {
    const exec = fakeExec({ state: "failed", dropIn: "", storageCfg: STORAGE_CFG_OPEN });
    const notify = vi.fn();
    const out = await runScopedMaintainExec({
      scopes: new Set(["ha", "storage", "pvestatd"]),
      exec,
      dryRun: true,
      cfg,
      nodes: ["pve-c"],
      dropInText: DROP_IN,
      notify,
      runHa: async () => ({ ok: true, results: [] }),
      pruneHa: true,
    });
    expect(notify).not.toHaveBeenCalled();
    expect(out.notified).toBe(false);
    expect(out.issued.length).toBeGreaterThan(0);
    for (const row of out.issued) {
      expect(isProxmoxMaintainReadCommand(row.cmd), row.cmd).toBe(true);
    }
    expect(out.issued.some((r) => r.scope === "other")).toBe(false);
  });

  it("dry-run guard refuses mutations before SSH", () => {
    const inner = fakeExec();
    const guard = createDryRunExecGuard(inner);
    expect(() => guard.run("pve-a", SET_NODES)).toThrow(/dry-run guard: refusing mutation/);
    expect(() => guard.run("pve-c", PVESTATD_START_CMD)).toThrow(/dry-run guard/);
    expect(() => guard.run("pve-a", "pvesm remove local-lvm-data")).toThrow(/dry-run guard/);
    expect(() => guard.run("pve-a", "lvremove -f pve-data/vm-101-disk-0")).toThrow(/dry-run guard/);
    expect(inner.calls).toEqual([]);
    expect(guard.run("pve-a", STORAGE_CFG_READ_CMD).status).toBe(0);
  });
});

describe("pvestatd planner", () => {
  it("never plans a restart", () => {
    expect(pvestatdNeedsStart("active")).toBe(false);
    expect(pvestatdNeedsStart("inactive")).toBe(true);
    expect(pvestatdNeedsStart("failed")).toBe(true);
    const plan = planPvestatdActions({
      remoteText: "",
      activeState: "failed",
      desiredText: DROP_IN,
    });
    expect(plan.commands.map((c) => c.kind)).toEqual(["install-drop-in", "daemon-reload", "start"]);
    expect(plan.commands.some((c) => /systemctl\s+restart\b/.test(c.cmd))).toBe(false);
  });

  it("skips when the drop-in text is missing", async () => {
    const lines = [];
    const result = await runProxmoxPvestatdMaintain({
      cfg,
      nodes: ["pve-a"],
      dropInText: null,
      exec: fakeExec(),
      log: (line) => lines.push(line),
    });
    expect(result.skipped).toBe(true);
    expect(lines.join("\n")).toMatch(/drop-in file missing/);
  });
});

describe("PVE 9 HA nofailback and rule prune", () => {
  it("preserves nofailback as resource failback and omits it from the rule", () => {
    expect(pve9ResourceFailback(true)).toBe(0);
    expect(pve9ResourceFailback(false)).toBe(1);
    expect(pve9ResourceFailback(undefined)).toBe(1);
    const rule = buildPve9NodeAffinityRule({
      groupId: "hdc-dns",
      nodes: "pve-b:1,pve-c:2",
      resourceSids: ["vm:101", "ct:112"],
      restricted: false,
    });
    expect(rule).not.toHaveProperty("nofailback");
    expect(rule.type).toBe("node-affinity");
    const spec = resolveHaSpec(cfg, { enabled: true, group: "hdc-dns" });
    const body = buildHaResourceBody({ systemId: "vm-bind-a", vmid: 101 }, spec, "qemu", {
      omitGroup: true,
      failback: pve9ResourceFailback(true),
    });
    expect(body.failback).toBe(0);
    expect(body).not.toHaveProperty("group");
    expect(haResourcesMatch(body, { ...body, failback: undefined })).toBe(false);
    expect(haResourcesMatch(body, { ...body, failback: 0 })).toBe(true);
    const affinity = buildHaNodeAffinityRuleBody(
      "hdc-dns",
      { nodes: ["pve-b", "pve-c"], nofailback: true },
      new Map([
        ["pve-b", "pve-b"],
        ["pve-c", "pve-c"],
      ]),
      ["vm:101", "ct:112"],
    );
    expect(affinity).not.toHaveProperty("nofailback");
    expect(affinity.nodes).toBe("pve-b,pve-c");
  });

  it("writes the hdc-managed comment marker and does not treat a custom comment as managed", () => {
    const built = buildPve9NodeAffinityRule({
      groupId: "hdc-dns",
      nodes: "pve-b,pve-c",
      resourceSids: ["vm:101"],
    });
    expect(built.comment).toBe("hdc-managed group hdc-dns");
    expect(isHdcManagedHaRuleComment(built.comment)).toBe(true);
    expect(isHdcManagedHaRuleComment("operator note")).toBe(false);
    expect(haPruneRuleIdsFromConfig({ provision: { ha: { prune_rules: ["prefer-pve-c", " prefer-pve-c "] } } })).toEqual([
      "prefer-pve-c",
    ]);
  });
});

describe("scoped HA prune with an empty desired set", () => {
  const liveResources = [
    { sid: "vm:101", comment: "hdc-managed: bind-b" },
    { sid: "vm:108", comment: "hdc-managed: bind-a" },
    { sid: "ct:110", comment: "hdc-managed: pi-hole-a" },
    { sid: "ct:112", comment: "hdc-managed: pi-hole-b" },
    { sid: "vm:999", comment: "operator-owned" },
  ];
  const liveRules = [
    { rule: "prefer-pve-c", nodes: "pve-b:1,pve-c:2", resources: "vm:101,ct:112" },
    { rule: "hdc-dns", nodes: "pve-b,pve-c", resources: "vm:101,vm:108,ct:110,ct:112" },
  ];

  it("prunes managed resources and leaves an unmarked rule unless it is listed", () => {
    expect(haMaintainSkipsEmptyConfig(true, 0, 0)).toBe(false);
    expect(haMaintainSkipsEmptyConfig(false, 0, 0)).toBe(true);
    const resources = planHaResourcePrune(liveResources, new Set());
    expect(resources.map((r) => r.id)).toEqual(["vm:101", "vm:108", "ct:110", "ct:112"]);
    const unmarked = planHaRuleOps({
      groups: [],
      liveRows: liveRules,
      idKey: "rule",
      prune: true,
    });
    expect(unmarked.filter((op) => op.action === "remove")).toEqual([]);
    expect(unmarked.find((op) => op.id === "prefer-pve-c")?.message).toBe("leave unmanaged rule prefer-pve-c");
    const listed = planHaRuleOps({
      groups: [],
      liveRows: liveRules,
      idKey: "rule",
      pruneRuleIds: ["prefer-pve-c"],
      prune: true,
    });
    expect(listed.filter((op) => op.action === "remove").map((op) => op.id)).toEqual(["prefer-pve-c"]);
    expect(listed.find((op) => op.id === "hdc-dns")?.message).toBe("leave unmanaged rule hdc-dns");
  });

  it("dry-run prints each removal and does not delete", async () => {
    const resources = planHaResourcePrune(liveResources, new Set());
    const removals = resources.map((r) => ({ kind: r.kind, id: r.id }));
    const lines = [];
    const remove = vi.fn();
    const applied = await applyHaRemovals({
      dryRun: true,
      log: (line) => lines.push(line),
      removals,
      remove,
    });
    expect(remove).not.toHaveBeenCalled();
    expect(applied.ok).toBe(true);
    expect(lines).toEqual([
      "would remove ha resource vm:101",
      "would remove ha resource vm:108",
      "would remove ha resource ct:110",
      "would remove ha resource ct:112",
    ]);
    expect(haPruneDryRunMessage("resource", "vm:101")).toBe("would remove ha resource vm:101");
    expect(haPruneDryRunMessage("rule", "prefer-pve-c")).toBe("would remove rule prefer-pve-c");
  });

  it("live prune calls remove only for the planned objects", async () => {
    const removals = [
      ...planHaResourcePrune(liveResources, new Set()).map((r) => ({ kind: r.kind, id: r.id })),
      { kind: "rule", id: "prefer-pve-c" },
    ];
    const remove = vi.fn(async () => {});
    const lines = [];
    await applyHaRemovals({ dryRun: false, log: (line) => lines.push(line), removals, remove });
    expect(remove.mock.calls.map((c) => c[0].id)).toEqual(["vm:101", "vm:108", "ct:110", "ct:112", "prefer-pve-c"]);
    expect(lines.some((line) => line.startsWith("would remove"))).toBe(false);
  });
});

describe("empty HA rules and managed-only prune", () => {
  const liveResources = [
    { sid: "vm:101", comment: "hdc-managed: bind-b" },
    { sid: "vm:108", comment: "hdc-managed: bind-a" },
    { sid: "ct:110", comment: "hdc-managed: pi-hole-a" },
    { sid: "ct:112", comment: "hdc-managed: pi-hole-b" },
  ];
  const groups = [{ id: "hdc-dns", resourceSids: [] }];

  function liveRules() {
    return [
      {
        rule: "hdc-dns",
        comment: "hdc-managed group hdc-dns",
        resources: "vm:101,vm:108,ct:110,ct:112",
      },
      { rule: "prefer-pve-c", comment: "legacy preference", resources: "vm:101,ct:112" },
      { rule: "operator-affinity", comment: "manual", resources: "vm:200" },
    ];
  }

  it("skips an empty-member rule and does not plan a create", () => {
    const ops = planHaRuleOps({
      groups,
      liveRows: [],
      idKey: "rule",
      prune: true,
    });
    expect(ops).toEqual([
      { action: "skip", id: "hdc-dns", kind: "rule", message: "skip rule hdc-dns: no members" },
    ]);
    expect(ops.some((op) => op.action === "ensure")).toBe(false);
    expect(sequenceHaClusterMutations([], ops)).toEqual([]);
  });

  it("removes a live empty rule after its resources, treats a missing rule as success, and the second run is a no-op", async () => {
    const resources = new Set([...liveResources.map((row) => row.sid), "vm:200"]);
    const rules = new Map(liveRules().map((row) => [row.rule, { ...row }]));
    const resourcePlan = planHaResourcePrune(liveResources, new Set());
    const ops = planHaRuleOps({
      groups,
      liveRows: [...rules.values()],
      idKey: "rule",
      pruneRuleIds: ["prefer-pve-c"],
      prune: true,
    });
    expect(ops.find((op) => op.action === "skip")?.message).toBe("skip rule hdc-dns: no members");
    expect(ops.find((op) => op.id === "operator-affinity")?.message).toBe("leave unmanaged rule operator-affinity");
    expect(ops.some((op) => op.action === "ensure")).toBe(false);
    expect(ops.filter((op) => op.action === "remove").map((op) => op.id)).toEqual(["hdc-dns", "prefer-pve-c"]);

    const seq = sequenceHaClusterMutations(resourcePlan, ops);
    expect(seq.map((step) => step.phase)).toEqual([
      "resource-remove",
      "resource-remove",
      "resource-remove",
      "resource-remove",
      "rule-remove",
      "rule-remove",
    ]);
    expect(seq.map((step) => step.id)).toEqual(["vm:101", "vm:108", "ct:110", "ct:112", "hdc-dns", "prefer-pve-c"]);

    const warnings = [];
    const calls = [];
    const remove = async (item) => {
      calls.push(item.id);
      if (item.kind === "resource") {
        resources.delete(item.id);
        for (const [id, rule] of [...rules]) {
          const left = String(rule.resources ?? "")
            .split(",")
            .map((sid) => sid.trim())
            .filter((sid) => resources.has(sid));
          if (!left.length) rules.delete(id);
        }
        return;
      }
      if (!rules.has(item.id)) {
        throw new Error(`Proxmox HTTP 404 /cluster/ha/rules/${item.id}: no such rule`);
      }
      rules.delete(item.id);
    };

    const resourceApplied = await applyHaRemovals({
      dryRun: false,
      log: () => {},
      warn: (line) => warnings.push(line),
      removals: seq.filter((step) => step.phase === "resource-remove"),
      remove,
    });
    const ruleApplied = await applyHaRemovals({
      dryRun: false,
      log: () => {},
      warn: (line) => warnings.push(line),
      removals: seq.filter((step) => step.phase === "rule-remove"),
      remove,
    });
    expect(resourceApplied.ok).toBe(true);
    expect(ruleApplied.ok).toBe(true);
    expect(warnings).toEqual([]);
    expect(calls).toEqual(["vm:101", "vm:108", "ct:110", "ct:112", "hdc-dns", "prefer-pve-c"]);
    expect(ruleApplied.results.every((row) => row.ok === true && row.alreadyGone === true)).toBe(true);
    expect(haDeleteAlreadyGone(new Error("Proxmox HTTP 404 /cluster/ha/rules/hdc-dns"))).toBe(true);
    expect(rules.has("operator-affinity")).toBe(true);

    const secondOps = planHaRuleOps({
      groups,
      liveRows: [...rules.values()],
      idKey: "rule",
      pruneRuleIds: ["prefer-pve-c"],
      prune: true,
    });
    const secondSeq = sequenceHaClusterMutations(planHaResourcePrune([], new Set()), secondOps);
    expect(secondSeq).toEqual([]);
    expect(secondOps.some((op) => op.action === "ensure" || op.action === "remove")).toBe(false);
    expect(secondOps.find((op) => op.id === "hdc-dns")?.message).toBe("skip rule hdc-dns: no members");
    expect(secondOps.find((op) => op.id === "operator-affinity")?.message).toBe("leave unmanaged rule operator-affinity");
  });

  it("dry-run shows skip, leave, and remove lines and does not delete", async () => {
    const ops = planHaRuleOps({
      groups,
      liveRows: liveRules(),
      idKey: "rule",
      pruneRuleIds: ["prefer-pve-c"],
      prune: true,
    });
    const lines = [];
    for (const op of ops) {
      if (op.action === "skip" || op.action === "leave") lines.push(op.message);
    }
    const seq = sequenceHaClusterMutations(planHaResourcePrune(liveResources, new Set()), ops);
    const remove = vi.fn();
    await applyHaRemovals({
      dryRun: true,
      log: (line) => lines.push(line),
      removals: seq,
      remove,
    });
    expect(remove).not.toHaveBeenCalled();
    expect(lines).toContain("skip rule hdc-dns: no members");
    expect(lines).toContain("leave unmanaged rule operator-affinity");
    expect(lines).toContain("would remove ha resource vm:101");
    expect(lines).toContain("would remove rule hdc-dns");
    expect(lines).toContain("would remove rule prefer-pve-c");
    const resourceAt = lines.indexOf("would remove ha resource vm:101");
    const ruleAt = lines.indexOf("would remove rule hdc-dns");
    expect(ruleAt).toBeGreaterThan(resourceAt);
  });

  it("leaves an unmanaged rule and removes a prune_rules id that is not in groups", () => {
    const ops = planHaRuleOps({
      groups: [{ id: "hdc-dns", resourceSids: ["vm:101"] }],
      liveRows: [
        { rule: "hdc-dns", comment: "hdc-managed group hdc-dns", resources: "vm:101" },
        { rule: "prefer-pve-c", comment: "legacy preference", resources: "vm:101" },
        { rule: "operator-affinity", comment: "manual", resources: "vm:200" },
        { rule: "old-group", comment: "hdc-managed group old-group", resources: "vm:50" },
      ],
      idKey: "rule",
      pruneRuleIds: ["prefer-pve-c", "hdc-dns"],
      prune: true,
    });
    expect(ops.find((op) => op.id === "hdc-dns")?.action).toBe("ensure");
    expect(ops.filter((op) => op.action === "remove").map((op) => op.id)).toEqual(["prefer-pve-c", "old-group"]);
    expect(ops.find((op) => op.id === "operator-affinity")?.message).toBe("leave unmanaged rule operator-affinity");
    const seq = sequenceHaClusterMutations([], ops);
    expect(seq.map((step) => `${step.phase}:${step.id}`)).toEqual([
      "ensure:hdc-dns",
      "rule-remove:prefer-pve-c",
      "rule-remove:old-group",
    ]);
  });
});

describe("local-lvm-data target shape", () => {
  const targetCfg = {
    provision: {
      storage: {
        ids: ["nas-1", "nas-2", LOCAL_LVM_DATA_STORAGE_ID],
        targets: [
          {
            storage: LOCAL_LVM_DATA_STORAGE_ID,
            type: "lvmthin",
            vgname: "pve-data",
            thinpool: "data",
            content: "images,rootdir",
            nodes: "pve-a,pve-b,pve-d",
          },
        ],
      },
    },
  };

  it("reads nodes from the targets entry and applies only pvesm set", async () => {
    expect(localLvmDataNodesFromConfig(targetCfg)?.nodes).toEqual(["pve-a", "pve-b", "pve-d"]);
    expect(storageIdsForApiEnsure(targetCfg)).toEqual(["nas-1", "nas-2"]);
    const exec = fakeExec({ storageCfg: STORAGE_CFG_OPEN });
    const lines = [];
    await runLocalLvmDataNodesMaintain({
      cfg: targetCfg,
      exec,
      log: (line) => lines.push(line),
      sshNodes: ["pve-a", "pve-b", "pve-c", "pve-d", "pve-h"],
    });
    const issued = cmds(exec);
    expect(issued).toEqual([STORAGE_CFG_READ_CMD, SET_NODES]);
    for (const cmd of issued) {
      expect(STORAGE_DESTRUCTION_RE.test(cmd), cmd).toBe(false);
      expect(cmd).not.toMatch(/\bpvesm\s+(add|remove)\b/);
    }
  });
});

describe("destruction commands stay rejected", () => {
  it("refuses remove, shrink, and any pvesm set that is not a nodes update", () => {
    for (const cmd of [
      "pvesm remove local-lvm-data",
      "lvremove -f /dev/pve-data/vm-101-disk-0",
      "vgreduce pve-data /dev/sdb",
      "wipefs -a /dev/sdb",
      "lvresize -L -1G /dev/pve/data",
      "pvesm set local-lvm-data --delete 1",
      "pvesm set local-lvm-data --disable 1",
      "pvesm add lvmthin local-lvm-data --vgname pve-data --thinpool data",
    ]) {
      expect(() => assertNoStorageDestruction(cmd), cmd).toThrow(/refusing/);
    }
  });
});

describe("maintain/run.mjs wiring", () => {
  const src = readFileSync(join(here, "..", "maintain", "run.mjs"), "utf8");
  const report = readFileSync(join(here, "proxmox-maintain-report.mjs"), "utf8");
  const ha = readFileSync(join(here, "proxmox-ha-maintain.mjs"), "utf8");

  it("validates argv before early-exit paths and host steps", () => {
    const validate = src.indexOf("validateProxmoxMaintainArgv(argv)");
    const early = src.indexOf("maybeRunProxmoxThinOvermapReclaim");
    expect(validate).toBeGreaterThan(0);
    expect(early).toBeGreaterThan(validate);
    expect(src.indexOf("vault.unlock")).toBeGreaterThan(validate);
  });

  it("gates every Discord notify and does not restart pvestatd", () => {
    expect(src).not.toMatch(/systemctl restart pvestatd/);
    expect(src).toMatch(/prune: pruneFor\("ha"\)/);
    expect(src).toMatch(/pruneWhenEmpty: Boolean\(onlyScopes\?\.has\("ha"\)\)/);
    const resourcePhase = ha.indexOf('phase === "resource-remove"');
    const rulePost = ha.lastIndexOf('"/cluster/ha/rules"');
    expect(ha).toMatch(/planHaRuleOps\(/);
    expect(ha).toMatch(/sequenceHaClusterMutations\(/);
    expect(ha).not.toMatch(/planHaIdPrune/);
    expect(resourcePhase).toBeGreaterThan(0);
    expect(rulePost).toBeGreaterThan(resourcePhase);
    expect(src).toMatch(/exec: sshExec\(\)/);
    const notifies = [...src.matchAll(/maybeNotifyOpsDiscordFromProxmoxMaintain\(/g)];
    expect(notifies.length).toBe(1);
    expect(src).toMatch(/else if \(maintainReportShouldNotify\(reportCtx\)\) \{\s*maybeNotifyOpsDiscordFromProxmoxMaintain/);
    expect(report).toMatch(/if \(maintainReportShouldNotify\(ctx\)\) \{\s*maybeNotifyOpsDiscordFromProxmoxMaintain/);
  });
});
