import { stderr as errout } from "node:process";

import { pctExec } from "hdc/package/pve-pct-remote.mjs";
import { waitForCt } from "../../ollama/lib/ollama-install.mjs";
import {
  compareVersions,
  normalizeReleaseTag,
  resolveReleaseTarget,
} from "./uptime-kuma-release.mjs";
import { CHROMIUM_SYMLINK_SHELL, sshRunAsUser } from "./uptime-kuma-install.mjs";

/**
 * @param {string} tag
 * @param {string} tarballUrl
 */
export function buildUpgradeScript(tag, tarballUrl) {
  const escapedUrl = tarballUrl.replace(/'/g, `'\\''`);
  const escapedTag = tag.replace(/'/g, `'\\''`);
  return [
    "set -euo pipefail",
    "if [ ! -d /opt/uptime-kuma ]; then",
    "  echo 'No Uptime Kuma installation found' >&2",
    "  exit 1",
    "fi",
    "systemctl stop uptime-kuma",
    `curl -fL# -o /tmp/uptime-kuma-${escapedTag}.tar.gz '${escapedUrl}'`,
    "DATA_BAK=$(mktemp -d /tmp/uptime-kuma-data.XXXXXX)",
    "if [ -d /opt/uptime-kuma/data ]; then cp -a /opt/uptime-kuma/data \"$DATA_BAK/data\"; fi",
    "rm -rf /opt/uptime-kuma/* /opt/uptime-kuma/.[!.]* 2>/dev/null || true",
    `tar -xzf /tmp/uptime-kuma-${escapedTag}.tar.gz -C /opt/uptime-kuma --strip-components=1`,
    `rm -f /tmp/uptime-kuma-${escapedTag}.tar.gz`,
    "if [ -d \"$DATA_BAK/data\" ]; then rm -rf /opt/uptime-kuma/data; mv \"$DATA_BAK/data\" /opt/uptime-kuma/data; fi",
    "rm -rf \"$DATA_BAK\"",
    "cd /opt/uptime-kuma",
    "npm install --omit=dev",
    "npm run download-dist",
    ...CHROMIUM_SYMLINK_SHELL,
    `echo '${escapedTag}' > /opt/uptime-kuma/.hdc-release-tag`,
    "systemctl start uptime-kuma",
    "systemctl is-active --quiet uptime-kuma",
  ].join("\n");
}

export function buildHealthCheckScript() {
  return [
    "set -euo pipefail",
    "systemctl restart uptime-kuma",
    "systemctl is-active --quiet uptime-kuma",
  ].join("\n");
}

export function buildHealthVerifyScript() {
  return [
    "set -euo pipefail",
    "systemctl is-active --quiet uptime-kuma",
  ].join("\n");
}

/**
 * @param {{ skipUpgrade?: boolean; dryRun?: boolean }} [opts]
 */
function dryRunRequested(opts) {
  return opts?.dryRun === true;
}

/**
 * @param {string | null} current
 * @param {string} targetTag
 */
function dryRunUpgradePreview(current, targetTag) {
  const behind = !current || compareVersions(current, targetTag) < 0;
  const message = behind
    ? `dry-run: would upgrade ${current ?? "unknown"} → ${targetTag} (no stop, download, install, or restart)`
    : `dry-run: already at ${current} (target ${targetTag}); would restart uptime-kuma on a live run`;
  errout.write(`[hdc] uptime-kuma maintain: ${message}\n`);
  return {
    ok: true,
    dry_run: true,
    message,
    upgraded: false,
    installed: current,
    target: targetTag,
    would_upgrade: behind,
    would_restart: !behind,
  };
}

/**
 * @param {string} user
 * @param {string} pveHost
 * @param {number} vmid
 * @param {Record<string, unknown>} uptimeKuma
 * @param {{ skipUpgrade?: boolean; dryRun?: boolean; io?: Record<string, unknown> }} [opts]
 */
export async function maintainUptimeKumaInCt(user, pveHost, vmid, uptimeKuma, opts = {}) {
  const io = opts.io && typeof opts.io === "object" ? opts.io : {};
  const exec = typeof io.pctExec === "function" ? io.pctExec : pctExec;
  const wait = typeof io.waitForCt === "function" ? io.waitForCt : waitForCt;
  const resolveRelease =
    typeof io.resolveReleaseTarget === "function" ? io.resolveReleaseTarget : resolveReleaseTarget;
  const readTag =
    typeof io.readInstalledReleaseTag === "function"
      ? io.readInstalledReleaseTag
      : (u, h, id) => {
          const r = exec(u, h, id, "cat /opt/uptime-kuma/.hdc-release-tag 2>/dev/null || true", {
            capture: true,
          });
          if (r.status !== 0) return null;
          const tag = String(r.stdout ?? "").trim();
          return tag || null;
        };

  errout.write(`[hdc] uptime-kuma maintain: CT ${vmid} …\n`);

  const ready = await wait(user, pveHost, vmid);
  if (!ready) {
    return { ok: false, message: `CT ${vmid} not reachable via pct exec` };
  }

  if (opts.skipUpgrade) {
    errout.write(`[hdc] uptime-kuma maintain: --skip-upgrade — health verify only (no restart) …\n`);
    const r = exec(user, pveHost, vmid, buildHealthVerifyScript());
    if (r.status !== 0) {
      return { ok: false, message: `health check failed (exit ${r.status})`, upgraded: false };
    }
    return { ok: true, message: "healthy", upgraded: false };
  }

  const installed = readTag(user, pveHost, vmid);
  const releaseSpec =
    typeof uptimeKuma.release === "string" && uptimeKuma.release.trim()
      ? uptimeKuma.release.trim()
      : "latest";

  let targetTag;
  let tarballUrl;
  try {
    const resolved = await resolveRelease(releaseSpec);
    targetTag = normalizeReleaseTag(resolved.tag);
    tarballUrl = resolved.tarballUrl;
  } catch (e) {
    return { ok: false, message: String(/** @type {Error} */ (e).message || e), upgraded: false };
  }

  const current = installed ? normalizeReleaseTag(installed) : null;
  if (dryRunRequested(opts)) {
    return dryRunUpgradePreview(current, targetTag);
  }

  if (current && compareVersions(current, targetTag) >= 0) {
    errout.write(
      `[hdc] uptime-kuma maintain: already at ${current} (target ${targetTag}) — restart only …\n`,
    );
    const r = exec(user, pveHost, vmid, buildHealthCheckScript());
    if (r.status !== 0) {
      return {
        ok: false,
        message: `restart failed (exit ${r.status})`,
        upgraded: false,
        installed: current,
        target: targetTag,
      };
    }
    return {
      ok: true,
      message: "up to date",
      upgraded: false,
      installed: current,
      target: targetTag,
    };
  }

  errout.write(
    `[hdc] uptime-kuma maintain: upgrading ${current ?? "unknown"} → ${targetTag} …\n`,
  );
  const inner = buildUpgradeScript(targetTag, tarballUrl);
  const r = exec(user, pveHost, vmid, inner);
  if (r.status !== 0) {
    return {
      ok: false,
      message: `upgrade failed (exit ${r.status})`,
      upgraded: false,
      installed: current,
      target: targetTag,
    };
  }
  return {
    ok: true,
    message: "upgraded",
    upgraded: true,
    installed: current,
    target: targetTag,
  };
}

/**
 * @param {string} host
 * @param {string} user
 * @param {Record<string, unknown>} uptimeKuma
 * @param {{ skipUpgrade?: boolean; dryRun?: boolean; io?: Record<string, unknown> }} [opts]
 */
export async function maintainUptimeKumaOverSsh(host, user, uptimeKuma, opts = {}) {
  const io = opts.io && typeof opts.io === "object" ? opts.io : {};
  const sshRun = typeof io.sshRunAsUser === "function" ? io.sshRunAsUser : sshRunAsUser;
  const resolveRelease =
    typeof io.resolveReleaseTarget === "function" ? io.resolveReleaseTarget : resolveReleaseTarget;
  const readTag =
    typeof io.readInstalledReleaseTagOverSsh === "function"
      ? io.readInstalledReleaseTagOverSsh
      : (h, u) => {
          const r = sshRun(h, u, "cat /opt/uptime-kuma/.hdc-release-tag 2>/dev/null || true", {
            capture: true,
          });
          if (r.status !== 0) return null;
          const tag = String(r.stdout ?? "").trim();
          return tag || null;
        };

  errout.write(`[hdc] uptime-kuma maintain: ${user}@${host} …\n`);

  if (opts.skipUpgrade) {
    errout.write(`[hdc] uptime-kuma maintain: --skip-upgrade — health verify only (no restart) …\n`);
    const r = sshRun(host, user, buildHealthVerifyScript());
    if (r.status !== 0) {
      return { ok: false, message: `health check failed (exit ${r.status})`, upgraded: false };
    }
    return { ok: true, message: "healthy", upgraded: false };
  }

  const installed = readTag(host, user);
  const releaseSpec =
    typeof uptimeKuma.release === "string" && uptimeKuma.release.trim()
      ? uptimeKuma.release.trim()
      : "latest";

  let targetTag;
  let tarballUrl;
  try {
    const resolved = await resolveRelease(releaseSpec);
    targetTag = normalizeReleaseTag(resolved.tag);
    tarballUrl = resolved.tarballUrl;
  } catch (e) {
    return { ok: false, message: String(/** @type {Error} */ (e).message || e), upgraded: false };
  }

  const current = installed ? normalizeReleaseTag(installed) : null;
  if (dryRunRequested(opts)) {
    return dryRunUpgradePreview(current, targetTag);
  }

  if (current && compareVersions(current, targetTag) >= 0) {
    const r = sshRun(host, user, buildHealthCheckScript());
    if (r.status !== 0) {
      return {
        ok: false,
        message: `restart failed (exit ${r.status})`,
        upgraded: false,
        installed: current,
        target: targetTag,
      };
    }
    return {
      ok: true,
      message: "up to date",
      upgraded: false,
      installed: current,
      target: targetTag,
    };
  }

  const inner = buildUpgradeScript(targetTag, tarballUrl);
  const r = sshRun(host, user, inner);
  if (r.status !== 0) {
    return {
      ok: false,
      message: `upgrade failed (exit ${r.status})`,
      upgraded: false,
      installed: current,
      target: targetTag,
    };
  }
  return {
    ok: true,
    message: "upgraded",
    upgraded: true,
    installed: current,
    target: targetTag,
  };
}
