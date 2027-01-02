import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { createOctoSession, deployApiPlan, settingsPatch } from "./octopi-api.mjs";
import { normalizeDeployment, selectDeployment } from "./octopi-config.mjs";
import { deployOctopi } from "./octopi-deploy.mjs";
import { accessPathsToRemove, diskIdentityKey, diskSummary, evaluateDisk, normalizeDisk } from "./octopi-disk.mjs";
import { hashLinuxPassword, opensslCandidates, opensslStatus, planOrFlash } from "./octopi-flash.mjs";
import { extractZipEntry } from "./octopi-zip.mjs";
import { redactFirstBoot, renderFirstBoot } from "./octopi-firstboot.mjs";
import { deploySshPlan, sshArgv } from "./octopi-ssh.mjs";
import { readExistingSecret, resolveWifiSecrets, reuseOrCreateSecret } from "./octopi-vault.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");

const example = {
  system_id: "octopi-mk3",
  hostname: "octopi-mk3",
  host: "192.0.2.80",
  ssh: { user: "octopi", key_path: "%USERPROFILE%\\.ssh\\id_ed25519.pub" },
  interfaces: [
    {
      name: "wlan0",
      type: "wifi",
      wifi: { ssid: "example-iot", psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A", country: "US" },
    },
    { name: "eth0", type: "ethernet" },
  ],
  timezone: "America/New_York",
  flash: {
    expected_model: "NORELSYS 1081CS0",
    expected_size_bytes: 31200000000,
    size_tolerance_bytes: 1000000000,
  },
  octoprint: {
    admin_user: "admin",
    admin_password_vault_key: "HDC_OCTOPI_MK3_ADMIN_PASSWORD",
    api_key_env_name: "HDC_OCTOPI_MK3_API_KEY",
  },
};

function readerDisk(overrides = {}) {
  return normalizeDisk({
    Number: 1,
    SerialNumber: "",
    Size: 31200000000,
    BusType: "USB",
    FriendlyName: "NORELSYS 1081CS0",
    Model: "NORELSYS 1081CS0",
    IsBoot: false,
    IsSystem: false,
    volumes: [{ DriveLetter: "D", FileSystemLabel: "boot" }],
    ...overrides,
  });
}

describe("USB card reader identity", () => {
  const expected = {
    expectedModel: "NORELSYS 1081CS0",
    expectedSizeBytes: 31200000000,
    sizeToleranceBytes: 1000000000,
  };

  it("accepts the NORELSYS reader when serial is empty and model plus size match", () => {
    const verdict = evaluateDisk(readerDisk(), expected, { systemDrive: "C", oneDriveLetter: "C" });
    expect(verdict.ok).toBe(true);
    expect(verdict.identity).toBe("model-size");
  });

  it("accepts a size inside the tolerance", () => {
    const verdict = evaluateDisk(readerDisk({ Size: 31200000000 + 500000000 }), expected, { systemDrive: "C" });
    expect(verdict.ok).toBe(true);
  });

  it("refuses when serial is empty and neither model nor size matches", () => {
    const verdict = evaluateDisk(
      readerDisk({ FriendlyName: "Other Reader", Model: "Other Reader", Size: 8000000000 }),
      expected,
      { systemDrive: "C" },
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/neither|model and size/);
  });

  it("allows the card volume D: and still refuses boot, system, and OneDrive disks", () => {
    expect(evaluateDisk(readerDisk(), expected, { systemDrive: "C" }).ok).toBe(true);
    expect(evaluateDisk(readerDisk({ IsBoot: true }), expected, { systemDrive: "C" }).ok).toBe(false);
    expect(evaluateDisk(readerDisk({ IsSystem: true }), expected, { systemDrive: "C" }).ok).toBe(false);
    expect(
      evaluateDisk(readerDisk({ volumes: [{ DriveLetter: "C", FileSystemLabel: "Windows" }] }), expected, {
        systemDrive: "C",
      }).ok,
    ).toBe(false);
    expect(
      evaluateDisk(readerDisk({ volumes: [{ DriveLetter: "E", FileSystemLabel: "OneDrive" }] }), expected, {
        systemDrive: "C",
        oneDriveLetter: "E",
      }).ok,
    ).toBe(false);
  });

  it("refuses a non-USB bus and a disk over 256 GB", () => {
    expect(evaluateDisk(readerDisk({ BusType: "NVMe" }), expected, { systemDrive: "C" }).ok).toBe(false);
    expect(
      evaluateDisk(readerDisk({ Size: 300 * 1024 * 1024 * 1024 }), { ...expected, expectedSizeBytes: 300 * 1024 * 1024 * 1024 }, { systemDrive: "C" }).ok,
    ).toBe(false);
  });

  it("records removable media and refuses a non-removable non-USB disk", () => {
    const usb = evaluateDisk(readerDisk({ IsRemovable: false, MediaType: "Fixed hard disk media" }), expected, { systemDrive: "C" });
    expect(usb.ok).toBe(true);
    expect(diskSummary(readerDisk({ IsRemovable: false, MediaType: "Fixed hard disk media" })).isRemovable).toBe(false);
    const sd = evaluateDisk(
      readerDisk({ BusType: "SD", IsRemovable: false, MediaType: "Fixed hard disk media" }),
      expected,
      { systemDrive: "C" },
    );
    expect(sd.ok).toBe(false);
    expect(sd.reasons.join(" ")).toMatch(/not removable/);
  });

  it("refuses a letterless system volume when ConvertTo-Json collapsed volumes to one object", () => {
    const collapsed = readerDisk({
      volumes: { DriveLetter: "", FileSystemLabel: "System", Path: "C:\\", AccessPaths: { 0: "C:\\" }, IsSystem: true },
    });
    expect(Array.isArray(collapsed.volumes)).toBe(true);
    expect(collapsed.volumes).toHaveLength(1);
    const verdict = evaluateDisk(collapsed, expected, { systemDrive: "C" });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/system volume/);
    const missing = normalizeDisk({ ...readerDisk(), volumes: null });
    expect(missing.volumes).toEqual([]);
  });

  it("refuses a system or OneDrive volume that has no drive letter", () => {
    const system = evaluateDisk(
      readerDisk({ volumes: [{ DriveLetter: "", FileSystemLabel: "System", Path: "C:\\", AccessPaths: ["C:\\"], IsSystem: true }] }),
      expected,
      { systemDrive: "C" },
    );
    expect(system.ok).toBe(false);
    const oneDrive = evaluateDisk(
      readerDisk({
        volumes: [{ DriveLetter: "", FileSystemLabel: "Data", Path: "C:\\Users\\ops\\OneDrive", AccessPaths: ["C:\\Users\\ops\\OneDrive\\"] }],
      }),
      expected,
      { systemDrive: "C", oneDrivePath: "C:\\Users\\ops\\OneDrive" },
    );
    expect(oneDrive.ok).toBe(false);
  });

  it("detects a disk identity change between checks", () => {
    const first = readerDisk();
    const second = readerDisk({ Size: 31200000001 });
    expect(diskIdentityKey(first)).not.toBe(diskIdentityKey(second));
  });

  it("refuses a serial mismatch even when the model matches", () => {
    const verdict = evaluateDisk(readerDisk({ SerialNumber: "READER-B" }), { ...expected, expectedSerial: "READER-A" }, { systemDrive: "C" });
    expect(verdict.ok).toBe(false);
  });
});

