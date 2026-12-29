/**
 * Chunked zone-file upload and checksummed read for bind record maintain.
 *
 * Guest SSH (`createGuestSshExec` / `sshRemote`) does not pass stdin to the remote
 * command, so a file cannot be sent over stdin. Windows CreateProcess caps a command
 * line at 32767 characters, and Linux caps one argument at 128 KB, so large zone
 * files are sent as base64 chunks. Content is normalized to LF before upload.
 */
import { createHash } from "node:crypto";

/** Max base64 chars per remote command. Same budget as nginx-waf chunked uploads. */
export const UPLOAD_CHUNK = 8000;

/**
 * Raw bytes per remote read. Guest SSH `spawnSync` uses Node's default 1 MB maxBuffer,
 * and a single `cat`/`base64` of a large zone can hit that. 48 KB raw is about 64 KB
 * of base64, well under the buffer, and SHA-256 still fails the read if a chunk is lost.
 */
export const READ_CHUNK = 48000;

/** Windows CreateProcess command-line limit. */
export const WINDOWS_COMMAND_LINE_LIMIT = 32767;

/** @param {string} s */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {unknown} content
 * @returns {string}
 */
export function toUnixText(content) {
  return String(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * @param {string | Buffer} content
 */
export function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function capture(exec, cmd) {
  return exec.run(cmd, { capture: true });
}

/**
 * @param {{ run: Function }} exec
 * @param {string} cmd
 */
function captureOk(exec, cmd) {
  const r = capture(exec, cmd);
  if (!r || r.status !== 0) {
    const detail = `${r?.stderr ?? ""}${r?.stdout ?? ""}`.trim() || `exit ${r?.status ?? 1}`;
    throw new Error(detail);
  }
  return r;
}

/**
 * @param {{ run: Function }} exec
 * @param {string} tmp
 * @param {string} tmpB64
 */
export function removeUploadTemps(exec, tmp, tmpB64) {
  try {
    exec.run(`rm -f ${shellQuote(tmp)} ${shellQuote(tmpB64)}`, { capture: true });
  } catch {
    // Best effort. The live zone file was not replaced.
  }
}

/**
 * Upload UTF-8 text with LF endings to a remote temp path and verify SHA-256.
 * Does not replace the live zone file.
 * @param {{ run: Function }} exec
 * @param {string} remoteTmp
 * @param {string} content
 */
export function uploadZoneTemp(exec, remoteTmp, content) {
  const unix = toUnixText(content);
  const bytes = Buffer.from(unix, "utf8");
  const b64 = bytes.toString("base64");
  const sha = sha256Hex(bytes);
  const tmpB64 = `${remoteTmp}.b64`;

  try {
    if (b64.length <= UPLOAD_CHUNK) {
      captureOk(exec, `umask 077 && echo ${shellQuote(b64)} | base64 -d > ${shellQuote(remoteTmp)}`);
    } else {
      captureOk(exec, `umask 077 && : > ${shellQuote(tmpB64)}`);
      for (let i = 0; i < b64.length; i += UPLOAD_CHUNK) {
        const part = b64.slice(i, i + UPLOAD_CHUNK);
        captureOk(exec, `printf %s ${shellQuote(part)} >> ${shellQuote(tmpB64)}`);
      }
      captureOk(
        exec,
        `umask 077 && base64 -d ${shellQuote(tmpB64)} > ${shellQuote(remoteTmp)} && rm -f ${shellQuote(tmpB64)}`,
      );
    }
    const remoteSha = String(captureOk(exec, `sha256sum ${shellQuote(remoteTmp)}`).stdout ?? "")
      .trim()
      .split(/\s+/)[0];
    if (remoteSha !== sha) {
      throw new Error(`uploaded zone checksum mismatch: remote ${remoteSha || "(none)"} expected ${sha}`);
    }
    return { sha, bytes: bytes.length, text: unix };
  } catch (err) {
    removeUploadTemps(exec, remoteTmp, tmpB64);
    throw err;
  }
}

/**
 * Read a remote file without relying on raw `cat` text. Chunked base64 avoids CRLF
 * rewrite and the SSH helper's default maxBuffer, and the decoded bytes are checked
 * against the remote size and SHA-256 so truncation fails.
 * @param {{ run: Function }} exec
 * @param {string} remotePath
 */
export function readRemoteFileChecked(exec, remotePath) {
  const remoteSha = String(captureOk(exec, `sha256sum ${shellQuote(remotePath)}`).stdout ?? "")
    .trim()
    .split(/\s+/)[0];
  const sizeText = String(captureOk(exec, `wc -c < ${shellQuote(remotePath)}`).stdout ?? "").trim();
  const size = Number(sizeText);
  if (!Number.isInteger(size) || size < 0) {
    throw new Error(`remote file size unreadable for ${remotePath}: ${sizeText || "(none)"}`);
  }
  /** @type {Buffer[]} */
  const parts = [];
  if (size === 0) {
    parts.push(Buffer.alloc(0));
  } else {
    const blocks = Math.ceil(size / READ_CHUNK);
    for (let i = 0; i < blocks; i += 1) {
      const b64 = String(
        captureOk(
          exec,
          `dd if=${shellQuote(remotePath)} bs=${READ_CHUNK} skip=${i} count=1 status=none 2>/dev/null | base64 -w0`,
        ).stdout ?? "",
      ).replace(/\s+/g, "");
      parts.push(Buffer.from(b64, "base64"));
    }
  }
  const bytes = Buffer.concat(parts);
  const localSha = sha256Hex(bytes);
  if (bytes.length !== size) {
    throw new Error(
      `remote file truncated for ${remotePath}: decoded ${bytes.length} bytes remote ${size}`,
    );
  }
  if (!remoteSha || localSha !== remoteSha) {
    throw new Error(
      `remote file checksum mismatch for ${remotePath}: decoded ${localSha} remote ${remoteSha || "(none)"}`,
    );
  }
  return bytes.toString("utf8");
}
