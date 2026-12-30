/**
 * Cluster-wide Proxmox access ensure (`provision.access`).
 * Reads roles, users, and ACLs first. Writes only what is missing or different.
 * Never creates users, never sets passwords, and never removes ACL entries.
 */
import { shellSingleQuote } from "hdc/cli/lib/ssh-host-access.mjs";

import { pveumEnsureRoleCommands } from "./proxmox-api-token-maintain.mjs";
import { isProxmoxConfigObject, loadProxmoxHostsByCluster } from "./proxmox-config.mjs";
import { createDryRunExecGuard } from "./proxmox-maintain-exec.mjs";

export const ACCESS_ROLE_LIST_CMD = "pveum role list --output-format json";
export const ACCESS_USER_LIST_CMD = "pveum user list --output-format json";
export const ACCESS_ACL_LIST_CMD = "pveum acl list --output-format json";
export const ACCESS_VM_LIST_CMD = "pvesh get /cluster/resources --type vm --output-format json";

/** Privilege prefixes this step will not put on a custom role. */
export const ACCESS_REFUSED_PRIVILEGE_PREFIXES = Object.freeze([
  "Permissions.",
  "Sys.",
  "Realm.",
  "User.",
  "Group.",
  "Pool.Allocate",
  "Datastore.Allocate",
]);

const ROLE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const USER_ID_RE = /^[^\s@]+@[^\s@]+$/;
const GROUP_ID_RE = /^[A-Za-z0-9._-]+$/;
const STORAGE_OR_NODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SDN_RE = /^\/sdn(?:\/[A-Za-z0-9._-]+)+$/;
const VM_PATH_RE = /^\/vms\/([1-9][0-9]*)$/;

/**
 * @param {string} role
 */
export function isBuiltinProxmoxRole(role) {
  const id = String(role ?? "");
  return id === "Administrator" || id === "NoAccess" || id.startsWith("PVE");
}

/**
 * @param {string} priv
 */