describe("first-boot rendering", () => {
  const files = renderFirstBoot({
    hostname: "octopi-mk3",
    user: "octopi",
    passwordHash: "$6$testsalt$testhashvalue",
    sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey hdc",
    timezone: "America/New_York",
    network: "wifi",
    ssid: "example-iot",
    psk: "super-secret-psk",
    country: "US",
  });

  it("writes the files this OctoPi image consumes", () => {
    expect(files["custom.toml"]).toContain("config_version = 1");
    expect(files["custom.toml"]).toContain('hostname = "octopi-mk3"');
    expect(files["custom.toml"]).toContain('country = "US"');
    expect(files["custom.toml"]).toContain('timezone = "America/New_York"');
    expect(files["custom.toml"]).toContain("password_authentication = false");
    expect(files["userconf.txt"]).toMatch(/^octopi:\$6\$/);
    expect(files["wifi.nmconnection"]).toContain("ssid=example-iot");
    expect(files["wifi.nmconnection"]).toContain("psk=super-secret-psk");
    expect(files["custom.toml"]).not.toContain("octopi-wpa-supplicant");
  });

  it("redacts the Wi-Fi passphrase and password hash from the dry-run preview", () => {
    const preview = redactFirstBoot(files, ["super-secret-psk"]);
    const text = JSON.stringify(preview);
    expect(text).not.toContain("super-secret-psk");
    expect(text).not.toContain("$6$testsalt$testhashvalue");
    expect(text).toContain("[redacted]");
  });
});

