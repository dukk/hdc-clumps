import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { apiUrl, createOctoSession, deployApiPlan, octoRequest, printerProfileBody, settingsPatch } from "./octopi-api.mjs";
import { deploySshPlan, resolveKeyPaths, sshArgv } from "./octopi-ssh.mjs";
import { readExistingSecret, reuseOrCreateSecret } from "./octopi-vault.mjs";

/**
 * @param {string[]} argv
 * @param {string} [input]
 */
function runSsh(argv, input) {
  return spawnSync("ssh", argv, { encoding: "utf8", input: input ?? "", timeout: 30000 });
}

/**
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 */
export function baseUrl(deployment) {
  return `http://${deployment.host}`;
}

/**
 * @param {object} opts
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} opts.deployment
 * @param {{ getSecret: Function, setSecretConfirmed?: Function }} opts.vault
 * @param {(line: string) => void} opts.log
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {boolean} opts.dryRun
 */
export async function deployOctopi(opts) {
  const { deployment, vault, log, dryRun } = opts;
  const rawFetch = opts.fetchImpl ?? fetch;
  const session = createOctoSession(baseUrl(deployment), rawFetch);
  const fetchImpl = session.wrap(rawFetch);
  const existingAdmin = await vault.getSecret(deployment.octoprint.adminPasswordKey, { optional: true });
  const adminWouldCreate = !(typeof existingAdmin === "string" && existingAdmin.length > 0);
  const existingKey = await vault.getSecret(deployment.octoprint.apiKeyEnv, { optional: true });
  const apiKeyWouldCreate = !(typeof existingKey === "string" && existingKey.length > 0);
  if (dryRun && adminWouldCreate) log(`dry-run: would create vault key ${deployment.octoprint.adminPasswordKey}`);
  if (dryRun && !adminWouldCreate) log(`reusing vault key ${deployment.octoprint.adminPasswordKey}`);
  if (dryRun && apiKeyWouldCreate) log(`dry-run: would create vault key ${deployment.octoprint.apiKeyEnv}`);
  if (dryRun && !apiKeyWouldCreate) log(`reusing vault key ${deployment.octoprint.apiKeyEnv}`);

  const plan = {
    host: deployment.host,
    ssh: deploySshPlan(deployment),
    api: deployApiPlan(deployment),
    vault: {
      admin_password_key: deployment.octoprint.adminPasswordKey,
      admin_password_would_create: adminWouldCreate,
      api_key: deployment.octoprint.apiKeyEnv,
      api_key_would_create: apiKeyWouldCreate,
    },
  };
  if (dryRun) {
    log("dry-run: no SSH or API calls");
    return { ok: true, dryRun: true, system_id: deployment.systemId, plan };
  }

  const base = baseUrl(deployment);

  const version = await waitForVersion(base, fetchImpl, log);
  log(`OctoPrint ${version.server || version.text || "reachable"}`);
  await session.refresh();
  log("fetched OctoPrint CSRF cookie");

  if (existingKey) {
    const probe = await octoRequest({
      fetchImpl,
      url: apiUrl(base, "/api/version"),
      headers: { "X-Api-Key": existingKey },
    });
    if (probe.ok) {
      log(`reusing vault key ${deployment.octoprint.apiKeyEnv}`);
      await applySettings(base, existingKey, deployment, fetchImpl, log);
      return { ok: true, system_id: deployment.systemId, api_key: deployment.octoprint.apiKeyEnv, reused: true, version };
    }
    log(`stored key ${deployment.octoprint.apiKeyEnv} was rejected; requesting a new application key`);
  }

  const setup = await probeFirstRun(base, fetchImpl, log);
  let alreadyConfigured = setup.firstRun === false;
  let adminPassword = "";
  let createdAdminPassword = false;

  if (alreadyConfigured) {
    log("OctoPrint first-run is already done; skipping admin creation");
    adminPassword = await readExistingSecret(
      vault,
      deployment.octoprint.adminPasswordKey,
      "OctoPrint admin password",
    );
  } else {
    const admin = await reuseOrCreateSecret(
      vault,
      deployment.octoprint.adminPasswordKey,
      "OctoPrint admin password",
      {
        dryRun: false,
        log,
        generate: () => randomBytes(24).toString("base64url"),
      },
    );
    adminPassword = admin.value;
    createdAdminPassword = admin.created;
    const acl = await ensureAdmin(base, deployment, adminPassword, fetchImpl, log);
    if (acl.alreadyConfigured) {
      alreadyConfigured = true;
      if (createdAdminPassword) {
        throw new Error(
          `OctoPrint first-run is already done. Deploy does not keep a generated admin password in that case. Put the configured admin password in vault key ${deployment.octoprint.adminPasswordKey}. If the key was recently added, run \`bw sync\`.`,
        );
      }
      adminPassword = await readExistingSecret(
        vault,
        deployment.octoprint.adminPasswordKey,
        "OctoPrint admin password",
      );
    }
  }

  await loginAdmin(base, deployment, adminPassword, fetchImpl, log);
  const apiKey = await generateAppKey(base, deployment, fetchImpl, log);
  if (typeof vault.setSecretConfirmed !== "function") {
    throw new Error("hdc needs updating: storing the application key requires setSecretConfirmed");
  }
  await vault.setSecretConfirmed(deployment.octoprint.apiKeyEnv, apiKey);
  log(`stored application key in vault as ${deployment.octoprint.apiKeyEnv}`);
  await applySettings(base, apiKey, deployment, fetchImpl, log);
  return { ok: true, system_id: deployment.systemId, api_key: deployment.octoprint.apiKeyEnv, reused: false, version };
}

