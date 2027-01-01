import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import {
  assertFolderAclPath,
  mergeNfsRules,
  normalizeUsers,
  planShare,
  planUser,
  parseCollectOutput,
  buildCollectScript,
  passwordApplyScript,
  passwordLoginScript,
  passwordWriteScript,
} from "./synology-users-shares.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SECRET = "dylan-test-secret-value";

function findHdcRoot() {
  const starts = [process.cwd(), join(here, "..", "..", "..", "..", "hdc")];
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i++) {
      if (spawnSync("test", ["-f", join(dir, "apps", "hdc-cli", "lib", "package", "preload.mjs")]).status === 0) {
        return dir;
      }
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

function writeFakeNas(root, initial) {
  const bin = join(root, "bin");
  const state = join(root, "state.json");
  const log = join(root, "ssh-argv.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(state, JSON.stringify(initial));
  writeFileSync(log, "");
  const ssh = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const statePath = process.env.HDC_SYNO_STATE;
const logPath = process.env.HDC_SYNO_SSH_LOG;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const argv = process.argv.slice(2);
appendFileSync(logPath, JSON.stringify(argv) + "\\n");
let remote = argv[argv.length - 1] || "";
for (let i = 0; i < 6; i++) remote = remote.replace(/'\\\\''/g, "'");
function save() { writeFileSync(statePath, JSON.stringify(state)); }
function section(name, body) { return "BEGIN " + name + "\\n" + body + "\\nEND " + name + "\\n"; }
function permItem(name, access) {
  return {
    name,
    is_admin: name === "admin",
    is_custom: false,
    is_deny: access === "deny",
    is_readonly: access === "ro",
    is_writable: access === "rw",
    inherit: "-",
  };
}
if (remote === "true" || remote.includes("bash -lc 'true'") || /\\btrue\\b/.test(remote) && !remote.includes("syno")) {
  process.exit(0);
}
if (remote.includes("HDC_SYNO_ACCESS_COLLECT")) {
  let out = "";
  out += section("USERS_JSON", JSON.stringify({ success: true, data: { users: Object.values(state.users) } }));
  out += section("GROUPS_JSON", JSON.stringify({ success: true, data: { groups: Object.keys(state.groups).map((name) => ({ name, description: "" })) } }));
  out += section("SHARES_JSON", JSON.stringify({ success: true, data: { shares: Object.values(state.shares).map((s) => ({ name: s.name, vol_path: s.path })) } }));
  const media = state.shares.Media;
  out += section("SHARE_GET Media", media ? "Share name: [Media]\\nPath: [" + media.path + "]" : "");
  out += section("USER_HOME", JSON.stringify({ success: true, data: { enable: state.userHome === true } }));
  out += section("PASSWORD_POLICY", JSON.stringify({ success: true, data: { password_must_change: state.policy === true } }));
  for (const share of Object.values(state.shares)) {
    out += section("SHARE_GET " + share.name, "Path: [" + share.path + "]");
    const items = Object.entries(share.permissions || {}).map(([name, access]) => permItem(name, access));
    out += section("SHARE_PERMS " + share.name, JSON.stringify({ success: true, data: { items, total: items.length } }));
    out += section("NFS " + share.name, JSON.stringify({ success: true, data: { share_name: share.name, rule: state.nfs[share.name] || [] } }));
  }
  for (const [name, members] of Object.entries(state.groups)) {
    out += section("GROUP_MEMBERS " + name, JSON.stringify({ success: true, data: { users: members.map((member) => ({ name: member })), total: members.length } }));
    out += section("GROUP " + name, members.map((m, i) => i + ":[" + m + "]").join("\\n"));
  }
  for (const [path, acl] of Object.entries(state.acls || {})) {
    out += section("ACL " + path, acl);
  }
  const dirMatches = [...remote.matchAll(/BEGIN DIR ([^']+)/g)];
  for (const m of dirMatches) {
    const path = m[1].trim();
    out += section("DIR " + path, (state.dirs || []).includes(path) ? "present" : "missing");
  }
  process.stdout.write(out);
  process.exit(0);
}
if (remote.includes("HDC_SYNO_PW_PREFLIGHT")) {
  state.passwordPreflight = (state.passwordPreflight || 0) + 1;
  state.passwordPreflightUsedSudo = remote.includes("sudo");
  save();
  process.exit(0);
}
if (remote.includes("HDC_SYNO_PW_LOGIN_DIR")) {
  const stdin = readFileSync(0, "utf8");
  state.loginDirWrites = (state.loginDirWrites || 0) + 1;
  state.loginDirWriteUsedSudo = remote.includes("sudo");
  state.lastLoginPasswordLength = stdin.length;
  save();
  if (state.failLoginDirWrite) process.exit(1);
  process.stdout.write("/tmp/hdc-syno-pw.TEST\\n");
  process.exit(0);
}
if (remote.includes("HDC_SYNO_PW_LOGIN_CHECK")) {
  state.loginChecks = (state.loginChecks || 0) + 1;
  state.loginCheckUsedSudo = remote.includes("sudo");
  state.loginCheckBeforeAdd = !(state.commands || []).some((command) => String(command).startsWith("add-user "));
  save();
  if (state.failLoginCheck) {
    process.stderr.write("2FA/OTP required on admin; use an account without OTP or set the password manually\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (remote.includes("HDC_SYNO_PW_WRITE")) {
  const stdin = readFileSync(0, "utf8");
  state.passwordWrites = (state.passwordWrites || 0) + 1;
  state.lastPasswordLength = stdin.length;
  state.passwordWriteUsedSudo = remote.includes("sudo");
  save();
  if (state.failPasswordWrite) {
    process.stdout.write("/tmp/hdc-syno-pw.TEST\\n");
    process.exit(1);
  }
  process.stdout.write("/tmp/hdc-syno-pw.TEST\\n");
  process.exit(0);
}
if (!remote.includes("HDC_SYNO_PW_") && remote.includes("rm -rf") && remote.includes("/tmp/hdc-syno-pw.")) {
  state.passwordCleanups = (state.passwordCleanups || 0) + 1;
  save();
  process.exit(0);
}
if (remote.includes("HDC_SYNO_PW_ADMIN") || remote.includes("HDC_SYNO_PW_HELPER")) {
  const stdin = readFileSync(0, "utf8");
  if (remote.includes("HDC_SYNO_PW_ADMIN")) {
    state.adminPasswordWrites = (state.adminPasswordWrites || 0) + 1;
    state.adminPasswordWriteUsedSudo = remote.includes("sudo");
    state.lastAdminPasswordLength = stdin.length;
  } else {
    state.helperWrites = (state.helperWrites || 0) + 1;
    state.helperHasPasswordPost = stdin.includes("SYNO.Core.User") && stdin.includes("password");
    state.helperUsesSynowebapi = stdin.includes("synowebapi");
  }
  save();
  process.exit(0);
}
if (remote.includes("HDC_SYNO_PW_APPLY")) {
  state.passwordApplied = (state.passwordApplied || 0) + 1;
  state.passwordApplyUsedSudo = remote.includes("sudo");
  state.passwordApplyCommand = remote.includes("filesetpw") ? "filesetpw" : remote.includes("setpw.py") ? "https" : "webapi";
  state.passwordApplyHasSynowebapi = remote.includes("synowebapi");
  save();
  process.exit(state.failPasswordApply ? 1 : 0);
}
if (remote.includes("synoshare --get Media")) {
  const media = state.shares.Media;
  process.stdout.write(media ? "Path: [" + media.path + "]\\n" : "");
  process.exit(media ? 0 : 1);
}
const addUser = remote.match(/synouser --add '([^']+)' '[^']*' '([^']*)' 0 '([^']*)'/);
if (addUser) {
  const name = addUser[1];
  state.users[name] = { name, email: addUser[3], description: addUser[2], groups: [] };
  state.commands.push("add-user " + name);
  save();
  process.exit(0);
}
const modify = remote.match(/synouser --modify '([^']+)' '([^']*)' 0 '([^']*)'/);
if (modify) {
  const user = Object.values(state.users).find((row) => row.name.toLowerCase() === modify[1].toLowerCase());
  if (user) { user.description = modify[2]; user.email = modify[3]; }
  state.commands.push("modify " + modify[1]);
  save();
  process.exit(0);
}
if (remote.includes("synogroup --member")) {
  state.commands.push("synogroup-member-replace");
  save();
  process.exit(1);
}
const memberAdd = remote.match(/SYNO\\.Core\\.Group\\.Member[\\s\\S]*method=change[\\s\\S]*group='\"([^\"]+)\"'[\\s\\S]*add_member='(\\[[^\\]]*\\])'/);
if (memberAdd) {
  const group = memberAdd[1];
  const added = JSON.parse(memberAdd[2]);
  const current = state.groups[group] || [];
  for (const name of added) {
    if (!current.some((member) => member.toLowerCase() === String(name).toLowerCase())) current.push(name);
  }
  state.groups[group] = current;
  state.commands.push("group-add " + group);
  save();
  process.exit(0);
}
const setuser = [...remote.matchAll(/synoshare --setuser '([^']+)' (RW|RO|NA) ([+-]) '([^']+)'/g)];
if (setuser.length) {
  for (const m of setuser) {
    const share = state.shares[m[1]];
    if (!share) continue;
    share.permissions = share.permissions || {};
    const key = Object.keys(share.permissions).find((name) => name.toLowerCase() === m[4].toLowerCase()) || m[4];
    if (m[3] === "-") {
      if (m[2] === "RW" && share.permissions[key] === "rw") delete share.permissions[key];
      else if (m[2] === "RO" && share.permissions[key] === "ro") delete share.permissions[key];
      else if (m[2] === "NA") delete share.permissions[key];
    } else {
      share.permissions[key] = m[2] === "RW" ? "rw" : m[2] === "RO" ? "ro" : "deny";
    }
  }
  state.commands.push("setuser");
  save();
  process.exit(0);
}
const addShare = remote.match(/synoshare --add '([^']+)' '[^']*' '([^']+)'/);
if (addShare) {
  state.shares[addShare[1]] = { name: addShare[1], path: addShare[2], permissions: {} };
  state.nfs[addShare[1]] = state.nfs[addShare[1]] || [];
  state.commands.push("add-share " + addShare[1]);
  save();
  process.exit(0);
}
if (remote.includes("NFS.SharePrivilege") && remote.includes("method=save")) {
  const share = remote.match(/share_name='\"([^\"]+)\"'/);
  const rules = remote.match(/ rule='(\\[.*\\])'/);
  if (!rules) {
    state.commands.push("nfs-save-missing-rule");
    save();
    process.exit(1);
  }
  if (share) {
    state.nfs[share[1]] = JSON.parse(rules[1]);
    state.commands.push("nfs-save " + share[1]);
    save();
  }
  process.exit(0);
}
if (remote.includes("synoacltool -add")) {
  const m = remote.match(/synoacltool -add '([^']+)' '([^']+)'/);
  if (m) {
    state.acls[m[1]] = ((state.acls[m[1]] || "") + "\\n" + m[2]).trim();
    state.commands.push("acl " + m[1]);
    save();
  }
  process.exit(0);
}
const mkdir = remote.match(/mkdir -p '([^']+)'/);
if (mkdir) {
  state.dirs = state.dirs || [];
  if (!state.dirs.includes(mkdir[1])) state.dirs.push(mkdir[1]);
  state.commands.push("mkdir " + mkdir[1]);
  save();
  process.exit(0);
}
if (remote.includes("PasswordPolicy") && remote.includes("method=set")) {
  state.policyWrites = (state.policyWrites || 0) + 1;
  save();
  process.exit(0);
}
if (remote.includes("User.Home") && remote.includes("method=set")) {
  state.userHome = true;
  state.userHomeLocation = (remote.match(/location='\"([^\"]+)\"'/) || [])[1] || "";
  state.commands.push("home-enable " + state.userHomeLocation);
  save();
  process.stdout.write('{"success":true}\\n');
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(join(bin, "ssh"), ssh);
  chmodSync(join(bin, "ssh"), 0o755);
  return { bin, state, log };
}

function baseState() {
  return {
    users: {
      admin: { name: "admin", email: "", description: "", groups: ["administrators"] },
    },
    groups: { users: ["admin"], administrators: ["admin"] },
    shares: {
      Media: { name: "Media", path: "/volume2/Media", permissions: { admin: "rw" } },
    },
    nfs: { Media: [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }] },
    dirs: [],
    acls: {},
    userHome: false,
    policy: false,
    commands: [],
  };
}

function writePrivateConfig(privateRoot, deploymentExtra) {
  const dir = join(privateRoot, "clumps", "infrastructure", "synology-nas");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      schema_version: 1,
      defaults: { ssh: { user: "admin" } },
      deployments: [
        {
          instance: "b",
          system_id: "nas-b",
          ssh: { host: "192.0.2.10", user: "admin" },
          ...deploymentExtra,
        },
      ],
    }),
  );
}

const dylan = {
  name: "dylan",
  email: "dylan@dukk.org",
  groups: ["users"],
  home: true,
  password_vault_key: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
  shares: [{ share: "Media", access: "rw" }],
};

const rips = {
  name: "rips",
  description: "ARM rips",
  nfs: [{ client: "192.0.2.70", access: "rw", squash: "root_squash", security: "sys" }],
};

function realisticState(overrides = {}) {
  const text = [
    "BEGIN USERS_JSON",
    JSON.stringify({ success: true, data: { users: [{ name: "Dylan", email: "dylan@dukk.org", description: "", groups: ["users"] }] } }),
    "END USERS_JSON",
    "BEGIN GROUPS_JSON",
    JSON.stringify({ success: true, data: { groups: [{ name: "users", description: "" }] } }),
    "END GROUPS_JSON",
    "BEGIN GROUP_MEMBERS users",
    JSON.stringify({ success: true, data: { users: [{ name: "admin" }, { name: "Dylan" }], total: 2 } }),
    "END GROUP_MEMBERS users",
    "BEGIN SHARES_JSON",
    JSON.stringify({ success: true, data: { shares: [{ name: "Media", vol_path: "/volume2/Media" }] } }),
    "END SHARES_JSON",
    "BEGIN SHARE_GET Media",
    "Path: [/volume2/Media]",
    "END SHARE_GET Media",
    "BEGIN SHARE_PERMS Media",
    JSON.stringify({
      success: true,
      data: {
        items: [
          { name: "admin", is_writable: true, is_readonly: false, is_deny: false },
          { name: "Dylan", is_writable: true, is_readonly: false, is_deny: false },
        ],
        total: 2,
      },
    }),
    "END SHARE_PERMS Media",
    "BEGIN NFS Media",
    JSON.stringify({ success: true, data: { share_name: "Media", rule: [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }] } }),
    "END NFS Media",
    "BEGIN USER_HOME",
    JSON.stringify({ success: true, data: { enable: true } }),
    "END USER_HOME",
    "BEGIN ACL /volume2/Media/Movies",
    overrides.acl || "user:Dylan:allow:rwxpdDaARWc:fd--",
    "END ACL /volume2/Media/Movies",
  ].join("\n");
  return parseCollectOutput(text);
}

