import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCollectScript,
  findShare,
  findUser,
  homeLocationName,
  normalizeShares,
  normalizeUsers,
  parseCollectOutput,
  passwordAdminWriteScript,
  passwordApplyScript,
  passwordCleanupCommand,
  passwordHelperWriteScript,
  passwordLoginDirScript,
  passwordLoginScript,
  passwordPreflightScript,
  passwordWriteScript,
  planShare,
  planUser,
  redactSecrets,
  sameUserName,
  userHomeEnableCommand,
  volumeFromSharePath,
} from "./synology-users-shares.mjs";
import { synologyRemoteExec, synologyRemoteExecStdin, vaultKeysForSynologySshPassword } from "./synology-ssh.mjs";

const passwordHelperSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "synology-dsm-password.py"),
  "utf8",
);

/**
 * @param {string} line
 * @param {(line: string) => void} log
 */
function say(log, line) {
  log(line);
}

/**
 * @param {object} deployment
 */
export function accessConfigFromDeployment(deployment) {
  const users = normalizeUsers(deployment.users);
  const shares = normalizeShares(deployment.shares);
  const userHome = deployment.userHome && typeof deployment.userHome === "object" ? deployment.userHome : null;
  const passwordPolicy =
    deployment.passwordPolicy && typeof deployment.passwordPolicy === "object"
      ? deployment.passwordPolicy
      : null;
  return { users, shares, userHome, passwordPolicy };
}

/**
 * @param {object} opts
 */
function collectState(opts, script) {
  const result = synologyRemoteExec(opts.execOpts, script);
  if (result.status !== 0 && !result.stdout.includes("BEGIN ")) {
    throw new Error(`collect failed: ${(result.stderr || result.stdout || `status ${result.status}`).trim()}`);
  }
  return parseCollectOutput(result.stdout);
}

/**
 * @param {ReturnType<typeof accessConfigFromDeployment>} cfg
 * @param {ReturnType<typeof parseCollectOutput>} state
 */
function homeEnableNeeded(cfg, state) {
  if (state.userHomeEnabled) return false;
  if (cfg.userHome?.enabled === true) return true;
  return cfg.users.some((user) => user.home);
}

/**
 * @param {ReturnType<typeof accessConfigFromDeployment>} cfg
 * @param {ReturnType<typeof parseCollectOutput>} state
 */
function resolveHomeLocation(cfg, state) {
  const configured =
    typeof cfg.userHome?.location === "string" && cfg.userHome.location.trim()
      ? cfg.userHome.location.trim()
      : "";
  if (configured) {
    return { location: homeLocationName(configured), source: "user_home.location", mediaPath: state.mediaPath || "" };
  }
  const mediaPath = state.mediaPath || "";
  const volume = volumeFromSharePath(mediaPath);
  if (!volume) {
    throw new Error("user home is off and the Media share volume was not detected");
  }
  return { location: homeLocationName(volume), source: "Media share volume", mediaPath };
}

/**
 * @param {object} opts
 * @param {string} dirPath
 */
function cleanupPasswordDir(opts, dirPath) {
  try {
    synologyRemoteExec(opts.execOpts, passwordCleanupCommand(dirPath));
  } catch {
    // The path check failed; nothing safe to delete.
  }
}

/**
 * @param {string} stdout
 */
