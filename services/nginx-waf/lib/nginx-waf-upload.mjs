/**
 * Chunked nginx-waf uploads.
 *
 * Windows CreateProcess caps a command line at 32767 characters. The cert HA tool is
 * about 53 KB once base64-encoded, so a one-shot `echo … | base64 -d` upload cannot
 * be spawned from Windows. Guest SSH passes the remote command as one argv element
 * (`spawnSync("ssh", …)`); it does not go through cmd.exe, so the 8191 cmd.exe limit
 * does not apply. Each chunk stays well under 32767 after sudo and `bash -lc` quoting.
 *
 * Uploads land in a same-directory temp file, are checked for size and SHA-256, then
 * get mode and owner and are moved into place. A failed upload removes the temp files
 * and leaves the destination unchanged.
 */
import { createHash } from "node:crypto";

import { toUnixText } from "./unix-text.mjs";

/** Max base64 chars per remote command. Matches the cert HA uploader. */
export const UPLOAD_CHUNK = 8000;

/** Windows CreateProcess command-line limit. */
export const WINDOWS_COMMAND_LINE_LIMIT = 32767;

/** @param {string} s */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {{ run: Function, label?: string }} exec
 * @param {string} cmd
 * @param {{ info?: Function } | null | undefined} log
 * @param {string} label
 */
function runUploadCommand(exec, cmd, log, label) {
  log?.info?.(`${exec.label ?? "host"}: ${label}`);
  const r = exec.run(cmd, { capture: true });
  if (!r || r.status !== 0) {
    const detail = `${r?.stderr ?? ""}${r?.stdout ?? ""}`.trim() || `exit ${r?.status ?? 1}`;
    throw new Error(`${label}: ${detail.slice(0, 400)}`);
  }
  return r;
}

/**
 * @param {{ run: Function }} exec
 * @param {string} tmp
 * @param {string} tmpB64
 */
function removeUploadTemps(exec, tmp, tmpB64) {
  try {
    exec.run(`rm -f ${shellQuote(tmp)} ${shellQuote(tmpB64)}`, { capture: true });
  } catch {
    // Best effort. The destination was not replaced.
  }
}

/**
 * Upload UTF-8 text with LF line endings.
 * @param {{ run: Function, label?: string }} exec
 * @param {string} remotePath
 * @param {string} content
 * @param {{ info?: Function } | null} [log]
 * @param {{ mode?: string, owner?: string }} [opts]
 */
export function uploadNginxWafFile(exec, remotePath, content, log = null, opts = {}) {
  const mode = opts.mode ?? "644";
  const owner = opts.owner ?? "root:root";
  if (!/^[0-7]{3,4}$/.test(mode)) throw new Error(`bad upload mode ${JSON.stringify(mode)}`);
  if (!/^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/.test(owner)) throw new Error(`bad upload owner ${JSON.stringify(owner)}`);

  const unix = toUnixText(content);
  const bytes = Buffer.from(unix, "utf8");
  const b64 = bytes.toString("base64");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const size = String(bytes.length);
  const tmp = `${remotePath}.hdc-tmp`;
  const tmpB64 = `${tmp}.b64`;
  const label = `write ${remotePath} (${mode})`;

  try {
    if (b64.length <= UPLOAD_CHUNK) {
      runUploadCommand(
        exec,
        `umask 077 && echo ${shellQuote(b64)} | base64 -d > ${shellQuote(tmp)}`,
        log,
        label,
      );
    } else {
      runUploadCommand(exec, `umask 077 && : > ${shellQuote(tmpB64)}`, log, `${label} [start]`);
      for (let i = 0; i < b64.length; i += UPLOAD_CHUNK) {
        const part = b64.slice(i, i + UPLOAD_CHUNK);
        runUploadCommand(
          exec,
          `printf %s ${shellQuote(part)} >> ${shellQuote(tmpB64)}`,
          log,
          `${label} [chunk ${Math.floor(i / UPLOAD_CHUNK) + 1}]`,
        );
      }
      runUploadCommand(
        exec,
        `umask 077 && base64 -d ${shellQuote(tmpB64)} > ${shellQuote(tmp)} && rm -f ${shellQuote(tmpB64)}`,
        log,
        `${label} [${Math.ceil(b64.length / UPLOAD_CHUNK)} chunks]`,
      );
    }
    // chown only when the remote command is root. Live guest SSH runs these via sudo.
    runUploadCommand(
      exec,
      `test "$(wc -c < ${shellQuote(tmp)} | tr -d ' ')" = ${shellQuote(size)} && test "$(sha256sum ${shellQuote(tmp)} | awk '{print $1}')" = ${shellQuote(sha)} && chmod ${mode} ${shellQuote(tmp)} && { [ "$(id -u)" -ne 0 ] || chown ${owner} ${shellQuote(tmp)}; } && mv -f ${shellQuote(tmp)} ${shellQuote(remotePath)}`,
      log,
      `${label} [verify]`,
    );
  } catch (err) {
    removeUploadTemps(exec, tmp, tmpB64);
    throw err;
  }
}

/**
 * Reassemble files written by uploadNginxWafFile. Used by dry-run and tests.
 * @returns {{ b64: Map<string, string>, tmp: Map<string, string> }}
 */
export function createUploadCapture() {
  return { b64: new Map(), tmp: new Map() };
}

/**
 * @param {{ b64: Map<string, string>, tmp: Map<string, string> }} state
 * @param {string} cmd
 * @returns {{ handled: boolean, path?: string, content?: string }}
 */
export function noteUploadCommand(state, cmd) {
  const c = String(cmd);
  const start = c.match(/^umask 077 && : > '([^']+\.hdc-tmp\.b64)'$/);
  if (start) {
    state.b64.set(start[1], "");
    return { handled: true };
  }
  const part = c.match(/^printf %s '([A-Za-z0-9+/=]*)' >> '([^']+\.hdc-tmp\.b64)'$/);
  if (part) {
    state.b64.set(part[2], `${state.b64.get(part[2]) ?? ""}${part[1]}`);
    return { handled: true };
  }
  const decodeChunks = c.match(/^umask 077 && base64 -d '([^']+\.hdc-tmp\.b64)' > '([^']+\.hdc-tmp)' && rm -f '([^']+\.hdc-tmp\.b64)'$/);
  if (decodeChunks) {
    state.tmp.set(decodeChunks[2], Buffer.from(state.b64.get(decodeChunks[1]) ?? "", "base64").toString("utf8"));
    state.b64.delete(decodeChunks[1]);
    return { handled: true };
  }
  const small = c.match(/^umask 077 && echo '([A-Za-z0-9+/=]*)' \| base64 -d > '([^']+\.hdc-tmp)'$/);
  if (small) {
    state.tmp.set(small[2], Buffer.from(small[1], "base64").toString("utf8"));
    return { handled: true };
  }
  const publish = c.match(/ && mv -f '([^']+\.hdc-tmp)' '([^']+)'$/);
  if (publish && c.includes("sha256sum") && c.includes("wc -c")) {
    const content = state.tmp.get(publish[1]);
    state.tmp.delete(publish[1]);
    if (content == null) return { handled: true };
    return { handled: true, path: publish[2], content };
  }
  const cleanup = c.match(/^rm -f '([^']+\.hdc-tmp)' '([^']+\.hdc-tmp\.b64)'$/);
  if (cleanup) {
    state.tmp.delete(cleanup[1]);
    state.b64.delete(cleanup[2]);
    return { handled: true };
  }
  return { handled: false };
}