describe("vault reads", () => {
  it("accepts a literal ssid and reads only the existing passphrase key", async () => {
    const calls = [];
    const vault = {
      async getSecret(key, opts) {
        calls.push({ key, opts });
        if (key === "HDC_UNIFI_SSID_EXAMPLE_A") return "existing-passphrase";
        return "";
      },
      async setSecret() {
        throw new Error("flash must not create a secret");
      },
    };
    const wifi = await resolveWifiSecrets(normalizeDeployment(example), vault);
    expect(wifi).toEqual({ ssid: "example-iot", psk: "existing-passphrase" });
    expect(calls).toEqual([{ key: "HDC_UNIFI_SSID_EXAMPLE_A", opts: { optional: true } }]);
  });

  it("resolves ssid_vault_key and fails clearly when the key is missing", async () => {
    const deployment = normalizeDeployment({
      ...example,
      interfaces: [
        {
          name: "wlan0",
          type: "wifi",
          wifi: { ssid_vault_key: "HDC_UNIFI_SSID_NAME", psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A", country: "US" },
        },
      ],
    });
    const vault = {
      async getSecret(key, opts) {
        expect(opts).toEqual({ optional: true });
        if (key === "HDC_UNIFI_SSID_NAME") return "iot-ssid";
        return "";
      },
    };
    await expect(resolveWifiSecrets(deployment, vault)).rejects.toThrow(/HDC_UNIFI_SSID_EXAMPLE_A is missing.*bw sync/);
    await expect(readExistingSecret(vault, "HDC_MISSING", "Wi-Fi")).rejects.toThrow(/does not create/);
  });
});

describe("SSH and API plans", () => {
  it("keeps secrets out of ssh argv", () => {
    const deployment = normalizeDeployment(example);
    const plan = deploySshPlan(deployment);
    const text = JSON.stringify(plan);
    expect(text).not.toContain("super-secret-psk");
    expect(text).not.toContain("admin-password");
    expect(plan.probe).toContain("-i");
    expect(plan.probe.join(" ")).toContain("octopi@192.0.2.80");
    expect(sshArgv({ user: "octopi", host: "192.0.2.80", privateKey: "/tmp/id", remote: "uname -s" }).join(" ")).not.toMatch(/password|psk/i);
  });

  it("targets host even when eth0 is also listed", () => {
    const deployment = normalizeDeployment({
      ...example,
      host: "octopi-mk3.example.invalid",
    });
    const plan = deploySshPlan(deployment);
    expect(plan.probe.join(" ")).toContain("octopi@octopi-mk3.example.invalid");
    expect(JSON.stringify(deployApiPlan(deployment))).toContain("octopi-mk3.example.invalid");
    expect(JSON.stringify(plan)).not.toContain("wlan0");
  });

  it("plans OctoPrint 2.0.3 settings without embedding the API key", () => {
    const deployment = selectDeployment({ deployments: [example] });
    const patch = settingsPatch(deployment);
    expect(patch.printerConnection.preferred.parameters).toEqual({ port: "AUTO", baudrate: 115200 });
    expect(patch.webcam.webcamEnabled).toBe(false);
    expect(patch.plugins.tracking.enabled).toBe(false);
    expect(patch.server.onlineCheck.enabled).toBe(true);
    expect(JSON.stringify(deployApiPlan(deployment))).not.toContain("HDC_OCTOPI");
  });
});

function hooksUrl() {
  const candidates = [
    join(process.cwd(), "apps/hdc-cli/lib/package/preload.mjs"),
    join(process.cwd(), "../hdc/apps/hdc-cli/lib/package/preload.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  throw new Error("hdc package preload.mjs not found");
}

describe("interfaces and host", () => {
  it("accepts wifi plus optional ethernet and rejects the old network fields", () => {
    const deployment = normalizeDeployment(example);
    expect(deployment.host).toBe("192.0.2.80");
    expect(deployment.interfaces.map((iface) => iface.name)).toEqual(["wlan0", "eth0"]);
    expect(deployment.wifi.pskVaultKey).toBe("HDC_UNIFI_SSID_EXAMPLE_A");
    expect(() => normalizeDeployment({ ...example, network: "wifi" })).toThrow(/interfaces replaces network/);
    expect(() => normalizeDeployment({ ...example, ip: "192.0.2.80" })).toThrow(/host is the SSH and API target/);
    const named = normalizeDeployment({ ...example, dns_name: "octopi-mk3.example.invalid" });
    expect(named.dnsName).toBe("octopi-mk3.example.invalid");
    expect(named.host).toBe("192.0.2.80");
    expect(() => normalizeDeployment({ ...example, dns_name: "not a host" })).toThrow(/FQDN/);
    expect(() =>
      normalizeDeployment({
        ...example,
        interfaces: [{ name: "wlan0", type: "wifi", wifi: { ssid: "example-iot", psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A", country: "gb" } }],
      }),
    ).toThrow(/two-letter uppercase/);
    expect(
      normalizeDeployment({
        ...example,
        interfaces: [{ name: "wlan0", type: "wifi", wifi: { ssid: "example-iot", psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A", country: "GB" } }],
      }).wifi.country,
    ).toBe("GB");
    expect(() => normalizeDeployment({ ...example, ssh: { user: "octopi", key_path: "%USERPROFILE%\\.ssh\\id_ed25519" } })).toThrow(/\.pub/);
    expect(normalizeDeployment({ ...example, ssh: { user: "_octopi", key_path: "%USERPROFILE%\\.ssh\\id_ed25519.pub" } }).ssh.user).toBe("_octopi");
    expect(normalizeDeployment({ ...example, ssh: { user: "octopi_user", key_path: "%USERPROFILE%\\.ssh\\id_ed25519.pub" } }).ssh.user).toBe("octopi_user");
    expect(() => normalizeDeployment({ ...example, ssh: { user: "Octopi", key_path: "%USERPROFILE%\\.ssh\\id_ed25519.pub" } })).toThrow(/ssh\.user/);
    expect(() =>
      normalizeDeployment({
        ...example,
        interfaces: [{ name: "wlan1", type: "wifi", wifi: { ssid: "example-iot", psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A", country: "US" } }],
      }),
    ).toThrow(/wlan0/);
  });

  it("skips Wi-Fi when only ethernet is listed", async () => {
    const deployment = normalizeDeployment({
      ...example,
      interfaces: [{ name: "eth0", type: "ethernet" }],
    });
    expect(deployment.wifi).toBeNull();
    const wifi = await resolveWifiSecrets(deployment, {
      async getSecret() {
        throw new Error("ethernet-only flash must not read Wi-Fi secrets");
      },
    });
    expect(wifi).toEqual({ ssid: "", psk: "" });
    const files = renderFirstBoot({
      hostname: "octopi-mk3",
      user: "octopi",
      passwordHash: "$6$testsalt$testhashvalue",
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey hdc",
      timezone: "America/New_York",
      network: "ethernet",
    });
    expect(files["custom.toml"]).not.toContain("[wlan]");
    expect(files["wifi.nmconnection"]).toContain("# psk=set your password here");
    expect(files["wifi.nmconnection"]).not.toMatch(/^psk=/m);
  });
});

describe("admin password vault", () => {
  it("creates and stores a missing admin password before returning it", async () => {
    const stored = [];
    const vault = {
      async getSecret() {
        return "";
      },
      async setSecretConfirmed(key, value) {
        stored.push({ key, value });
      },
    };
    const logs = [];
    const result = await reuseOrCreateSecret(vault, "HDC_OCTOPI_MK3_ADMIN_PASSWORD", "OctoPrint admin password", {
      log: (line) => logs.push(line),
      generate: () => "generated-admin-secret",
    });
    expect(stored).toEqual([{ key: "HDC_OCTOPI_MK3_ADMIN_PASSWORD", value: "generated-admin-secret" }]);
    expect(result).toEqual({ value: "generated-admin-secret", created: true, wouldCreate: false });
    expect(logs.join("\n")).not.toContain("generated-admin-secret");
  });

  it("reuses an existing admin password and does not write", async () => {
    const vault = {
      async getSecret(key, opts) {
        expect(opts).toEqual({ optional: true });
        expect(key).toBe("HDC_OCTOPI_MK3_ADMIN_PASSWORD");
        return "existing-admin-secret";
      },
      async setSecretConfirmed() {
        throw new Error("existing admin password must be reused");
      },
    };
    const result = await reuseOrCreateSecret(vault, "HDC_OCTOPI_MK3_ADMIN_PASSWORD", "OctoPrint admin password", {
      generate: () => "should-not-generate",
    });
    expect(result.value).toBe("existing-admin-secret");
    expect(result.created).toBe(false);
  });

  it("dry-run reports which secrets would be created and writes nothing", async () => {
    const deployment = normalizeDeployment(example);
    const vault = {
      async getSecret() {
        return "";
      },
      async setSecretConfirmed() {
        throw new Error("dry-run must not write vault secrets");
      },
    };
    const logs = [];
    const result = await deployOctopi({
      deployment,
      vault,
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(result.plan.vault).toEqual({
      admin_password_key: "HDC_OCTOPI_MK3_ADMIN_PASSWORD",
      admin_password_would_create: true,
      api_key: "HDC_OCTOPI_MK3_API_KEY",
      api_key_would_create: true,
    });
    expect(result.plan.host).toBe("192.0.2.80");
    expect(logs.join("\n")).toContain("would create vault key HDC_OCTOPI_MK3_ADMIN_PASSWORD");
    expect(logs.join("\n")).toContain("would create vault key HDC_OCTOPI_MK3_API_KEY");
    expect(JSON.stringify(result)).not.toMatch(/generated-admin|existing-admin/);
  });

  it("stores a generated admin password before the first-run access-control call that uses it", async () => {
    const deployment = normalizeDeployment(example);
    const events = [];
    let storedPassword = "";
    const vault = {
      async getSecret() {
        return "";
      },
      async setSecretConfirmed(key, value) {
        events.push(`store:${key}`);
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") {
          storedPassword = value;
          expect(value.length).toBeGreaterThan(16);
        }
      },
    };
    const reply = (status, payload, cookies = []) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { getSetCookie: () => cookies, get: () => null },
      text: async () => (payload == null ? "" : JSON.stringify(payload)),
    });
    const fetchImpl = async (url, init = {}) => {
      events.push(`fetch:${String(url)}`);
      const body = typeof init.body === "string" ? init.body : "";
      if (String(url) === "http://192.0.2.80/" || String(url) === "http://192.0.2.80") {
        return reply(200, null, ["csrf_token_P80=csrf-test-token; Path=/"]);
      }
      if (String(url).endsWith("/api/version")) return reply(200, { server: "2.0.3" });
      if (String(url).includes("/plugin/corewizard/acl")) {
        expect(events).toContain("store:HDC_OCTOPI_MK3_ADMIN_PASSWORD");
        expect(storedPassword.length).toBeGreaterThan(16);
        expect(body).toContain(storedPassword);
        expect(init.headers["X-CSRF-Token"]).toBe("csrf-test-token");
        return reply(204, null);
      }
      if (String(url).includes("/api/login") && init.method === "POST") {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed.passive) return reply(200, { name: "_guest" });
        expect(parsed.user).toBe("admin");
        expect(parsed.pass).toBe(storedPassword);
        expect(init.headers["X-CSRF-Token"]).toBe("csrf-test-token");
        return reply(200, { name: "admin", admin: true });
      }
      if (String(url).includes("/api/plugin/appkeys") && init.method === "POST") {
        return reply(200, { api_key: "app-key-value" });
      }
      if (String(url).includes("/api/plugin/appkeys")) return reply(404, null);
      if (String(url).includes("/api/printerprofiles/") && (!init.method || init.method === "GET")) {
        return reply(404, null);
      }
      return reply(200, {});
    };
    const logs = [];
    const result = await deployOctopi({
      deployment,
      vault,
      dryRun: false,
      log: (line) => logs.push(line),
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(events.indexOf("store:HDC_OCTOPI_MK3_ADMIN_PASSWORD")).toBeGreaterThan(-1);
    expect(events.indexOf("store:HDC_OCTOPI_MK3_ADMIN_PASSWORD")).toBeLessThan(
      events.findIndex((row) => row.includes("/plugin/corewizard/acl")),
    );
    expect(events).toContain("store:HDC_OCTOPI_MK3_API_KEY");
    expect(logs.join("\n")).not.toContain("app-key-value");
    expect(JSON.stringify(result)).not.toContain("app-key-value");
  });

  it("sends the OctoPrint CSRF cookie back on the first-admin and app-key posts", async () => {
    const session = createOctoSession("http://192.0.2.80", async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      if (String(url).endsWith("/") && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["session=abc; Path=/", "csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "<html></html>",
        };
      }
      const token = init.headers?.["X-CSRF-Token"];
      const cookie = init.headers?.Cookie || "";
      if (method === "POST" && (token !== "csrf-test-token" || !cookie.includes("csrf_token_P80=csrf-test-token"))) {
        return { ok: false, status: 400, headers: { getSetCookie: () => [] }, text: async () => "CSRF validation failed" };
      }
      return { ok: true, status: 204, headers: { getSetCookie: () => [] }, text: async () => "" };
    });
    await session.refresh();
    const fetchImpl = session.wrap(async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      const token = init.headers?.["X-CSRF-Token"];
      if (method === "POST" && token !== "csrf-test-token") {
        return { ok: false, status: 400, text: async () => "CSRF validation failed" };
      }
      return { ok: true, status: 204, text: async () => "" };
    });
    const denied = await fetchImpl("http://192.0.2.80/plugin/corewizard/acl", { method: "POST", headers: {} });
    expect(denied.status).toBe(204);
    const bare = await session.wrap(async (_url, init = {}) => {
      if (!init.headers?.["X-CSRF-Token"]) {
        return { ok: false, status: 400, text: async () => "CSRF validation failed" };
      }
      return { ok: true, status: 200, text: async () => "" };
    })("http://192.0.2.80/api/plugin/appkeys", { method: "POST" });
    expect(bare.status).toBe(200);

    const deployment = normalizeDeployment(example);
    const vault = {
      async getSecret() {
        return "";
      },
      async setSecretConfirmed() {},
    };
    const seen = [];
    const csrfFetch = async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      seen.push({ url: String(url), method, token: init.headers?.["X-CSRF-Token"] || "", cookie: init.headers?.Cookie || "" });
      if (String(url) === "http://192.0.2.80/" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "",
        };
      }
      if (method !== "GET" && init.headers?.["X-CSRF-Token"] !== "csrf-test-token") {
        return { ok: false, status: 400, headers: { getSetCookie: () => [] }, text: async () => "CSRF validation failed" };
      }
      if (String(url).endsWith("/api/version")) {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ server: "2.0.3" }) };
      }
      if (String(url).includes("/plugin/corewizard/acl")) {
        return { ok: true, status: 204, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/login") && method === "POST") {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ name: "admin", admin: true }) };
      }
      if (String(url).includes("/api/plugin/appkeys") && method === "POST") {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ api_key: "app-key-value" }) };
      }
      if (String(url).includes("/api/plugin/appkeys")) {
        return { ok: false, status: 404, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/printerprofiles/") && method === "GET") {
        return { ok: false, status: 404, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => "{}" };
    };
    const result = await deployOctopi({
      deployment,
      vault,
      dryRun: false,
      log: () => {},
      fetchImpl: csrfFetch,
    });
    expect(result.ok).toBe(true);
    const acl = seen.find((row) => row.url.includes("/plugin/corewizard/acl"));
    const appkeys = seen.find((row) => row.url.includes("/api/plugin/appkeys") && row.method === "POST");
    expect(acl?.token).toBe("csrf-test-token");
    expect(acl?.cookie).toContain("csrf_token_P80=csrf-test-token");
    expect(appkeys?.token).toBe("csrf-test-token");
    const login = seen.find((row) => row.url.includes("/api/login") && row.method === "POST");
    expect(login?.token).toBe("csrf-test-token");
  });

  it("skips admin creation when firstRun is false and requires the existing admin password", async () => {
    const deployment = normalizeDeployment({ ...example, octoprint: { ...example.octoprint, admin_user: "dukk" } });
    const stored = [];
    const vault = {
      async getSecret(key) {
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") return "configured-admin-secret";
        return "";
      },
      async setSecretConfirmed(key, value) {
        stored.push(key);
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") {
          throw new Error("already-configured deploy must not write a new admin password");
        }
        expect(key).toBe("HDC_OCTOPI_MK3_API_KEY");
        expect(value).toBe("app-key-value");
      },
    };
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? init.body : "";
      seen.push({ url: String(url), method, body });
      if (String(url) === "http://192.0.2.80/" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "",
        };
      }
      if (String(url).endsWith("/api/version")) {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ server: "2.0.3" }) };
      }
      if (String(url).endsWith("/api/settings") && method === "GET") {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ firstRun: false }) };
      }
      if (String(url).includes("/plugin/corewizard/acl")) {
        throw new Error("already-configured deploy must not create the first admin");
      }
      if (String(url).includes("/api/login") && method === "POST") {
        const parsed = JSON.parse(body);
        expect(parsed.user).toBe("dukk");
        expect(parsed.pass).toBe("configured-admin-secret");
        expect(init.headers["X-CSRF-Token"]).toBe("csrf-test-token");
        return { ok: true, status: 200, headers: { getSetCookie: () => ["session=login; Path=/"] }, text: async () => JSON.stringify({ name: "dukk", admin: true }) };
      }
      if (String(url).includes("/api/plugin/appkeys") && method === "POST") {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ api_key: "app-key-value" }) };
      }
      if (String(url).includes("/api/plugin/appkeys")) {
        return { ok: false, status: 404, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/printerprofiles/") && method === "GET") {
        return { ok: false, status: 404, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => "{}" };
    };
    const logs = [];
    const result = await deployOctopi({
      deployment,
      vault,
      dryRun: false,
      log: (line) => logs.push(line),
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(stored).toEqual(["HDC_OCTOPI_MK3_API_KEY"]);
    expect(seen.some((row) => row.url.includes("/plugin/corewizard/acl"))).toBe(false);
    expect(logs.join("\n")).toContain("firstRun false");
    expect(logs.join("\n")).not.toContain("configured-admin-secret");
    expect(JSON.stringify(result)).not.toContain("configured-admin-secret");
  });

  it("does not create an admin password when first-run is done and the vault key is missing", async () => {
    const deployment = normalizeDeployment(example);
    const vault = {
      async getSecret() {
        return "";
      },
      async setSecretConfirmed() {
        throw new Error("missing configured admin password must not be generated");
      },
    };
    const fetchImpl = async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      if (String(url) === "http://192.0.2.80/" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "",
        };
      }
      if (String(url).endsWith("/api/version")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).endsWith("/api/settings") && method === "GET") {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).endsWith("/api/server")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/login")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };
    await expect(
      deployOctopi({
        deployment,
        vault,
        dryRun: false,
        log: () => {},
        fetchImpl,
      }),
    ).rejects.toThrow(/HDC_OCTOPI_MK3_ADMIN_PASSWORD is missing or empty[\s\S]*bw sync/);
  });

  it("treats corewizard acl 403 as already configured and logs in instead of failing", async () => {
    const deployment = normalizeDeployment({ ...example, octoprint: { ...example.octoprint, admin_user: "dukk" } });
    const vault = {
      async getSecret(key) {
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") return "configured-admin-secret";
        return "";
      },
      async setSecretConfirmed(key) {
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") {
          throw new Error("403 first-run path must not write a new admin password");
        }
      },
    };
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      seen.push({ url: String(url), method });
      if (String(url) === "http://192.0.2.80/" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "",
        };
      }
      if (String(url).endsWith("/api/version")) {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ server: "2.0.3" }) };
      }
      if (String(url).endsWith("/api/settings") && method === "GET") {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => "{}" };
      }
      if (String(url).endsWith("/api/server")) {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => "{}" };
      }
      if (String(url).includes("/plugin/corewizard/acl")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "Forbidden" };
      }
      if (String(url).includes("/api/login") && method === "POST") {
        const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (parsed.passive) {
          return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ name: "_guest" }) };
        }
        expect(parsed.user).toBe("dukk");
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ name: "dukk", admin: true }) };
      }
      if (String(url).includes("/api/plugin/appkeys") && method === "POST") {
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ api_key: "app-key-value" }) };
      }
      if (String(url).includes("/api/plugin/appkeys")) {
        return { ok: false, status: 404, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/printerprofiles/") && method === "GET") {
        return { ok: false, status: 404, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => "{}" };
    };
    const result = await deployOctopi({
      deployment,
      vault,
      dryRun: false,
      log: () => {},
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(seen.some((row) => row.url.includes("/plugin/corewizard/acl"))).toBe(true);
    expect(seen.some((row) => row.url.includes("/api/login") && row.method === "POST")).toBe(true);
  });

  it("stops before settings writes when the logged-in user is not an admin", async () => {
    const deployment = normalizeDeployment({ ...example, octoprint: { ...example.octoprint, admin_user: "hdc" } });
    const vault = {
      async getSecret(key) {
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") return "configured-admin-secret";
        return "";
      },
      async setSecretConfirmed() {
        throw new Error("non-admin deploy must not store an application key");
      },
    };
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      seen.push({ url: String(url), method });
      if (String(url) === "http://192.0.2.80/" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "",
        };
      }
      if (String(url).endsWith("/api/version")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).endsWith("/api/settings") && method === "GET") {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).endsWith("/api/server")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/login") && method === "POST") {
        const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (parsed.passive) {
          return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
        }
        expect(parsed.user).toBe("hdc");
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => [] },
          text: async () => JSON.stringify({ name: "hdc", admin: false }),
        };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };
    await expect(
      deployOctopi({
        deployment,
        vault,
        dryRun: false,
        log: () => {},
        fetchImpl,
      }),
    ).rejects.toThrow(/user hdc is not an admin[\s\S]*SETTINGS\/admin[\s\S]*Stopping before settings writes/);
    expect(seen.some((row) => row.url.includes("/api/settings") && row.method === "POST")).toBe(false);
    expect(seen.some((row) => row.url.includes("/api/plugin/appkeys"))).toBe(false);
  });

  it("reports a 403 application-key failure with the user and stops before settings writes", async () => {
    const deployment = normalizeDeployment({ ...example, octoprint: { ...example.octoprint, admin_user: "hdc" } });
    const vault = {
      async getSecret(key) {
        if (key === "HDC_OCTOPI_MK3_ADMIN_PASSWORD") return "configured-admin-secret";
        return "";
      },
      async setSecretConfirmed() {
        throw new Error("403 app-key path must not store a key");
      },
    };
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      seen.push({ url: String(url), method });
      if (String(url) === "http://192.0.2.80/" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ["csrf_token_P80=csrf-test-token; Path=/"] },
          text: async () => "",
        };
      }
      if (String(url).endsWith("/api/version")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).endsWith("/api/settings") && method === "GET") {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).endsWith("/api/server")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
      }
      if (String(url).includes("/api/login") && method === "POST") {
        const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (parsed.passive) {
          return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "" };
        }
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ name: "hdc", admin: true }) };
      }
      if (String(url).includes("/api/plugin/appkeys")) {
        return { ok: false, status: 403, headers: { getSetCookie: () => [] }, text: async () => "Forbidden" };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };
    await expect(
      deployOctopi({
        deployment,
        vault,
        dryRun: false,
        log: () => {},
        fetchImpl,
      }),
    ).rejects.toThrow(/user hdc cannot read the hdc application key \(HTTP 403\)[\s\S]*Stopping before settings writes/);
    expect(seen.some((row) => row.url.includes("/api/printerprofiles"))).toBe(false);
    expect(seen.some((row) => row.method === "POST" && row.url.includes("/api/settings"))).toBe(false);
  });
});

