/**
 * Synology DSM users and shares planning.
 *
 * CLI sources:
 * - Synology CLI Administrator Guide: synouser --add/--modify, synogroup --member
 *   (member list is replaced), synoshare --add/--setuser.
 * - DSM 7.1.1 synouser help: --enum, --get, --setpw, --filesetpw, --modify without a password.
 * - synoshare --get / --enum are widely used on DSM; the official PDF synopsis omits them.
 * - NFS on DSM 7.2+: SYNO.Core.FileServ.NFS.SharePrivilege load/save. save replaces the
 *   rule list, so this module loads, merges listed clients, and saves the union.
 * - Folder ACLs: synoacltool -get / -add. Allow ACE only.
 *
 * Password file layout for --filesetpw is not in the official guide. This code writes
 * one tab-separated line `username<TAB>password`. That layout is unverified on the NAS.
 */

export const REFUSED_USER_NAMES = new Set(["admin", "root", "guest"]);
export const REFUSED_GROUP_NAMES = new Set(["administrators"]);
export const RIPS_SUBDIRS = ["arm/raw", "arm/transcode", "arm/completed"];

const ACCESS_VALUES = new Set(["ro", "rw", "none"]);
const SQUASH_VALUES = new Set(["no_mapping", "root_squash", "all_squash"]);

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {string} s
 */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {string} name
 */
export function refuseUserName(name) {
  const n = String(name || "").trim().toLowerCase();
  if (REFUSED_USER_NAMES.has(n)) {
    throw new Error(`refusing user name ${JSON.stringify(name)}`);
  }
}

/**
 * @param {string} group
 */
export function refuseGroupName(group) {
  const n = String(group || "").trim().toLowerCase();
  if (REFUSED_GROUP_NAMES.has(n)) {
    throw new Error(`refusing group ${JSON.stringify(group)}`);
  }
}

/**
 * Folder ACL paths must be under /volume* and must not be a share root.
 * @param {string} path
 */
export function assertFolderAclPath(path) {
  const p = String(path || "").trim();
  if (!/^\/volume[^/]*\/.+/.test(p)) {
    throw new Error(`folder ACL path must be under /volume*/: ${JSON.stringify(path)}`);
  }
  const parts = p.split("/").filter(Boolean);
  if (parts.length < 3) {
    throw new Error(`refusing ACL on share root ${JSON.stringify(path)}`);
  }
  if (p.includes("..")) {
    throw new Error(`folder ACL path must not contain ..: ${JSON.stringify(path)}`);
  }
  return p;
}

/**
 * @param {string} text
 * @returns {string | null}
 */
export function parseSharePath(text) {
  const raw = String(text || "");
  const bracket = raw.match(/Path:\s*\[([^\]]+)\]/i);
  if (bracket) return bracket[1].trim();
  const plain = raw.match(/Path:\s*(\/\S+)/i);
  if (plain) return plain[1].trim();
  const vol = raw.match(/(\/volume[^/\s]*\/[^\s\]]+)/);
  return vol ? vol[1] : null;
}

/**
 * @param {string} sharePath
 * @returns {string | null}
 */
