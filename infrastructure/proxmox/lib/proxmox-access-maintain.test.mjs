import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  accessAclModifyCommand,
  accessRoleWriteCommand,
  accessSpecFromConfig,
  planAccessChanges,
  runProxmoxAccessMaintain,
} from "./proxmox-access-maintain.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const OPERATOR_PRIVS = [
  "VM.Audit",
  "VM.Backup",
  "VM.Config.CDROM",
  "VM.Config.Cloudinit",
  "VM.Console",
  "VM.GuestAgent.Audit",
  "VM.GuestAgent.FileRead",
  "VM.GuestAgent.FileSystemMgmt",
  "VM.GuestAgent.FileWrite",
  "VM.PowerMgmt",
  "VM.Snapshot",
  "VM.Snapshot.Rollback",
];

function exampleSpec() {
  return accessSpecFromConfig({
    provision: {
      access: {
        roles: [{ id: "HDCVMOperator", privileges: OPERATOR_PRIVS }],
        users: [{ userid: "squeaky@pve", manage_user: false, comment: "Lab Ops" }],
        acls: [{ path: "/vms/100", userid: "squeaky@pve", role: "HDCVMOperator", propagate: true }],
      },
    },
  });
}

function liveBase(overrides = {}) {
  return {
    roles: [{ roleid: "PVEVMUser", privs: "VM.Audit,VM.Console", special: 1 }],
    users: [{ userid: "squeaky@pve", enable: 1 }],
    acls: [
      { path: "/", type: "user", ugid: "root@pam", roleid: "Administrator", propagate: 1 },
      { path: "/vms/100", type: "user", ugid: "squeaky@pve", roleid: "PVEAuditor", propagate: 1 },
    ],
    vmids: [100],
    ...overrides,
  };
}

