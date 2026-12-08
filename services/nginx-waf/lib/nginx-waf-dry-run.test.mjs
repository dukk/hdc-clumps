import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveNginxWafGroups } from "./deployments.mjs";
import {
  createDryRunExec,
  createReadOnlyExec,
  isReadOnlyCommand,
  lineDiffCounts,
  runMaintainDryRun,
  validateMaintainArgv,
} from "./nginx-waf-dry-run.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(here, "..", "config.example.json"), "utf8"));

/** Every mutating command shape the live site push / baseline issues. */
const MUTATIONS = [
  "echo 'aGVsbG8=' | base64 -d > '/etc/nginx/hdc/waf-maps.conf'",
  "mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled",
  "ln -sf '/etc/nginx/sites-available/hdc-x.conf' /etc/nginx/sites-enabled/hdc-x.conf",
  "rm -f /etc/nginx/sites-enabled/hdc-old.conf /etc/nginx/sites-available/hdc-old.conf",
  "rm -f '/etc/nginx/hdc/acme-peers.conf'",
  "nginx -t",
  "systemctl enable nginx && (systemctl is-active --quiet nginx && systemctl reload nginx || systemctl start nginx)",
  "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y libnginx-mod-http-perl",
  "chmod 644 '/etc/modsecurity/hdc-waf-default.conf'",
  "test -f '/a' || openssl req -x509 -nodes",
  "cat -- '/etc/passwd'; rm -rf /",
  "test -f '/a' && reboot",
  "ls -1 /etc/nginx/sites-enabled/hdc-*.conf 2>/dev/null || true; systemctl restart nginx",
];

function groups(flags = {}) {
  return { groupContexts: resolveNginxWafGroups(CFG, flags), allGroups: resolveNginxWafGroups(CFG, {}) };
}

/** Fake SSH layer: records every command; answers reads like a host that has some hdc files. */
function fakeHost(liveFiles = {}, enabled = []) {
  const calls = [];
  const exec = {
    label: "fake",
    run: vi.fn((cmd) => {
      calls.push(cmd);
      const cat = cmd.match(/^cat -- '([^']+)'$/);
      if (cat) {
        return cat[1] in liveFiles
          ? { status: 0, stdout: liveFiles[cat[1]], stderr: "" }
          : { status: 1, stdout: "", stderr: "No such file" };
      }
      if (cmd.startsWith("ls -1 /etc/nginx/sites-enabled")) {
        return { status: 0, stdout: enabled.map((id) => `/etc/nginx/sites-enabled/hdc-${id}.conf`).join("\n"), stderr: "" };
      }
      if (cmd.startsWith("test -f")) return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    }),
  };
  return { exec, calls };
}

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("validateMaintainArgv", () => {
  it("accepts the documented flags", () => {
    expect(validateMaintainArgv(["--group", "public", "--site", "x", "--dry-run"]).ok).toBe(true);
    expect(validateMaintainArgv(["--instance", "b", "--skip-certs", "--dry-run", "--read-host", "--render-dir", "C:\\tmp\\r"]).ok).toBe(true);
    expect(validateMaintainArgv(["--no-reboot", "--skip-resources", "--skip-clamav-scan", "--skip-disk-resize"]).ok).toBe(true);
    expect(validateMaintainArgv([]).ok).toBe(true);
  });

  it("refuses unknown, typo'd and malformed flags", () => {
    for (const argv of [
      ["--dryrun"],
      ["--dry-rn"],
      ["--group", "public", "--site", "x", "--dry_run_please"],
      ["--site"],
      ["--site", "--dry-run"],
      ["--site=x", "--dry-run"],
      ["--dry-run", "yes"],
      ["public"],
      ["-n"],
      ["--", "--dry-run"],
      ["--read-host"],
      ["--render-dir", "/tmp/x"],
      ["--sync-certs", "--renew-certs"],
    ]) {
      const r = validateMaintainArgv(argv);
      expect(r.ok, JSON.stringify(argv)).toBe(false);
      expect(r.errors.length).toBeGreaterThan(0);
    }
  });
});

describe("read-only guard", () => {
  it("lets only read commands through and never forwards a mutation", () => {
    const { exec, calls } = fakeHost();
    const ro = createReadOnlyExec(exec);
    for (const m of MUTATIONS) {
      expect(isReadOnlyCommand(m), m).toBe(false);
      expect(() => ro.run(m)).toThrow(/dry-run guard/);
    }
    expect(calls).toEqual([]);
    ro.run("test -f /etc/letsencrypt/live/app.example.invalid/fullchain.pem");
    ro.run("ls -1 /etc/nginx/sites-enabled/hdc-*.conf 2>/dev/null || true");
    ro.run("cat -- '/etc/nginx/hdc/waf-maps.conf'");
    expect(calls).toHaveLength(3);
  });

  it("the recorder executes nothing and captures uploads as files", () => {
    const rec = createDryRunExec({ label: "n" });
    for (const m of MUTATIONS.slice(0, 9)) expect(rec.run(m).status).toBe(0);
    expect(rec.files.get("/etc/nginx/hdc/waf-maps.conf")).toBe("hello");
    expect(rec.plan.removals).toHaveLength(2);
    expect(rec.plan.package_installs).toHaveLength(1);
    expect(rec.plan.validation).toEqual(["nginx -t"]);
    expect(rec.plan.service_actions).toHaveLength(1);
    expect(rec.plan.symlinks).toHaveLength(1);
  });
});

