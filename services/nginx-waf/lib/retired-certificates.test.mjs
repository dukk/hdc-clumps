import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { renderCertSyncScript } from "./nginx-waf-render.mjs";
import { planCertificateRetirement, probeLineageOnHost, retireCertificatesOnHost } from "./retire-certificates.mjs";
import {
  findRetiredCertificateConflicts,
  lineageProbeCommands,
  parseRetiredCertificates,
  renderRetireLineageScript,
  retiredCertificateNameError,
} from "./retired-certificates.mjs";
import { runMaintainDryRun, validateMaintainArgv } from "./nginx-waf-dry-run.mjs";
import { resolveNginxWafGroups } from "./deployments.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PY = join(here, "..", "assets", "hdc-nginx-waf-certs.py");
const EXAMPLE = JSON.parse(readFileSync(join(here, "..", "config.example.json"), "utf8"));

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "hdc-retire-"));
  dirs.push(d);
  return d;
}

function writeExec(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, body, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function makeLineage(le, name) {
  mkdirSync(join(le, "live", name), { recursive: true });
  mkdirSync(join(le, "archive", name), { recursive: true });
  mkdirSync(join(le, "renewal"), { recursive: true });
  writeFileSync(join(le, "live", name, "fullchain.pem"), `cert-${name}\n`);
  writeFileSync(join(le, "archive", name, "privkey1.pem"), `key-${name}\n`);
  writeFileSync(join(le, "renewal", `${name}.conf`), `renew-${name}\n`);
}

function stubBin(root) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeExec(
    bin,
    "certbot",
    `#!/bin/bash
set -euo pipefail
echo "$@" >> "$HDC_CERTBOT_LOG"
name=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--cert-name" ]; then name="$a"; fi
  prev="$a"
done
if [ "\${1:-}" = "delete" ]; then
  rm -rf -- "$HDC_LE_DIR/live/$name" "$HDC_LE_DIR/archive/$name"
  rm -f -- "$HDC_LE_DIR/renewal/$name.conf"
  exit 0
fi
if [ "\${1:-}" = "renew" ]; then
  if [ -n "$name" ] && [ -f "$HDC_LE_DIR/renewal/$name.conf" ] && grep -qx "$name" "$HDC_FAIL_RENEW" 2>/dev/null; then
    echo "/etc/letsencrypt/live/$name/fullchain.pem (failure)"
    exit 1
  fi
  if [ -z "$name" ] && [ -f "$HDC_FAIL_RENEW" ]; then
    while IFS= read -r n; do
      [ -n "$n" ] || continue
      echo "/etc/letsencrypt/live/$n/fullchain.pem (failure)"
    done < "$HDC_FAIL_RENEW"
    exit 1
  fi
  exit 0
fi
exit 0
`,
  );
  writeExec(bin, "nginx", "#!/bin/bash\nexit 0\n");
  writeExec(bin, "systemctl", "#!/bin/bash\nexit 0\n");
  writeExec(
    bin,
    "rsync",
    `#!/bin/bash
printf '%s\\n' "$@" >> "$HDC_RSYNC_LOG"
exit 0
`,
  );
  writeExec(bin, "ssh", "#!/bin/bash\nexit 0\n");
  return bin;
}

