import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
if (remote === "true" || remote.includes("bash -lc 'true'") || /\\btrue\\b/.test(remote) && !remote.includes("syno")) {
  process.exit(0);
}
if (remote.includes("HDC_SYNO_ACCESS_COLLECT")) {
  let out = "";
  out += section("USERS_JSON", JSON.stringify({ data: { users: Object.values(state.users) } }));
  out += section("GROUPS_JSON", JSON.stringify({ data: { groups: Object.entries(state.groups).map(([name, users]) => ({ name, users })) } }));
  out += section("SHARES_JSON", JSON.stringify({ data: { shares: Object.values(state.shares).map((s) => ({ name: s.name, vol_path: s.path })) } }));
  const media = state.shares.Media;
  out += section("SHARE_GET Media", media ? "Share name: [Media]\\nPath: [" + media.path + "]" : "");
  out += section("USER_HOME", JSON.stringify({ data: { enable: state.userHome === true } }));
  out += section("PASSWORD_POLICY", JSON.stringify({ data: { password_must_change: state.policy === true } }));
  for (const share of Object.values(state.shares)) {
    out += section("SHARE_GET " + share.name, "Path: [" + share.path + "]");
    const perms = Object.entries(share.permissions || {}).map(([name, access]) => ({ name, is_group: false, permission: access.toUpperCase() }));
    out += section("SHARE_PERMS " + share.name, JSON.stringify({ data: { permissions: perms } }));
    out += section("NFS " + share.name, JSON.stringify({ data: { rules: state.nfs[share.name] || [] } }));
  }
  for (const [name, members] of Object.entries(state.groups)) {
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
if (remote.includes("HDC_SYNO_PW_WRITE")) {
  const stdin = readFileSync(0, "utf8");
  state.passwordWrites = (state.passwordWrites || 0) + 1;
  state.lastPasswordLength = stdin.length;
  save();
  process.stdout.write("/tmp/hdc-syno-pw.TEST\\n");
  process.exit(0);
}
if (remote.includes("synouser --filesetpw") || remote.includes("HDC_SYNO_PW_APPLY")) {
  state.passwordApplied = (state.passwordApplied || 0) + 1;
  save();
  process.exit(0);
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
  const user = state.users[modify[1]];
  if (user) { user.description = modify[2]; user.email = modify[3]; }
  state.commands.push("modify " + modify[1]);
  save();
  process.exit(0);
}
const member = remote.match(/synogroup --member '([^']+)' ([^&]+)/);
if (member) {
  const names = [...member[2].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  state.groups[member[1]] = names;
  state.commands.push("group " + member[1]);
  save();
  process.exit(0);
}
const setuser = [...remote.matchAll(/synoshare --setuser '([^']+)' (RW|RO|NA) ([+-]) '([^']+)'/g)];
if (setuser.length) {
  for (const m of setuser) {
    const share = state.shares[m[1]];
    if (!share) continue;
    share.permissions = share.permissions || {};
    if (m[3] === "-") delete share.permissions[m[4]];
    else share.permissions[m[4]] = m[2] === "RW" ? "rw" : m[2] === "RO" ? "ro" : "none";
  }
  state.commands.push("setuser");
  save();
  process.exit(0);
}
const addShare = remote.match(/synoshare --add '([^']+)' '[^']*' '([^']+)'/);
if (addShare) {
  state.shares[addShare[1]] = { name: addShare[1], path: addShare[2], permissions: {} };
  state.commands.push("add-share " + addShare[1]);
  save();
  process.exit(0);
}
if (remote.includes("NFS.SharePrivilege") && remote.includes("method=save")) {
  const share = remote.match(/share_name='\"([^\"]+)\"'/);
  const rules = remote.match(/rules='(\\[.*\\])'/);
  if (share && rules) {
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
  save();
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

describe("synology users and shares planning", () => {
  it("refuses admin and paths outside /volume", () => {
    expect(() => normalizeUsers([{ ...dylan, name: "admin" }])).toThrow(/refusing user name/);
    expect(() => normalizeUsers([{ ...dylan, groups: ["administrators"] }])).toThrow(/refusing group/);
    expect(() => assertFolderAclPath("/tmp/movies")).toThrow(/\/volume/);
    expect(() => assertFolderAclPath("/volume2/Media")).toThrow(/share root/);
  });

  it("keeps unlisted NFS rules when adding a client", () => {
    const merged = mergeNfsRules(
      [{ client: "192.0.2.8", privilege: "ro", root_squash: "admin" }],
      [{ client: "192.0.2.70", access: "rw", squash: "root_squash", security: "sys" }],
    );
    expect(merged.rules.map((r) => r.client)).toEqual(["192.0.2.8", "192.0.2.70"]);
    expect(merged.changes).toEqual(["add nfs 192.0.2.70 rw"]);
    const again = mergeNfsRules(merged.rules, [
      { client: "192.0.2.70", access: "rw", squash: "root_squash", security: "sys" },
    ]);
    expect(again.changes).toEqual([]);
  });

  it("plans a Media volume for rips and treats a matching ACL as done", () => {
    const state = parseCollectOutput(
      [
        "BEGIN USERS_JSON",
        JSON.stringify({ data: { users: [{ name: "dylan", email: "", description: "", groups: [] }] } }),
        "END USERS_JSON",
        "BEGIN SHARE_GET Media",
        "Path: [/volume2/Media]",
        "END SHARE_GET Media",
        "BEGIN ACL /volume2/Media/Movies",
        "user:dylan:allow:rwxpdDaARWc:fd--",
        "END ACL /volume2/Media/Movies",
      ].join("\n"),
    );
    const planned = planShare(
      { name: "rips", volume: "", description: "rips", nfs: [] },
      state,
      { detectedVolume: "/volume2" },
    );
    expect(planned.path).toBe("/volume2/rips");
    const userPlan = planUser(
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
    expect(userPlan).toEqual([]);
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
    const state = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(state.shares.rips).toBeUndefined();
    expect(state.commands).toEqual([]);
  });

  it("creates the user, keeps the password out of argv and logs, and is a no-op on the second run", () => {
    const { run, fake } = harness({ users: [dylan], shares: [rips] });
    const first = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    const log = readFileSync(fake.log, "utf8");
    expect(log).not.toContain(SECRET);
    expect(first.stdout).not.toContain(SECRET);
    expect(first.stderr).not.toContain(SECRET);
    const state = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(state.users.dylan.email).toBe("dylan@dukk.org");
    expect(state.groups.users).toContain("dylan");
    expect(state.groups.users).toContain("admin");
    expect(state.shares.Media.permissions.dylan).toBe("rw");
    expect(state.shares.Media.permissions.admin).toBe("rw");
    expect(state.passwordApplied).toBe(1);
    expect(state.policyWrites || 0).toBe(0);

    const second = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).toMatch(/already matches config/);
    const after = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(after.passwordApplied).toBe(1);
  });

  it("resets an existing password only with --reset-password", () => {
    const state = baseState();
    state.users.dylan = { name: "dylan", email: "dylan@dukk.org", description: "", groups: ["users"] };
    state.groups.users = ["admin", "dylan"];
    state.shares.Media.permissions.dylan = "rw";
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
    const { run, fake } = harness({ users: [dylan], shares: [rips] });
    const first = run("maintain", ["--only", "shares", "--system-id", "nas-b", "--no-report"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    const state = JSON.parse(readFileSync(fake.state, "utf8"));
    expect(state.shares.rips.path).toBe("/volume2/rips");
    expect(state.nfs.rips.map((r) => r.client)).toEqual(["192.0.2.70"]);
    expect(state.nfs.Media.map((r) => r.client)).toEqual(["192.0.2.8"]);
    expect(state.dirs).toEqual([
      "/volume2/rips/arm/raw",
      "/volume2/rips/arm/transcode",
      "/volume2/rips/arm/completed",
    ]);
    const second = run("maintain", ["--only", "shares", "--system-id", "nas-b", "--no-report"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).toMatch(/already matches config/);
  });

  it("lists users without changing the NAS", () => {
    const { run, fake } = harness({ users: [dylan], shares: [rips] });
    const listed = run("query", ["--users", "--system-id", "nas-b", "--no-report"]);
    expect(listed.status, listed.stderr).toBe(0);
    const payload = JSON.parse(listed.stdout);
    expect(payload.nodes[0].user_home_enabled).toBe(false);
    expect(payload.nodes[0].shares.some((s) => s.name === "Media")).toBe(true);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).commands).toEqual([]);
  });

  it("refuses an admin user before SSH writes", () => {
    const { run, fake } = harness({ users: [{ ...dylan, name: "admin" }] });
    const bad = run("maintain", ["--only", "users", "--system-id", "nas-b", "--no-report"]);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr + bad.stdout).toMatch(/refusing user name/);
    expect(JSON.parse(readFileSync(fake.state, "utf8")).commands).toEqual([]);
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
