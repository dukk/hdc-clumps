import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { diskSummary, evaluateDisk, normalizeDisk } from "./octopi-disk.mjs";
import { redactFirstBoot, renderFirstBoot } from "./octopi-firstboot.mjs";
import { resolveKeyPaths } from "./octopi-ssh.mjs";

/**
 * @param {string} file
 */
export async function sha256File(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function imageCacheDir(env = process.env) {
  const base = env.LOCALAPPDATA || join(homedir(), ".cache");
  return join(base, "hdc", "octopi");
}

/**
 * @param {string} password
 */
export function hashLinuxPassword(password) {
  const result = spawnSync("openssl", ["passwd", "-6", "-stdin"], {
    input: `${password}\n`,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error("openssl passwd -6 is required to hash the Pi user password");
  }
  const hash = String(result.stdout || "").trim();
  if (!hash.startsWith("$6$")) throw new Error("openssl did not return a sha512-crypt hash");
  return hash;
}

export function generateLinuxPassword() {
  return randomBytes(24).toString("base64url");
}

/**
 * @param {string[]} args
 */
function powershell(args) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    const err = String(result.stderr || result.stdout || "powershell failed").trim();
    throw new Error(err);
  }
  return String(result.stdout || "").trim();
}

export function windowsScriptPath() {
  return new URL("./octopi-windows.ps1", import.meta.url);
}

/**
 * @param {number} diskNumber
 */
export function queryWindowsDisk(diskNumber) {
  const script = windowsScriptPath();
  const raw = powershell(["-File", script.pathname.replace(/^\/([A-Za-z]:)/, "$1"), "-Action", "query", "-Disk", String(diskNumber)]);
  const parsed = JSON.parse(raw);
  return {
    disk: normalizeDisk(parsed),
    systemDrive: parsed.systemDrive || "C",
    oneDriveLetter: parsed.oneDriveLetter || "",
  };
}

export function windowsIsAdmin() {
  const script = windowsScriptPath();
  const raw = powershell(["-File", script.pathname.replace(/^\/([A-Za-z]:)/, "$1"), "-Action", "admin"]);
  return JSON.parse(raw).admin === true;
}

/**
 * @param {object} input
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} input.deployment
 * @param {number} input.diskNumber
 * @param {boolean} input.dryRun
 * @param {boolean} input.yes
 * @param {(line: string) => void} input.log
 * @param {{ ssid: string, psk: string }} input.wifi
 * @param {string} input.sshPublicKey
 * @param {Record<string, unknown>} [input.diskFixture]
 */
