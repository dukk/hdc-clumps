/**
 * Exec guard for proxmox maintain dry-run.
 * Full-string matches only: anything that is not a read throws before it reaches SSH.
 */

/** Remote commands a dry-run may forward. */
export const MAINTAIN_READ_COMMANDS = Object.freeze([
  /^systemctl is-active pvestatd \|\| true$/,
  /^cat -- \/etc\/systemd\/system\/pvestatd\.service\.d\/restart\.conf 2>\/dev\/null \|\| true$/,
  /^cat -- \/etc\/pve\/storage\.cfg$/,
  /^pveum role list --output-format json$/,
  /^pveum user list --output-format json$/,
  /^pveum acl list --output-format json$/,
  /^pvesh get \/cluster\/resources --type vm --output-format json$/,
  /^pvesh get \/cluster\/resources --output-format json$/,
  /^pvesh get \/nodes\/[A-Za-z0-9._-]+\/(?:qemu|lxc)\/[1-9][0-9]*\/config --output-format json$/,
  /^pvesh get \/nodes\/[A-Za-z0-9._-]+\/storage\/[A-Za-z0-9._-]+\/status --output-format json$/,
]);

/**
 * Commands that remove storage, volumes, or shrink disks. Never issued by the storage scope.
 * @type {RegExp}
 */
export const STORAGE_DESTRUCTION_RE =
  /\b(pvesm\s+remove|lvremove|vgreduce|vgremove|pvremove|wipefs|lvresize|lvextend|vgextend|pvesm\s+add)\b|\bpvesm\s+set\b[^\n]*--(?:delete|disable)\b/;

/** @param {string} cmd */
export function isProxmoxMaintainReadCommand(cmd) {
  const c = String(cmd).trim();
  return MAINTAIN_READ_COMMANDS.some((re) => re.test(c));
}

/**
 * @param {string} cmd
 */
export function assertNoStorageDestruction(cmd) {
  const c = String(cmd);
  if (STORAGE_DESTRUCTION_RE.test(c)) {
    throw new Error(`refusing storage destruction or shrink: ${c.split("\n")[0].slice(0, 160)}`);
  }
  if (/\bpvesm\s+set\b/.test(c) && !/^pvesm set \S+ --nodes \S+$/.test(c.trim())) {
    throw new Error(`refusing pvesm set that is not a nodes update: ${c.split("\n")[0].slice(0, 160)}`);
  }
}

/**
 * Wrap an exec so dry-run can read state and cannot mutate.
 * The inner exec is not called for a refused command.
 * @param {{ run: (node: string, cmd: string) => { status: number, stdout: string, stderr: string } | Promise<{ status: number, stdout: string, stderr: string }> }} exec
 */
export function createDryRunExecGuard(exec) {
  /** @type {{ node: string, cmd: string }[]} */
  const refused = [];
  return {
    label: "dry-run guard",
    refused,
    /**
     * @param {string} node
     * @param {string} cmd
     */
    run(node, cmd, timeoutMs) {
      if (!isProxmoxMaintainReadCommand(cmd)) {
        const preview = String(cmd).split("\n")[0].slice(0, 120);
        refused.push({ node, cmd: String(cmd) });
        throw new Error(`dry-run guard: refusing mutation on ${node}: ${preview}`);
      }
      return exec.run(node, cmd, timeoutMs);
    },
  };
}
