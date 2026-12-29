import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  READ_CHUNK,
  readRemoteFileChecked,
  toUnixText,
  uploadZoneTemp,
} from "./bind-record-upload.mjs";

function memoryExec() {
  /** @type {Record<string, string>} */
  const files = {};
  /** @type {string[]} */
  const commands = [];
  return {
    files,
    commands,
    run(cmd) {
      commands.push(cmd);
      if (cmd.includes("base64 -d >") || (cmd.includes("echo ") && cmd.includes("base64 -d"))) {
        const b64 = cmd.match(/echo '([^']+)'/)?.[1] ?? "";
        const path = cmd.match(/> '([^']+)'/)?.[1];
        files[path] = Buffer.from(b64, "base64").toString("utf8");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("sha256sum ")) {
        const path = cmd.match(/sha256sum '([^']+)'/)?.[1];
        const hex = createHash("sha256").update(files[path] ?? "", "utf8").digest("hex");
        return { status: 0, stdout: `${hex}  ${path}\n`, stderr: "" };
      }
      if (cmd.startsWith("wc -c ")) {
        const path = cmd.match(/wc -c < '([^']+)'/)?.[1];
        return { status: 0, stdout: `${Buffer.byteLength(files[path] ?? "", "utf8")}\n`, stderr: "" };
      }
      if (cmd.startsWith("dd ")) {
        const path = cmd.match(/dd if='([^']+)'/)?.[1];
        const bs = Number(cmd.match(/bs=(\d+)/)?.[1] ?? READ_CHUNK);
        const skip = Number(cmd.match(/skip=(\d+)/)?.[1] ?? 0);
        const buf = Buffer.from(files[path] ?? "", "utf8");
        return { status: 0, stdout: buf.subarray(skip * bs, skip * bs + bs).toString("base64"), stderr: "" };
      }
      if (cmd.startsWith("rm -f ")) {
        for (const path of [...cmd.matchAll(/'([^']+)'/g)].map((m) => m[1])) delete files[path];
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
}

describe("bind-record-upload", () => {
  it("normalizes CRLF to LF before upload", () => {
    expect(toUnixText("a\r\nb\rc\n")).toBe("a\nb\nc\n");
    const exec = memoryExec();
    uploadZoneTemp(exec, "/tmp/zone", "line1\r\nline2\r\n");
    expect(exec.files["/tmp/zone"]).toBe("line1\nline2\n");
  });

  it("reads a remote file larger than one chunk without using cat", () => {
    const exec = memoryExec();
    const text = `${"n".repeat(READ_CHUNK + 25)}\n`;
    exec.files["/var/lib/bind/zones/example_invalid.zone"] = text;
    const got = readRemoteFileChecked(exec, "/var/lib/bind/zones/example_invalid.zone");
    expect(got).toBe(text);
    expect(exec.commands.some((c) => c.startsWith("cat "))).toBe(false);
    expect(exec.commands.filter((c) => c.startsWith("dd ")).length).toBeGreaterThan(1);
  });
});