function printedPasswordDir(stdout) {
  return String(stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop() || "";
}

/**
 * @param {object} opts
 * @param {string} user
 * @param {string} password
 * @param {{ created?: boolean }} [info]
 */
function setUserPassword(opts, user, password, info = {}) {
  const secrets = [password, opts.dsmPassword || ""];
  const written = synologyRemoteExecStdin(opts.execOpts, passwordWriteScript(), password);
  if (written.status !== 0) {
    const leftover = printedPasswordDir(written.stdout);
    if (leftover) cleanupPasswordDir(opts, leftover);
    throw new Error(`password file write failed for ${user}`);
  }
  const dirPath = printedPasswordDir(written.stdout);
  let adminWritten;
  try {
    adminWritten = synologyRemoteExecStdin(opts.execOpts, passwordAdminWriteScript(dirPath), opts.dsmPassword || "");
  } catch (e) {
    cleanupPasswordDir(opts, dirPath);
    throw e;
  }
  if (adminWritten.status !== 0) {
    cleanupPasswordDir(opts, dirPath);
    throw new Error(`DSM login password file write failed for ${user}`);
  }
  const helperWritten = synologyRemoteExecStdin(opts.execOpts, passwordHelperWriteScript(dirPath), passwordHelperSource);
  if (helperWritten.status !== 0) {
    cleanupPasswordDir(opts, dirPath);
    throw new Error(`password helper write failed for ${user}`);
  }
  let applied;
  try {
    applied = synologyRemoteExec(
      opts.execOpts,
      passwordApplyScript(user, opts.execOpts.target.user, dirPath),
    );
  } catch (e) {
    cleanupPasswordDir(opts, dirPath);
    throw e;
  }
  if (applied.status !== 0) {
    cleanupPasswordDir(opts, dirPath);
    const detail = redactSecrets((applied.stderr || applied.stdout || "").trim(), secrets);
    if (info.created) {
      throw new Error(
        `password was not set for new user ${user}. The account exists and may have an empty password. Set the password in DSM for ${user}, or rerun maintain --only users --reset-password ${user}. ${detail}`.trim(),
      );
    }
    throw new Error(`password apply failed for ${user}: ${detail}`.trim());
  }
}

/**
 * DSM login uses the SSH account password. Pubkey SSH does not load it, so read the vault.
 * @param {object} opts
 */
async function resolveDsmLoginPassword(opts) {
  const direct = opts.execOpts?.auth?.password;
  if (typeof direct === "string" && direct) return { password: direct, source: "ssh session" };
  const keys = vaultKeysForSynologySshPassword(opts.deployment.systemId);
  for (const key of keys) {
    const stored = String((await opts.vault.getSecret(key, { optional: true })) ?? "");
    if (stored) return { password: stored, source: key };
  }
  throw new Error(`DSM login password is missing; set vault key ${keys[0]}`);
}

/**
 * Noise login plus a read of the SSH account. Runs before any user that needs a password is created.
 * @param {object} opts
 */
function verifyDsmLogin(opts) {
  const account = opts.execOpts.target.user;
  const secrets = [opts.dsmPassword || ""];
  const written = synologyRemoteExecStdin(opts.execOpts, passwordLoginDirScript(), opts.dsmPassword || "");
  if (written.status !== 0) {
    const leftover = printedPasswordDir(written.stdout);
    if (leftover) cleanupPasswordDir(opts, leftover);
    throw new Error("DSM login password file write failed; no user was created");
  }
  const dirPath = printedPasswordDir(written.stdout);
  let helperWritten;
  try {
    helperWritten = synologyRemoteExecStdin(opts.execOpts, passwordHelperWriteScript(dirPath), passwordHelperSource);
  } catch (e) {
    cleanupPasswordDir(opts, dirPath);
    throw e;
  }
  if (helperWritten.status !== 0) {
    cleanupPasswordDir(opts, dirPath);
    throw new Error("password helper write failed; no user was created");
  }
  let checked;
  try {
    checked = synologyRemoteExec(opts.execOpts, passwordLoginScript(account, dirPath));
  } catch (e) {
    cleanupPasswordDir(opts, dirPath);
    throw e;
  }
  if (checked.status !== 0) {
    cleanupPasswordDir(opts, dirPath);
    const detail = redactSecrets((checked.stderr || checked.stdout || "").trim(), secrets);
    throw new Error(`DSM login failed for ${account}; no user was created. ${detail}`.trim());
  }
}

/**
 * @param {string[]} names
 * @param {ReturnType<typeof parseCollectOutput>} state
 */
function resolveShareNames(names, state) {
  return [...new Set(names.map((name) => findShare(state, name)?.name || name))];
}

/**
 * @param {object} opts
 */
export async function runSynologyUsersMaintain(opts) {
  const { deployment, dryRun, resetPassword, log, vault } = opts;
  const cfg = accessConfigFromDeployment(deployment);
  if (!cfg.users.length) {
    throw new Error(`${deployment.systemId}: users[] is empty`);
  }
  if (resetPassword && !cfg.users.some((u) => sameUserName(u.name, resetPassword))) {
    throw new Error(`--reset-password ${resetPassword} is not a configured user`);
  }

  const configuredShares = [...new Set(cfg.users.flatMap((u) => u.shares.map((s) => s.share)))];
  const aclPaths = [...new Set(cfg.users.flatMap((u) => u.folders.map((f) => f.path)))];
  const groupNames = [...new Set(cfg.users.flatMap((u) => u.groups))];
  say(log, `${deployment.systemId}: collecting users, groups, shares, and user home`);
  let state = collectState(opts, buildCollectScript({ aclPaths, groupNames }));
  const shareNames = resolveShareNames(configuredShares, state);
  if (shareNames.length) {
    state = collectState(opts, buildCollectScript({ shareNames, aclPaths, groupNames }));
  }
  say(
    log,
    `${deployment.systemId}: user home is ${state.userHomeEnabled ? "on" : "off"}; ${state.users.size} local user(s) listed`,
  );

  /** @type {string[]} */
  const notes = [];
  let homePlan = null;
  if (homeEnableNeeded(cfg, state)) {
    homePlan = resolveHomeLocation(cfg, state);
    notes.push(
      `enable user home on ${homePlan.location} (${homePlan.source}${homePlan.mediaPath ? `; Media path ${homePlan.mediaPath}` : ""})`,
    );
    say(
      log,
      `${deployment.systemId}: user home location ${homePlan.location} from ${homePlan.source}${homePlan.mediaPath ? `; detected Media share path ${homePlan.mediaPath}` : ""}`,
    );
  }

  if (cfg.passwordPolicy && typeof cfg.passwordPolicy.force_change_after_admin_reset === "boolean") {
    const want = cfg.passwordPolicy.force_change_after_admin_reset;
    if (state.forceChangeAfterAdminReset !== want) {
      notes.push(`set password_policy.force_change_after_admin_reset=${want}`);
    }
  } else {
    notes.push("password policy left unchanged");
  }

  for (const user of cfg.users) {
    if (user.mustChangePasswordSet) {
      notes.push(
        `${user.name}: DSM has no documented per-user must-change flag; must_change_password is not applied per user`,
      );
    }
  }

  /** @type {{ user: string, actions: ReturnType<typeof planUser> }[]} */
  const plans = cfg.users.map((user) => ({
    user: user.name,
    actions: planUser(user, state, { resetPassword }),
  }));

  for (const note of notes) say(log, `${deployment.systemId}: ${note}`);
  for (const plan of plans) {
    const pending = plan.actions.filter((a) => a.kind !== "acl-skip");
    if (!pending.length && !plan.actions.length) {
      say(log, `${deployment.systemId}: ${plan.user} already matches config`);
    }
    for (const action of plan.actions) {
      if (action.kind === "acl-skip") {
        say(log, `${deployment.systemId}: WARN ${action.detail}`);
        continue;
      }
      say(log, `${deployment.systemId}: ${dryRun ? "dry-run " : ""}${action.detail}`);
      say(log, `${deployment.systemId}: ${dryRun ? "would run" : "run"}: ${action.command}`);
    }
  }
  if (homePlan) {
    const cmd = userHomeEnableCommand(homePlan.location);
    say(log, `${deployment.systemId}: ${dryRun ? "dry-run enable" : "enable"} user home on ${homePlan.location}`);
    say(log, `${deployment.systemId}: ${dryRun ? "would run" : "run"}: ${cmd}`);
  }

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      changed: plans.some((p) => p.actions.some((a) => a.kind !== "acl-skip")) || Boolean(homePlan) || notes.some((n) => n.startsWith("set password")),
      notes,
      plans,
      user_home_location: homePlan?.location || null,
    };
  }

  const needsAnyPassword = plans.some((p) => p.actions.some((a) => a.kind === "set-password"));
  if (needsAnyPassword) {
    const login = await resolveDsmLoginPassword(opts);
    opts.dsmPassword = login.password;
    say(log, `${deployment.systemId}: DSM login password source ${login.source}`);
    const preflight = synologyRemoteExec(opts.execOpts, passwordPreflightScript());
    if (preflight.status !== 0) {
      throw new Error(
        `password step cannot run on the NAS (python3 and DSM.json are required); no user was created: ${(preflight.stderr || preflight.stdout).trim()}`,
      );
    }
    say(log, `${deployment.systemId}: verifying DSM login for ${opts.execOpts.target.user} before any user that needs a password is created`);
    verifyDsmLogin(opts);
    say(log, `${deployment.systemId}: DSM login verified for ${opts.execOpts.target.user}`);
  }

  if (homePlan) {
    const cmd = userHomeEnableCommand(homePlan.location);
    say(log, `${deployment.systemId}: enabling user home on ${homePlan.location}`);
    const r = synologyRemoteExec(opts.execOpts, cmd);
    const body = `${r.stdout || ""}\n${r.stderr || ""}`;
    if (r.status !== 0 || !/"success"\s*:\s*true/.test(body)) {
      throw new Error(`user home enable failed: ${body.trim()}`);
    }
    let enabled = false;
    for (let i = 0; i < 15; i++) {
      const home = collectState(opts, buildCollectScript({}));
      if (home.userHomeEnabled) {
        enabled = true;
        break;
      }
      synologyRemoteExec(opts.execOpts, "sleep 2");
    }
    if (!enabled) throw new Error("user home enable did not turn the service on");
  }

  if (cfg.passwordPolicy && typeof cfg.passwordPolicy.force_change_after_admin_reset === "boolean") {
    const want = cfg.passwordPolicy.force_change_after_admin_reset;
    if (state.forceChangeAfterAdminReset !== want) {
      const cmd = `/usr/syno/bin/synowebapi --exec api=SYNO.Core.User.PasswordPolicy method=set version=1 password_must_change=${want ? "true" : "false"}`;
      say(log, `${deployment.systemId}: applying password policy force_change_after_admin_reset=${want}`);
      const r = synologyRemoteExec(opts.execOpts, cmd);
      if (r.status !== 0) throw new Error(`password policy set failed: ${(r.stderr || r.stdout).trim()}`);
    }
  }

  /** @type {string[]} */
  const secrets = [];
  for (const user of cfg.users) {
    const plan = plans.find((p) => p.user === user.name);
    const needsPassword = plan?.actions.some((a) => a.kind === "set-password");
    const creating = plan?.actions.some((a) => a.kind === "create-user");
    let password = "";
    if (needsPassword) {
      password = String((await vault.getSecret(user.passwordVaultKey, { optional: true })) ?? "");
      if (!password) {
        throw new Error(
          creating
            ? `vault key ${user.passwordVaultKey} is empty; user ${user.name} was not created`
            : `vault key ${user.passwordVaultKey} is empty`,
        );
      }
      secrets.push(password);
    }
    for (const action of plan?.actions ?? []) {
      if (action.kind === "set-password" || action.kind === "acl-skip") continue;
      const r = synologyRemoteExec(opts.execOpts, action.command);
      if (r.status !== 0) {
        throw new Error(`${action.detail} failed: ${redactSecrets((r.stderr || r.stdout).trim(), secrets)}`);
      }
    }
    if (needsPassword) {
      say(log, `${deployment.systemId}: setting password for ${user.name} from vault ${user.passwordVaultKey}`);
      setUserPassword(opts, findUser(state, user.name)?.name || user.name, password, { created: Boolean(creating) });
    }
  }

  const after = collectState(
    opts,
    buildCollectScript({ shareNames: resolveShareNames(configuredShares, state), aclPaths, groupNames }),
  );
  const remaining = cfg.users.flatMap((user) =>
    planUser(user, after, { resetPassword: undefined }).filter((a) => a.kind !== "set-password" && a.kind !== "acl-skip"),
  );
  const homeStillOff = homeEnableNeeded(cfg, after);
  return {
    ok: remaining.length === 0 && !homeStillOff,
    dry_run: false,
    changed: plans.some((p) => p.actions.some((a) => a.kind !== "acl-skip")) || Boolean(homePlan),
    remaining: [
      ...remaining.map((a) => a.detail),
      ...(homeStillOff ? ["user home is still off"] : []),
    ],
    notes,
    user_home_location: homePlan?.location || null,
  };
}