export function accessPrivilegeRefused(priv) {
  const p = String(priv ?? "");
  return ACCESS_REFUSED_PRIVILEGE_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix));
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
export function privilegeList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((p) => String(p).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * @param {string[]} a
 * @param {string[]} b
 */
export function privilegeSetsEqual(a, b) {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((p, i) => p === right[i]);
}

/**
 * @param {string} path
 * @returns {{ ok: true, path: string, vmid: number | null } | { ok: false, error: string }}
 */
export function validateAccessAclPath(path) {
  const raw = String(path ?? "").trim();
  if (!raw) return { ok: false, error: "ACL path is empty" };
  if (raw === "/" || raw === "/access" || raw.startsWith("/access/")) {
    return { ok: false, error: `ACL path ${JSON.stringify(raw)} is refused for the access step` };
  }
  const vm = raw.match(VM_PATH_RE);
  if (vm) return { ok: true, path: raw, vmid: Number(vm[1]) };
  if (raw.startsWith("/storage/") && STORAGE_OR_NODE_RE.test(raw.slice("/storage/".length))) {
    return { ok: true, path: raw, vmid: null };
  }
  if (raw.startsWith("/pool/") && POOL_RE.test(raw.slice("/pool/".length))) {
    return { ok: true, path: raw, vmid: null };
  }
  if (raw.startsWith("/nodes/") && STORAGE_OR_NODE_RE.test(raw.slice("/nodes/".length))) {
    return { ok: true, path: raw, vmid: null };
  }
  if (SDN_RE.test(raw)) return { ok: true, path: raw, vmid: null };
  return {
    ok: false,
    error: `ACL path ${JSON.stringify(raw)} is not allowed (expected /vms/<id>, /storage/<id>, /pool/<id>, /nodes/<node>, or /sdn/...)`,
  };
}

/**
 * @param {string} role
 * @param {string[]} privs
 * @param {boolean} exists
 */
export function accessRoleWriteCommand(role, privs, exists) {
  const lines = pveumEnsureRoleCommands(role, privs);
  const prefix = exists ? "pveum role modify " : "pveum role add ";
  const hit = lines.find((line) => line.startsWith(prefix));
  if (!hit) {
    throw new Error(`pveumEnsureRoleCommands did not return a ${exists ? "modify" : "add"} command`);
  }
  return hit;
}

/**
 * @param {string} path
 * @param {"users" | "groups"} kind
 * @param {string} id
 * @param {string} role
 * @param {boolean} propagate
 */
export function accessAclModifyCommand(path, kind, id, role, propagate) {
  return (
    `pveum acl modify ${shellSingleQuote(path)} --${kind} ${shellSingleQuote(id)}` +
    ` --roles ${shellSingleQuote(role)} --propagate ${propagate ? 1 : 0}`
  );
}

/**
 * @param {unknown} cfg
 * @returns {{ present: boolean, roles: object[], users: object[], acls: object[], errors: string[] }}
 */
export function accessSpecFromConfig(cfg) {
  /** @type {string[]} */
  const errors = [];
  if (!isProxmoxConfigObject(cfg) || !isProxmoxConfigObject(cfg.provision)) {
    return { present: false, roles: [], users: [], acls: [], errors };
  }
  const block = cfg.provision.access;
  if (block == null) return { present: false, roles: [], users: [], acls: [], errors };
  if (!isProxmoxConfigObject(block)) {
    return { present: true, roles: [], users: [], acls: [], errors: ["provision.access must be an object"] };
  }

  const rolesIn = Array.isArray(block.roles) ? block.roles : [];
  const usersIn = Array.isArray(block.users) ? block.users : [];
  const aclsIn = Array.isArray(block.acls) ? block.acls : [];
  if (block.roles != null && !Array.isArray(block.roles)) errors.push("provision.access.roles must be an array");
  if (block.users != null && !Array.isArray(block.users)) errors.push("provision.access.users must be an array");
  if (block.acls != null && !Array.isArray(block.acls)) errors.push("provision.access.acls must be an array");

  /** @type {{ id: string, privileges: string[] }[]} */
  const roles = [];
  const seenRoles = new Set();
  for (const raw of rolesIn) {
    if (!isProxmoxConfigObject(raw)) {
      errors.push("provision.access.roles entries must be objects");
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const privileges = privilegeList(raw.privileges);
    if (!id || !ROLE_ID_RE.test(id)) {
      errors.push(`role id ${JSON.stringify(raw.id ?? "")} is invalid`);
      continue;
    }
    if (isBuiltinProxmoxRole(id)) {
      errors.push(`refusing to define or modify built-in role ${JSON.stringify(id)}`);
      continue;
    }
    if (!privileges.length) {
      errors.push(`role ${JSON.stringify(id)} needs a non-empty privileges list`);
      continue;
    }
    const refused = privileges.filter((p) => accessPrivilegeRefused(p));
    if (refused.length) {
      errors.push(
        `role ${JSON.stringify(id)} refuses admin privileges: ${refused.join(", ")}`,
      );
      continue;
    }
    if (seenRoles.has(id)) {
      errors.push(`duplicate role ${JSON.stringify(id)}`);
      continue;
    }
    seenRoles.add(id);
    roles.push({ id, privileges });
  }

  /** @type {{ userid: string, manage_user: false, comment: string }[]} */
  const users = [];
  const seenUsers = new Set();
  for (const raw of usersIn) {
    if (!isProxmoxConfigObject(raw)) {
      errors.push("provision.access.users entries must be objects");
      continue;
    }
    const userid = typeof raw.userid === "string" ? raw.userid.trim() : "";
    if (!userid || !USER_ID_RE.test(userid)) {
      errors.push(`userid ${JSON.stringify(raw.userid ?? "")} is invalid`);
      continue;
    }
    if (raw.manage_user !== undefined && raw.manage_user !== false) {
      errors.push(
        `user ${JSON.stringify(userid)}: manage_user must be false (creating users, passwords, and groups is not supported)`,
      );
      continue;
    }
    if (seenUsers.has(userid)) {
      errors.push(`duplicate user ${JSON.stringify(userid)}`);
      continue;
    }
    seenUsers.add(userid);
    users.push({
      userid,
      manage_user: false,
      comment: typeof raw.comment === "string" ? raw.comment : "",
    });
  }

  /** @type {{ path: string, userid: string | null, groupid: string | null, role: string, propagate: boolean, vmid: number | null }[]} */
  const acls = [];
  for (const raw of aclsIn) {
    if (!isProxmoxConfigObject(raw)) {
      errors.push("provision.access.acls entries must be objects");
      continue;
    }
    const pathCheck = validateAccessAclPath(typeof raw.path === "string" ? raw.path : "");
    if (!pathCheck.ok) {
      errors.push(pathCheck.error);
      continue;
    }
    const userid = typeof raw.userid === "string" ? raw.userid.trim() : "";
    const groupid = typeof raw.groupid === "string" ? raw.groupid.trim() : "";
    if (Boolean(userid) === Boolean(groupid)) {
      errors.push(`ACL on ${JSON.stringify(pathCheck.path)} needs exactly one of userid or groupid`);
      continue;
    }
    if (userid && !USER_ID_RE.test(userid)) {
      errors.push(`ACL userid ${JSON.stringify(userid)} is invalid`);
      continue;
    }
    if (groupid && !GROUP_ID_RE.test(groupid)) {
      errors.push(`ACL groupid ${JSON.stringify(groupid)} is invalid`);
      continue;
    }
    const role = typeof raw.role === "string" ? raw.role.trim() : "";
    if (!role || !ROLE_ID_RE.test(role)) {
      errors.push(`ACL role ${JSON.stringify(raw.role ?? "")} is invalid`);
      continue;
    }
    let propagate = true;
    if (raw.propagate !== undefined) {
      if (raw.propagate === true || raw.propagate === 1 || raw.propagate === "1") propagate = true;
      else if (raw.propagate === false || raw.propagate === 0 || raw.propagate === "0") propagate = false;
      else {
        errors.push(`ACL propagate on ${JSON.stringify(pathCheck.path)} must be true or false`);
        continue;
      }
    }
    acls.push({
      path: pathCheck.path,
      userid: userid || null,
      groupid: groupid || null,
      role,
      propagate,
      vmid: pathCheck.vmid,
    });
  }

  return { present: true, roles, users, acls, errors };
}

/**
 * @param {unknown} parsed
 * @param {string} label
 * @returns {Record<string, unknown>[]}
 */
export function parsePveumJsonList(parsed, label) {
  const value = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
  if (!Array.isArray(value)) throw new Error(`${label} did not return a JSON array`);
  return value.filter((row) => row && typeof row === "object");
}

/**
 * @param {boolean | number | string | undefined} value
 */
function propagateFlag(value) {
  return value === true || value === 1 || value === "1";
}

/**
 * Plan role, user, and ACL writes from live state. Does not issue commands.
 * @param {object} spec
 * @param {{ roles: Record<string, unknown>[], users: Record<string, unknown>[], acls: Record<string, unknown>[], vmids?: number[] }} live
 */
export function planAccessChanges(spec, live) {
  /** @type {string[]} */
  const errors = [...(spec.errors ?? [])];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const commands = [];

  const liveRoles = new Map();
  for (const row of live.roles ?? []) {
    const id = typeof row.roleid === "string" ? row.roleid : "";
    if (id) liveRoles.set(id, privilegeList(row.privs));
  }
  const liveUsers = new Set();
  for (const row of live.users ?? []) {
    const id = typeof row.userid === "string" ? row.userid : "";
    if (id) liveUsers.add(id);
  }

  const referenced = new Set(spec.users.map((u) => u.userid));
  for (const acl of spec.acls) {
    if (acl.userid) referenced.add(acl.userid);
  }
  for (const userid of referenced) {
    if (!liveUsers.has(userid)) {
      errors.push(`user ${JSON.stringify(userid)} is not present on the cluster; refusing to create users`);
    }
  }

  const configuredRoles = new Map(spec.roles.map((role) => [role.id, role.privileges]));
  for (const acl of spec.acls) {
    const privileges = configuredRoles.has(acl.role)
      ? configuredRoles.get(acl.role)
      : liveRoles.has(acl.role)
        ? liveRoles.get(acl.role)
        : null;
    if (!privileges) {
      errors.push(
        `ACL role ${JSON.stringify(acl.role)} exists neither in config nor in the live role list`,
      );
      continue;
    }
    const refused = privileges.filter((priv) => accessPrivilegeRefused(priv));
    if (refused.length) {
      errors.push(
        `ACL role ${JSON.stringify(acl.role)} refuses admin privileges: ${refused.join(", ")}`,
      );
    }
  }

  if (errors.length) {
    return { ok: false, errors, warnings, commands: [], unchanged: false };
  }

  for (const role of spec.roles) {
    if (isBuiltinProxmoxRole(role.id)) {
      errors.push(`refusing to define or modify built-in role ${JSON.stringify(role.id)}`);
      continue;
    }
    const current = liveRoles.get(role.id);
    if (!current) {
      commands.push(accessRoleWriteCommand(role.id, role.privileges, false));
    } else if (!privilegeSetsEqual(current, role.privileges)) {
      commands.push(accessRoleWriteCommand(role.id, role.privileges, true));
    }
  }

  const vmids = new Set((live.vmids ?? []).map((n) => Number(n)));
  for (const acl of spec.acls) {
    if (acl.vmid != null && live.vmids && !vmids.has(acl.vmid)) {
      warnings.push(`VM ${acl.vmid} is not in the cluster; granting ${acl.path} anyway`);
    }
    const kind = acl.userid ? "user" : "group";
    const ugid = acl.userid ?? acl.groupid;
    const existing = (live.acls ?? []).find(
      (row) =>
        String(row.path ?? "") === acl.path &&
        String(row.type ?? "") === kind &&
        String(row.ugid ?? "") === ugid &&
        String(row.roleid ?? "") === acl.role,
    );
    if (existing && propagateFlag(existing.propagate) === acl.propagate) continue;
    commands.push(
      accessAclModifyCommand(acl.path, acl.userid ? "users" : "groups", ugid, acl.role, acl.propagate),
    );
  }

  if (errors.length) {
    return { ok: false, errors, warnings, commands: [], unchanged: false };
  }
  return { ok: true, errors, warnings, commands, unchanged: commands.length === 0 };
}

/**
 * First configured member of the cluster, matching other cluster-wide maintain steps.
 * @param {unknown} cfg
 * @returns {{ clusterKey: string, node: string }[]}
 */
export function accessClusterNodes(cfg) {
  const byCluster = loadProxmoxHostsByCluster(cfg, {
    configPath: "",
    configRel: "",
    onSkip: () => {},
  });
  /** @type {{ clusterKey: string, node: string }[]} */
  const out = [];
  for (const [clusterKey, members] of [...byCluster.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const lead = members?.[0];
    if (!lead?.pveNode) continue;
    out.push({ clusterKey, node: lead.pveNode });
  }
  return out;
}

/**
 * @param {{ status: number, stdout: string, stderr: string }} result
 * @param {string} label
 */
function readJsonResult(result, label) {
  if (!result || result.status !== 0) {
    const detail = result?.stderr || result?.stdout || `exit ${result?.status}`;
    throw new Error(`${label} failed: ${String(detail).trim()}`);
  }
  return parsePveumJsonList(String(result.stdout ?? ""), label);
}

/**
 * @param {object} opts
 * @param {unknown} opts.cfg
 * @param {{ run: (node: string, cmd: string) => { status: number, stdout: string, stderr: string } | Promise<{ status: number, stdout: string, stderr: string }> } | null} [opts.exec]
 * @param {boolean} [opts.dryRun]
 * @param {(line: string) => void} opts.log
 * @param {(line: string) => void} [opts.warn]
 */
export async function runProxmoxAccessMaintain(opts) {
  const { cfg, exec = null, dryRun = false, log, warn = log } = opts;
  const spec = accessSpecFromConfig(cfg);
  if (!spec.present) {
    log("access: no provision.access in config — skip.");
    return { ok: true, skipped: true, commands: [], results: [] };
  }
  if (spec.errors.length) {
    for (const err of spec.errors) warn(`access: ${err}`);
    return { ok: false, skipped: false, commands: [], results: [], errors: spec.errors };
  }
  if (!exec) {
    warn("access: no SSH exec — skip.");
    return { ok: false, skipped: true, commands: [], results: [] };
  }

  const targets = accessClusterNodes(cfg);
  if (!targets.length) {
    warn("access: no cluster node to run pveum — skip.");
    return { ok: false, skipped: true, commands: [], results: [] };
  }

  const reader = dryRun ? createDryRunExecGuard(exec) : exec;
  /** @type {string[]} */
  const allCommands = [];
  let ok = true;

  for (const target of targets) {
    log(`access: cluster ${JSON.stringify(target.clusterKey)} on ${target.node}${dryRun ? " [dry-run]" : ""}.`);
    let roles;
    let users;
    let acls;
    let vmids = [];
    try {
      roles = readJsonResult(await Promise.resolve(reader.run(target.node, ACCESS_ROLE_LIST_CMD)), "pveum role list");
      users = readJsonResult(await Promise.resolve(reader.run(target.node, ACCESS_USER_LIST_CMD)), "pveum user list");
      acls = readJsonResult(await Promise.resolve(reader.run(target.node, ACCESS_ACL_LIST_CMD)), "pveum acl list");
      if (spec.acls.some((acl) => acl.vmid != null)) {
        const vms = readJsonResult(await Promise.resolve(reader.run(target.node, ACCESS_VM_LIST_CMD)), "cluster vm list");
        vmids = vms.map((row) => Number(row.vmid)).filter((n) => Number.isFinite(n));
      }
    } catch (e) {
      ok = false;
      warn(`access: ${/** @type {Error} */ (e).message || e}`);
      continue;
    }

    const plan = planAccessChanges(spec, { roles, users, acls, vmids });
    for (const warning of plan.warnings) warn(`access: ${warning}`);
    if (!plan.ok) {
      ok = false;
      for (const err of plan.errors) warn(`access: ${err}`);
      log("access: stopped before any write.");
      continue;
    }
    if (plan.unchanged) {
      log("access: no changes.");
      continue;
    }
    for (const cmd of plan.commands) {
      allCommands.push(cmd);
      if (dryRun) {
        log(`access: dry-run ${cmd}`);
        continue;
      }
      const wrote = await Promise.resolve(exec.run(target.node, cmd));
      if (!wrote || wrote.status !== 0) {
        ok = false;
        warn(`access: command failed: ${cmd}: ${wrote?.stderr || wrote?.status}`);
      } else {
        log(`access: applied ${cmd}`);
      }
    }
  }

  return { ok, skipped: false, commands: allCommands, results: targets };
}