describe("synology users and shares planning", () => {
  it("refuses admin, administrators, none, and paths outside /volume", () => {
    expect(() => normalizeUsers([{ ...dylan, name: "admin" }])).toThrow(/refusing user name/);
    expect(() => normalizeUsers([{ ...dylan, groups: ["administrators"] }])).toThrow(/refusing group/);
    expect(() => normalizeUsers([{ ...dylan, shares: [{ share: "Media", access: "none" }] }])).toThrow(/none is rejected/);
    expect(() => assertFolderAclPath("/tmp/movies")).toThrow(/\/volume/);
    expect(() => assertFolderAclPath("/volume2/Media")).toThrow(/share root/);
  });

  it("does not accept the old NFS rules field", () => {
    const state = parseCollectOutput(
      [
        "BEGIN NFS Media",
        JSON.stringify({ success: true, data: { rules: [{ client: "192.0.2.8", privilege: "ro" }] } }),
        "END NFS Media",
      ].join("\n"),
    );
    expect(state.nfs.get("Media")).toEqual({ rules: [], readable: false });
  });

  it("reads group members, NFS rule, and permission items from DSM shapes", () => {
    const state = realisticState();
    expect(state.groups.get("users")).toEqual({ members: ["admin", "Dylan"], readable: true, exists: true });
    expect(state.nfs.get("Media")).toEqual({
      rules: [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }],
      readable: true,
    });
    expect(state.shares.get("Media").permissions.get("Dylan")).toBe("rw");
    const planned = planUser(
      {
        name: "dylan",
        email: "dylan@dukk.org",
        description: "",
        groups: ["users"],
        home: true,
        passwordVaultKey: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
        shares: [{ share: "Media", access: "rw" }],
        folders: [{ path: "/volume2/Media/Movies", access: "rw" }],
      },
      state,
    );
    expect(planned).toEqual([]);
  });

  it("does not treat a Group list without members as an empty group", () => {
    const state = parseCollectOutput(
      [
        "BEGIN GROUPS_JSON",
        JSON.stringify({ success: true, data: { groups: [{ name: "users" }] } }),
        "END GROUPS_JSON",
      ].join("\n"),
    );
    expect(state.groups.get("users").readable).toBe(false);
    expect(() =>
      planUser(
        {
          name: "dylan",
          email: "",
          description: "",
          groups: ["users"],
          home: false,
          passwordVaultKey: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
          shares: [],
          folders: [],
        },
        { ...state, users: new Map([["dylan", { name: "dylan", email: "", description: "", groups: [] }]]) },
      ),
    ).toThrow(/could not read members/);
  });

  it("keeps unlisted NFS rules and does not alter an existing client", () => {
    const merged = mergeNfsRules(
      [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }],
      [{ client: "192.0.2.70", access: "rw", squash: "root_squash", security: "sys" }],
    );
    expect(merged.rules.map((r) => r.client)).toEqual(["192.0.2.8", "192.0.2.70"]);
    expect(merged.rules[0].privilege).toBe("ro");
    expect(merged.changes).toEqual(["add nfs 192.0.2.70 rw"]);
    const again = mergeNfsRules(merged.rules, [
      { client: "192.0.2.70", access: "rw", squash: "root_squash", security: "sys" },
    ]);
    expect(again.changes).toEqual([]);
    const conflict = mergeNfsRules(
      [{ client: "192.0.2.70", privilege: "ro", root_squash: "admin" }],
      [{ client: "192.0.2.70", access: "rw", squash: "root_squash", security: "sys" }],
    );
    expect(conflict.rules[0].privilege).toBe("ro");
    expect(conflict.changes).toEqual([]);
    expect(conflict.conflicts[0]).toMatch(/leaving the existing rule unchanged/);
  });

  it("removes RW when the desired share access is RO", () => {
    const state = realisticState();
    const planned = planUser(
      {
        name: "dylan",
        email: "",
        description: "",
        groups: [],
        home: false,
        passwordVaultKey: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
        shares: [{ share: "Media", access: "ro" }],
        folders: [],
      },
      state,
    );
    expect(planned).toHaveLength(1);
    expect(planned[0].command).toContain("synoshare --setuser 'Media' RW - 'Dylan'");
    expect(planned[0].command).toContain("synoshare --setuser 'Media' RO + 'Dylan'");
    expect(planned[0].command).not.toContain(" NA ");
  });

  it("skips an allow ACE when a deny ACE for the user already exists", () => {
    const state = realisticState({ acl: "user:dylan:deny:rwxpdDaARWc:fd--" });
    const planned = planUser(
      {
        name: "dylan",
        email: "",
        description: "",
        groups: [],
        home: false,
        passwordVaultKey: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
        shares: [],
        folders: [{ path: "/volume2/Media/Movies", access: "rw" }],
      },
      state,
    );
    expect(planned).toEqual([
      expect.objectContaining({ kind: "acl-skip" }),
    ]);
  });

  it("plans a Media volume for rips and treats a matching ACL as done", () => {
    const state = realisticState();
    const planned = planShare(
      { name: "rips", volume: "", description: "rips", nfs: [] },
      state,
      { detectedVolume: "/volume2" },
    );
    expect(planned.path).toBe("/volume2/rips");
  });
});