export async function planOrFlash(input) {
  const { deployment, diskNumber, dryRun, yes, log, wifi, sshPublicKey } = input;
  if (!Number.isInteger(diskNumber) || diskNumber < 0) {
    throw new Error("--disk <number> is required");
  }

  let disk;
  let envBits = { systemDrive: "C", oneDriveLetter: "" };
  if (input.diskFixture) {
    disk = normalizeDisk(input.diskFixture);
    envBits = {
      systemDrive: String(input.diskFixture.systemDrive || "C"),
      oneDriveLetter: String(input.diskFixture.oneDriveLetter || ""),
    };
  } else {
    if (process.platform !== "win32") {
      throw new Error("flash is Windows only");
    }
    const queried = queryWindowsDisk(diskNumber);
    disk = queried.disk;
    envBits = { systemDrive: queried.systemDrive, oneDriveLetter: queried.oneDriveLetter };
  }

  const verdict = evaluateDisk(disk, deployment.flash, envBits);
  const summary = diskSummary(disk);
  log(`disk ${disk.number}: bus ${disk.busType}, model ${disk.model || disk.friendlyName}, serial ${disk.serial || "(empty)"}, size ${disk.size}`);
  if (!verdict.ok) {
    throw new Error(`refusing disk ${disk.number}: ${verdict.reasons.join("; ")}`);
  }

  const password = dryRun ? "dry-run-password" : generateLinuxPassword();
  const passwordHash = dryRun ? "$6$dryrun$redacted" : hashLinuxPassword(password);
  const files = renderFirstBoot({
    hostname: deployment.hostname,
    user: deployment.ssh.user,
    passwordHash,
    sshPublicKey,
    timezone: deployment.timezone,
    network: deployment.wifi ? "wifi" : "ethernet",
    ssid: wifi.ssid,
    psk: wifi.psk,
    country: deployment.wifi?.country,
  });
  const redacted = redactFirstBoot(files, [wifi.psk, password]);

  const plan = {
    disk: summary,
    identity: verdict.identity,
    image: {
      url: deployment.image.url,
      sha256: deployment.image.sha256,
      img_sha256: deployment.image.imgSha256,
    },
    firstBoot: {
      hostname: deployment.hostname,
      user: deployment.ssh.user,
      interfaces: deployment.interfaces.map((iface) => ({ name: iface.name, type: iface.type, dhcp: true })),
      country: deployment.wifi ? deployment.wifi.country : null,
      timezone: deployment.timezone,
      files: Object.keys(files),
      preview: redacted,
    },
  };

  if (dryRun) {
    log("dry-run: no disk was written");
    return { ok: true, dryRun: true, ...plan };
  }
  if (!yes) throw new Error("live flash requires --yes");
  if (process.platform !== "win32") throw new Error("flash is Windows only");
  if (!windowsIsAdmin()) {
    throw new Error("flash needs an elevated Administrator shell");
  }

  const cache = imageCacheDir();
  mkdirSync(cache, { recursive: true });
  const zipPath = join(cache, deployment.image.zipName);
  const imgPath = join(cache, deployment.image.imgName);
  if (!existsSync(zipPath) || (await sha256File(zipPath)) !== deployment.image.sha256) {
    log(`downloading ${deployment.image.url}`);
    const response = await fetch(deployment.image.url);
    if (!response.ok) throw new Error(`image download failed: HTTP ${response.status}`);
    const buf = Buffer.from(await response.arrayBuffer());
    writeFileSync(zipPath, buf);
  }
  const zipHash = await sha256File(zipPath);
  if (zipHash !== deployment.image.sha256) {
    throw new Error(`zip sha256 mismatch: got ${zipHash}`);
  }
  log("zip sha256 matches the pinned digest");
  if (!existsSync(imgPath) || (await sha256File(imgPath)) !== deployment.image.imgSha256) {
    log("extracting image");
    const extracted = spawnSync("tar", ["-xf", zipPath, "-C", cache], { encoding: "utf8" });
    if (extracted.status !== 0) throw new Error(`extract failed: ${extracted.stderr || extracted.stdout}`);
  }
  const imgHash = await sha256File(imgPath);
  if (imgHash !== deployment.image.imgSha256) {
    throw new Error(`image sha256 mismatch: got ${imgHash}`);
  }

  log(`writing image to PhysicalDrive${diskNumber}`);
  const script = windowsScriptPath();
  const scriptPath = script.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  powershell(["-File", scriptPath, "-Action", "write", "-Disk", String(diskNumber), "-ImagePath", imgPath]);
  const boot = JSON.parse(powershell(["-File", scriptPath, "-Action", "boot", "-Disk", String(diskNumber)]));
  const bootRoot = String(boot.bootRoot || "");
  if (!bootRoot) throw new Error("boot volume was not mounted after the write");
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(bootRoot, name), body);
  }
  log(`wrote first-boot files to ${bootRoot}`);
  return { ok: true, dryRun: false, wrote: true, bootRoot, ...plan, firstBoot: { ...plan.firstBoot, preview: undefined } };
}

/**
 * @param {string} keyPath
 */
export function readPublicKey(keyPath) {
  const { publicKey } = resolveKeyPaths(keyPath);
  if (!existsSync(publicKey)) throw new Error(`SSH public key not found: ${publicKey}`);
  return readFileSync(publicKey, "utf8").trim();
}
