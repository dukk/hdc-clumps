import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { apiUrl, basicAuthHeader, createOctoSession, deployApiPlan, octoRequest, printerProfileBody, settingsPatch } from "./octopi-api.mjs";
import { deploySshPlan, resolveKeyPaths, sshArgv } from "./octopi-ssh.mjs";
import { reuseOrCreateSecret } from "./octopi-vault.mjs";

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
  const admin = await reuseOrCreateSecret(
    vault,
    deployment.octoprint.adminPasswordKey,
    "OctoPrint admin password",
    {
      dryRun,
      log,
      generate: () => randomBytes(24).toString("base64url"),
    },
  );
  const existingKey = await vault.getSecret(deployment.octoprint.apiKeyEnv, { optional: true });
  const apiKeyWouldCreate = !(typeof existingKey === "string" && existingKey.length > 0);
  if (dryRun && apiKeyWouldCreate) log(`dry-run: would create vault key ${deployment.octoprint.apiKeyEnv}`);
  if (dryRun && !apiKeyWouldCreate) log(`reusing vault key ${deployment.octoprint.apiKeyEnv}`);

  const plan = {
    host: deployment.host,
    ssh: deploySshPlan(deployment),
    api: deployApiPlan(deployment),
    vault: {
      admin_password_key: deployment.octoprint.adminPasswordKey,
      admin_password_would_create: admin.wouldCreate,
      api_key: deployment.octoprint.apiKeyEnv,
      api_key_would_create: apiKeyWouldCreate,
    },
  };
  if (dryRun) {
    log("dry-run: no SSH or API calls");
    return { ok: true, dryRun: true, system_id: deployment.systemId, plan };
  }

  const adminPassword = admin.value;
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

  await ensureAdmin(base, deployment, adminPassword, fetchImpl, log);
  const apiKey = await generateAppKey(base, deployment, adminPassword, fetchImpl, log);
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
  if (acl.status === 404) {
    log("access control is already configured");
    return;
  }
  if (!acl.ok && acl.status !== 204) {
    throw new Error(`first-run access control failed: HTTP ${acl.status}`);
  }
  log("access control enabled");
}

async function generateAppKey(base, deployment, adminPassword, fetchImpl, log) {
  const headers = { Authorization: basicAuthHeader(deployment.octoprint.adminUser, adminPassword) };
  const listed = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/plugin/appkeys?app=hdc"),
    headers,
  });
  if (listed.ok && listed.json && typeof listed.json === "object" && listed.json.key && listed.json.key.api_key) {
    log("existing hdc application key is present");
    return String(listed.json.key.api_key);
  }
  const created = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/plugin/appkeys"),
    method: "POST",
    headers,
    body: { command: "generate", app: "hdc", user: deployment.octoprint.adminUser },
  });
  if (!created.ok || !created.json || typeof created.json.api_key !== "string") {
    throw new Error(`application key generate failed: HTTP ${created.status}`);
  }
  log("generated hdc application key");
  return created.json.api_key;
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
    if (!patched.ok) throw new Error(`printer profile update failed: HTTP ${patched.status}`);
    log(`updated printer profile ${profileId}`);
  } else {
    throw new Error(`printer profile read failed: HTTP ${existing.status}`);
  }

  const settings = await octoRequest({
    fetchImpl,
    url: apiUrl(base, "/api/settings"),
    method: "POST",
    headers,
    body: settingsPatch(deployment),
  });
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