export function volumeFromSharePath(sharePath) {
  const m = String(sharePath || "").match(/^(\/volume[^/]*)\//);
  return m ? m[1] : null;
}

/**
 * @param {unknown} volume
 * @returns {string}
 */
export function normalizeVolume(volume) {
  const v = String(volume || "").trim().replace(/\/+$/, "");
  if (!v) return "";
  if (v.startsWith("/volume")) return v;
  if (v.startsWith("volume")) return `/${v}`;
  throw new Error(`share volume must look like volume1 or /volume1: ${JSON.stringify(volume)}`);
}

/**
 * @param {string} squash
 */
export function nfsRootSquash(squash) {
  if (squash === "no_mapping") return "root";
  if (squash === "all_squash") return "all_admin";
  return "admin";
}

/**
 * @param {Record<string, unknown>} rule
 */
export function normalizeNfsRule(rule) {
  const client = typeof rule.client === "string" ? rule.client.trim() : "";
  if (!client) throw new Error("nfs rule needs client");
  const access = rule.access === "ro" ? "ro" : "rw";
  if (rule.access !== undefined && rule.access !== "ro" && rule.access !== "rw") {
    throw new Error(`nfs access must be ro or rw: ${JSON.stringify(rule.access)}`);
  }
  const squash =
    typeof rule.squash === "string" && rule.squash.trim() ? rule.squash.trim() : "root_squash";
  if (!SQUASH_VALUES.has(squash)) {
    throw new Error(`nfs squash must be no_mapping, root_squash, or all_squash`);
  }
  const security =
    typeof rule.security === "string" && rule.security.trim() ? rule.security.trim() : "sys";
  if (security !== "sys") {
    throw new Error(`nfs security must be sys`);
  }
  return { client, access, squash, security };
}

/**
 * Keep every existing rule. Add or refresh only listed clients.
 * @param {Record<string, unknown>[]} current
 * @param {ReturnType<typeof normalizeNfsRule>[]} desired
 */
export function mergeNfsRules(current, desired) {
  const merged = current.map((rule) => ({ ...rule }));
  /** @type {string[]} */
  const changes = [];
  for (const want of desired) {
    const idx = merged.findIndex((rule) => String(rule.client || "") === want.client);
    const next = {
      client: want.client,
      privilege: want.access,
      root_squash: nfsRootSquash(want.squash),
      security_flavor: {
        sys: true,
        kerberos: false,
        kerberos_integrity: false,
        kerberos_privacy: false,
      },
      async: false,
      insecure: false,
      crossmnt: false,
    };
    if (idx < 0) {
      merged.push(next);
      changes.push(`add nfs ${want.client} ${want.access}`);
      continue;
    }
    const cur = merged[idx];
    const same =
      String(cur.privilege || "") === next.privilege &&
      String(cur.root_squash || "") === next.root_squash;
    if (!same) {
      merged[idx] = { ...cur, ...next };
      changes.push(`refresh nfs ${want.client} ${want.access}`);
    }
  }
  return { rules: merged, changes };
}

/**
 * @param {string} user
 * @param {"ro" | "rw"} access
 */
export function aclAce(user, access) {
  const perms = access === "rw" ? "rwxpdDaARWc" : "r-x---a-R-c";
  return `user:${user}:allow:${perms}:fd--`;
}

/**
 * @param {unknown} users
 */
export function normalizeUsers(users) {
  if (users == null) return [];
  if (!Array.isArray(users)) throw new Error("users must be an array");
  return users.map((raw, i) => {
    if (!isObject(raw)) throw new Error(`users[${i}] must be an object`);
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) throw new Error(`users[${i}] needs name`);
    refuseUserName(name);
    const groups = Array.isArray(raw.groups)
      ? raw.groups.map((g) => String(g).trim()).filter(Boolean)
      : [];
    for (const g of groups) refuseGroupName(g);
    const shares = Array.isArray(raw.shares)
      ? raw.shares.map((s, j) => {
          if (!isObject(s)) throw new Error(`users[${i}].shares[${j}] must be an object`);
          const share = typeof s.share === "string" ? s.share.trim() : "";
          const access = typeof s.access === "string" ? s.access.trim() : "";
          if (!share) throw new Error(`users[${i}].shares[${j}] needs share`);
          if (!ACCESS_VALUES.has(access)) {
            throw new Error(`users[${i}].shares[${j}].access must be ro, rw, or none`);
          }
          return { share, access };
        })
      : [];
    const folders = Array.isArray(raw.folders)
      ? raw.folders.map((f, j) => {
          if (!isObject(f)) throw new Error(`users[${i}].folders[${j}] must be an object`);
          const path = assertFolderAclPath(typeof f.path === "string" ? f.path : "");
          const access = f.access === "ro" ? "ro" : f.access === "rw" ? "rw" : "";
          if (!access) throw new Error(`users[${i}].folders[${j}].access must be ro or rw`);
          return { path, access };
        })
      : [];
    const passwordKey =
      typeof raw.password_vault_key === "string" ? raw.password_vault_key.trim() : "";
    if (!passwordKey) throw new Error(`user ${name} needs password_vault_key`);
    return {
      name,
      email: typeof raw.email === "string" ? raw.email.trim() : "",
      description: typeof raw.description === "string" ? raw.description.trim() : "",
      groups,
      home: raw.home === true,
      passwordVaultKey: passwordKey,
      mustChangePassword: raw.must_change_password === true,
      mustChangePasswordSet: typeof raw.must_change_password === "boolean",
      shares,
      folders,
    };
  });
}