describe("synology users and shares commands", () => {
  function harness(extra, state = baseState()) {
    const hdcRoot = findHdcRoot();
    const root = mkdtempSync(join(tmpdir(), "hdc-syno-"));
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const privateRoot = join(root, "private");
    writePrivateConfig(privateRoot, extra);
    const fake = writeFakeNas(root, state);
    const preload = pathToFileURL(join(hdcRoot, "apps", "hdc-cli", "lib", "package", "preload.mjs")).href;
    const env = allowlistedEnv({
      HOME: home,
      PATH: `${fake.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HDC_ROOT: hdcRoot,
      HDC_CLUMPS_ROOT: join(here, "..", "..", ".."),
      HDC_PRIVATE_ROOT: privateRoot,
      HDC_SECRET_BACKEND: "local",
      HDC_VAULT_PASSPHRASE: "test-passphrase",
      HDC_SYNO_STATE: fake.state,
      HDC_SYNO_SSH_LOG: fake.log,
      HDC_SYNOLOGY_USER_DYLAN_PASSWORD: SECRET,
      HDC_SYNOLOGY_SSH_PASSWORD_NAS_B: "admin-ssh-secret",
      HDC_SYNOLOGY_SSH_PASSWORD_NAS_2: "admin-ssh-secret",
      HDC_NONINTERACTIVE: "1",
      NODE_OPTIONS: `--import=${preload}`,
    });
    const run = (script, args) =>
      spawnSync(process.execPath, [join(here, "..", script, "run.mjs"), ...args], {
        cwd: hdcRoot,
        env,
        encoding: "utf8",
      });
    return { run, fake, root };
  }

  it("prints help and exits before work", () => {
    const hdcRoot = findHdcRoot();
    const maintain = spawnSync(process.execPath, [join(here, "..", "maintain", "run.mjs"), "--help"], {
      cwd: hdcRoot,
      encoding: "utf8",
      env: allowlistedEnv({
        NODE_OPTIONS: `--import=${pathToFileURL(join(hdcRoot, "apps", "hdc-cli", "lib", "package", "preload.mjs")).href}`,
        HDC_ROOT: hdcRoot,
        HDC_CLUMPS_ROOT: join(here, "..", "..", ".."),
      }),
    });
    expect(maintain.status).toBe(0);
    expect(maintain.stderr).toMatch(/--only users\|shares/);
    const query = spawnSync(process.execPath, [join(here, "..", "query", "run.mjs"), "--help"], {
      cwd: hdcRoot,
      encoding: "utf8",
      env: allowlistedEnv({
        NODE_OPTIONS: `--import=${pathToFileURL(join(hdcRoot, "apps", "hdc-cli", "lib", "package", "preload.mjs")).href}`,
        HDC_ROOT: hdcRoot,
        HDC_CLUMPS_ROOT: join(here, "..", "..", ".."),
      }),
    });
    expect(query.status).toBe(0);
    expect(query.stderr).toMatch(/--users/);
  });

  it("dry-run prints the detected Media path and does not create the user", () => {
    const { run, fake } = harness({ users: [dylan], shares: [rips] });
    const dry = run("maintain", ["--only", "shares", "--system-id", "nas-b", "--dry-run", "--no-report"]);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stderr).toContain("detected Media share path: /volume2/Media");
    expect(dry.stderr).toContain("/volume2/rips");
    const usersDry = run("maintain", ["--only", "users", "--system-id", "nas-b", "--dry-run", "--no-report"]);
    expect(usersDry.status, usersDry.stderr).toBe(0);
    expect(usersDry.stderr).toContain("user home location volume2");
    expect(usersDry.stderr).toContain("detected Media share path /volume2/Media");
    const state = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(state.shares.rips).toBeUndefined();
    expect(state.users.dylan).toBeUndefined();
    expect(state.userHome).toBe(false);
    expect(state.commands).toEqual([]);
  });

  it("creates the user, keeps other group members, hides the password, and is a no-op on the second run", () => {
    const { run, fake } = harness({ users: [dylan], shares: [rips] });
    const first = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    const log = readFileSync(fake.log, "utf8");
    expect(log).not.toContain(SECRET);
    expect(first.stdout).not.toContain(SECRET);
    expect(first.stderr).not.toContain(SECRET);
    expect(log).toContain("HDC_SYNO_PW_APPLY");
    expect(log).toMatch(/sudo bash -lc/);
    const applyLine = log.split("\n").find((line) => line.includes("HDC_SYNO_PW_APPLY"));
    expect(applyLine).toContain("sudo");
    const writeLine = log.split("\n").find((line) => line.includes("HDC_SYNO_PW_WRITE"));
    expect(writeLine).not.toContain("sudo");
    const state = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(state.users.dylan.email).toBe("dylan@dukk.org");
    expect(state.groups.users).toEqual(["admin", "dylan"]);
    expect(state.commands).not.toContain("synogroup-member-replace");
    expect(state.shares.Media.permissions.dylan).toBe("rw");
    expect(state.shares.Media.permissions.admin).toBe("rw");
    expect(state.passwordApplied).toBe(1);
    expect(state.loginChecks).toBe(1);
    expect(state.loginCheckUsedSudo).toBe(true);
    expect(state.loginDirWriteUsedSudo).toBe(false);
    expect(state.loginCheckBeforeAdd).toBe(true);
    expect(first.stderr).toContain("DSM login verified for admin");
    expect(state.passwordApplyUsedSudo).toBe(true);
    expect(state.passwordWriteUsedSudo).toBe(false);
    expect(state.passwordApplyCommand).toBe("https");
    expect(state.passwordApplyHasSynowebapi).toBe(false);
    expect(state.adminPasswordWriteUsedSudo).toBe(false);
    expect(state.helperHasPasswordPost).toBe(true);
    expect(state.helperUsesSynowebapi).toBe(false);
    expect(log).not.toContain("admin-ssh-secret");
    expect(state.userHome).toBe(true);
    expect(state.userHomeLocation).toBe("volume2");
    expect(state.policyWrites || 0).toBe(0);

    const second = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).toMatch(/already matches config/);
    const after = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(after.passwordApplied).toBe(1);
    expect(after.loginChecks).toBe(1);
    expect(after.commands).toEqual(state.commands);
  });

  it("stops before synouser --add when the DSM login preflight fails", () => {
    const state = baseState();
    state.failLoginCheck = true;
    const { run, fake } = harness({ users: [dylan] }, state);
    const failed = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(failed.status).not.toBe(0);
    const text = failed.stderr + failed.stdout;
    expect(text).toContain("2FA/OTP required on admin; use an account without OTP or set the password manually");
    expect(text).toMatch(/no user was created/);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("admin-ssh-secret");
    const saved = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(saved.users.dylan).toBeUndefined();
    expect(saved.commands).toEqual([]);
    expect(saved.userHome).toBe(false);
    expect(saved.passwordApplied || 0).toBe(0);
    expect(saved.loginChecks).toBe(1);
    expect(readFileSync(fake.log, "utf8")).not.toContain("synouser --add");
  });

  it("removes the password temp directory when the password file write fails", () => {
    const before = new Set(readdirSync("/tmp").filter((name) => name.startsWith("hdc-syno-pw.")));
    const bin = mkdtempSync(join(tmpdir(), "hdc-syno-cat-"));
    let liveRoot = "";
    try {
      writeFileSync(join(bin, "cat"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, "cat"), 0o755);
      const ran = spawnSync("bash", ["-c", passwordWriteScript()], {
        encoding: "utf8",
        input: SECRET,
        env: allowlistedEnv({ PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` }),
      });
      expect(ran.status).not.toBe(0);
      expect(ran.stdout).not.toContain(SECRET);
      expect(ran.stderr).not.toContain(SECRET);
      const after = readdirSync("/tmp").filter((name) => name.startsWith("hdc-syno-pw.") && !before.has(name));
      expect(after).toEqual([]);

      const state = baseState();
      state.failPasswordWrite = true;
      const live = harness({ users: [{ ...dylan, home: false }] }, state);
      liveRoot = live.root;
      const failed = live.run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr + failed.stdout).toMatch(/password file write failed for dylan/);
      expect(JSON.parse(readFileSync(live.fake.state, "utf8")).passwordCleanups).toBeGreaterThan(0);
      expect(failed.stderr + failed.stdout).not.toContain(SECRET);
    } finally {
      for (const name of readdirSync("/tmp").filter((entry) => entry.startsWith("hdc-syno-pw.") && !before.has(entry))) {
        rmSync(join("/tmp", name), { recursive: true, force: true });
      }
      rmSync(bin, { recursive: true, force: true });
      if (liveRoot) rmSync(liveRoot, { recursive: true, force: true });
    }
  });

  it("reports remediation when the password set fails after the user is created", () => {
    const state = baseState();
    state.failPasswordApply = true;
    const { run, fake } = harness({ users: [{ ...dylan, home: false }] }, state);
    const failed = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr + failed.stdout).toMatch(/password was not set for new user dylan/);
    expect(failed.stderr + failed.stdout).toMatch(/--reset-password dylan/);
    expect(failed.stderr + failed.stdout).not.toContain(SECRET);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).users.dylan).toBeTruthy();
  });

  it("resets an existing password only with --reset-password", () => {
    const state = baseState();
    state.users.dylan = { name: "dylan", email: "dylan@dukk.org", description: "", groups: ["users"] };
    state.groups.users = ["admin", "dylan"];
    state.shares.Media.permissions.dylan = "rw";
    state.userHome = true;
    const { run, fake } = harness({ users: [dylan] }, state);
    const quiet = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(quiet.status, quiet.stderr).toBe(0);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).passwordApplied || 0).toBe(0);
    const reset = run("maintain", [
      "--only",
      "users",
      "--reset-password",
      "dylan",
      "--system-id",
      "nas-b",
      "--no-report",
    ]);
    expect(reset.status, reset.stderr).toBe(0);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).passwordApplied).toBe(1);
    expect(reset.stderr).not.toContain(SECRET);
    expect(readFileSync(fake.log, "utf8")).not.toContain(SECRET);
  });

  it("creates rips on the Media volume, adds only the listed NFS client, and creates arm folders once", () => {
    const state = baseState();
    state.nfs.Media = [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }];
    const { run, fake } = harness({ users: [dylan], shares: [rips] }, state);
    const first = run("maintain", ["--only", "shares", "--system-id", "nas-b", "--no-report"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    const saved = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(saved.shares.rips.path).toBe("/volume2/rips");
    expect(saved.nfs.rips.map((r) => r.client)).toEqual(["192.0.2.70"]);
    expect(saved.nfs.Media.map((r) => r.client)).toEqual(["192.0.2.8"]);
    expect(saved.nfs.Media[0].privilege).toBe("ro");
    expect(saved.dirs).toEqual([
      "/volume2/rips/arm/raw",
      "/volume2/rips/arm/transcode",
      "/volume2/rips/arm/completed",
    ]);
    const second = run("maintain", ["--only", "shares", "--system-id", "nas-b", "--no-report"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).toMatch(/already matches config/);
    const again = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(again.nfs.Media).toEqual(saved.nfs.Media);
    expect(again.commands.filter((c) => c.startsWith("nfs-save"))).toEqual(["nfs-save rips"]);
  });

  it("preserves an existing NFS client on a share that already exists", () => {
    const state = baseState();
    state.shares.rips = { name: "rips", path: "/volume2/rips", permissions: {} };
    state.nfs.rips = [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }];
    state.dirs = ["/volume2/rips/arm/raw", "/volume2/rips/arm/transcode", "/volume2/rips/arm/completed"];
    const { run, fake } = harness({ shares: [rips] }, state);
    const first = run("maintain", ["--only", "shares", "--system-id", "nas-b", "--no-report"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    const saved = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(saved.nfs.rips.map((r) => r.client)).toEqual(["192.0.2.8", "192.0.2.70"]);
    expect(saved.nfs.rips[0].privilege).toBe("ro");
  });

  it("lists users without changing the NAS", () => {
    const { run, fake } = harness({ users: [dylan], shares: [rips] });
    const listed = run("query", ["--users", "--system-id", "nas-b", "--no-report"]);
    expect(listed.status, listed.stderr).toBe(0);
    const payload = JSON.parse(listed.stdout);
    expect(payload.nodes[0].user_home_enabled).toBe(false);
    expect(payload.nodes[0].shares.some((s) => s.name === "Media")).toBe(true);
    expect(payload.nodes[0].groups.find((g) => g.name === "users").members).toEqual(["admin"]);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).commands).toEqual([]);
  });

  it("refuses an admin user before SSH writes", () => {
    const { run, fake } = harness({ users: [{ ...dylan, name: "admin" }] });
    const bad = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr + bad.stdout).toMatch(/refusing user name/);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).commands).toEqual([]);
  });

  it("rejects access none before SSH writes", () => {
    const { run, fake } = harness({ users: [{ ...dylan, shares: [{ share: "Media", access: "none" }] }] });
    const bad = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr + bad.stdout).toMatch(/none is rejected/);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).commands).toEqual([]);
  });

  it("matches a share name without regard to case and uses the DSM name", () => {
    const state = realisticState();
    const planned = planUser(
      {
        name: "dylan",
        email: "",
        description: "",
        groups: [],
        home: false,
        passwordVaultKey: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
        shares: [{ share: "media", access: "ro" }],
        folders: [],
      },
      state,
    );
    const perm = planned.find((action) => action.kind === "share-perm");
    expect(perm.command).toContain("synoshare --setuser 'Media'");
    expect(perm.command).not.toContain("synoshare --setuser 'media'");

    const live = baseState();
    live.users.dylan = { name: "dylan", email: "dylan@dukk.org", description: "", groups: ["users"] };
    live.groups.users = ["admin", "dylan"];
    live.shares.Media.permissions.dylan = "rw";
    live.userHome = true;
    const { run, fake } = harness({ users: [{ ...dylan, home: false, shares: [{ share: "media", access: "ro" }] }] }, live);
    const changed = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(changed.status, changed.stderr).toBe(0);
    expect(changed.stderr).toContain("synoshare --setuser 'Media'");
    expect(changed.stderr).not.toContain("synoshare --setuser 'media'");
    expect(JSON.parse(readFileSync(fake.state, "utf8")).shares.Media.permissions.dylan).toBe("ro");
  });

  it("pages group members and refuses a short member list", () => {
    const script = buildCollectScript({ groupNames: ["users"] });
    expect(script).toContain("offset=");
    expect(script).toContain("limit=");
    expect(script).toContain("SYNO.Core.Group.Member");
    const short = parseCollectOutput(
      [
        "BEGIN GROUPS_JSON",
        JSON.stringify({ success: true, data: { groups: [{ name: "users" }] } }),
        "END GROUPS_JSON",
        "BEGIN GROUP_MEMBERS users",
        JSON.stringify({ success: true, data: { users: [{ name: "admin" }, { name: "dylan" }], total: 3 } }),
        "END GROUP_MEMBERS users",
      ].join("\n"),
    );
    expect(short.groups.get("users").readable).toBe(false);
    expect(() =>
      planUser(
        {
          name: "erin",
          email: "",
          description: "",
          groups: ["users"],
          home: false,
          passwordVaultKey: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
          shares: [],
          folders: [],
        },
        short,
      ),
    ).toThrow(/could not read members/);
  });

  it("sets the password over HTTPS with the secret only in the POST body", () => {
    const apply = passwordApplyScript("dylan", "admin", "/tmp/hdc-syno-pw.TEST");
    expect(apply).toContain("setpw.py");
    expect(apply).not.toContain("synowebapi");
    expect(apply).not.toContain(SECRET);
    const login = passwordLoginScript("admin", "/tmp/hdc-syno-pw.TEST");
    expect(login).toContain("--preflight");
    expect(login).not.toContain(SECRET);
    const result = spawnSync("python3", [join(here, "synology-dsm-password-https.test.py")], {
      encoding: "utf8",
      env: allowlistedEnv({}),
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("https-post-ok");
    expect(result.stdout).toContain("preflight-ok");
    expect(result.stdout).toContain("otp-ok");
    expect(result.stdout).toContain("loopback-ok");
    expect(result.stdout).toContain("redirect-ok");
    expect(result.stdout).toContain("logout-finally-ok");
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stderr).not.toContain(SECRET);
  });

  it("refuses the administrators group and a folder path outside /volume", () => {
    const group = harness({ users: [{ ...dylan, groups: ["administrators"] }] });
    const badGroup = group.run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(badGroup.status).not.toBe(0);
    expect(badGroup.stderr + badGroup.stdout).toMatch(/refusing group/);
    expect(JSON.parse(readFileSync(group.fake.state, "utf8")).commands).toEqual([]);

    const folder = harness({
      users: [{ ...dylan, folders: [{ path: "/tmp/movies", access: "rw" }] }],
    });
    const badPath = folder.run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(badPath.status).not.toBe(0);
    expect(badPath.stderr + badPath.stdout).toMatch(/\/volume/);
    expect(JSON.parse(readFileSync(folder.fake.state, "utf8")).commands).toEqual([]);
  });
});