/**
 * @param {object} opts
 */
export async function runSynologySharesMaintain(opts) {
  const { deployment, dryRun, log } = opts;
  const cfg = accessConfigFromDeployment(deployment);
  if (!cfg.shares.length) {
    throw new Error(`${deployment.systemId}: shares[] is empty`);
  }

  const configuredShares = [...new Set(["Media", ...cfg.shares.map((s) => s.name)])];
  say(log, `${deployment.systemId}: collecting shares`);
  let state = collectState(opts, buildCollectScript({}));
  const shareNames = resolveShareNames(configuredShares, state);
  state = collectState(opts, buildCollectScript({ shareNames }));

  const needsDetect = cfg.shares.some((s) => !s.volume);
  let detectedPath = state.mediaPath;
  let detectedVolume = volumeFromSharePath(detectedPath || "");
  if (needsDetect) {
    if (!detectedPath || !detectedVolume) {
      const got = synologyRemoteExec(opts.execOpts, "/usr/syno/sbin/synoshare --get Media");
      detectedPath = parseMedia(got.stdout);
      detectedVolume = volumeFromSharePath(detectedPath || "");
    }
    say(log, `${deployment.systemId}: detected Media share path: ${detectedPath || "(none)"}`);
    if (!detectedVolume) {
      throw new Error("could not detect the volume that hosts the Media share");
    }
    say(log, `${deployment.systemId}: shares without volume will use ${detectedVolume}`);
  }

  const dirPaths = cfg.shares
    .filter((s) => s.name === "rips")
    .flatMap((s) => {
      const volume = s.volume || detectedVolume || "";
      const base = findShare(state, "rips")?.path || (volume ? `${volume}/rips` : "");
      if (!base) return [];
      return ["arm/raw", "arm/transcode", "arm/completed"].map((sub) => `${base}/${sub}`);
    });
  if (dirPaths.length) {
    state = collectState(opts, buildCollectScript({ shareNames, dirPaths }));
    if (!state.mediaPath && detectedPath) state.mediaPath = detectedPath;
  }

  const plans = cfg.shares.map((share) => ({
    share: share.name,
    ...planShare(share, state, { detectedVolume: detectedVolume || "", detectedPath }),
  }));

  for (const plan of plans) {
    if (!plan.actions.length) {
      say(log, `${deployment.systemId}: share ${plan.share} already matches config`);
      continue;
    }
    for (const action of plan.actions) {
      say(log, `${deployment.systemId}: ${dryRun ? "dry-run " : ""}${action.detail}`);
      say(log, `${deployment.systemId}: ${dryRun ? "would run" : "run"}: ${action.command}`);
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      detected_media_path: detectedPath || null,
      detected_volume: detectedVolume || null,
      changed: plans.some((p) => p.actions.length),
      plans,
    };
  }

  for (const plan of plans) {
    for (const action of plan.actions) {
      let r = synologyRemoteExec(opts.execOpts, action.command);
      if (r.status !== 0 && action.kind === "create-share") {
        say(log, `${deployment.systemId}: synoshare --add failed; trying SYNO.Core.Share create`);
        const share = cfg.shares.find((s) => s.name === plan.share);
        const fallback = `/usr/syno/bin/synowebapi --exec api=SYNO.Core.Share method=create version=1 name=${shellQuoteJson(plan.share)} vol_path=${shellQuoteJson(plan.volume)} desc=${shellQuoteJson(share?.description || plan.share)}`;
        r = synologyRemoteExec(opts.execOpts, fallback);
      }
      if (r.status !== 0) {
        throw new Error(`${action.detail} failed: ${(r.stderr || r.stdout).trim()}`);
      }
    }
  }

  state = collectState(opts, buildCollectScript({ shareNames, dirPaths }));
  const remaining = cfg.shares.flatMap(
    (share) => planShare(share, state, { detectedVolume: detectedVolume || "" }).actions,
  );
  return {
    ok: remaining.length === 0,
    dry_run: false,
    detected_media_path: detectedPath || null,
    detected_volume: detectedVolume || null,
    changed: plans.some((p) => p.actions.length),
    remaining: remaining.map((a) => a.detail),
  };
}

/**
 * @param {string} value
 */
function shellQuoteJson(value) {
  return `'${JSON.stringify(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {string} text
 */
function parseMedia(text) {
  const m = String(text || "").match(/Path:\s*\[?(\/volume[^\]\s]+)/i);
  return m ? m[1] : "";
}

/**
 * @param {object} opts
 */
export function querySynologyUsers(opts) {
  let state = collectState(opts, buildCollectScript({ shareNames: opts.shareNames ?? [] }));
  const shareNames = [...state.shares.keys()];
  const groupNames = [...state.groups.keys()];
  if (shareNames.length || groupNames.length) {
    state = collectState(opts, buildCollectScript({ shareNames, groupNames }));
  }
  return {
    users: [...state.users.values()],
    groups: [...state.groups.entries()].map(([name, group]) => ({
      name,
      members: group.readable ? group.members : null,
    })),
    shares: [...state.shares.values()].map((share) => ({
      name: share.name,
      path: share.path,
      permissions: share.permissionsReadable
        ? [...share.permissions.entries()].map(([name, access]) => ({ name, access }))
        : null,
    })),
    user_home_enabled: state.userHomeEnabled,
  };
}