/**
 * @param {unknown} shares
 */
export function normalizeShares(shares) {
  if (shares == null) return [];
  if (!Array.isArray(shares)) throw new Error("shares must be an array");
  return shares.map((raw, i) => {
    if (!isObject(raw)) throw new Error(`shares[${i}] must be an object`);
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) throw new Error(`shares[${i}] needs name`);
    const volume = raw.volume == null || raw.volume === "" ? "" : normalizeVolume(raw.volume);
    const nfs = Array.isArray(raw.nfs) ? raw.nfs.map((r) => normalizeNfsRule(isObject(r) ? r : {})) : [];
    return {
      name,
      volume,
      description: typeof raw.description === "string" ? raw.description.trim() : name,
      nfs,
    };
  });
}

/**
 * @param {string} text
 */
export function parseCollectOutput(text) {
  const sections = splitSections(text);
  const usersJson = parseJsonSection(sections.get("USERS_JSON"));
  const groupsJson = parseJsonSection(sections.get("GROUPS_JSON"));
  const sharesJson = parseJsonSection(sections.get("SHARES_JSON"));
  const homeJson = parseJsonSection(sections.get("USER_HOME"));
  const policyJson = parseJsonSection(sections.get("PASSWORD_POLICY"));

  /** @type {Map<string, { name: string, email: string, description: string, groups: string[] }>} */
  const users = new Map();
  const userRows = Array.isArray(usersJson?.data?.users)
    ? usersJson.data.users
    : Array.isArray(usersJson?.users)
      ? usersJson.users
      : [];
  for (const row of userRows) {
    if (!row || typeof row.name !== "string") continue;
    users.set(row.name, {
      name: row.name,
      email: typeof row.email === "string" ? row.email : "",
      description: typeof row.description === "string" ? row.description : "",
      groups: Array.isArray(row.groups) ? row.groups.map(String) : [],
    });
  }
  if (users.size === 0) {
    for (const name of bracketNames(sections.get("USERS_CLI") || "")) {
      users.set(name, { name, email: "", description: "", groups: [] });
    }
  }

  /** @type {Map<string, string[]>} */
  const groups = new Map();
  const groupRows = Array.isArray(groupsJson?.data?.groups)
    ? groupsJson.data.groups
    : Array.isArray(groupsJson?.groups)
      ? groupsJson.groups
      : [];
  for (const row of groupRows) {
    if (!row || typeof row.name !== "string") continue;
    const members = Array.isArray(row.users)
      ? row.users.map(String)
      : Array.isArray(row.members)
        ? row.members.map(String)
        : [];
    groups.set(row.name, members);
  }
  for (const [key, body] of sections) {
    if (!key.startsWith("GROUP ")) continue;
    const name = key.slice("GROUP ".length);
    if (!groups.has(name)) groups.set(name, bracketNames(body));
  }

  /** @type {Map<string, { name: string, path: string, permissions: Map<string, string> }>} */
  const shares = new Map();
  const shareRows = Array.isArray(sharesJson?.data?.shares)
    ? sharesJson.data.shares
    : Array.isArray(sharesJson?.shares)
      ? sharesJson.shares
      : [];
  for (const row of shareRows) {
    if (!row || typeof row.name !== "string") continue;
    const path =
      typeof row.vol_path === "string"
        ? row.vol_path
        : typeof row.path === "string"
          ? row.path
          : "";
    shares.set(row.name, { name: row.name, path, permissions: new Map() });
  }
  for (const [key, body] of sections) {
    if (key.startsWith("SHARE_GET ")) {
      const name = key.slice("SHARE_GET ".length);
      const path = parseSharePath(body) || "";
      const existing = shares.get(name) || { name, path: "", permissions: new Map() };
      if (path) existing.path = path;
      shares.set(name, existing);
    }
    if (key.startsWith("SHARE_PERMS ")) {
      const name = key.slice("SHARE_PERMS ".length);
      const existing = shares.get(name) || { name, path: "", permissions: new Map() };
      const parsed = parseJsonSection(body);
      const rows = Array.isArray(parsed?.data?.permissions)
        ? parsed.data.permissions
        : Array.isArray(parsed?.permissions)
          ? parsed.permissions
          : [];
      for (const row of rows) {
        if (!row || row.is_group) continue;
        const uname = typeof row.name === "string" ? row.name : "";
        const perm = String(row.permission || row.access || "").toLowerCase();
        if (!uname) continue;
        existing.permissions.set(uname, perm === "rw" || perm === "write" ? "rw" : perm === "ro" || perm === "read" ? "ro" : "none");
      }
      shares.set(name, existing);
    }
  }

  /** @type {Map<string, Record<string, unknown>[]>} */
  const nfs = new Map();
  for (const [key, body] of sections) {
    if (!key.startsWith("NFS ")) continue;
    const name = key.slice("NFS ".length);
    const parsed = parseJsonSection(body);
    const rules = Array.isArray(parsed?.data?.rules)
      ? parsed.data.rules
      : Array.isArray(parsed?.rules)
        ? parsed.rules
        : [];
    nfs.set(name, rules.filter(isObject));
  }

  /** @type {Map<string, string>} */
  const acls = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const [key, body] of sections) {
    if (key.startsWith("ACL ")) acls.set(key.slice("ACL ".length), body);
    if (key.startsWith("DIR ") && /\bpresent\b/.test(body)) dirs.add(key.slice("DIR ".length));
  }

  const homeEnabled =
    homeJson?.data?.enable === true ||
    homeJson?.enable === true ||
    /^\s*1\s*$/m.test(sections.get("USER_HOME_CLI") || "");
  const policyRaw = policyJson?.data && isObject(policyJson.data) ? policyJson.data : policyJson;
  const forceChange =
    policyRaw && typeof policyRaw === "object"
      ? policyRaw.password_must_change === true || policyRaw.force_change_after_admin_reset === true
      : null;

  return {
    users,
    groups,
    shares,
    nfs,
    acls,
    dirs,
    userHomeEnabled: Boolean(homeEnabled),
    forceChangeAfterAdminReset: forceChange,
    mediaPath: parseSharePath(sections.get("SHARE_GET Media") || "") || shares.get("Media")?.path || "",
  };
}