function runRetire(root, name) {
  const script = renderRetireLineageScript(name);
  const r = spawnSync("bash", ["-s"], {
    input: script,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      HDC_LE_DIR: join(root, "letsencrypt"),
      HDC_NGINX_DIR: join(root, "nginx"),
      HDC_CERTBOT_LOG: join(root, "certbot.log"),
    },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function baseCfg(retired) {
  const cfg = structuredClone(EXAMPLE);
  cfg.deployment_groups[0].acme.retired_certificates = retired;
  cfg.deployment_groups[0].sites = cfg.deployment_groups[0].sites.filter((s) => s.id !== "example-app");
  return cfg;
}

describe("retired certificate names", () => {
  it("rejects every invalid name form and duplicates", () => {
    const bad = ["", " ", " typotests.com", "typo tests.com", "typo/tests.com", "typo\\tests.com", "..", "foo..bar", ".typotests.com", "-typotests.com", "typo*.com", "typo?.com", "typo[tests].com"];
    for (const name of bad) {
      expect(retiredCertificateNameError(name), name).toBeTruthy();
    }
    expect(retiredCertificateNameError("typotests.com")).toBeNull();
    expect(retiredCertificateNameError("typotests.com-0001")).toBeNull();
    expect(() => parseRetiredCertificates(["typotests.com", "typotests.com"], "test")).toThrow(/duplicate/);
  });

  it("configs without the key produce no conflicts and an empty plan", () => {
    const cfg = structuredClone(EXAMPLE);
    delete cfg.deployment_groups[0].acme.retired_certificates;
    expect(findRetiredCertificateConflicts(cfg)).toEqual([]);
  });
});

describe("config refusal", () => {
  it("refuses an enabled site, a derived cert_name, and a certificate_only entry", () => {
    const enabled = structuredClone(EXAMPLE);
    enabled.deployment_groups[0].acme.retired_certificates = ["app.hdc.example.invalid"];
    expect(findRetiredCertificateConflicts(enabled).join("\n")).toMatch(/example-app/);

    const derived = structuredClone(EXAMPLE);
    derived.deployment_groups[0].sites.push({
      id: "derived-site",
      host_names: ["derived.hdc.example.invalid"],
      upstream: "http://192.0.2.50:8080",
      tls: { enabled: true },
    });
    derived.deployment_groups[0].acme.retired_certificates = ["derived.hdc.example.invalid"];
    expect(findRetiredCertificateConflicts(derived).join("\n")).toMatch(/derived cert_name/);

    const only = structuredClone(EXAMPLE);
    only.deployment_groups[0].sites.push({
      id: "mqtt-cert",
      host_names: ["mqtt.hdc.example.invalid"],
      certificate_only: true,
      tls: { enabled: true, cert_name: "mqtt.hdc.example.invalid" },
    });
    only.deployment_groups[0].acme.retired_certificates = ["mqtt.hdc.example.invalid"];
    expect(findRetiredCertificateConflicts(only).join("\n")).toMatch(/certificate_only/);
  });
});

describe("real retirement script", () => {
  function setup() {
    const root = tempDir();
    stubBin(root);
    const le = join(root, "letsencrypt");
    mkdirSync(join(root, "nginx"), { recursive: true });
    makeLineage(le, "typotests.com");
    makeLineage(le, "mail.typotests.com");
    makeLineage(le, "typotests.com-0001");
    makeLineage(le, "affine.example.invalid");
    return { root, le };
  }

  it("removes only the exact lineage and leaves neighbours and undeclared names", () => {
    const { root, le } = setup();
    const r = runRetire(root, "typotests.com");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/RETIRED typotests.com/);
    expect(existsSync(join(le, "live", "typotests.com"))).toBe(false);
    expect(existsSync(join(le, "archive", "typotests.com"))).toBe(false);
    expect(existsSync(join(le, "renewal", "typotests.com.conf"))).toBe(false);
    expect(existsSync(join(le, "live", "mail.typotests.com", "fullchain.pem"))).toBe(true);
    expect(existsSync(join(le, "live", "typotests.com-0001", "fullchain.pem"))).toBe(true);
    expect(existsSync(join(le, "live", "affine.example.invalid", "fullchain.pem"))).toBe(true);
    const log = readFileSync(join(root, "certbot.log"), "utf8");
    expect(log).toContain("delete --cert-name typotests.com --non-interactive");
    expect(log).not.toContain("mail.typotests.com");
  });

  it("removes partial leftovers when certbot does not", () => {
    const { root, le } = setup();
    writeExec(join(root, "bin"), "certbot", "#!/bin/bash\nexit 1\n");
    rmSync(join(le, "live", "typotests.com"), { recursive: true, force: true });
    rmSync(join(le, "renewal", "typotests.com.conf"), { force: true });
    const r = runRetire(root, "typotests.com");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(le, "archive", "typotests.com"))).toBe(false);
    expect(r.stdout).toMatch(/REMOVED archive/);
    expect(existsSync(join(le, "live", "mail.typotests.com"))).toBe(true);
  });

  it("is a no-op when the lineage is already gone", () => {
    const { root, le } = setup();
    rmSync(join(le, "live", "typotests.com"), { recursive: true, force: true });
    rmSync(join(le, "archive", "typotests.com"), { recursive: true, force: true });
    rmSync(join(le, "renewal", "typotests.com.conf"), { force: true });
    const r = runRetire(root, "typotests.com");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/ALREADY_GONE typotests.com/);
    expect(existsSync(join(root, "certbot.log"))).toBe(false);
  });

  it("refuses and deletes nothing when nginx still references the lineage", () => {
    const { root, le } = setup();
    writeFileSync(
      join(root, "nginx", "hdc-old.conf"),
      "ssl_certificate /etc/letsencrypt/live/typotests.com/fullchain.pem;\n",
    );
    const r = runRetire(root, "typotests.com");
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/REFUSED/);
    expect(existsSync(join(le, "live", "typotests.com", "fullchain.pem"))).toBe(true);
    expect(existsSync(join(le, "archive", "typotests.com"))).toBe(true);
    expect(existsSync(join(le, "renewal", "typotests.com.conf"))).toBe(true);
  });

  it("does not treat a longer lineage path as a reference to the retired name", () => {
    const { root, le } = setup();
    writeFileSync(
      join(root, "nginx", "hdc-mail.conf"),
      "ssl_certificate /etc/letsencrypt/live/typotests.com-0001/fullchain.pem;\nssl_certificate /etc/letsencrypt/live/mail.typotests.com/fullchain.pem;\n",
    );
    const r = runRetire(root, "typotests.com");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(le, "live", "typotests.com"))).toBe(false);
    expect(existsSync(join(le, "live", "mail.typotests.com", "fullchain.pem"))).toBe(true);
  });
});

