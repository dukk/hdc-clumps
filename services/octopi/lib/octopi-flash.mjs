import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { diskIdentityKey, diskSummary, evaluateDisk, normalizeDisk } from "./octopi-disk.mjs";
import { reuseOrCreateSecret } from "./octopi-vault.mjs";
import { redactFirstBoot, renderFirstBoot } from "./octopi-firstboot.mjs";
import { resolveKeyPaths } from "./octopi-ssh.mjs";
import { extractZipEntry } from "./octopi-zip.mjs";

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
 * OpenSSL candidates. PATH first, then Git for Windows installs.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function opensslCandidates(env = process.env) {
  const candidates = ["openssl"];
  const roots = [env.ProgramFiles, env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : ""].filter(Boolean);
  for (const root of roots) {
    candidates.push(join(root, "Git", "usr", "bin", "openssl.exe"));
    candidates.push(join(root, "Git", "mingw64", "bin", "openssl.exe"));
  }
  return candidates;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function opensslStatus(env = process.env) {
  for (const command of opensslCandidates(env)) {
    if (command !== "openssl" && !existsSync(command)) continue;
    const result = spawnSync(command, ["version"], { encoding: "utf8" });
    const version = String(result.stdout || "").trim();
    if (result.status === 0 && version.length > 0) {
      return { present: true, version, command };
    }
  }
  return { present: false, version: "", command: "" };
}

/**
 * @param {string} password
 * @param {NodeJS.ProcessEnv} [env]
 */
export function hashLinuxPassword(password, env = process.env) {
  const openssl = opensslStatus(env);
  if (!openssl.present) throw new Error("openssl is required to hash the Pi user password");
  const result = spawnSync(openssl.command, ["passwd", "-6", "-stdin"], {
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
  const err = String(result.stderr || "");
  if (err) process.stderr.write(err.endsWith("\n") ? err : `${err}\n`);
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
    oneDrivePath: parsed.oneDrivePath || "",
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
 * @param {{ getSecret: Function, setSecretConfirmed?: Function }} [input.vault]
 * @param {boolean} [input.firstbootOnly]
 * @param {string} [input.platform]
 * @param {() => boolean} [input.isAdmin]
 */
export async function planOrFlash(input) {
  const { deployment, diskNumber, dryRun, yes, log, wifi, sshPublicKey } = input;
  const platform = input.platform ?? process.platform;
  const firstbootOnly = input.firstbootOnly === true;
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
      oneDrivePath: String(input.diskFixture.oneDrivePath || ""),
    };
  } else {
    if (platform !== "win32") {
      throw new Error("flash is Windows only");
    }
    const queried = queryWindowsDisk(diskNumber);
    disk = queried.disk;
    envBits = {
      systemDrive: queried.systemDrive,
      oneDriveLetter: queried.oneDriveLetter,
      oneDrivePath: queried.oneDrivePath,
    };
  }

  const verdict = evaluateDisk(disk, deployment.flash, envBits);
  const summary = diskSummary(disk);
  log(
    `disk ${disk.number}: bus ${disk.busType}, model ${disk.model || disk.friendlyName}, serial ${disk.serial || "(empty)"}, size ${disk.size}, removable ${disk.isRemovable}, media ${disk.mediaType || "(unknown)"}`,
  );
  if (!verdict.ok) {
    throw new Error(`refusing disk ${disk.number}: ${verdict.reasons.join("; ")}`);
  }

  const openssl = opensslStatus();
  log(openssl.present ? `openssl ${openssl.version}` : "openssl is missing");
  if (!dryRun && !openssl.present) throw new Error("openssl is required to hash the Pi user password");

  let elevated = null;
  if (platform === "win32") {
    const checkAdmin = input.isAdmin ?? windowsIsAdmin;
    elevated = checkAdmin() === true;
    log(elevated ? "elevated Administrator shell" : "not an elevated Administrator shell");
  } else {
    log("elevation check skipped outside Windows");
  }
  if (!dryRun) {
    if (!yes) throw new Error("live flash requires --yes");
    if (platform !== "win32") throw new Error("flash is Windows only");
    if (!elevated) throw new Error("flash needs an elevated Administrator shell");
  }

  if (!input.vault) throw new Error("flash needs vault access for the Pi console password");
  const piPassword = await reuseOrCreateSecret(
    input.vault,
    deployment.flash.piPasswordKey,
    "Pi console password",
    {
      dryRun,
      log,
      generate: generateLinuxPassword,
    },
  );

  const password = dryRun ? "dry-run-password" : piPassword.value;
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
    openssl,
    elevated,
    firstbootOnly,
    vault: {
      pi_password_key: deployment.flash.piPasswordKey,
      pi_password_would_create: piPassword.wouldCreate,
    },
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

  const script = windowsScriptPath();
  const scriptPath = script.pathname.replace(/^\/([A-Za-z]:)/, "$1");

  if (firstbootOnly) {
    const again = queryWindowsDisk(diskNumber);
    const againVerdict = evaluateDisk(again.disk, deployment.flash, {
      systemDrive: again.systemDrive,
      oneDriveLetter: again.oneDriveLetter,
      oneDrivePath: again.oneDrivePath,
    });
    if (!againVerdict.ok) throw new Error(`refusing disk ${diskNumber}: ${againVerdict.reasons.join("; ")}`);
    if (diskIdentityKey(again.disk) !== diskIdentityKey(disk)) {
      throw new Error(`disk ${diskNumber} changed after the initial check`);
    }
    const boot = JSON.parse(powershell(["-File", scriptPath, "-Action", "boot", "-Disk", String(diskNumber)]));
    const bootRoot = String(boot.bootRoot || "");
    if (!bootRoot) throw new Error("boot volume was not mounted");
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(bootRoot, name), body);
    }
    log(`rewrote first-boot files on ${bootRoot}`);
    return { ok: true, dryRun: false, wrote: false, firstbootOnly: true, bootRoot, ...plan, firstBoot: { ...plan.firstBoot, preview: undefined } };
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
    await extractZipEntry(zipPath, deployment.image.imgName, imgPath);
  }
  const imgHash = await sha256File(imgPath);
  if (imgHash !== deployment.image.imgSha256) {
    throw new Error(`image sha256 mismatch: got ${imgHash}`);
  }

  const recheck = queryWindowsDisk(diskNumber);
  const recheckVerdict = evaluateDisk(recheck.disk, deployment.flash, {
    systemDrive: recheck.systemDrive,
    oneDriveLetter: recheck.oneDriveLetter,
    oneDrivePath: recheck.oneDrivePath,
  });
  if (!recheckVerdict.ok) {
    throw new Error(`refusing disk ${diskNumber}: ${recheckVerdict.reasons.join("; ")}`);
  }
  if (diskIdentityKey(recheck.disk) !== diskIdentityKey(disk)) {
    throw new Error(`disk ${diskNumber} changed after the initial check`);
  }

  log(`writing image to PhysicalDrive${diskNumber}`);
  const expected = {
    number: disk.number,
    serial: deployment.flash.expectedSerial,
    model: deployment.flash.expectedModel,
    size: deployment.flash.expectedSizeBytes,
    tolerance: deployment.flash.sizeToleranceBytes,
    busType: disk.busType,
    diskModel: disk.model,
    friendlyName: disk.friendlyName,
    diskSerial: disk.serial,
    diskSize: disk.size,
    isBoot: disk.isBoot,
    isSystem: disk.isSystem,
    isRemovable: disk.isRemovable,
  };
  const written = JSON.parse(
    powershell([
      "-File",
      scriptPath,
      "-Action",
      "write",
      "-Disk",
      String(diskNumber),
      "-ImagePath",
      imgPath,
      "-ExpectedJson",
      JSON.stringify(expected),
    ]),
  );
  const clearDiskError = String(written.clear_disk_error || "").trim();
  if (clearDiskError) {
    log(`Clear-Disk failed: ${clearDiskError}; zeroed the first and last 1 MB instead`);
  }
  const readback = String(written.readback_sha256 || "").toLowerCase();
  if (readback !== deployment.image.imgSha256) {
    throw new Error(`card read-back sha256 mismatch: got ${readback || "(empty)"}; card partially written; reflash`);
  }
  log("card read-back sha256 matches the pinned image");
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
