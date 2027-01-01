import { spawn } from "node:child_process";

import { adminPasswordVaultKey, makemkvPermaVaultKey } from "./arm-render.mjs";

/**
 * Read vault secrets. Logs key names only.
 * The optional MakeMKV key is omitted when the vault entry is absent.
 *
 * @param {{ getSecret: Function, unlock?: Function }} vault
 * @param {Record<string, unknown>} arm
 * @param {(line: string) => void} log
 */
export async function resolveArmSecrets(vault, arm, log) {
  if (typeof vault.unlock === "function") await vault.unlock({});
  const adminKey = adminPasswordVaultKey(arm);
  const adminPassword = String(await vault.getSecret(adminKey, { promptLabel: `vault secret ${adminKey}` })).trim();
  if (!adminPassword) throw new Error(`missing vault ${adminKey}`);
  log(`admin password loaded from vault ${adminKey}`);

  const permaKeyName = makemkvPermaVaultKey(arm);
  let permaKey = "";
  try {
    const raw = await vault.getSecret(permaKeyName, { optional: true, promptLabel: `vault secret ${permaKeyName}` });
    permaKey = typeof raw === "string" ? raw.trim() : "";
  } catch {
    permaKey = "";
  }
  if (permaKey) log(`purchased MakeMKV key loaded from vault ${permaKeyName}`);
  else log(`no vault ${permaKeyName}; ARM will fetch the current MakeMKV beta key on the guest`);
  return { adminPassword, permaKey, adminKey, permaKeyName };
}

/**
 * SSH with secret material on stdin only.
 * @param {{ user: string, host: string }} ssh
 * @param {string} remoteCommand
 * @param {string} stdinText
 */
export function sshWithStdin(ssh, remoteCommand, stdinText) {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", `${ssh.user}@${ssh.host}`, remoteCommand], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status: status ?? 1, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText ?? "");
  });
}

/**
 * Remote command that reads the admin password, and optional purchased key, from stdin.
 * Stdin format: first line password, second line purchased key or empty.
 * The command text itself contains no secret.
 */
export function guestSecretApplyCommand(composeDir) {
  const dir = composeDir.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const py = [
    "import pathlib, sys",
    "raw = sys.stdin.read().splitlines()",
    "password = raw[0] if raw else ''",
    "perma = raw[1] if len(raw) > 1 else ''",
    "if not password:",
    "    raise SystemExit('missing admin password on stdin')",
    `path = pathlib.Path('${dir}/config/arm.yaml')`,
    "text = path.read_text()",
    "if perma:",
    "    lines = []",
    "    replaced = False",
    "    for line in text.splitlines():",
    "        if line.startswith('MAKEMKV_PERMA_KEY:'):",
    "            lines.append('MAKEMKV_PERMA_KEY: ' + repr(perma))",
    "            replaced = True",
    "        else:",
    "            lines.append(line)",
    "    if not replaced:",
    "        lines.append('MAKEMKV_PERMA_KEY: ' + repr(perma))",
    "    path.write_text('\\n'.join(lines) + '\\n')",
    `secret = pathlib.Path('${dir}/.admin-password')`,
    "secret.write_text(password)",
    "secret.chmod(0o600)",
    "print('secrets applied')",
  ].join("\n");
  return `python3 -c ${JSON.stringify(py)}`;
}