/**
 * @param {string} text
 */
function splitSections(text) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const lines = String(text || "").split(/\r?\n/);
  let key = "";
  /** @type {string[]} */
  let buf = [];
  const flush = () => {
    if (key) out.set(key, buf.join("\n"));
  };
  for (const line of lines) {
    if (line.startsWith("BEGIN ")) {
      flush();
      key = line.slice("BEGIN ".length).trim();
      buf = [];
      continue;
    }
    if (line.startsWith("END ")) {
      flush();
      key = "";
      buf = [];
      continue;
    }
    if (key) buf.push(line);
  }
  flush();
  return out;
}

/**
 * @param {string | undefined} text
 */
function parseJsonSection(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * @param {string} text
 */
function bracketNames(text) {
  return [...String(text || "").matchAll(/\[([^\]\n]+)\]/g)].map((m) => m[1].trim()).filter(Boolean);
}

/**
 * @param {object} opts
 * @param {string[]} [opts.shareNames]
 * @param {string[]} [opts.aclPaths]
 * @param {string[]} [opts.dirPaths]
 * @param {string[]} [opts.groupNames]
 */
export function buildCollectScript(opts = {}) {
  const shareNames = opts.shareNames ?? [];
  const aclPaths = opts.aclPaths ?? [];
  const dirPaths = opts.dirPaths ?? [];
  const groupNames = opts.groupNames ?? [];
  const lines = [
    "# HDC_SYNO_ACCESS_COLLECT",
    "set +e",
    'echo "BEGIN USERS_JSON"',
    `/usr/syno/bin/synowebapi --exec api=SYNO.Core.User method=list version=1 additional=${shellQuote('["email","description","groups","expired"]')} 2>/dev/null`,
    'echo "END USERS_JSON"',
    'echo "BEGIN USERS_CLI"',
    "/usr/syno/sbin/synouser --enum local 2>/dev/null",
    'echo "END USERS_CLI"',
    'echo "BEGIN GROUPS_JSON"',
    `/usr/syno/bin/synowebapi --exec api=SYNO.Core.Group method=list version=1 additional=${shellQuote('["members"]')} 2>/dev/null`,
    'echo "END GROUPS_JSON"',
    'echo "BEGIN SHARES_JSON"',
    "/usr/syno/bin/synowebapi --exec api=SYNO.Core.Share method=list version=1 2>/dev/null",
    'echo "END SHARES_JSON"',
    'echo "BEGIN SHARE_GET Media"',
    "/usr/syno/sbin/synoshare --get Media 2>/dev/null",
    'echo "END SHARE_GET Media"',
    'echo "BEGIN USER_HOME"',
    "/usr/syno/bin/synowebapi --exec api=SYNO.Core.User.Home method=get version=1 2>/dev/null",
    'echo "END USER_HOME"',
    'echo "BEGIN PASSWORD_POLICY"',
    "/usr/syno/bin/synowebapi --exec api=SYNO.Core.User.PasswordPolicy method=get version=1 2>/dev/null",
    'echo "END PASSWORD_POLICY"',
  ];
  for (const name of shareNames) {
    lines.push(`echo ${shellQuote(`BEGIN SHARE_GET ${name}`)}`);
    lines.push(`/usr/syno/sbin/synoshare --get ${shellQuote(name)} 2>/dev/null`);
    lines.push(`echo ${shellQuote(`END SHARE_GET ${name}`)}`);
    lines.push(`echo ${shellQuote(`BEGIN SHARE_PERMS ${name}`)}`);
    lines.push(
      `/usr/syno/bin/synowebapi --exec api=SYNO.Core.Share.Permission method=get version=1 name=${shellQuote(JSON.stringify(name))} 2>/dev/null`,
    );
    lines.push(`echo ${shellQuote(`END SHARE_PERMS ${name}`)}`);
    lines.push(`echo ${shellQuote(`BEGIN NFS ${name}`)}`);
    lines.push(
      `/usr/syno/bin/synowebapi --exec api=SYNO.Core.FileServ.NFS.SharePrivilege method=load version=1 share_name=${shellQuote(JSON.stringify(name))} 2>/dev/null`,
    );
    lines.push(`echo ${shellQuote(`END NFS ${name}`)}`);
  }
  for (const group of groupNames) {
    lines.push(`echo ${shellQuote(`BEGIN GROUP ${group}`)}`);
    lines.push(`/usr/syno/sbin/synogroup --get ${shellQuote(group)} 2>/dev/null`);
    lines.push(`echo ${shellQuote(`END GROUP ${group}`)}`);
  }
  for (const path of aclPaths) {
    lines.push(`echo ${shellQuote(`BEGIN ACL ${path}`)}`);
    lines.push(`/usr/syno/bin/synoacltool -get ${shellQuote(path)} 2>/dev/null`);
    lines.push(`echo ${shellQuote(`END ACL ${path}`)}`);
  }
  for (const path of dirPaths) {
    lines.push(`echo ${shellQuote(`BEGIN DIR ${path}`)}`);
    lines.push(`if [ -d ${shellQuote(path)} ]; then echo present; else echo missing; fi`);
    lines.push(`echo ${shellQuote(`END DIR ${path}`)}`);
  }
  return lines.join("\n");
}