describe("access planning", () => {
  it("creates a missing role and the ACL", () => {
    const plan = planAccessChanges(exampleSpec(), liveBase());
    expect(plan.ok).toBe(true);
    expect(plan.commands).toEqual([
      accessRoleWriteCommand("HDCVMOperator", OPERATOR_PRIVS, false),
      accessAclModifyCommand("/vms/100", "users", "squeaky@pve", "HDCVMOperator", true),
    ]);
    expect(plan.commands[0]).toMatch(/^pveum role add /);
  });

  it("sets a changed role to exactly the configured privileges", () => {
    const plan = planAccessChanges(
      exampleSpec(),
      liveBase({
        roles: [{ roleid: "HDCVMOperator", privs: "VM.Audit,VM.Console", special: 0 }],
      }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.commands[0]).toBe(accessRoleWriteCommand("HDCVMOperator", OPERATOR_PRIVS, true));
    expect(plan.commands[0]).toMatch(/^pveum role modify /);
    expect(plan.commands[0]).toContain(OPERATOR_PRIVS.join(","));
  });

  it("refuses to define a built-in role", () => {
    const spec = accessSpecFromConfig({
      provision: {
        access: {
          roles: [{ id: "PVEVMAdmin", privileges: ["VM.Audit"] }],
          users: [],
          acls: [],
        },
      },
    });
    expect(spec.errors.join("\n")).toMatch(/built-in role "PVEVMAdmin"/);
    const plan = planAccessChanges(spec, liveBase());
    expect(plan.ok).toBe(false);
    expect(plan.commands).toEqual([]);
  });

  it("refuses an admin privilege on a custom role", () => {
    const spec = accessSpecFromConfig({
      provision: {
        access: {
          roles: [{ id: "HDCVMOperator", privileges: ["VM.Audit", "Sys.Modify"] }],
          users: [],
          acls: [],
        },
      },
    });
    expect(spec.errors.join("\n")).toMatch(/Sys\.Modify/);
    expect(planAccessChanges(spec, liveBase()).commands).toEqual([]);
  });

  it("stops when a referenced user is missing", () => {
    const plan = planAccessChanges(exampleSpec(), liveBase({ users: [{ userid: "root@pam" }] }));
    expect(plan.ok).toBe(false);
    expect(plan.commands).toEqual([]);
    expect(plan.errors.join("\n")).toMatch(/squeaky@pve/);
    expect(plan.errors.join("\n")).toMatch(/refusing to create users/);
  });

  it("treats an ACL that is already present as a no-op and leaves other ACLs untouched", () => {
    const live = liveBase({
      roles: [{ roleid: "HDCVMOperator", privs: OPERATOR_PRIVS.join(","), special: 0 }],
      acls: [
        { path: "/", type: "user", ugid: "root@pam", roleid: "Administrator", propagate: 1 },
        { path: "/vms/100", type: "user", ugid: "squeaky@pve", roleid: "PVEAuditor", propagate: 1 },
        { path: "/vms/100", type: "user", ugid: "squeaky@pve", roleid: "HDCVMOperator", propagate: 1 },
      ],
    });
    const plan = planAccessChanges(exampleSpec(), live);
    expect(plan.ok).toBe(true);
    expect(plan.unchanged).toBe(true);
    expect(plan.commands).toEqual([]);
    expect(plan.commands.join("\n")).not.toMatch(/acl delete|PVEAuditor|Administrator/);
  });

  function aclSpec(path, role) {
    return accessSpecFromConfig({
      provision: {
        access: {
          roles: [],
          users: [{ userid: "squeaky@pve", manage_user: false }],
          acls: [{ path, userid: "squeaky@pve", role, propagate: true }],
        },
      },
    });
  }

  it("refuses Administrator on /vms/100", () => {
    const plan = planAccessChanges(
      aclSpec("/vms/100", "Administrator"),
      liveBase({
        roles: [{ roleid: "Administrator", privs: "Permissions.Modify,Sys.Modify,VM.Audit", special: 1 }],
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.commands).toEqual([]);
    expect(plan.errors.join("\n")).toMatch(/Administrator/);
    expect(plan.errors.join("\n")).toMatch(/Permissions\.Modify|Sys\.Modify/);
  });

  it("refuses PVEAdmin on /nodes/x", () => {
    const plan = planAccessChanges(
      aclSpec("/nodes/x", "PVEAdmin"),
      liveBase({
        roles: [{ roleid: "PVEAdmin", privs: "Sys.Audit,Sys.Console,VM.Audit", special: 1 }],
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.commands).toEqual([]);
    expect(plan.errors.join("\n")).toMatch(/PVEAdmin/);
    expect(plan.errors.join("\n")).toMatch(/Sys\.Audit/);
  });

  it("refuses a live custom role that has Sys.Modify", () => {
    const plan = planAccessChanges(
      aclSpec("/vms/100", "LabAdmin"),
      liveBase({
        roles: [{ roleid: "LabAdmin", privs: "VM.Audit,Sys.Modify", special: 0 }],
      }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.commands).toEqual([]);
    expect(plan.errors.join("\n")).toMatch(/LabAdmin/);
    expect(plan.errors.join("\n")).toMatch(/Sys\.Modify/);
  });

  it("allows PVEVMUser", () => {
    const plan = planAccessChanges(
      aclSpec("/vms/100", "PVEVMUser"),
      liveBase({
        roles: [
          {
            roleid: "PVEVMUser",
            privs: "VM.Audit,VM.Backup,VM.Config.CDROM,VM.Console,VM.PowerMgmt",
            special: 1,
          },
        ],
      }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.commands).toEqual([
      accessAclModifyCommand("/vms/100", "users", "squeaky@pve", "PVEVMUser", true),
    ]);
  });

  it("refuses an ACL role that exists neither in config nor live", () => {
    const plan = planAccessChanges(aclSpec("/vms/100", "NoSuchRole"), liveBase());
    expect(plan.ok).toBe(false);
    expect(plan.commands).toEqual([]);
    expect(plan.errors.join("\n")).toMatch(/NoSuchRole/);
    expect(plan.errors.join("\n")).toMatch(/neither in config nor/);
  });

  it("refuses a bad ACL path", () => {
    const spec = accessSpecFromConfig({
      provision: {
        access: {
          roles: [],
          users: [{ userid: "squeaky@pve", manage_user: false }],
          acls: [{ path: "/vms/100/../../", userid: "squeaky@pve", role: "HDCVMOperator" }],
        },
      },
    });
    expect(spec.errors.join("\n")).toMatch(/not allowed|refused/);
    expect(accessSpecFromConfig({
      provision: {
        access: {
          acls: [{ path: "/", userid: "squeaky@pve", role: "HDCVMOperator" }],
        },
      },
    }).errors.join("\n")).toMatch(/refused/);
  });
});

describe("access maintain runner", () => {
  it("does not write when the referenced user is missing", async () => {
    /** @type {string[]} */
    const calls = [];
    const exec = {
      run(_node, cmd) {
        calls.push(cmd);
        if (cmd.includes("role list")) return { status: 0, stdout: "[]", stderr: "" };
        if (cmd.includes("user list")) return { status: 0, stdout: JSON.stringify([{ userid: "root@pam" }]), stderr: "" };
        if (cmd.includes("acl list")) return { status: 0, stdout: "[]", stderr: "" };
        if (cmd.includes("cluster/resources")) return { status: 0, stdout: JSON.stringify([{ vmid: 100 }]), stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
    };
    const lines = [];
    const result = await runProxmoxAccessMaintain({
      cfg: {
        clusters: [
          {
            id: "lab",
            hosts: [{ id: "hypervisor-a", pve_node: "hypervisor-a", web_ui: "https://192.0.2.11:8006" }],
          },
        ],
        provision: {
          access: {
            roles: [{ id: "HDCVMOperator", privileges: OPERATOR_PRIVS }],
            users: [{ userid: "squeaky@pve", manage_user: false }],
            acls: [{ path: "/vms/100", userid: "squeaky@pve", role: "HDCVMOperator", propagate: true }],
          },
        },
      },
      exec,
      dryRun: false,
      log: (line) => lines.push(line),
      warn: (line) => lines.push(line),
    });
    expect(result.ok).toBe(false);
    expect(calls.every((cmd) => cmd.includes("list") || cmd.includes("cluster/resources"))).toBe(true);
    expect(calls.some((cmd) => /\b(add|modify)\b/.test(cmd))).toBe(false);
    expect(lines.join("\n")).toMatch(/stopped before any write/);
  });
});

function findHdcRoot() {
  const starts = [process.cwd(), join(here, "..", "..", "..", "..", "hdc")];
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i++) {
      if (existsSync(join(dir, "apps", "hdc-cli", "lib", "package", "preload.mjs"))) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error("hdc checkout with package preload was not found");
}

function allowlistedEnv(extra) {
  const keys = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TMP", "TEMP"];
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of keys) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function writeFakeCluster(root) {
  const bin = join(root, "bin");
  const state = join(root, "state.json");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    state,
    JSON.stringify({
      roles: [{ roleid: "PVEVMUser", privs: "VM.Audit", special: 1 }],
      users: [{ userid: "squeaky@pve", enable: 1 }],
      acls: [
        { path: "/", type: "user", ugid: "root@pam", roleid: "Administrator", propagate: 1 },
        { path: "/vms/100", type: "user", ugid: "squeaky@pve", roleid: "PVEAuditor", propagate: 1 },
      ],
      vms: [{ vmid: 100 }],
      writes: [],
    }),
  );

  const pveum = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const statePath = process.env.HDC_ACCESS_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
const json = args.includes("--output-format") && args[args.indexOf("--output-format") + 1] === "json";
function save() { writeFileSync(statePath, JSON.stringify(state)); }
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : "";
}
if (args[0] === "role" && args[1] === "list") {
  process.stdout.write(JSON.stringify(state.roles));
  process.exit(0);
}
if (args[0] === "user" && args[1] === "list") {
  process.stdout.write(JSON.stringify(state.users));
  process.exit(0);
}
if (args[0] === "acl" && args[1] === "list") {
  process.stdout.write(JSON.stringify(state.acls));
  process.exit(0);
}
if (args[0] === "role" && (args[1] === "add" || args[1] === "modify")) {
  const id = args[2];
  const privs = flag("-privs") || flag("--privs");
  state.writes.push(args.join(" "));
  const row = state.roles.find((r) => r.roleid === id);
  if (args[1] === "add") {
    if (row) { process.stderr.write("role exists\\n"); process.exit(1); }
    state.roles.push({ roleid: id, privs, special: 0 });
  } else {
    if (!row) { process.stderr.write("missing role\\n"); process.exit(1); }
    row.privs = privs;
  }
  save();
  process.exit(0);
}
if (args[0] === "acl" && args[1] === "modify") {
  const path = args[2];
  const users = flag("--users");
  const groups = flag("--groups");
  const role = flag("--roles");
  const propagate = Number(flag("--propagate") || "1");
  state.writes.push(args.join(" "));
  const type = users ? "user" : "group";
  const ugid = users || groups;
  const hit = state.acls.find((a) => a.path === path && a.type === type && a.ugid === ugid && a.roleid === role);
  if (hit) hit.propagate = propagate;
  else state.acls.push({ path, type, ugid, roleid: role, propagate });
  save();
  process.exit(0);
}
process.stderr.write("unexpected pveum " + args.join(" ") + "\\n");
process.exit(2);
`;

  const pvesh = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.HDC_ACCESS_STATE, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "get" && args[1] === "/cluster/resources") {
  process.stdout.write(JSON.stringify(state.vms));
  process.exit(0);
}
process.stderr.write("unexpected pvesh\\n");
process.exit(2);
`;

  const ssh = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
const bin = dirname(fileURLToPath(import.meta.url));
const remote = process.argv.at(-1) || "";
const match = remote.match(/^bash -lc '(.*)'$/s);
const inner = match ? match[1].replace(/'\\\\''/g, "'") : remote;
const script = "export PATH=" + JSON.stringify(bin) + ":\\"$PATH\\"; " + inner;
const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: process.env });
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
process.exit(result.status ?? 1);
`;

  writeFileSync(join(bin, "pveum"), pveum);
  writeFileSync(join(bin, "pvesh"), pvesh);
  writeFileSync(join(bin, "ssh"), ssh);
  chmodSync(join(bin, "pveum"), 0o755);
  chmodSync(join(bin, "pvesh"), 0o755);
  chmodSync(join(bin, "ssh"), 0o755);
  return { bin, state };
}

function writePrivateConfig(privateRoot) {
  const dir = join(privateRoot, "clumps", "infrastructure", "proxmox");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      schema_version: 1,
      clusters: [
        {
          id: "example-proxmox-cluster",
          hosts: [
            {
              id: "hypervisor-a",
              pve_node: "hypervisor-a",
              ip: "192.0.2.11",
              web_ui: "https://192.0.2.11:8006",
              ssh: "ssh://root@192.0.2.11",
            },
            {
              id: "hypervisor-b",
              pve_node: "hypervisor-b",
              ip: "192.0.2.12",
              web_ui: "https://192.0.2.12:8006",
              ssh: "ssh://root@192.0.2.12",
            },
          ],
        },
      ],
      provision: {
        access: {
          roles: [{ id: "HDCVMOperator", privileges: OPERATOR_PRIVS }],
          users: [
            {
              userid: "squeaky@pve",
              manage_user: false,
              comment: "Lab Ops: manage VM 100, including snapshots, without changing hardware",
            },
          ],
          acls: [{ path: "/vms/100", userid: "squeaky@pve", role: "HDCVMOperator", propagate: true }],
        },
      },
    }),
  );
}

describe("maintain entry point access", () => {
  it("dry-runs, applies, and then reports no changes", () => {
    const hdcRoot = findHdcRoot();
    const root = mkdtempSync(join(tmpdir(), "hdc-access-"));
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const privateRoot = join(root, "private");
    writePrivateConfig(privateRoot);
    const fake = writeFakeCluster(root);
    const preload = pathToFileURL(join(hdcRoot, "apps", "hdc-cli", "lib", "package", "preload.mjs")).href;
    const maintain = join(here, "..", "maintain", "run.mjs");
    const env = allowlistedEnv({
      HOME: home,
      PATH: `${fake.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HDC_ROOT: hdcRoot,
      HDC_CLUMPS_ROOT: join(here, "..", "..", ".."),
      HDC_PRIVATE_ROOT: privateRoot,
      HDC_SECRET_BACKEND: "local",
      HDC_ACCESS_STATE: fake.state,
      NODE_OPTIONS: `--import=${preload}`,
    });

    const run = (args) =>
      spawnSync(process.execPath, [maintain, ...args], {
        cwd: hdcRoot,
        env,
        encoding: "utf8",
      });

    const dry = run(["--only", "access", "--no-prune", "--dry-run", "--no-report", "--no-discord-notify"]);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stderr).toContain("access: dry-run pveum role add ");
    expect(dry.stderr).toContain("access: dry-run pveum acl modify ");
    expect(dry.stderr).not.toMatch(/access: applied /);
    const afterDry = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(afterDry.writes).toEqual([]);
    expect(afterDry.roles.some((r) => r.roleid === "HDCVMOperator")).toBe(false);

    const live = run(["--only", "access", "--no-prune", "--no-report", "--no-discord-notify"]);
    expect(live.status, live.stderr).toBe(0);
    expect(live.stderr).toMatch(/access: applied pveum role add /);
    expect(live.stderr).toMatch(/access: applied pveum acl modify /);
    const afterLive = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(afterLive.roles.some((r) => r.roleid === "HDCVMOperator")).toBe(true);
    expect(
      afterLive.acls.some(
        (a) => a.path === "/vms/100" && a.ugid === "squeaky@pve" && a.roleid === "HDCVMOperator",
      ),
    ).toBe(true);
    expect(afterLive.acls.some((a) => a.roleid === "PVEAuditor")).toBe(true);
    expect(afterLive.writes.length).toBe(2);

    const again = run(["--only", "access", "--no-prune", "--no-report", "--no-discord-notify"]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stderr).toContain("access: no changes.");
    expect(again.stderr).not.toMatch(/access: applied /);
    const afterAgain = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(afterAgain.writes.length).toBe(2);
  });
});
