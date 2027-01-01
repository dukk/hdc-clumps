/**
 * Synology DSM users and shares planning.
 *
 * Sources for the shapes this module reads and writes:
 * - SYNO.Core.Group list does not return members. Members:
 *   SYNO.Core.Group.Member list v1 group=<name> ingroup=true, data.users[].name
 *   (N4S4/synology-api core_group.py; synology-nas-cli DSM-API-NOTES.md).
 *   Add one member without replacing the list:
 *   SYNO.Core.Group.Member change add_member=[...] remove_member=[]
 *   (N4S4/synology-api core_group.py). synogroup --member replaces the list
 *   (Synology CLI Administrator Guide) and is not used.
 * - NFS: SYNO.Core.FileServ.NFS.SharePrivilege load returns data.rule;
 *   save takes rule= and replaces the rule set
 *   (SynologyOpenSource/synology-csi pkg/dsm/webapi/share.go).
 * - Share permissions: SYNO.Core.Share.Permission method=list,
 *   data.items[] with is_writable, is_readonly, is_deny
 *   (synology-csi share.go; N4S4/synology-api core_share.py).
 * - Passwords: synouser --filesetpw is named in DSM help, but no source
 *   documents the file layout. Passwords are set with SYNO.Core.User set
 *   over localhost HTTPS. The password is in the POST body, not in argv
 *   (N4S4/synology-api core_user.py user_set). DSM 7 needs the web UI
 *   Noise login before that write (synology-cli dsm-api-quirks.md).
 * - User home: SYNO.Core.User.Home set enable + location (volume name such
 *   as volume1). requestFormat JSON, so string values are quoted
 *   (iamjairo/SYNO-synology-dsm-api users.md).
 * - CLI: synouser --add/--modify, synoshare --add/--setuser.
 *   synoshare --setuser with "=" replaces the whole list and is not used.
 * - must_change_password: Synology documents only the global Advanced
 *   setting "Force password change after the administrator resets user
 *   password". No per-user flag was found.
 */

export const REFUSED_USER_NAMES = new Set(["admin", "root", "guest"]);
export const REFUSED_GROUP_NAMES = new Set(["administrators"]);
export const RIPS_SUBDIRS = ["arm/raw", "arm/transcode", "arm/completed"];

const ACCESS_VALUES = new Set(["ro", "rw"]);
const SQUASH_VALUES = new Set(["no_mapping", "root_squash", "all_squash"]);

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {string} a
 * @param {string} b
 */
export function sameUserName(a, b) {
  return String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
}

/**
 * @param {ReturnType<typeof parseCollectOutput>} state
 * @param {string} name
 */
export function findShare(state, name) {
  for (const share of state.shares.values()) {
    if (sameUserName(share.name, name)) return share;
  }
  return null;
}

/**
 * @param {string} s
 */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * JSON requestFormat value, then shell-quoted for the remote command.
 * @param {unknown} value
 */