async function waitForVersion(base, fetchImpl, log) {
  let last = "not reached";
  for (let i = 0; i < 30; i++) {
    try {
      const result = await octoRequest({ fetchImpl, url: apiUrl(base, "/api/version") });
      if (result.status === 200 || result.status === 403) {
        return result.json && typeof result.json === "object" ? result.json : { status: result.status };
      }
      last = `HTTP ${result.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    log(`waiting for OctoPrint (${last})`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`OctoPrint did not answer /api/version: ${last}`);
}

/**
 * @param {unknown} json
 */
function firstRunFlag(json) {
  if (!json || typeof json !== "object") return null;
  const row = /** @type {Record<string, unknown>} */ (json);
  if (typeof row.firstRun === "boolean") return row.firstRun;
  if (row.setup && typeof row.setup === "object" && typeof /** @type {Record<string, unknown>} */ (row.setup).firstRun === "boolean") {
    return /** @type {Record<string, unknown>} */ (row.setup).firstRun;
  }
  return null;
}

async function probeFirstRun(base, fetchImpl, log) {
  const settings = await octoRequest({ fetchImpl, url: apiUrl(base, "/api/settings") });
  const settingsFlag = firstRunFlag(settings.json);
  if (settingsFlag === false) {
    log("OctoPrint settings report firstRun false");
    return { firstRun: false, source: "settings" };
  }
  if (settingsFlag === true) {
    log("OctoPrint settings report firstRun true");
    return { firstRun: true, source: "settings" };
  }

  const server = await octoRequest({ fetchImpl, url: apiUrl(base, "/api/server") });
  const serverFlag = firstRunFlag(server.json);
  if (serverFlag === false || serverFlag === true) {
    log(`OctoPrint server reports firstRun ${serverFlag}`);
    return { firstRun: serverFlag, source: "server" };
  }

  const login = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/login"),
    method: "POST",
    body: { passive: true },
  });
  const loginFlag = firstRunFlag(login.json);
  if (loginFlag === false || loginFlag === true) {
    log(`OctoPrint login reports firstRun ${loginFlag}`);
    return { firstRun: loginFlag, source: "login" };
  }

  if (settings.status === 403) {
    log("OctoPrint settings returned 403; treating first-run as already done");
    return { firstRun: false, source: "settings-403" };
  }
  if (settings.ok) {
    log("OctoPrint settings are readable without a key; first-run is still open");
    return { firstRun: true, source: "settings-open" };
  }
  log(`OctoPrint first-run state is unknown (settings HTTP ${settings.status})`);
  return { firstRun: null, source: "unknown" };
}

async function ensureAdmin(base, deployment, adminPassword, fetchImpl, log) {
  const acl = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/plugin/corewizard/acl"),
    method: "POST",
    body: {
      user: deployment.octoprint.adminUser,
      pass1: adminPassword,
      pass2: adminPassword,
    },
  });
  if (acl.status === 404 || acl.status === 403) {
    log("access control is already configured");
    return { alreadyConfigured: true };
  }
  if (!acl.ok && acl.status !== 204) {
    throw new Error(`first-run access control failed: HTTP ${acl.status}`);
  }
  log("access control enabled");
  return { alreadyConfigured: false };
}

async function loginAdmin(base, deployment, adminPassword, fetchImpl, log) {
  const user = deployment.octoprint.adminUser;
  const login = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/login"),
    method: "POST",
    body: { user, pass: adminPassword, remember: false },
  });
  if (login.status === 403) {
    throw new Error(`OctoPrint login failed for user ${user} (HTTP 403)`);
  }
  if (!login.ok) {
    throw new Error(`OctoPrint login failed for user ${user} (HTTP ${login.status})`);
  }
  const admin = login.json && typeof login.json === "object" ? login.json.admin : undefined;
  if (admin === false) {
    throw new Error(
      `OctoPrint user ${user} is not an admin. Deploy needs SETTINGS/admin for application keys and settings writes. Stopping before settings writes.`,
    );
  }
  log(`logged in as OctoPrint user ${user}`);
}

async function generateAppKey(base, deployment, fetchImpl, log) {
  const user = deployment.octoprint.adminUser;
  const listed = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/plugin/appkeys?app=hdc"),
  });
  if (listed.status === 403) {
    throw new Error(
      `OctoPrint user ${user} cannot read the hdc application key (HTTP 403). The user needs permission to manage application keys. Stopping before settings writes.`,
    );
  }
  if (listed.ok && listed.json && typeof listed.json === "object" && listed.json.key && listed.json.key.api_key) {
    log("existing hdc application key is present");
    return String(listed.json.key.api_key);
  }
  const created = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/plugin/appkeys"),
    method: "POST",
    body: { command: "generate", app: "hdc", user },
  });
  if (created.status === 403) {
    throw new Error(
      `OctoPrint user ${user} cannot create the hdc application key (HTTP 403). The user needs permission to manage application keys. Stopping before settings writes.`,
    );
  }
  if (!created.ok || !created.json || typeof created.json.api_key !== "string") {
    throw new Error(`application key generate failed: HTTP ${created.status}`);
  }
  log("generated hdc application key");
  return created.json.api_key;
}

/**
 * @param {string} action
 * @param {number} status
 */
function rightsError(action, status) {
  return new Error(
    `${action} failed: HTTP ${status}. The API key lacks rights for settings writes and needs SETTINGS/admin permission.`,
  );
}

async function applySettings(base, apiKey, deployment, fetchImpl, log) {
  const headers = { "X-Api-Key": apiKey };
  const profileId = deployment.octoprint.printerProfile.id;
  const existing = await octoRequest({
    fetchImpl,
    url: apiUrl(base, `/api/printerprofiles/${encodeURIComponent(profileId)}`),
    headers,
  });
  if (existing.status === 404) {
    const created = await octoRequest({
      fetchImpl,
      url: apiUrl(base, "/api/printerprofiles"),
      method: "POST",
      headers,
      body: printerProfileBody(deployment),
    });
    if (created.status === 403) throw rightsError("printer profile create", created.status);
    if (!created.ok) throw new Error(`printer profile create failed: HTTP ${created.status}`);
    log(`created printer profile ${profileId}`);
  } else if (existing.ok) {
    const patched = await octoRequest({
      fetchImpl,
      url: apiUrl(base, `/api/printerprofiles/${encodeURIComponent(profileId)}`),
      method: "PATCH",
      headers,
      body: printerProfileBody(deployment),
    });
    if (patched.status === 403) throw rightsError("printer profile update", patched.status);
    if (!patched.ok) throw new Error(`printer profile update failed: HTTP ${patched.status}`);
    log(`updated printer profile ${profileId}`);
  } else {
    if (existing.status === 403) throw rightsError("printer profile read", existing.status);
    throw new Error(`printer profile read failed: HTTP ${existing.status}`);
  }

  const settings = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/settings"),
    method: "POST",
    headers,
    body: settingsPatch(deployment),
  });
  if (settings.status === 403) throw rightsError("settings update", settings.status);
  if (!settings.ok) throw new Error(`settings update failed: HTTP ${settings.status}`);
  log("saved serial, webcam, tracking, and connectivity settings");

  const wizard = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/setup/wizard"),
    method: "POST",
    headers,
    body: { handled: ["corewizard"] },
  });
  if (!wizard.ok && wizard.status !== 204) {
    throw new Error(`wizard finish failed: HTTP ${wizard.status}`);
  }
  log("first-run wizard marked handled");
}

/**
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 * @param {string} remote
 */
export function sshProbe(deployment, remote) {
  const { privateKey } = resolveKeyPaths(deployment.ssh.keyPath);
  return sshArgv({ user: deployment.ssh.user, host: deployment.host, privateKey, remote });
}

export { runSsh };
