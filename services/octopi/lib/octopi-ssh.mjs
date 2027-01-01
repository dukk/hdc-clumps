import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Expand a configured key path. The private key is the public key path without .pub.
 * @param {string} keyPath
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveKeyPaths(keyPath, env = process.env) {
  let expanded = String(keyPath || "").trim();
  const home = env.USERPROFILE || env.HOME || homedir();
  expanded = expanded.replace(/%USERPROFILE%/gi, home).replace(/^~(?=$|[\\/])/, home);
  const publicKey = expanded;
  const privateKey = expanded.toLowerCase().endsWith(".pub") ? expanded.slice(0, -4) : expanded;
  return { publicKey, privateKey };
}

/**
 * SSH argv. Secrets are never placed in argv.
 * @param {{ user: string, host: string, privateKey: string, remote: string }} target
 */
export function sshArgv(target) {
  return [
    "-i",
    target.privateKey,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    `${target.user}@${target.host}`,
    target.remote,
  ];
}

/**
 * Remote command plan for deploy. Passwords travel on stdin, not argv.
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 */
export function deploySshPlan(deployment) {
  const { privateKey } = resolveKeyPaths(deployment.ssh.keyPath);
  const host = deployment.host;
  const user = deployment.ssh.user;
  return {
    probe: sshArgv({ user, host, privateKey, remote: "uname -s" }),
    octoprintBin: `/home/${user}/oprint/bin/octoprint`,
  };
}

/**
 * @param {string} user
 */
export function octoprintCli(user) {
  return `/home/${user}/oprint/bin/octoprint`;
}

export function defaultPublicKeyPath() {
  return join(homedir(), ".ssh", "id_ed25519.pub");
}
