import {
  buildCollectScript,
  normalizeShares,
  normalizeUsers,
  parseCollectOutput,
  passwordApplyScript,
  passwordWriteScript,
  planShare,
  planUser,
  redactSecrets,
  volumeFromSharePath,
} from "./synology-users-shares.mjs";
import { synologyRemoteExec, synologyRemoteExecStdin } from "./synology-ssh.mjs";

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
 * @param {object} opts
 * @param {string} user
 * @param {string} password
 */
function setUserPassword(opts, user, password) {
  const written = synologyRemoteExecStdin(opts.execOpts, passwordWriteScript(), password);
  if (written.status !== 0) {
    throw new Error(`password file write failed for ${user}`);
  }
  const filePath = written.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "";
  const applied = synologyRemoteExec(opts.execOpts, passwordApplyScript(user, filePath));
  if (applied.status !== 0) {
    synologyRemoteExec(opts.execOpts, `rm -f '${filePath.replace(/'/g, "")}'`);
    throw new Error(`password apply failed for ${user}`);
  }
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
  if (resetPassword && !cfg.users.some((u) => u.name === resetPassword)) {
    throw new Error(`--reset-password ${resetPassword} is not a configured user`);
  }

  const shareNames = [...new Set(cfg.users.flatMap((u) => u.shares.map((s) => s.share)))];
  const aclPaths = [...new Set(cfg.users.flatMap((u) => u.folders.map((f) => f.path)))];
  const groupNames = [...new Set(cfg.users.flatMap((u) => u.groups))];
  say(log, `${deployment.systemId}: collecting users, groups, shares, and user home`);
  const state = collectState(
    opts,
    buildCollectScript({ shareNames, aclPaths, groupNames }),
  );
  say(
    log,
    `${deployment.systemId}: user home is ${state.userHomeEnabled ? "on" : "off"}; ${state.users.size} local user(s) listed`,
  );

  /** @type {string[]} */
  const notes = [];
  if (cfg.userHome?.enabled === true && !state.userHomeEnabled) {
    const location =
      typeof cfg.userHome.location === "string" && cfg.userHome.location.trim()
        ? cfg.userHome.location.trim().replace(/^\//, "")
        : "";
    if (!location) {
      throw new Error("user_home.enabled requires user_home.location such as volume1");
    }
    notes.push(`enable user home on ${location}`);
  } else if (cfg.users.some((u) => u.home) && !state.userHomeEnabled && cfg.userHome?.enabled !== true) {
    notes.push("home:true is set, but user home stays off unless user_home.enabled is true");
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
    if (!plan.actions.length) {
      say(log, `${deployment.systemId}: ${plan.user} already matches config`);
      continue;
    }
    for (const action of plan.actions) {
      say(log, `${deployment.systemId}: ${dryRun ? "dry-run " : ""}${action.detail}`);
      say(log, `${deployment.systemId}: ${dryRun ? "would run" : "run"}: ${action.command}`);
    }
  }

  if (dryRun) {
    return { ok: true, dry_run: true, changed: plans.some((p) => p.actions.length) || notes.some((n) => n.startsWith("enable") || n.startsWith("set password")), notes, plans };
  }

  if (cfg.userHome?.enabled === true && !state.userHomeEnabled) {
    const location = String(cfg.userHome.location).trim().replace(/^\//, "");
    const cmd = `/usr/syno/bin/synowebapi --exec api=SYNO.Core.User.Home method=set version=1 enable=true location=${JSON.stringify(JSON.stringify(location))} force=true`;
    say(log, `${deployment.systemId}: enabling user home on ${location}`);
    const r = synologyRemoteExec(opts.execOpts, cmd);
    if (r.status !== 0) throw new Error(`user home enable failed: ${(r.stderr || r.stdout).trim()}`);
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
    for (const action of plan?.actions ?? []) {
      if (action.kind === "set-password") continue;
      const r = synologyRemoteExec(opts.execOpts, action.command);
      if (r.status !== 0) {
        throw new Error(`${action.detail} failed: ${redactSecrets((r.stderr || r.stdout).trim(), secrets)}`);
      }
    }
    const needsPassword = plan?.actions.some((a) => a.kind === "set-password");
    if (needsPassword) {
      const password = String((await vault.getSecret(user.passwordVaultKey, { optional: true })) ?? "");
      if (!password) throw new Error(`vault key ${user.passwordVaultKey} is empty`);
      secrets.push(password);
      say(log, `${deployment.systemId}: setting password for ${user.name} from vault ${user.passwordVaultKey}`);
      setUserPassword(opts, user.name, password);
    }
  }

  const after = collectState(opts, buildCollectScript({ shareNames, aclPaths, groupNames }));
  const remaining = cfg.users.flatMap((user) =>
    planUser(user, after, { resetPassword: undefined }).filter((a) => a.kind !== "set-password"),
  );
  return {
    ok: remaining.length === 0,
    dry_run: false,
    changed: plans.some((p) => p.actions.length),
    remaining: remaining.map((a) => a.detail),
    notes,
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

  const shareNames = [...new Set(["Media", ...cfg.shares.map((s) => s.name)])];
  say(log, `${deployment.systemId}: collecting shares`);
  let state = collectState(opts, buildCollectScript({ shareNames }));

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
      const base = state.shares.get("rips")?.path || (volume ? `${volume}/rips` : "");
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
        const fallback = `/usr/syno/bin/synowebapi --exec api=SYNO.Core.Share method=create version=1 name=${JSON.stringify(JSON.stringify(plan.share))} vol_path=${JSON.stringify(JSON.stringify(plan.volume))} desc=${JSON.stringify(JSON.stringify(share?.description || plan.share))}`;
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
  if (shareNames.length) {
    state = collectState(opts, buildCollectScript({ shareNames }));
  }
  return {
    users: [...state.users.values()],
    groups: [...state.groups.entries()].map(([name, members]) => ({ name, members })),
    shares: [...state.shares.values()].map((share) => ({
      name: share.name,
      path: share.path,
      permissions: [...share.permissions.entries()].map(([name, access]) => ({ name, access })),
    })),
    user_home_enabled: state.userHomeEnabled,
  };
}
