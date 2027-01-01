export const NFS_DEFAULT_OPTIONS = "nfsvers=4.1,_netdev,hard,noatime";

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @typedef {{ server: string, export: string, mountpoint: string, options: string }} NfsMount
 */

/**
 * @param {unknown} raw
 * @returns {NfsMount[]}
 */
export function normalizeNfsMounts(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error("nfs_mounts must be a list");
  return raw.map((entry, index) => {
    if (!isObject(entry)) throw new Error(`nfs_mounts[${index}] must be an object`);
    const server = typeof entry.server === "string" ? entry.server.trim() : "";
    const exp = typeof entry.export === "string" ? entry.export.trim() : "";
    const mountpoint = typeof entry.mountpoint === "string" ? entry.mountpoint.trim() : "";
    const options =
      typeof entry.options === "string" && entry.options.trim()
        ? entry.options.trim()
        : NFS_DEFAULT_OPTIONS;
    if (!server || !exp || !mountpoint) {
      throw new Error(`nfs_mounts[${index}] needs server, export, and mountpoint`);
    }
    if (!mountpoint.startsWith("/")) {
      throw new Error(`nfs_mounts[${index}] mountpoint must be absolute`);
    }
    return { server, export: exp, mountpoint, options };
  });
}

/**
 * @param {NfsMount} mount
 */
export function renderFstabLine(mount) {
  const source = `${mount.server}:${mount.export}`;
  return `${source} ${mount.mountpoint} nfs ${mount.options} 0 0`;
}

/**
 * Replace any existing fstab line for the same mountpoint. Other lines stay.
 * @param {string} fstab
 * @param {NfsMount[]} mounts
 */
export function mergeFstab(fstab, mounts) {
  const lines = String(fstab ?? "").split(/\r?\n/);
  const wanted = new Map(mounts.map((m) => [m.mountpoint, renderFstabLine(m)]));
  const seen = new Set();
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line);
      continue;
    }
    const parts = trimmed.split(/\s+/);
    const mp = parts[1];
    if (mp && wanted.has(mp)) {
      if (!seen.has(mp)) {
        out.push(wanted.get(mp));
        seen.add(mp);
      }
      continue;
    }
    out.push(line);
  }
  for (const mount of mounts) {
    if (!seen.has(mount.mountpoint)) out.push(renderFstabLine(mount));
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return `${out.join("\n")}\n`;
}

/**
 * Guest script: install nfs-common, merge fstab, mount, and verify each mount.
 * @param {NfsMount[]} mounts
 */
export function buildNfsMountScript(mounts) {
  const lines = [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -qq",
    "apt-get install -y -qq nfs-common",
  ];
  for (const mount of mounts) {
    const line = renderFstabLine(mount).replace(/'/g, `'\\''`);
    const mp = mount.mountpoint.replace(/'/g, `'\\''`);
    lines.push(
      `mkdir -p '${mp}'`,
      `python3 - '${mp}' '${line}' <<'PY'`,
      "import pathlib, sys",
      "mp, newline = sys.argv[1], sys.argv[2]",
      "path = pathlib.Path('/etc/fstab')",
      "text = path.read_text() if path.exists() else ''",
      "rows = text.splitlines()",
      "kept = []",
      "replaced = False",
      "for row in rows:",
      "    parts = row.split()",
      "    if len(parts) >= 2 and parts[1] == mp and not row.lstrip().startswith('#'):",
      "        if not replaced:",
      "            kept.append(newline)",
      "            replaced = True",
      "        continue",
      "    kept.append(row)",
      "if not replaced:",
      "    kept.append(newline)",
      "path.write_text('\\n'.join(kept) + '\\n')",
      "PY",
      `if ! findmnt -n '${mp}' >/dev/null 2>&1; then mount '${mp}'; fi`,
      `findmnt -n '${mp}' >/dev/null`,
    );
  }
  return lines.join("\n");
}
