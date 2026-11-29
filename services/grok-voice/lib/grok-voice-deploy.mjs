/**
 * Re-deploy the grok-voice app tree into its LXC over SSH (plan §6: build, tar, copy, install.sh).
 * Never writes /etc/grok-voice/grok-voice.env, Twilio config, or LLM keys.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** @param {string} p */
function expandHome(p) {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string; dryRun?: boolean; log: string[] }} o
 */
function run(cmd, args, o) {
  o.log.push(`$ ${cmd} ${args.join(" ")}`);
  if (o.dryRun) return { ok: true };
  const r = spawnSync(cmd, args, { cwd: o.cwd, stdio: ["ignore", "inherit", "inherit"], shell: process.platform === "win32" && cmd === "npm" });
  return { ok: r.status === 0, status: r.status, error: r.error?.message };
}

/**
 * @param {{ deployment: Record<string, unknown>; svc: Record<string, unknown>; repoPath: string; dryRun: boolean }} o
 */
export function deployToLxc(o) {
  const dep = o.deployment;
  const systemId = String(dep.system_id ?? "");
  const ssh = isObject(dep.configure) && isObject(dep.configure.ssh) ? dep.configure.ssh : {};
  const host = typeof ssh.host === "string" ? ssh.host : "";
  const user = typeof ssh.user === "string" && ssh.user ? ssh.user : "root";
  const key = typeof ssh.key === "string" && ssh.key ? expandHome(ssh.key) : "";
  /** @type {string[]} */
  const log = [];
  if (!host) return { ok: false, system_id: systemId, message: "configure.ssh.host missing" };
  if (!o.repoPath || !existsSync(join(o.repoPath, "deploy", "install.sh"))) {
    return { ok: false, system_id: systemId, message: `grok-voice checkout not found (use --repo or grok_voice.local_repo): ${o.repoPath || "(unset)"}` };
  }
  if (key && !existsSync(key)) return { ok: false, system_id: systemId, message: `ssh key not found: ${ssh.key}` };

  const sshBase = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(key ? ["-i", key] : [])];
  const target = `${user}@${host}`;
  const work = mkdtempSync(join(tmpdir(), "grok-voice-"));
  const tarball = join(work, "grok-voice.tgz");
  const remoteDir = "/tmp/grok-voice-release";
  try {
    const steps = [
      ["npm", ["ci", "--no-audit", "--no-fund"], { cwd: o.repoPath }],
      ["npm", ["run", "build"], { cwd: o.repoPath }],
      [
        "tar",
        ["-czf", tarball, "--exclude=node_modules", "--exclude=.git", "--exclude=data", "--exclude=.env", "--exclude=.env.local", "-C", o.repoPath, "."],
        {},
      ],
      ["ssh", [...sshBase, target, `rm -rf ${remoteDir} && mkdir -p ${remoteDir}`], {}],
      ["scp", [...sshBase, tarball, `${target}:${remoteDir}/grok-voice.tgz`], {}],
      ["ssh", [...sshBase, target, `cd ${remoteDir} && tar -xzf grok-voice.tgz && rm grok-voice.tgz && bash deploy/install.sh`], {}],
    ];
    for (const [cmd, args, extra] of steps) {
      const r = run(/** @type {string} */ (cmd), /** @type {string[]} */ (args), { ...extra, dryRun: o.dryRun, log });
      if (!r.ok) return { ok: false, system_id: systemId, dry_run: o.dryRun, failed_step: `${cmd} ${args[0]}`, status: r.status, error: r.error, log };
    }
    return { ok: true, system_id: systemId, dry_run: o.dryRun, log };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