describe("host orchestration", () => {
  it("runs the generated script through an exec and reports both nodes", () => {
    const root = tempDir();
    stubBin(root);
    const hosts = ["a", "b"].map((id) => {
      const le = join(root, id, "letsencrypt");
      mkdirSync(join(root, id, "nginx"), { recursive: true });
      makeLineage(le, "typotests.com");
      makeLineage(le, "mail.typotests.com");
      return { id, le };
    });
    for (const host of hosts) {
      const exec = {
        label: host.id,
        run(cmd) {
          const r = spawnSync("bash", ["-lc", cmd], {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${join(root, "bin")}:${process.env.PATH}`,
              HDC_LE_DIR: host.le,
              HDC_NGINX_DIR: join(root, host.id, "nginx"),
              HDC_CERTBOT_LOG: join(root, `${host.id}.certbot.log`),
            },
          });
          return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        },
      };
      const result = retireCertificatesOnHost({ exec, names: ["typotests.com"] });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.changed).toBe(true);
      expect(existsSync(join(host.le, "live", "typotests.com"))).toBe(false);
      expect(existsSync(join(host.le, "live", "mail.typotests.com", "fullchain.pem"))).toBe(true);
      const again = retireCertificatesOnHost({ exec, names: ["typotests.com"] });
      expect(again.changed).toBe(false);
      expect(again.lineages[0].already_gone).toBe(true);
    }
  });

  it("reports an offline node instead of success", () => {
    const exec = {
      label: "offline",
      run() {
        throw new Error("ssh: connect to host 192.0.2.21 port 22: Connection timed out");
      },
    };
    const probe = probeLineageOnHost(exec, "typotests.com");
    expect(probe.offline).toBe(true);
    const result = retireCertificatesOnHost({ exec, names: ["typotests.com"] });
    expect(result.ok).toBe(false);
    expect(result.lineages[0].offline).toBe(true);
  });
});

describe("dry run", () => {
  it("writes nothing, lists paths with --read-host, and says host state was not checked otherwise", () => {
    const cfg = baseCfg(["old.hdc.example.invalid"]);
    const groups = resolveNginxWafGroups(cfg, {});
    const unchecked = runMaintainDryRun({
      cfg,
      flags: { "dry-run": "", "retire-certs": "" },
      groupContexts: groups,
      allGroups: groups,
      siteFilter: undefined,
      readHost: false,
      renderDir: null,
      makeExec: () => {
        throw new Error("dry run without --read-host must not contact a host");
      },
    });
    expect(unchecked.retirement.hosts[0].message).toMatch(/host state wasn't checked/);

    const root = tempDir();
    const le = join(root, "letsencrypt");
    mkdirSync(join(root, "nginx"), { recursive: true });
    makeLineage(le, "old.hdc.example.invalid");
    const before = readFileSync(join(le, "renewal", "old.hdc.example.invalid.conf"), "utf8");
    const exec = {
      label: "fake",
      run(cmd) {
        const mapped = cmd
          .replaceAll("/etc/letsencrypt", le)
          .replaceAll("/etc/nginx", join(root, "nginx"));
        const r = spawnSync("bash", ["-lc", mapped], { encoding: "utf8" });
        return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    };
    const checked = runMaintainDryRun({
      cfg,
      flags: { "dry-run": "", "retire-certs": "", "read-host": "" },
      groupContexts: groups,
      allGroups: groups,
      siteFilter: undefined,
      readHost: true,
      renderDir: null,
      makeExec: () => exec,
    });
    const lineage = checked.retirement.hosts[0].lineages[0];
    expect(lineage.would_remove).toEqual([
      "/etc/letsencrypt/live/old.hdc.example.invalid",
      "/etc/letsencrypt/archive/old.hdc.example.invalid",
      "/etc/letsencrypt/renewal/old.hdc.example.invalid.conf",
    ]);
    expect(readFileSync(join(le, "renewal", "old.hdc.example.invalid.conf"), "utf8")).toBe(before);
    expect(existsSync(join(le, "live", "old.hdc.example.invalid", "fullchain.pem"))).toBe(true);
  });

  it("shows a refusal and --site skips retirement", () => {
    expect(validateMaintainArgv(["--retire-certs", "--site", "example-app"]).ok).toBe(false);
    const cfg = baseCfg(["app.hdc.example.invalid"]);
    const groups = resolveNginxWafGroups(cfg, { group: "edge", site: "example-proxied" });
    const skipped = runMaintainDryRun({
      cfg,
      flags: { "dry-run": "", site: "example-proxied", group: "edge" },
      groupContexts: groups,
      allGroups: resolveNginxWafGroups(cfg, {}),
      siteFilter: "example-proxied",
      readHost: false,
      renderDir: null,
      makeExec: () => ({ run: () => ({ status: 0, stdout: "", stderr: "" }) }),
    });
    expect(skipped.retirement.skipped).toBe(true);

    const conflictCfg = structuredClone(EXAMPLE);
    conflictCfg.deployment_groups[0].acme.retired_certificates = ["app.hdc.example.invalid"];
    const conflictGroups = resolveNginxWafGroups(conflictCfg, { group: "edge" });
    const refused = runMaintainDryRun({
      cfg: conflictCfg,
      flags: { "dry-run": "", "retire-certs": "" },
      groupContexts: conflictGroups,
      allGroups: conflictGroups,
      siteFilter: undefined,
      readHost: false,
      renderDir: null,
      makeExec: () => {
        throw new Error("conflict dry-run must not contact a host");
      },
    });
    expect(refused.ok).toBe(false);
    expect(refused.retirement_conflicts.join("\n")).toMatch(/example-app/);
  });
});

describe("cert HA tool skips retired names", () => {
  function pyEnv(root) {
    return {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      HDC_LE_DIR: join(root, "letsencrypt"),
      HDC_NGINX_WAF_CERTS_CONFIG: join(root, "certs.json"),
      HDC_NGINX_WAF_RETIRED_CERTS: join(root, "retired.json"),
      HDC_NGINX_WAF_CERTS_STATE: join(root, "state"),
      HDC_NGINX_WAF_CERTS_TEST: "1",
      HDC_CERTBOT_LOG: join(root, "certbot.log"),
      HDC_FAIL_RENEW: join(root, "fail-renew"),
    };
  }

  function setupPy() {
    const root = tempDir();
    stubBin(root);
    mkdirSync(join(root, "state"), { recursive: true });
    const le = join(root, "letsencrypt");
    makeLineage(le, "typotests.com");
    makeLineage(le, "mail.typotests.com");
    writeFileSync(
      join(root, "certs.json"),
      JSON.stringify({
        self: "vm-nginx-waf-a",
        nodes: [
          { id: "vm-nginx-waf-a", host: "192.0.2.20", user: "hdc", priority: 0 },
          { id: "vm-nginx-waf-b", host: "192.0.2.21", user: "hdc", priority: 1 },
        ],
      }),
    );
    writeFileSync(join(root, "retired.json"), JSON.stringify({ retired_certificates: ["typotests.com"] }));
    writeFileSync(join(root, "fail-renew"), "typotests.com\n");
    return root;
  }

  it("receive and send skip the retired name in both directions", () => {
    const root = setupPy();
    const env = pyEnv(root);
    const recv = spawnSync("python3", [PY, "serve-root", "receive typotests.com"], {
      encoding: "utf8",
      env,
      input: "not-a-tar",
    });
    expect(recv.status, recv.stderr).toBe(0);
    expect(recv.stdout).toMatch(/retired/);
    expect(existsSync(join(root, "letsencrypt", "live", "typotests.com", "fullchain.pem"))).toBe(true);

    const send = spawnSync("python3", [PY, "serve-root", "send typotests.com"], { encoding: "utf8", env });
    expect(send.status).toBe(2);
    expect(send.stderr).toMatch(/retired/);

    const sendMail = spawnSync("python3", [PY, "serve-root", "send mail.typotests.com"], { encoding: "utf8", env });
    expect(sendMail.status, sendMail.stderr).toBe(0);
    expect(sendMail.stdout.length).toBeGreaterThan(20);
  });

  it("renew does not fail on a retired lineage", () => {
    const root = setupPy();
    const env = pyEnv(root);
    const r = spawnSync("python3", [PY, "renew", "--force"], { encoding: "utf8", env });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const log = readFileSync(join(root, "certbot.log"), "utf8");
    expect(log).toContain("--cert-name mail.typotests.com");
    expect(log).not.toContain("--cert-name typotests.com");
  });

  it("a returning copy is not installed after the name is retired", () => {
    const root = setupPy();
    const le = join(root, "letsencrypt");
    rmSync(join(le, "live", "typotests.com"), { recursive: true, force: true });
    rmSync(join(le, "archive", "typotests.com"), { recursive: true, force: true });
    rmSync(join(le, "renewal", "typotests.com.conf"), { force: true });
    const env = pyEnv(root);
    const recv = spawnSync("python3", [PY, "serve-root", "receive typotests.com"], {
      encoding: "utf8",
      env,
      input: "peer-copy",
    });
    expect(recv.status).toBe(0);
    expect(existsSync(join(le, "live", "typotests.com"))).toBe(false);
  });
});

describe("legacy cert sync", () => {
  it("excludes the retired lineage and still syncs other names", () => {
    const root = tempDir();
    stubBin(root);
    const le = join(root, "letsencrypt");
    makeLineage(le, "typotests.com");
    makeLineage(le, "mail.typotests.com");
    const retired = join(root, "retired.json");
    writeFileSync(retired, JSON.stringify({ retired_certificates: ["typotests.com"] }));
    const script = renderCertSyncScript({ peerUser: "hdc", peerHost: "192.0.2.21" });
    const r = spawnSync("bash", ["-s"], {
      input: script,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HDC_LE_DIR: le,
        HDC_NGINX_WAF_RETIRED_CERTS: retired,
        HDC_RSYNC_LOG: join(root, "rsync.log"),
      },
    });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const log = readFileSync(join(root, "rsync.log"), "utf8");
    expect(log).toContain("--exclude");
    expect(log).toContain("/typotests.com");
    expect(log).not.toContain("/mail.typotests.com");
  });
});

describe("probe command shapes", () => {
  it("quotes the exact lineage path", () => {
    const cmds = lineageProbeCommands("typotests.com");
    expect(cmds.live).toBe("test -e '/etc/letsencrypt/live/typotests.com'");
    expect(cmds.nginxRef).toContain("/etc/letsencrypt/live/typotests.com/");
    expect(cmds.nginxRef).not.toContain("mail.typotests.com");
  });
});