export function synoJsonArg(value) {
  return shellQuote(JSON.stringify(value));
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
 * DSM user-home location is the volume name, such as volume1, without a slash.
 * @param {string} volume
 */
export function homeLocationName(volume) {
  const v = String(volume || "").trim().replace(/\/+$/, "");
  if (!v) return "";
  if (v.startsWith("/volume")) return v.slice(1);
  if (v.startsWith("volume")) return v;
  throw new Error(`user home location must look like volume1: ${JSON.stringify(volume)}`);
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
 * Keep every existing rule unchanged. Add a configured client only when it is absent.
 * A listed client that already exists with a different privilege is left alone and reported.
 * @param {Record<string, unknown>[]} current
 * @param {ReturnType<typeof normalizeNfsRule>[]} desired
 */
export function mergeNfsRules(current, desired) {
  const merged = current.map((rule) => ({ ...rule }));
  /** @type {string[]} */
  const changes = [];
  /** @type {string[]} */
  const conflicts = [];
  for (const want of desired) {
    const idx = merged.findIndex((rule) => String(rule.client || "") === want.client);
    if (idx < 0) {
      merged.push({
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
      });
      changes.push(`add nfs ${want.client} ${want.access}`);
      continue;
    }
    const cur = merged[idx];
    if (String(cur.privilege || "") !== want.access) {
      conflicts.push(
        `nfs client ${want.client} already exists with privilege ${JSON.stringify(cur.privilege)}; leaving the existing rule unchanged`,
      );
    }
  }
  return { rules: merged, changes, conflicts };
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
 * @param {string} aclText
 * @param {string} user
 */
export function aclHasDeny(aclText, user) {
  const want = String(user || "").trim().toLowerCase();
  for (const line of String(aclText || "").split(/\r?\n/)) {
    const m = line.match(/user:([^:]+):deny:/i);
    if (m && m[1].trim().toLowerCase() === want) return true;
  }
  return false;
}

/**
 * @param {string} aclText
 * @param {string} user
 * @param {"ro" | "rw"} access
 */
export function aclHasAllow(aclText, user, access) {
  const ace = aclAce(user, access).toLowerCase();
  const prefix = `user:${String(user).trim().toLowerCase()}:allow:`;
  for (const line of String(aclText || "").split(/\r?\n/)) {
    const lower = line.toLowerCase();
    if (lower.includes(ace) || lower.includes(prefix)) return true;
  }
  return false;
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
          if (access === "none") {
            throw new Error(`users[${i}].shares[${j}].access none is rejected; this tool never revokes access`);
          }
          if (!ACCESS_VALUES.has(access)) {
            throw new Error(`users[${i}].shares[${j}].access must be ro or rw`);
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
 * @param {ReturnType<typeof parseCollectOutput>} state
 * @param {string} name
 */
export function findUser(state, name) {
  for (const user of state.users.values()) {
    if (sameUserName(user.name, name)) return user;
  }
  return null;
}

/**
 * @param {Map<string, string>} permissions
 * @param {string} name
 */
export function permissionFor(permissions, name) {
  for (const [key, access] of permissions.entries()) {
    if (sameUserName(key, name)) return access;
  }
  return "";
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

  /** @type {Map<string, { members: string[], readable: boolean, exists: boolean }>} */
  const groups = new Map();
  const groupRows = Array.isArray(groupsJson?.data?.groups)
    ? groupsJson.data.groups
    : Array.isArray(groupsJson?.groups)
      ? groupsJson.groups
      : [];
  for (const row of groupRows) {
    if (!row || typeof row.name !== "string") continue;
    // SYNO.Core.Group list does not return members. Ignore any members field.
    groups.set(row.name, { members: [], readable: false, exists: true });
  }
  for (const [key, body] of sections) {
    if (key.startsWith("GROUP_MEMBERS ")) {
      const name = key.slice("GROUP_MEMBERS ".length);
      const existing = groups.get(name) || { members: [], readable: false, exists: false };
      const parsed = parseJsonSection(body);
      const rows = Array.isArray(parsed?.data?.users) ? parsed.data.users : null;
      const total = typeof parsed?.data?.total === "number" ? parsed.data.total : null;
      if (parsed && parsed.success !== false && rows && (total == null || total <= rows.length)) {
        existing.members = rows
          .map((row) => (row && typeof row.name === "string" ? row.name : ""))
          .filter(Boolean);
        existing.readable = true;
        existing.exists = true;
      }
      groups.set(name, existing);
    }
    if (key.startsWith("GROUP ") && !key.startsWith("GROUP_MEMBERS ")) {
      const name = key.slice("GROUP ".length);
      const existing = groups.get(name) || { members: [], readable: false, exists: false };
      if (!existing.readable) {
        const members = bracketNames(body).filter((n) => n.toLowerCase() !== name.toLowerCase());
        if (members.length) {
          existing.members = members;
          existing.readable = true;
          existing.exists = true;
        }
      }
      groups.set(name, existing);
    }
  }

  /** @type {Map<string, { name: string, path: string, permissions: Map<string, string>, permissionsReadable: boolean }>} */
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
    shares.set(row.name, { name: row.name, path, permissions: new Map(), permissionsReadable: false });
  }
  for (const [key, body] of sections) {
    if (key.startsWith("SHARE_GET ")) {
      const name = key.slice("SHARE_GET ".length);
      const path = parseSharePath(body) || "";
      const existing = shares.get(name) || {
        name,
        path: "",
        permissions: new Map(),
        permissionsReadable: false,
      };
      if (path) existing.path = path;
      shares.set(name, existing);
    }
    if (key.startsWith("SHARE_PERMS ")) {
      const name = key.slice("SHARE_PERMS ".length);
      const existing = shares.get(name) || {
        name,
        path: "",
        permissions: new Map(),
        permissionsReadable: false,
      };
      const parsed = parseJsonSection(body);
      const rows = Array.isArray(parsed?.data?.items) ? parsed.data.items : null;
      const total = typeof parsed?.data?.total === "number" ? parsed.data.total : null;
      if (parsed && parsed.success !== false && rows && (total == null || total <= rows.length)) {
        existing.permissionsReadable = true;
        for (const row of rows) {
          if (!row || typeof row.name !== "string" || !row.name) continue;
          existing.permissions.set(row.name, accessFromPermissionItem(row));
        }
      }
      shares.set(name, existing);
    }
  }

  /** @type {Map<string, { rules: Record<string, unknown>[], readable: boolean }>} */
  const nfs = new Map();
  for (const [key, body] of sections) {
    if (!key.startsWith("NFS ")) continue;
    const name = key.slice("NFS ".length);
    const parsed = parseJsonSection(body);
    const data = parsed?.data && isObject(parsed.data) ? parsed.data : parsed;
    const rules = Array.isArray(data?.rule) ? data.rule.filter(isObject) : null;
    nfs.set(name, {
      rules: rules || [],
      readable: Boolean(parsed && parsed.success !== false && rules),
    });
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
    mediaPath:
      parseSharePath(sections.get("SHARE_GET Media") || "") ||
      [...shares.values()].find((share) => sameUserName(share.name, "Media"))?.path ||
      "",
  };
}

/**
 * @param {Record<string, unknown>} row
 */
function accessFromPermissionItem(row) {
  if (row.is_deny === true) return "deny";
  if (row.is_writable === true) return "rw";
  if (row.is_readonly === true) return "ro";
  return "none";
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
    "/usr/syno/bin/synowebapi --exec api=SYNO.Core.Group method=list version=1 2>/dev/null",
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
      `/usr/syno/bin/synowebapi --exec api=SYNO.Core.Share.Permission method=list version=1 name=${synoJsonArg(name)} user_group_type=${synoJsonArg("local_user")} offset=0 limit=1000 2>/dev/null`,
    );
    lines.push(`echo ${shellQuote(`END SHARE_PERMS ${name}`)}`);
    lines.push(`echo ${shellQuote(`BEGIN NFS ${name}`)}`);
    lines.push(
      `/usr/syno/bin/synowebapi --exec api=SYNO.Core.FileServ.NFS.SharePrivilege method=load version=1 share_name=${synoJsonArg(name)} 2>/dev/null`,
    );
    lines.push(`echo ${shellQuote(`END NFS ${name}`)}`);
  }
  for (const group of groupNames) {
    lines.push(`echo ${shellQuote(`BEGIN GROUP_MEMBERS ${group}`)}`);
    lines.push(groupMemberListCommand(group));
    lines.push(`echo ${shellQuote(`END GROUP_MEMBERS ${group}`)}`);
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
 * Page SYNO.Core.Group.Member list and print one JSON object with every row.
 * The list response includes data.total (N4S4/synology-api core_group.py).
 * @param {string} group
 */
export function groupMemberListCommand(group) {
  const py = [
    "import json, subprocess, sys",
    "group = sys.argv[1]",
    "offset = 0",
    "limit = 100",
    "users = []",
    "total = None",
    "while True:",
    "    cmd = ['/usr/syno/bin/synowebapi', '--exec', 'api=SYNO.Core.Group.Member', 'method=list', 'version=1', 'group=' + json.dumps(group), 'ingroup=true', 'offset=' + str(offset), 'limit=' + str(limit)]",
    "    raw = subprocess.run(cmd, capture_output=True, text=True)",
    "    text = (raw.stdout or '') + (raw.stderr or '')",
    "    start = text.find('{')",
    "    end = text.rfind('}')",
    "    if start < 0 or end <= start:",
    "        sys.exit(1)",
    "    page = json.loads(text[start:end + 1])",
    "    data = page.get('data') if isinstance(page.get('data'), dict) else {}",
    "    rows = data.get('users') if isinstance(data.get('users'), list) else None",
    "    if page.get('success') is False or rows is None:",
    "        sys.stdout.write(json.dumps(page))",
    "        sys.exit(0)",
    "    users.extend(rows)",
    "    if isinstance(data.get('total'), int):",
    "        total = data.get('total')",
    "    if not rows or (total is not None and len(users) >= total) or len(rows) < limit:",
    "        break",
    "    offset += len(rows)",
    "out = {'success': True, 'data': {'users': users, 'offset': 0, 'total': total if total is not None else len(users)}}",
    "sys.stdout.write(json.dumps(out))",
  ].join("\n");
  return `/bin/python3 -c ${shellQuote(py)} ${shellQuote(group)} 2>/dev/null`;
}

/**
 * Confirm the NAS can set a password before a user is created.
 */
export function passwordPreflightScript() {
  return [
    "# HDC_SYNO_PW_PREFLIGHT",
    "set -euo pipefail",
    "test -x /bin/python3",
    "/bin/python3 -c 'import json,ssl,urllib.request'",
    "test -r /usr/syno/etc/www/DSM.json",
  ].join("\n");
}

/**
 * Write the vault password as the SSH user. No sudo: stdin must not carry the sudo password.
 */
export function passwordWriteScript() {
  return [
    "# HDC_SYNO_PW_WRITE",
    "set -euo pipefail",
    "umask 077",
    "dir=$(mktemp -d /tmp/hdc-syno-pw.XXXXXX)",
    "cleanup() { rm -rf \"$dir\"; }",
    "trap cleanup EXIT",
    'chmod 700 "$dir"',
    'cat > "$dir/password"',
    'chmod 600 "$dir/password"',
    "trap - EXIT",
    'printf "%s\\n" "$dir"',
  ].join("\n");
}

/**
 * Create the login-preflight directory and store the DSM login password from stdin.
 */
export function passwordLoginDirScript() {
  return [
    "# HDC_SYNO_PW_LOGIN_DIR",
    "set -euo pipefail",
    "umask 077",
    "dir=$(mktemp -d /tmp/hdc-syno-pw.XXXXXX)",
    "cleanup() { rm -rf \"$dir\"; }",
    "trap cleanup EXIT",
    'chmod 700 "$dir"',
    'cat > "$dir/admin"',
    'chmod 600 "$dir/admin"',
    "trap - EXIT",
    'printf "%s\\n" "$dir"',
  ].join("\n");
}

/**
 * @param {string} dirPath
 */
export function assertPasswordDir(dirPath) {
  if (!/^\/tmp\/hdc-syno-pw\.[A-Za-z0-9._-]+$/.test(dirPath)) {
    throw new Error("password temp path rejected");
  }
  return dirPath;
}

/**
 * Remove a password directory. The path is shell-quoted, not stripped.
 * @param {string} dirPath
 */
export function passwordCleanupCommand(dirPath) {
  assertPasswordDir(dirPath);
  return `rm -rf ${shellQuote(dirPath)}`;
}

/**
 * Write the DSM login password into the same mode-700 directory.
 * @param {string} dirPath
 */
export function passwordAdminWriteScript(dirPath) {
  assertPasswordDir(dirPath);
  return [
    "# HDC_SYNO_PW_ADMIN",
    "set -euo pipefail",
    "umask 077",
    `dir=${shellQuote(dirPath)}`,
    'cat > "$dir/admin"',
    'chmod 600 "$dir/admin"',
  ].join("\n");
}

/**
 * Copy the HTTPS password helper into the temp directory. The helper has no secrets.
 * @param {string} dirPath
 */
export function passwordHelperWriteScript(dirPath) {
  assertPasswordDir(dirPath);
  return [
    "# HDC_SYNO_PW_HELPER",
    "set -euo pipefail",
    "umask 077",
    `dir=${shellQuote(dirPath)}`,
    'cat > "$dir/setpw.py"',
    'chmod 700 "$dir/setpw.py"',
  ].join("\n");
}

/**
 * Log in to DSM and read the SSH account before any user is created.
 * @param {string} account
 * @param {string} dirPath
 */
export function passwordLoginScript(account, dirPath) {
  assertPasswordDir(dirPath);
  if (!/^[A-Za-z0-9._-]+$/.test(account)) {
    throw new Error("DSM login account rejected");
  }
  return [
    "# HDC_SYNO_PW_LOGIN_CHECK",
    "set -euo pipefail",
    `dir=${shellQuote(dirPath)}`,
    "cleanup() {",
    '  if command -v shred >/dev/null 2>&1; then shred -u "$dir/admin" >/dev/null 2>&1 || true; fi',
    '  rm -rf "$dir"',
    "}",
    "trap cleanup EXIT",
    'test -f "$dir/admin"',
    'test -f "$dir/setpw.py"',
    `/bin/python3 "$dir/setpw.py" --preflight ${shellQuote(account)} "$dir" /usr/syno/etc/www/DSM.json`,
  ].join("\n");
}

/**
 * Set the password from the mode-600 files through localhost HTTPS, then shred the directory.
 * The passwords are read on the NAS and are not arguments of this script.
 * @param {string} user
 * @param {string} account
 * @param {string} dirPath
 */
export function passwordApplyScript(user, account, dirPath) {
  refuseUserName(user);
  assertPasswordDir(dirPath);
  if (!/^[A-Za-z0-9._-]+$/.test(account)) {
    throw new Error("DSM login account rejected");
  }
  return [
    "# HDC_SYNO_PW_APPLY",
    "set -euo pipefail",
    `dir=${shellQuote(dirPath)}`,
    'src="$dir/password"',
    "cleanup() {",
    '  if command -v shred >/dev/null 2>&1; then shred -u "$src" "$dir/admin" >/dev/null 2>&1 || true; fi',
    '  rm -rf "$dir"',
    "}",
    "trap cleanup EXIT",
    'test -f "$src"',
    'test -f "$dir/admin"',
    'test -f "$dir/setpw.py"',
    `/bin/python3 "$dir/setpw.py" ${shellQuote(user)} ${shellQuote(account)} "$dir" /usr/syno/etc/www/DSM.json`,
  ].join("\n");
}

/**
 * @param {string} location volume name such as volume2
 */
export function userHomeEnableCommand(location) {
  const loc = homeLocationName(location);
  if (!loc) throw new Error("user home location is empty");
  return `/usr/syno/bin/synowebapi --exec api=SYNO.Core.User.Home method=set version=1 enable=true location=${synoJsonArg(loc)} force=true`;
}

/**
 * @param {object} user
 * @param {ReturnType<typeof parseCollectOutput>} state
 * @param {{ resetPassword?: string }} [opts]
 */
export function planUser(user, state, opts = {}) {
  /** @type {{ kind: string, command: string, detail: string }[]} */
  const actions = [];
  const current = findUser(state, user.name);
  const dsmName = current?.name || user.name;
  if (!current) {
    actions.push({
      kind: "create-user",
      command: `/usr/syno/sbin/synouser --add ${shellQuote(user.name)} '' ${shellQuote(user.description)} 0 ${shellQuote(user.email)} 0`,
      detail: `create user ${user.name}; password set afterward from vault ${user.passwordVaultKey}`,
    });
    actions.push({
      kind: "set-password",
      command: `SYNO.Core.User set password in an HTTPS POST body for ${user.name}`,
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
        command: `/usr/syno/sbin/synouser --modify ${shellQuote(dsmName)} ${shellQuote(desc)} 0 ${shellQuote(email)}`,
        detail: `update listed fields for ${dsmName}`,
      });
    }
    if (opts.resetPassword && sameUserName(opts.resetPassword, user.name)) {
      actions.push({
        kind: "set-password",
        command: `SYNO.Core.User set password in an HTTPS POST body for ${dsmName}`,
        detail: `reset password for ${dsmName} from vault ${user.passwordVaultKey}`,
      });
    }
  }

  for (const group of user.groups) {
    const live = state.groups.get(group);
    if (!live || !live.exists) {
      throw new Error(`group ${group} was not found; refusing to change membership`);
    }
    if (!live.readable) {
      throw new Error(`could not read members of group ${group}; refusing to change membership`);
    }
    if (live.members.length === 0) {
      throw new Error(`group ${group} exists but its member list parsed empty; refusing to change membership`);
    }
    if (!live.members.some((member) => sameUserName(member, user.name))) {
      actions.push({
        kind: "group-add",
        command: `/usr/syno/bin/synowebapi --exec api=SYNO.Core.Group.Member method=change version=1 group=${synoJsonArg(group)} add_member=${synoJsonArg([dsmName])} remove_member=${synoJsonArg([])}`,
        detail: `add ${dsmName} to ${group}; existing members kept`,
      });
    }
  }

  for (const share of user.shares) {
    const live = findShare(state, share.share);
    if (!live) {
      throw new Error(`share ${share.share} was not found; refusing to change permissions`);
    }
    if (!live.permissionsReadable) {
      throw new Error(`could not read permissions for share ${share.share}; refusing to change them`);
    }
    const have = permissionFor(live.permissions, user.name) || "none";
    if (have === share.access) continue;
    const cmds = [];
    if (have === "rw") {
      cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(live.name)} RW - ${shellQuote(dsmName)}`);
    }
    if (have === "ro") {
      cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(live.name)} RO - ${shellQuote(dsmName)}`);
    }
    if (have === "deny") {
      cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(live.name)} NA - ${shellQuote(dsmName)}`);
    }
    const level = share.access === "rw" ? "RW" : "RO";
    cmds.push(`/usr/syno/sbin/synoshare --setuser ${shellQuote(live.name)} ${level} + ${shellQuote(dsmName)}`);
    actions.push({
      kind: "share-perm",
      command: cmds.join(" && "),
      detail: `share ${live.name} ${dsmName} ${have} -> ${share.access}`,
    });
  }

  for (const folder of user.folders) {
    const live = state.acls.get(folder.path) || "";
    if (aclHasDeny(live, user.name)) {
      actions.push({
        kind: "acl-skip",
        command: "",
        detail: `skip allow ACE for ${user.name} on ${folder.path}: a deny ACE for that user is already present`,
      });
      continue;
    }
    if (!aclHasAllow(live, user.name, folder.access)) {
      const ace = aclAce(dsmName, folder.access);
      actions.push({
        kind: "acl-add",
        command: `/usr/syno/bin/synoacltool -add ${shellQuote(folder.path)} ${shellQuote(ace)}`,
        detail: `add allow ACE for ${dsmName} on ${folder.path}`,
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
  const live = findShare(state, share.name);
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
    const loaded = state.nfs.get(live?.name || share.name);
    if (live && (!loaded || !loaded.readable)) {
      throw new Error(`could not read NFS rules for share ${share.name}; refusing to save NFS rules`);
    }
    const current = loaded?.rules || [];
    const merged = mergeNfsRules(current, share.nfs);
    if (merged.conflicts.length) {
      throw new Error(merged.conflicts.join("; "));
    }
    if (merged.changes.length) {
      const payload = JSON.stringify(merged.rules);
      actions.push({
        kind: "nfs-merge",
        command: `/usr/syno/bin/synowebapi --exec api=SYNO.Core.FileServ.NFS.SharePrivilege method=save version=1 share_name=${synoJsonArg(live?.name || share.name)} rule=${shellQuote(payload)}`,
        detail: `${merged.changes.join("; ")}; existing NFS rules kept`,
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