describe("runMaintainDryRun", () => {
  it("without --read-host makes no remote call at all", () => {
    const makeExec = vi.fn(() => {
      throw new Error("must not create an exec");
    });
    const r = runMaintainDryRun({ cfg: CFG, flags: { "dry-run": "1" }, ...groups(), siteFilter: undefined, readHost: false, renderDir: null, makeExec });
    expect(makeExec).not.toHaveBeenCalled();
    expect(r.ok).toBe(true);
    expect(r.dry_run).toBe(true);
    expect(r.remote_commands).toBe("none");
    expect(r.results.length).toBeGreaterThan(0);
    for (const n of r.results) {
      expect(n.ok, String(n.message)).toBe(true);
      const paths = n.files.map((f) => f.path);
      expect(paths).toContain("/etc/nginx/hdc/waf-maps.conf");
      expect(paths.some((p) => /^\/etc\/nginx\/sites-available\/hdc-.+\.conf$/.test(p))).toBe(true);
      expect(n.files.every((f) => f.status === "unknown")).toBe(true);
      expect(n.would_validate).toEqual(["nginx -t"]);
      expect(n.would_reload.join(" ")).toMatch(/systemctl/);
      expect(n.host_reads).toBe(0);
    }
    expect(r.skipped_steps.join("\n")).toMatch(/guest Linux baseline/);
  });

  it("with --read-host only issues read commands and reports per-file changes", () => {
    const first = runMaintainDryRun({ cfg: CFG, flags: {}, ...groups(), siteFilter: undefined, readHost: false, renderDir: null, makeExec: () => null });
    const node = first.results[0];
    const maps = node.files.find((f) => f.path === "/etc/nginx/hdc/waf-maps.conf");
    expect(maps).toBeTruthy();
    // Live host: waf-maps.conf differs, every other file is missing, one stale vhost is enabled.
    const hosts = new Map();
    const makeExec = vi.fn((d) => {
      const h = fakeHost({ "/etc/nginx/hdc/waf-maps.conf": "# old\nmap $x $y { default 0; }\n" }, ["stale-site"]);
      hosts.set(d.systemId, h);
      return h.exec;
    });
    const r = runMaintainDryRun({ cfg: CFG, flags: { "dry-run": "1", "read-host": "1" }, ...groups(), siteFilter: undefined, readHost: true, renderDir: null, makeExec });
    expect(makeExec).toHaveBeenCalled();
    expect(r.remote_commands).toMatch(/read-only/);
    for (const n of r.results) {
      expect(n.ok, String(n.message)).toBe(true);
      const { calls } = hosts.get(n.system_id);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect(isReadOnlyCommand(c), c).toBe(true);
      expect(calls.some((c) => /base64|systemctl|nginx -t|rm -f|ln -sf|apt-get|mkdir|chmod/.test(c))).toBe(false);
      const m = n.files.find((f) => f.path === "/etc/nginx/hdc/waf-maps.conf");
      expect(m.status).toBe("update");
      expect(m.added + m.removed).toBeGreaterThan(0);
      expect(n.files.filter((f) => f.status === "create").length).toBe(n.files.length - 1);
      // stale vhost on the host is reported as a removal, not removed
      expect(n.removals.join("\n")).toMatch(/hdc-stale-site\.conf/);
    }
  });

  it("--sync-certs / --renew-certs dry runs push nothing and describe the cert step", () => {
    const makeExec = vi.fn();
    const s = runMaintainDryRun({ cfg: CFG, flags: { "sync-certs": "1" }, ...groups(), siteFilter: undefined, readHost: false, renderDir: null, makeExec });
    expect(s.results).toEqual([]);
    expect(s.skipped_steps.join("\n")).toMatch(/certificate sync/);
    const rn = runMaintainDryRun({ cfg: CFG, flags: { "renew-certs": "1" }, ...groups(), siteFilter: undefined, readHost: false, renderDir: null, makeExec });
    expect(rn.skipped_steps.join("\n")).toMatch(/renew/);
    expect(makeExec).not.toHaveBeenCalled();
  });

  it("writes rendered files to the local render dir only", () => {
    const dir = mkdtempSync(join(tmpdir(), "nwaf-dry-test-"));
    dirs.push(dir);
    const r = runMaintainDryRun({ cfg: CFG, flags: {}, ...groups(), siteFilter: undefined, readHost: false, renderDir: dir, makeExec: () => null });
    expect(r.render_dir).toBe(dir);
    const n = r.results[0];
    expect(existsSync(join(dir, n.system_id, "etc/nginx/hdc/waf-maps.conf"))).toBe(true);
  });
});

describe("lineDiffCounts", () => {
  it("counts added and removed lines", () => {
    expect(lineDiffCounts("a\nb\nc", "a\nb\nc")).toEqual({ added: 0, removed: 0 });
    expect(lineDiffCounts("a\nb\nc", "a\nx\nc\nd")).toEqual({ added: 2, removed: 1 });
  });
});

describe("maintain/run.mjs wiring", () => {
  const src = readFileSync(join(here, "..", "maintain", "run.mjs"), "utf8");
  it("validates argv and returns from the dry-run branch before any vault unlock or host step", () => {
    const validate = src.indexOf("validateMaintainArgv(argv)");
    const branch = src.indexOf("if (dryRun) {");
    const ret = src.indexOf("return;", branch);
    expect(validate).toBeGreaterThan(0);
    expect(branch).toBeGreaterThan(validate);
    for (const live of [
      "vaultAccess.unlock",
      "vault.unlock",
      "ensureQemuGuestAgentForDeploymentMaintain({",
      "syncQemuRootfsOnMaintain({",
      "configureNginxWafSites({",
      "ensureGuestLinuxBaseline({",
      "runOperationReportTail({",
    ]) {
      expect(src.indexOf(live), live).toBeGreaterThan(ret);
    }
  });
});
