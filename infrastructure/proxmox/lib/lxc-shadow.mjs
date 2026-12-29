import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/**
 * @param {string} hash
 * @returns {{ empty: boolean; locked: boolean; prefix: string; body: string }}
 */
export function parseRootHash(hash) {
  const raw = String(hash ?? "");
  if (raw.length === 0) return { empty: true, locked: false, prefix: "", body: "" };
  if (raw === "*" || raw === "!" || raw === "!!" || raw === "!*") {
    return { empty: false, locked: true, prefix: raw === "*" ? "!" : raw, body: "" };
  }
  if (raw.startsWith("!*")) return { empty: false, locked: true, prefix: "!*", body: raw.slice(2) };
  if (raw.startsWith("!!")) return { empty: false, locked: true, prefix: "!!", body: raw.slice(2) };
  if (raw.startsWith("!")) return { empty: false, locked: true, prefix: "!", body: raw.slice(1) };
  if (raw.startsWith("*")) return { empty: false, locked: true, prefix: "!", body: "" };
  return { empty: false, locked: false, prefix: "", body: raw };
}

/**
 * @param {string} shadowText
 */
export function readRootShadowLine(shadowText) {
  const lines = String(shadowText).split(/\n/);
  const idx = lines.findIndex((line) => line.startsWith("root:"));
  if (idx < 0) throw new Error("shadow has no root entry");
  const parts = lines[idx].split(":");
  const hash = parts[1] ?? "";
  return { lines, idx, parts, hash, state: parseRootHash(hash) };
}

/**
 * Replace only the root hash. Locked roots keep a lock prefix in the same write.
 *
 * @param {string} shadowText
 * @param {string} newHash crypt hash without a lock prefix
 */
export function shadowTextWithRootHash(shadowText, newHash) {
  if (!newHash || newHash.startsWith("!") || newHash.startsWith("*")) {
    throw new Error("new root hash is missing or already locked");
  }
  const parsed = readRootShadowLine(shadowText);
  if (parsed.state.empty) {
    throw new Error("root hash is empty: passwordless root is a security problem; refusing to write");
  }
  const prefix = parsed.state.locked ? parsed.state.prefix || "!" : "";
  parsed.parts[1] = `${prefix}${newHash}`;
  parsed.lines[parsed.idx] = parsed.parts.join(":");
  return parsed.lines.join("\n");
}

/**
 * @param {string} mountRoot
 * @param {string} shadowPath
 */
export function assertShadowInsideRoot(mountRoot, shadowPath) {
  const rootReal = realpathSync(mountRoot);
  const st = lstatSync(shadowPath);
  if (st.isSymbolicLink()) {
    const real = realpathSync(shadowPath);
    const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    if (real !== rootReal && !real.startsWith(prefix)) {
      throw new Error("refusing shadow path that resolves outside the mounted guest root");
    }
  }
  const resolved = resolve(shadowPath);
  const parent = realpathSync(dirname(resolved));
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (parent !== rootReal && !parent.startsWith(prefix) && dirname(resolved) !== resolve(mountRoot, "etc")) {
    // Parent of /etc/shadow must stay inside the mount after symlink resolution of directories.
    const etcReal = realpathSync(join(mountRoot, "etc"));
    if (etcReal !== rootReal && !etcReal.startsWith(prefix)) {
      throw new Error("refusing shadow directory that resolves outside the mounted guest root");
    }
  }
}

/**
 * Safe shadow rewrite: temp file on the same filesystem, fsync, rename.
 * Preserves mode and owner. Does not follow a shadow symlink out of the mount.
 *
 * @param {string} shadowPath
 * @param {string} newText
 * @param {{ mountRoot?: string }} [opts]
 */
export function writeShadowFileAtomic(shadowPath, newText, opts = {}) {
  if (opts.mountRoot) assertShadowInsideRoot(opts.mountRoot, shadowPath);
  const before = lstatSync(shadowPath);
  if (before.isSymbolicLink()) {
    throw new Error("refusing to replace a symlinked shadow file");
  }
  const st = statSync(shadowPath);
  const tmp = join(dirname(shadowPath), `.shadow.hdc-rotate.${process.pid}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, st.mode & 0o777);
  try {
    writeSync(fd, newText);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Owner is restored by the caller on the node when the writer is root.
    renameSync(tmp, shadowPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp cleanup is best-effort; the caller reports the original failure.
    }
    throw err;
  }
  const dirFd = openSync(dirname(shadowPath), constants.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  return { mode: st.mode & 0o777, uid: st.uid, gid: st.gid };
}

/**
 * @param {string} shadowPath
 */
export function readShadowFile(shadowPath) {
  return readFileSync(shadowPath, "utf8");
}