/**
 * @param {string} user
 */
export function passwordWriteScript() {
  return [
    "# HDC_SYNO_PW_WRITE",
    "set -euo pipefail",
    "umask 077",
    "tmp=$(mktemp /tmp/hdc-syno-pw.XXXXXX)",
    'chmod 600 "$tmp"',
    'cat > "$tmp"',
    'printf "%s\\n" "$tmp"',
  ].join("\n");
}

/**
 * Apply a password from a mode-600 file, then delete the file.
 * The password is not an argument.
 * @param {string} user
 * @param {string} filePath
 */
export function passwordApplyScript(user, filePath) {
  refuseUserName(user);
  if (!/^\/tmp\/hdc-syno-pw\.[A-Za-z0-9._-]+$/.test(filePath)) {
    throw new Error("password temp path rejected");
  }
  return [
    "# HDC_SYNO_PW_APPLY",
    "set -euo pipefail",
    `src=${shellQuote(filePath)}`,
    "umask 077",
    'line=$(mktemp /tmp/hdc-syno-pwline.XXXXXX)',
    'chmod 600 "$line"',
    "cleanup() { rm -f \"$src\" \"$line\"; }",
    "trap cleanup EXIT",
    `printf '%s\\t' ${shellQuote(user)} > "$line"`,
    'cat "$src" >> "$line"',
    'printf "\\n" >> "$line"',
    '/usr/syno/sbin/synouser --filesetpw "$line"',
  ].join("\n");
}

