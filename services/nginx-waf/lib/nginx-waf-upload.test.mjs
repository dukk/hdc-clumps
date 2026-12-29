import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { wrapRemoteShellForSshUser } from "hdc/package/guest-ssh-exec.mjs";
import { CERT_HA_TOOL_PATH } from "./cert-ha.mjs";
import { deliverRetiredCertificateList, retireCertificatesOnHost } from "./retire-certificates.mjs";
import { RETIRED_CERTS_PATH, renderRetiredCertsFile } from "./retired-certificates.mjs";
import {
  UPLOAD_CHUNK,
  WINDOWS_COMMAND_LINE_LIMIT,
  createUploadCapture,
  noteUploadCommand,
  shellQuote,
  uploadNginxWafFile,
} from "./nginx-waf-upload.mjs";
import { toUnixText } from "./unix-text.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOOL = readFileSync(join(here, "..", "assets", "hdc-nginx-waf-certs.py"), "utf8");

const SSH_OPTS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  `UserKnownHostsFile=${devNull}`,
  "-o",
  "ConnectTimeout=15",
  "-o",
  "ServerAliveInterval=30",
  "-o",
  "ServerAliveCountMax=6",
];

/** Same argv sshRemote passes to spawnSync, then the Windows CreateProcess command line. */
function spawnCommandLine(inner, user = "hdc", host = "192.0.2.20") {
  const wrapped = wrapRemoteShellForSshUser(inner, user);
  const remoteCommand = `bash -lc ${shellQuote(wrapped)}`;
  const args = ["ssh", ...SSH_OPTS, `${user}@${host}`, remoteCommand];
  const line = args
    .map((arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(" ");
  return { args, remoteCommand, line, length: line.length };
}

function memoryHost(initial = {}) {
  /** @type {Map<string, string>} */
  const files = new Map(Object.entries(initial));
  const commands = [];
  const capture = createUploadCapture();
  let failChunk = 0;
  let chunks = 0;
  return {
    files,
    commands,
    failOnChunk(n) {
      failChunk = n;
    },
    run(cmd) {
      const c = String(cmd);
      commands.push(c);
      if (c.startsWith("printf %s ")) {
        chunks += 1;
        if (failChunk && chunks === failChunk) {
          return { status: 1, stdout: "", stderr: "chunk write failed" };
        }
      }
      const noted = noteUploadCommand(capture, c);
      if (noted.handled) {
        if (noted.path && noted.content != null) files.set(noted.path, noted.content);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (c.startsWith("test -x ")) {
        const path = c.slice("test -x ".length).replace(/^'|'$/g, "");
        return { status: files.has(path) ? 0 : 1, stdout: "", stderr: "" };
      }
      if (c.startsWith("install -d ")) return { status: 0, stdout: "", stderr: "" };
      if (c.startsWith("rm -f ")) return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
  };
}

describe("nginx-waf chunked upload", () => {
  it("sends a file over 32 KB in chunks and every spawned command stays under the Windows limit", () => {
    const host = memoryHost({ [CERT_HA_TOOL_PATH]: "old-tool\n" });
    const payload = `${"n".repeat(40_000)}\n`;
    expect(Buffer.byteLength(payload)).toBeGreaterThan(32 * 1024);
    uploadNginxWafFile(host, CERT_HA_TOOL_PATH, payload, null, { mode: "755" });
    expect(host.files.get(CERT_HA_TOOL_PATH)).toBe(payload);
    expect(host.commands.some((cmd) => cmd.startsWith("printf %s "))).toBe(true);
    expect(host.commands.some((cmd) => cmd.includes("sha256sum") && cmd.includes("wc -c"))).toBe(true);

    let longest = 0;
    for (const cmd of host.commands) {
      const spawned = spawnCommandLine(cmd);
      longest = Math.max(longest, spawned.length);
      expect(spawned.length, spawned.remoteCommand.slice(0, 80)).toBeLessThan(WINDOWS_COMMAND_LINE_LIMIT);
      expect(spawned.args.at(-1).length).toBeLessThan(WINDOWS_COMMAND_LINE_LIMIT);
    }
    expect(longest).toBeGreaterThan(UPLOAD_CHUNK);
    expect(longest).toBeLessThan(WINDOWS_COMMAND_LINE_LIMIT);
  });

  it("uploads the cert HA tool in chunks with LF bytes and a command line the old one-shot upload exceeds", () => {
    const unix = toUnixText(TOOL);
    expect(Buffer.byteLength(unix)).toBeGreaterThan(32 * 1024);
    const oldB64 = Buffer.from(unix, "utf8").toString("base64");
    const oldCmd = `echo ${shellQuote(oldB64)} | base64 -d > ${shellQuote(CERT_HA_TOOL_PATH)}`;
    expect(spawnCommandLine(oldCmd).length).toBeGreaterThan(WINDOWS_COMMAND_LINE_LIMIT);

    const host = memoryHost({
      [CERT_HA_TOOL_PATH]: "#!/usr/bin/env python3\n# old tool\n",
      [RETIRED_CERTS_PATH]: renderRetiredCertsFile(["typotests.com"]),
    });
    deliverRetiredCertificateList({
      exec: {
        label: "waf-a",
        run(cmd) {
          if (String(cmd).startsWith("test -x ")) {
            host.commands.push(String(cmd));
            return { status: String(cmd).includes("hdc-nginx-waf-certs") ? 0 : 1, stdout: "", stderr: "" };
          }
          return host.run(cmd);
        },
      },
      names: ["typotests.com"],
    });

    expect(host.files.get(CERT_HA_TOOL_PATH)).toBe(unix);
    expect(host.files.get(CERT_HA_TOOL_PATH).includes("\r")).toBe(false);
    let longest = 0;
    for (const cmd of host.commands) {
      const spawned = spawnCommandLine(cmd);
      longest = Math.max(longest, spawned.length);
      expect(spawned.length).toBeLessThan(WINDOWS_COMMAND_LINE_LIMIT);
    }
    expect(longest).toBeLessThan(12_000);
  });

  it("leaves the old tool and retired list untouched when a chunk fails", () => {
    const oldTool = "#!/usr/bin/env python3\n# old tool\n";
    const oldList = renderRetiredCertsFile(["typotests.com"]);
    const host = memoryHost({
      [CERT_HA_TOOL_PATH]: oldTool,
      [RETIRED_CERTS_PATH]: oldList,
    });
    host.failOnChunk(2);
    expect(() =>
      deliverRetiredCertificateList({
        exec: {
          label: "waf-a",
          run(cmd) {
            if (String(cmd).startsWith("test -x ")) return { status: 0, stdout: "", stderr: "" };
            return host.run(cmd);
          },
        },
        names: ["other.example.invalid"],
        peer: null,
      }),
    ).toThrow(/chunk/);
    expect(host.files.get(CERT_HA_TOOL_PATH)).toBe(oldTool);
    expect(host.files.get(RETIRED_CERTS_PATH)).toBe(oldList);
    expect(host.commands.some((cmd) => cmd.includes(RETIRED_CERTS_PATH) && cmd.includes("mv -f"))).toBe(false);
  });

  it("uploads and verifies the tool, then writes the list, then deletes", () => {
    const host = memoryHost({
      [CERT_HA_TOOL_PATH]: "#!/usr/bin/env python3\n# old tool\n",
    });
    const exec = {
      label: "waf-a",
      run(cmd) {
        const c = String(cmd);
        if (c.startsWith("test -x ")) {
          host.commands.push(c);
          return { status: c.includes("hdc-nginx-waf-certs") ? 0 : 1, stdout: "", stderr: "" };
        }
        if (c.startsWith("bash ")) {
          host.commands.push(c);
          return { status: 0, stdout: "REMOVED live/typotests.com\n", stderr: "" };
        }
        return host.run(c);
      },
    };
    deliverRetiredCertificateList({ exec, names: ["typotests.com"] });
    const retired = retireCertificatesOnHost({ exec, names: ["typotests.com"] });
    expect(retired.ok).toBe(true);

    const toolAt = host.commands.findIndex((cmd) => cmd.includes(`mv -f '${CERT_HA_TOOL_PATH}.hdc-tmp'`));
    const listAt = host.commands.findIndex((cmd) => cmd.includes(`mv -f '${RETIRED_CERTS_PATH}.hdc-tmp'`));
    const deleteAt = host.commands.findIndex((cmd) => cmd.startsWith("bash ") && cmd.includes("hdc-retire-typotests.com"));
    expect(toolAt).toBeGreaterThanOrEqual(0);
    expect(listAt).toBeGreaterThan(toolAt);
    expect(deleteAt).toBeGreaterThan(listAt);
  });

  it("reruns normally when the retired list is already on the host", () => {
    const host = memoryHost({
      [CERT_HA_TOOL_PATH]: "#!/usr/bin/env python3\n# old tool\n",
      [RETIRED_CERTS_PATH]: renderRetiredCertsFile(["typotests.com"]),
    });
    const exec = {
      label: "waf-a",
      run(cmd) {
        const c = String(cmd);
        if (c.startsWith("test -x ")) {
          host.commands.push(c);
          return { status: c.includes("hdc-nginx-waf-certs") ? 0 : 1, stdout: "", stderr: "" };
        }
        if (c.startsWith("bash ")) {
          host.commands.push(c);
          return { status: 0, stdout: "ALREADY_GONE\n", stderr: "" };
        }
        return host.run(c);
      },
    };
    deliverRetiredCertificateList({ exec, names: ["typotests.com"] });
    expect(host.files.get(CERT_HA_TOOL_PATH)).toBe(toUnixText(TOOL));
    expect(host.files.get(RETIRED_CERTS_PATH)).toBe(renderRetiredCertsFile(["typotests.com"]));
    const again = retireCertificatesOnHost({ exec, names: ["typotests.com"] });
    expect(again.ok).toBe(true);
    expect(again.lineages[0].already_gone).toBe(true);
  });
});

describe("spawn path", () => {
  it("guest SSH passes the remote command as argv and does not invoke cmd.exe", () => {
    const src = readFileSync(new URL("../../../../hdc/apps/hdc-cli/lib/package/pve-pct-remote.mjs", import.meta.url), "utf8");
    expect(src).toMatch(/spawnSync\(\s*"ssh"/);
    expect(src).not.toMatch(/cmd\.exe/);
    expect(src).not.toMatch(/shell:\s*true/);
    const probe = spawnSync("ssh", ["-V"], { encoding: "utf8" });
    expect(probe.error ?? null).toBeNull();
  });
});