describe("flash script refusals", () => {
  it("prints help before any config work", () => {
    const result = spawnSync(process.execPath, ["--import", hooksUrl(), join(packageRoot, "flash", "run.mjs"), "--help"], {
      encoding: "utf8",
      env: { ...process.env, HDC_PRIVATE_ROOT: join(tmpdir(), "hdc-octopi-help-missing") },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("--disk");
    expect(result.stdout).toBe("");
  });

  it("dry-run refuses a disk that matches neither serial nor model and size", () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-octopi-"));
    const dir = join(root, "clumps", "services", "octopi");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), `${JSON.stringify({ schema_version: 1, deployments: [example] }, null, 2)}\n`);
    const fixture = join(root, "disk.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        Number: 1,
        SerialNumber: "",
        Size: 8000000000,
        BusType: "USB",
        FriendlyName: "Other Reader",
        Model: "Other Reader",
        IsBoot: false,
        IsSystem: false,
        volumes: [{ DriveLetter: "D", FileSystemLabel: "boot" }],
        systemDrive: "C",
      }),
    );
    const result = spawnSync(
      process.execPath,
      ["--import", hooksUrl(), join(packageRoot, "flash", "run.mjs"), "--disk", "1", "--dry-run", "--disk-json", fixture],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HDC_PRIVATE_ROOT: root,
          HDC_UNIFI_SSID_EXAMPLE_A: "existing-passphrase",
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing disk/);
    expect(result.stdout).not.toContain("existing-passphrase");
    expect(result.stderr).not.toContain("existing-passphrase");
  });

  it("dry-run accepts the NORELSYS reader and redacts the passphrase", () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-octopi-"));
    const dir = join(root, "clumps", "services", "octopi");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), `${JSON.stringify({ schema_version: 1, deployments: [example] }, null, 2)}\n`);
    const fixture = join(root, "disk.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        Number: 1,
        SerialNumber: "",
        Size: 31200000000,
        BusType: "USB",
        FriendlyName: "NORELSYS 1081CS0",
        Model: "NORELSYS 1081CS0",
        IsBoot: false,
        IsSystem: false,
        volumes: [{ DriveLetter: "D", FileSystemLabel: "boot" }],
        systemDrive: "C",
      }),
    );
    const result = spawnSync(
      process.execPath,
      ["--import", hooksUrl(), join(packageRoot, "flash", "run.mjs"), "--disk", "1", "--dry-run", "--disk-json", fixture],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HDC_PRIVATE_ROOT: root,
          HDC_UNIFI_SSID_EXAMPLE_A: "existing-passphrase",
          HDC_OCTOPI_MK3_PI_PASSWORD: "existing-pi-password",
        },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("NORELSYS 1081CS0");
    expect(result.stdout).not.toContain("existing-passphrase");
    expect(result.stderr).not.toContain("existing-passphrase");
    expect(result.stdout).toContain("[redacted]");
    expect(result.stdout).toContain("wlan0");
    expect(result.stdout).toContain("eth0");
    expect(result.stdout).toContain("openssl");
    expect(result.stdout).toContain("HDC_OCTOPI_MK3_PI_PASSWORD");
    expect(result.stdout).not.toContain("dry-run-password");
    expect(result.stdout).not.toContain("existing-pi-password");
    expect(result.stderr).not.toContain("existing-pi-password");
    expect(result.stderr).toContain("elevation check skipped outside Windows");
    expect(hashLinuxPassword("octopi-test-password")).toMatch(/^\$6\$/);
  });

  it("dry-run firstboot-only keeps the disk checks and does not claim an image write", () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-octopi-"));
    const dir = join(root, "clumps", "services", "octopi");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), `${JSON.stringify({ schema_version: 1, deployments: [example] }, null, 2)}\n`);
    const fixture = join(root, "disk.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        Number: 1,
        SerialNumber: "",
        Size: 31200000000,
        BusType: "USB",
        FriendlyName: "NORELSYS 1081CS0",
        Model: "NORELSYS 1081CS0",
        IsBoot: false,
        IsSystem: false,
        IsRemovable: false,
        MediaType: "Fixed hard disk media",
        volumes: [{ DriveLetter: "D", FileSystemLabel: "boot" }],
        systemDrive: "C",
      }),
    );
    const result = spawnSync(
      process.execPath,
      ["--import", hooksUrl(), join(packageRoot, "flash", "run.mjs"), "--disk", "1", "--dry-run", "--firstboot-only", "--disk-json", fixture],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HDC_PRIVATE_ROOT: root,
          HDC_UNIFI_SSID_EXAMPLE_A: "existing-passphrase",
          HDC_OCTOPI_MK3_PI_PASSWORD: "existing-pi-password",
        },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("\"firstbootOnly\": true");
    expect(result.stdout).toContain("\"isRemovable\": false");
    expect(result.stderr).not.toContain("existing-passphrase");
    expect(result.stdout).not.toContain("existing-pi-password");
  });

  it("probes Git openssl paths when openssl is not the only candidate", () => {
    const candidates = opensslCandidates({
      ProgramFiles: "C:\\Program Files",
      LOCALAPPDATA: "C:\\Users\\ops\\AppData\\Local",
    });
    expect(candidates[0]).toBe("openssl");
    expect(candidates.some((path) => path.includes("Git") && path.includes("usr") && path.endsWith("openssl.exe"))).toBe(true);
    expect(candidates.some((path) => path.includes("Git") && path.includes("mingw64") && path.endsWith("openssl.exe"))).toBe(true);
    expect(candidates.some((path) => path.includes("AppData") && path.includes("Programs") && path.endsWith("openssl.exe"))).toBe(true);
    expect(opensslStatus().present).toBe(true);
    expect(hashLinuxPassword("octopi-test-password")).toMatch(/^\$6\$/);
  });

  it("keeps D: and skips a volume GUID path when choosing paths to remove", () => {
    const disk = readerDisk({
      volumes: [
        {
          DriveLetter: "D",
          FileSystemLabel: "boot",
          Path: "D:\\",
          AccessPaths: ["D:\\", "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\"],
        },
      ],
    });
    expect(
      evaluateDisk(
        disk,
        { expectedModel: "NORELSYS 1081CS0", expectedSizeBytes: 31200000000, sizeToleranceBytes: 1000000000 },
        { systemDrive: "C" },
      ).ok,
    ).toBe(true);
    expect(accessPathsToRemove(disk.volumes[0].accessPaths)).toEqual(["D:\\"]);
    const script = readFileSync(join(packageRoot, "lib", "octopi-windows.ps1"), "utf8");
    expect(script).toContain('StartsWith("\\\\?\\Volume"');
    expect(script).toContain("FSCTL_LOCK_VOLUME");
    expect(script).toContain("0x00090018");
    expect(script).toContain("FSCTL_DISMOUNT_VOLUME");
    expect(script).toContain("0x00090020");
    expect(script).toContain("DeviceIoControl");
    expect(script).toContain("\\\\.\\");
    expect(script).toContain("Volume");
    expect(script).toContain("UniqueId");
    expect(script).toContain("Lock-DiskVolumes");
    expect(script).toContain("Unlock-DiskVolumes");
    expect(script).toContain("Clear-DiskEnds");
    expect(script).toContain("card was not erased");
    expect(script).toContain("card was erased");
    const lockAt = script.indexOf("Lock-DiskVolumes -DiskNumber $Disk");
    const clearAt = script.indexOf("Clear-Disk -Number $Disk -RemoveData");
    const writeAt = script.indexOf('$destPath = "\\\\.\\PhysicalDrive$Disk"', clearAt);
    const unlockAt = script.lastIndexOf("Unlock-DiskVolumes -Handles $volumeHandles");
    expect(lockAt).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(lockAt);
    expect(writeAt).toBeGreaterThan(clearAt);
    expect(unlockAt).toBeGreaterThan(writeAt);
    expect(script).toContain("$skipOffline = [bool]$snapshot.IsRemovable -or $bus -eq \"USB\" -or $bus -eq \"SD\"");
    expect(script).toContain("if (-not $skipOffline)");
    expect(script).toContain("Set-Disk -Number $Disk -IsOffline $true");
  });

  it("writes the first 4 MB of the image last and logs a Clear-Disk fallback", () => {
    const script = readFileSync(join(packageRoot, "lib", "octopi-windows.ps1"), "utf8");
    expect(script).toContain("function Write-ImageFirstBlockLast");
    expect(script).toContain("$headCap = 4MB");
    expect(script).toContain("if ($headRead -le 0) { throw \"image is empty\" }");
    expect(script).toContain("$dest.Write($zeros, 0, $zeroLen)");
    expect(script).toContain("if ($headRead -eq $headCap)");
    expect(script).toContain("[void]$dest.Seek($headCap, [System.IO.SeekOrigin]::Begin)");
    expect(script).toContain("[void]$dest.Seek(0, [System.IO.SeekOrigin]::Begin)");
    expect(script).toContain("Write-AlignedBuffer -Stream $dest -Buffer $head -Count $headRead");
    const zeroAt = script.indexOf("$dest.Write($zeros, 0, $zeroLen)");
    const restAt = script.indexOf("[void]$dest.Seek($headCap, [System.IO.SeekOrigin]::Begin)");
    const headAt = script.indexOf("Write-AlignedBuffer -Stream $dest -Buffer $head -Count $headRead");
    expect(zeroAt).toBeGreaterThan(-1);
    expect(restAt).toBeGreaterThan(zeroAt);
    expect(headAt).toBeGreaterThan(restAt);
    expect(script).toContain("[Console]::Error.WriteLine(\"Clear-Disk failed: $clearDiskError\")");
    expect(script).toContain("clear_disk_error = $clearDiskError");
    const flash = readFileSync(join(packageRoot, "lib", "octopi-flash.mjs"), "utf8");
    expect(flash).toContain("written.clear_disk_error");
    expect(flash).toContain("Clear-Disk failed:");
  });

  it("extracts a deflated zip member without PATH tar", async () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-octopi-zip-"));
    const zipPath = join(root, "image.zip");
    const imgPath = join(root, "card.img");
    const payload = Buffer.alloc(256 * 1024, 7);
    writeFileSync(join(root, "card.img.src"), payload);
    const zipped = spawnSync(
      "python3",
      [
        "-c",
        "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_DEFLATED); z.write(sys.argv[2],'card.img'); z.close()",
        zipPath,
        join(root, "card.img.src"),
      ],
      { encoding: "utf8" },
    );
    expect(zipped.status).toBe(0);
    await extractZipEntry(zipPath, "card.img", imgPath);
    expect(readFileSync(imgPath).equals(payload)).toBe(true);
    const flash = readFileSync(join(packageRoot, "lib", "octopi-flash.mjs"), "utf8");
    expect(flash).toContain("extractZipEntry");
    expect(flash).not.toMatch(/spawnSync\(\s*"tar"/);

    const zip64Path = join(root, "image64.zip");
    const zip64 = spawnSync(
      "python3",
      [
        "-c",
        "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_DEFLATED); i=zipfile.ZipInfo('card.img'); i.compress_type=zipfile.ZIP_DEFLATED; z.open(i,'w',force_zip64=True).write(open(sys.argv[2],'rb').read()); z.close()",
        zip64Path,
        join(root, "card.img.src"),
      ],
      { encoding: "utf8" },
    );
    expect(zip64.status).toBe(0);
    const img64 = join(root, "card64.img");
    await extractZipEntry(zip64Path, "card.img", img64);
    expect(readFileSync(img64).equals(payload)).toBe(true);
  });

  it("refuses a live flash before creating the Pi password when the shell is not elevated", async () => {
    const writes = [];
    const vault = {
      async getSecret() {
        return "";
      },
      async setSecretConfirmed(key, value) {
        writes.push({ key, value });
      },
    };
    await expect(
      planOrFlash({
        deployment: normalizeDeployment(example),
        diskNumber: 1,
        dryRun: false,
        yes: true,
        log: () => {},
        wifi: { ssid: "example-iot", psk: "existing-passphrase" },
        sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey hdc",
        diskFixture: {
          Number: 1,
          SerialNumber: "",
          Size: 31200000000,
          BusType: "USB",
          FriendlyName: "NORELSYS 1081CS0",
          Model: "NORELSYS 1081CS0",
          IsBoot: false,
          IsSystem: false,
          volumes: [{ DriveLetter: "D", FileSystemLabel: "boot" }],
          systemDrive: "C",
        },
        vault,
        platform: "win32",
        isAdmin: () => false,
      }),
    ).rejects.toThrow(/elevated Administrator shell/);
    expect(writes).toEqual([]);
  });

  it("dry-run reports a non-elevated shell without failing", async () => {
    const logs = [];
    const result = await planOrFlash({
      deployment: normalizeDeployment(example),
      diskNumber: 1,
      dryRun: true,
      yes: false,
      log: (line) => logs.push(line),
      wifi: { ssid: "example-iot", psk: "existing-passphrase" },
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey hdc",
      diskFixture: {
        Number: 1,
        SerialNumber: "",
        Size: 31200000000,
        BusType: "USB",
        FriendlyName: "NORELSYS 1081CS0",
        Model: "NORELSYS 1081CS0",
        IsBoot: false,
        IsSystem: false,
        volumes: [{ DriveLetter: "D", FileSystemLabel: "boot" }],
        systemDrive: "C",
      },
      vault: {
        async getSecret() {
          return "existing-pi-password";
        },
      },
      platform: "win32",
      isAdmin: () => false,
    });
    expect(result.ok).toBe(true);
    expect(result.elevated).toBe(false);
    expect(logs.join("\n")).toContain("not an elevated Administrator shell");
  });

  it("uses the same entrypoint shape as deploy", () => {
    const flash = readFileSync(join(packageRoot, "flash", "run.mjs"), "utf8");
    const deploy = readFileSync(join(packageRoot, "deploy", "run.mjs"), "utf8");
    for (const needle of [
      "parseArgvFlags",
      "tryLoadClumpConfigFromClumpRoot",
      "runOperationReportTail",
      "process.stdout.write",
      "helpRequested",
    ]) {
      expect(flash).toContain(needle);
      expect(deploy).toContain(needle);
    }
    const manifest = JSON.parse(readFileSync(join(packageRoot, "manifest.json"), "utf8"));
    expect(manifest.verbs.flash).toEqual({ script: "run.mjs" });
  });
});