/**
 * @param {object} user
 * @param {ReturnType<typeof parseCollectOutput>} state
 * @param {{ resetPassword?: string }} [opts]
 */
export function planUser(user, state, opts = {}) {
  /** @type {{ kind: string, command: string, detail: string }[]} */
  const actions = [];
  const current = state.users.get(user.name);
  if (!current) {
    actions.push({
      kind: "create-user",
      command: `/usr/syno/sbin/synouser --add ${shellQuote(user.name)} '' ${shellQuote(user.description)} 0 ${shellQuote(user.email)} 0`,
      detail: `create user ${user.name}; password set afterward from vault ${user.passwordVaultKey}`,
    });
    actions.push({
      kind: "set-password",
      command: `synouser --filesetpw <root-only temp file> for ${user.name}`,
      detail: `set password for new user ${user.name} from vault ${user.passwordVaultKey}`,
    });
  } else {
    const emailChanged = user.email && user.email !== current.email;
    const descChanged = user.description && user.description !== current.description;
    if (emailChanged || descChanged) {
      const desc = user.description || current.description || "";
      const email = user.email || current.email || "";
      actions.push({
        kind: "modify-user",
        command: `/usr/syno/sbin/synouser --modify ${shellQuote(user.name)} ${shellQuote(desc)} 0 ${shellQuote(email)}`,
        detail: `update listed fields for ${user.name}`,
      });
    }
    if (opts.resetPassword && opts.resetPassword === user.name) {
      actions.push({
        kind: "set-password",
        command: `synouser --filesetpw <root-only temp file> for ${user.name}`,
        detail: `reset password for ${user.name} from vault ${user.passwordVaultKey}`,
      });
    }
  }

  for (const group of user.groups) {
    const members = state.groups.get(group) || [];
    if (!members.includes(user.name)) {
      const next = [...members, user.name];
      actions.push({
        kind: "group-add",
        command: `/usr/syno/sbin/synogroup --member ${shellQuote(group)} ${next.map(shellQuote).join(" ")}`,
        detail: `add ${user.name} to ${group}; existing members kept`,
      });
    }
  }

  for (const share of user.shares) {
    const live = state.shares.get(share.share);
    const have = live?.permissions.get(user.name) || "none";
    if (have !== share.access) {
      const level = share.access === "rw" ? "RW" : share.access === "ro" ? "RO" : "NA";
      const cmds = [];
      if (have === "rw") cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(share.share)} RW - ${shellQuote(user.name)}`);
      if (have === "ro") cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(share.share)} RO - ${shellQuote(user.name)}`);
      if (have === "none" && live?.permissions.has(user.name)) {
        cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(share.share)} NA - ${shellQuote(user.name)}`);
      }
      cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(share.share)} ${level} + ${shellQuote(user.name)}`);
      actions.push({
        kind: "share-perm",
        command: cmds.join(" && "),
        detail: `share ${share.share} ${user.name} ${have} -> ${share.access}`,
      });
    }
  }

  for (const folder of user.folders) {
    const ace = aclAce(user.name, folder.access);
    const live = state.acls.get(folder.path) || "";
    if (!live.includes(ace) && !live.includes(`user:${user.name}:allow:`)) {
      actions.push({
        kind: "acl-add",
        command: `/usr/syno/bin/synoacltool -add ${shellQuote(folder.path)} ${shellQuote(ace)}`,
        detail: `add allow ACE for ${user.name} on ${folder.path}`,
      });
    } else if (!live.includes(ace)) {
      actions.push({
        kind: "acl-add",
        command: `/usr/syno/bin/synoacltool -add ${shellQuote(folder.path)} ${shellQuote(ace)}`,
        detail: `add allow ACE for ${user.name} on ${folder.path}; existing ACEs kept`,
      });
    }
  }

  return actions;
}

