import { stderr as errout } from "node:process";

import { growRootFilesystemScript } from "hdc/package/qemu-rootfs-resize.mjs";

import {
  composeDir,
  mediaRoot,
  renderArmYaml,
  renderComposeYaml,
  renderEntrypoint,
  renderHandbrakeWrapper,
  renderMakemkvWrapper,
  resolveWebUrl,
} from "./arm-render.mjs";
import { buildNfsMountScript, renderFstabLine } from "./nfs-client-mount.mjs";
import { guestSecretApplyCommand, sshWithStdin } from "./arm-secrets.mjs";

/**
 * @param {string} dir
 * @param {string} yaml
 * @param {string} compose
 * @param {import("./nfs-client-mount.mjs").NfsMount[]} mounts
 * @param {string} media
 */
export function buildInstallScript(dir, yaml, compose, mounts, media) {
  const q = (s) => s.replace(/'/g, `'\\''`);
  const lines = [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive",
    growRootFilesystemScript(),
    buildNfsMountScript(mounts),
    `mkdir -p '${q(media)}/raw' '${q(media)}/transcode' '${q(media)}/completed'`,
    "apt-get install -y -qq ca-certificates curl gnupg python3",
    "if ! command -v docker >/dev/null 2>&1; then",
    "  install -m 0755 -d /etc/apt/keyrings",
    "  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc",
    "  chmod a+r /etc/apt/keyrings/docker.asc",
    '  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo ${VERSION_CODENAME:-$VERSION_ID}) stable" > /etc/apt/sources.list.d/docker.list',
    "  apt-get update -qq",
    "  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin",
    "fi",
    "systemctl enable --now docker",
    "id arm >/dev/null 2>&1 || useradd -m -u 1000 -s /bin/bash arm",
    `mkdir -p '${q(dir)}/home/music' '${q(dir)}/home/logs' '${q(dir)}/home/db' '${q(dir)}/config/hdc-wrappers' '${q(dir)}/bin'`,
    `cat > '${q(dir)}/config/arm.yaml' <<'HDYAML'`,
    yaml.trimEnd(),
    "HDYAML",
    `cat > '${q(dir)}/docker-compose.yml' <<'HDCOMPOSE'`,
    compose.trimEnd(),
    "HDCOMPOSE",
    `cat > '${q(dir)}/bin/HandBrakeCLI' <<'HDHB'`,
    renderHandbrakeWrapper().trimEnd(),
    "HDHB",
    `cat > '${q(dir)}/bin/makemkvcon' <<'HDMKV'`,
    renderMakemkvWrapper().trimEnd(),
    "HDMKV",
    `cat > '${q(dir)}/bin/arm-entrypoint.sh' <<'HDENTRY'`,
    renderEntrypoint().trimEnd(),
    "HDENTRY",
    `chmod 0755 '${q(dir)}/bin/HandBrakeCLI' '${q(dir)}/bin/makemkvcon' '${q(dir)}/bin/arm-entrypoint.sh'`,
    `chown -R 1000:1000 '${q(dir)}/home' '${q(dir)}/config'`,
  ];
  return lines.join("\n");
}

/**
 * @param {string} dir
 */
export function buildComposeUpScript(dir) {
  const q = dir.replace(/'/g, `'\\''`);
  return [
    "set -euo pipefail",
    `cd '${q}'`,
    "docker compose pull",
    "docker compose up -d",
    "docker compose ps",
  ].join("\n");
}

/**
 * Set the ARM admin bcrypt hash from the password file, then remove the file.
 * The script text contains no password.
 * @param {string} dir
 */
export function buildAdminPasswordScript(dir) {
  const q = dir.replace(/'/g, `'\\''`);
  return [
    "set -euo pipefail",
    `test -f '${q}/.admin-password'`,
    `docker cp '${q}/.admin-password' automatic-ripping-machine:/tmp/.admin-password`,
    "docker exec automatic-ripping-machine python3 -c \"import bcrypt; from arm.ui import app, db; from arm.models.user import User; pw=open('/tmp/.admin-password').read().strip().encode(); salt=bcrypt.gensalt(12); hashed=bcrypt.hashpw(pw, salt); ctx=app.app_context(); ctx.push(); user=User.query.filter_by(email='admin').first(); user.password=hashed; user.hash=salt; db.session.commit(); print('admin password updated')\"",
    "docker exec automatic-ripping-machine rm -f /tmp/.admin-password",
    `shred -u '${q}/.admin-password' 2>/dev/null || rm -f '${q}/.admin-password'`,
  ].join("\n");
}

/**
 * @param {import("../../postfix-relay/lib/postfix-relay-configure.mjs").ConfigureExec} exec
 * @param {{ user: string, host: string }} ssh
 * @param {Record<string, unknown>} arm
 * @param {Record<string, unknown>} install
 * @param {import("./nfs-client-mount.mjs").NfsMount[]} mounts
 * @param {{ adminPassword: string, permaKey: string }} secrets
 * @param {string} guestIp
 */
export async function installArmOnHost(exec, ssh, arm, install, mounts, secrets, guestIp) {
  const dir = composeDir(install);
  const media = mediaRoot(install);
  errout.write(`[hdc] arm install: NFS, Docker, and ARM config via ${exec.label}\n`);
  for (const mount of mounts) {
    errout.write(`[hdc] arm install: fstab ${renderFstabLine(mount)}\n`);
  }
  const yaml = renderArmYaml(arm, { webIp: guestIp });
  if (yaml.includes(secrets.adminPassword) || (secrets.permaKey && yaml.includes(secrets.permaKey))) {
    throw new Error("refusing to install: rendered arm.yaml contained a secret");
  }
  const script = buildInstallScript(dir, yaml, renderComposeYaml(arm, install, { guestIp }), mounts, media);
  const installed = exec.run(script, { capture: true });
  if (installed.status !== 0) {
    errout.write(`${installed.stderr || installed.stdout}\n`);
    return { ok: false, message: `install failed (exit ${installed.status})` };
  }
  const applied = await sshWithStdin(ssh, guestSecretApplyCommand(dir), `${secrets.adminPassword}\n${secrets.permaKey}\n`);
  if (applied.status !== 0) {
    errout.write("[hdc] arm install: secret apply failed\n");
    return { ok: false, message: "secret apply failed" };
  }
  const up = exec.run(buildComposeUpScript(dir), { capture: true });
  if (up.status !== 0) {
    errout.write(`${up.stderr || up.stdout}\n`);
    return { ok: false, message: `compose up failed (exit ${up.status})` };
  }
  const pw = exec.run(buildAdminPasswordScript(dir), { capture: true });
  if (pw.status !== 0) {
    errout.write("[hdc] arm install: admin password update failed\n");
    return { ok: false, message: "admin password update failed" };
  }
  errout.write(`[hdc] arm install: completed on ${guestIp}\n`);
  return { ok: true, message: "installed", web_url: resolveWebUrl(guestIp, arm), guest_ip: guestIp };
}

/**
 * @param {string} dir
 */
export function buildComposeDownScript(dir) {
  const q = dir.replace(/'/g, `'\\''`);
  return `set -euo pipefail
if test -f '${q}/docker-compose.yml'; then
  cd '${q}' && docker compose down 2>/dev/null || true
fi`;
}