/**
 * @param {ReturnType<typeof normalizeShares>[number]} share
 * @param {ReturnType<typeof parseCollectOutput>} state
 * @param {{ detectedVolume?: string, detectedPath?: string }} [detect]
 */
export function planShare(share, state, detect = {}) {
  /** @type {{ kind: string, command: string, detail: string }[]} */
  const actions = [];
  const live = state.shares.get(share.name);
  let volume = share.volume;
  if (!volume) {
    volume = detect.detectedVolume || "";
    if (!volume) {
      throw new Error(
        `share ${share.name} has no volume and Media share path was not detected`,
      );
    }
  }
  const path = `${volume}/${share.name}`;
  if (!live) {
    actions.push({
      kind: "create-share",
      command: `/usr/syno/sbin/synoshare --add ${shellQuote(share.name)} ${shellQuote(share.description)} ${shellQuote(path)} '' '' '' 1 0`,
      detail: `create share ${share.name} at ${path}`,
    });
  }
  if (share.nfs.length) {
    const current = state.nfs.get(share.name) || [];
    const merged = mergeNfsRules(current, share.nfs);
    if (merged.changes.length) {
      const payload = JSON.stringify(merged.rules);
      actions.push({
        kind: "nfs-merge",
        command: `/usr/syno/bin/synowebapi --exec api=SYNO.Core.FileServ.NFS.SharePrivilege method=save version=1 share_name=${shellQuote(JSON.stringify(share.name))} rules=${shellQuote(payload)}`,
        detail: `${merged.changes.join("; ")}; unlisted NFS rules kept`,
      });
    }
  }
  if (share.name === "rips") {
    for (const sub of RIPS_SUBDIRS) {
      const dir = `${live?.path || path}/${sub}`;
      if (!state.dirs.has(dir)) {
        actions.push({
          kind: "mkdir",
          command: `mkdir -p ${shellQuote(dir)}`,
          detail: `ensure ${dir}`,
        });
      }
    }
  }
  return { actions, volume, path };
}

/**
 * @param {string} text
 * @param {string[]} secrets
 */
export function redactSecrets(text, secrets) {
  let out = String(text || "");
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}
