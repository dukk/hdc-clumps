const SERIAL_SAFE = /[^A-Za-z0-9._-]+/g;

/**
 * @typedef {{
 *   name: string,
 *   type: number,
 *   serial: string,
 *   serial_env: string,
 *   vendor: string,
 *   model: string,
 *   sg: string,
 *   holders: string[],
 *   mounts: string[],
 *   md: boolean,
 *   lvm: boolean,
 *   zfs: boolean,
 * }} OpticalDevice
 */

/**
 * @param {string} serial
 */
export function opticalSymlinkName(serial) {
  const cleaned = String(serial ?? "").trim().replace(SERIAL_SAFE, "_");
  if (!cleaned) throw new Error("optical serial is empty after sanitizing");
  return `hdc-optical-${cleaned}`;
}

/**
 * @param {string} serial
 */
export function opticalSymlinkPath(serial) {
  return `/dev/${opticalSymlinkName(serial)}`;
}

/**
 * @param {OpticalDevice} device
 * @param {{ serial?: string, model?: string }} want
 */
export function deviceMatches(device, want) {
  const serial = typeof want.serial === "string" ? want.serial.trim() : "";
  const model = typeof want.model === "string" ? want.model.trim() : "";
  if (serial && device.serial === serial) return true;
  if (!serial && model && device.model === model) return true;
  return false;
}

/**
 * @param {OpticalDevice[]} devices
 * @param {{ serial?: string, model?: string }} want
 * @returns {{ ok: true, device: OpticalDevice } | { ok: false, message: string }}
 */
export function selectOpticalDevice(devices, want) {
  const serial = typeof want.serial === "string" ? want.serial.trim() : "";
  const model = typeof want.model === "string" ? want.model.trim() : "";
  if (!serial && !model) {
    return { ok: false, message: "optical.serial or optical.model is required" };
  }
  if (serial.startsWith("REPLACE_") || model.startsWith("REPLACE_")) {
    return { ok: false, message: "optical serial or model is still a placeholder" };
  }
  const matches = devices.filter((d) => deviceMatches(d, { serial, model }));
  if (matches.length === 0) {
    return { ok: false, message: "no optical device matched serial or model" };
  }
  if (matches.length > 1) {
    return { ok: false, message: "multiple devices matched; set optical.serial" };
  }
  const device = matches[0];
  if (Number(device.type) !== 5) {
    return {
      ok: false,
      message: `${device.name} SCSI type is ${device.type}, not 5 (ROM/CD)`,
    };
  }
  const reasons = [];
  if (device.md) reasons.push("md");
  if (device.lvm) reasons.push("LVM");
  if (device.zfs) reasons.push("ZFS");
  if (device.mounts.length) reasons.push(`mounted (${device.mounts.join(", ")})`);
  if (device.holders.length) reasons.push(`holders (${device.holders.join(", ")})`);
  if (reasons.length) {
    return { ok: false, message: `${device.name} is in use: ${reasons.join("; ")}` };
  }
  if (!device.sg || !device.sg.startsWith("/dev/sg")) {
    return { ok: false, message: `${device.name} has no /dev/sg node` };
  }
  if (!device.serial) {
    return { ok: false, message: `${device.name} has no serial for a stable symlink` };
  }
  if (!String(device.vendor ?? "").trim() || !String(device.model ?? "").trim()) {
    return { ok: false, message: `${device.name} has no vendor or model for the udev rule` };
  }
  return { ok: true, device };
}

/**
 * Trim SCSI INQUIRY padding. udev ignores trailing whitespace in ATTRS values,
 * so an exact trimmed match is enough and a glob is unnecessary.
 * @param {unknown} value
 */
export function trimScsiText(value) {
  return String(value ?? "").replace(/\s+$/g, "").replace(/^\s+/g, "").replace(/"/g, "");
}

/**
 * Match the parent scsi_device. Optical drives have no sysfs serial attribute.
 * Serial, when configured, comes from the same udev property discovery reads:
 * ID_SERIAL when that property holds the serial, otherwise ID_SERIAL_SHORT.
 * scsi_id prints KEY=VALUE only with --export, so IMPORT needs that flag.
 *
 * @param {{ vendor: string, model: string, serial?: string, serialEnv?: string }} device
 */
export function renderUdevRule(device) {
  const vendor = trimScsiText(device.vendor);
  const model = trimScsiText(device.model);
  if (!vendor || !model) throw new Error("udev rule requires vendor and model");
  const serial = trimScsiText(device.serial);
  const link = opticalSymlinkName(serial || model);
  const parts = [
    'SUBSYSTEM=="scsi_generic"',
    'KERNEL=="sg*"',
    'ATTRS{type}=="5"',
    `ATTRS{vendor}=="${vendor}"`,
    `ATTRS{model}=="${model}"`,
  ];
  if (serial) {
    const envKey = device.serialEnv === "ID_SERIAL_SHORT" ? "ID_SERIAL_SHORT" : "ID_SERIAL";
    parts.push(
      'IMPORT{program}="/usr/lib/udev/scsi_id --export --whitelisted --replace-whitespace --device=$devnode"',
    );
    parts.push(`ENV{${envKey}}=="${serial}"`);
  }
  parts.push(`SYMLINK+="${link}"`);
  return ["# hdc optical passthrough. sg numbering can change across boots.", parts.join(", "), ""].join("\n");
}

export const UDEV_RELOAD_TRIGGER =
  "udevadm control --reload && udevadm trigger --subsystem-match=scsi_generic --action=add";

/**
 * Confirm the stable symlink exists and resolves to an sg node whose SCSI type is 5.
 * @param {string} symlinkPath
 */
export function renderOpticalSymlinkCheck(symlinkPath) {
  const path = symlinkPath.trim();
  if (!path.startsWith("/dev/hdc-optical-")) {
    throw new Error("optical symlink check requires /dev/hdc-optical-*");
  }
  return [
    "set -euo pipefail",
    `link='${path}'`,
    'test -e "$link"',
    'resolved=$(readlink -f "$link")',
    'case "$resolved" in /dev/sg[0-9]*) ;; *) echo "optical symlink does not resolve to /dev/sgN: $resolved" >&2; exit 1 ;; esac',
    'sg=${resolved#/dev/}',
    'typ=$(cat "/sys/class/scsi_generic/$sg/device/type")',
    'test "$typ" = "5"',
  ].join("\n");
}

/**
 * Write the rule, reload udev, then verify the symlink. Does not call qm.
 * @param {{ vendor: string, model: string, serial: string, serial_env?: string }} device
 */
export function renderUdevInstallScript(device) {
  const serial = trimScsiText(device.serial);
  const rule = renderUdevRule({
    vendor: device.vendor,
    model: device.model,
    serial,
    serialEnv: device.serial_env,
  });
  const file = `/etc/udev/rules.d/99-hdc-optical-${serial.replace(/[^A-Za-z0-9._-]+/g, "_")}.rules`;
  return [
    `cat > '${file}' <<'HDCUDEV'`,
    rule + "HDCUDEV",
    UDEV_RELOAD_TRIGGER,
    "udevadm settle",
    renderOpticalSymlinkCheck(opticalSymlinkPath(serial)),
  ].join("\n");
}

/**
 * Install and verify the optical symlink, then set VM args. A failed symlink
 * check throws before the qm set command is sent.
 *
 * @param {(command: string) => { status: number, stdout?: string, stderr?: string }} run
 * @param {{ vendor: string, model: string, serial: string, serial_env?: string }} device
 * @param {number} vmid
 * @param {"blockdev" | "drive"} syntax
 */
export function applyOpticalPassthrough(run, device, vmid, syntax) {
  const installed = run(renderUdevInstallScript(device));
  if (installed.status !== 0) {
    throw new Error(`optical symlink check failed: ${installed.stderr || installed.stdout || "udev verify failed"}`);
  }
  const args = renderQemuOpticalArgs(opticalSymlinkPath(device.serial), syntax);
  const cmd = renderQmSetArgsCommand(vmid, args);
  const applied = run(cmd);
  if (applied.status !== 0) {
    throw new Error(`qm set args failed: ${applied.stderr || applied.stdout || ""}`);
  }
  return { args, cmd };
}

/**
 * QEMU 9+ (PVE 9) accepts -blockdev host_device. QEMU 8 (PVE 8) uses legacy -drive if=none.
 * Both forms add a dedicated virtio-scsi controller and a scsi-generic device.
 * The drive is writable so MakeMKV can send MMC commands. Do not set readonly.
 *
 * @param {string} symlinkPath
 * @param {"blockdev" | "drive"} syntax
 */
export function renderQemuOpticalArgs(symlinkPath, syntax) {
  const path = symlinkPath.trim();
  if (!path.startsWith("/dev/hdc-optical-")) {
    throw new Error("optical args require the stable /dev/hdc-optical-* symlink");
  }
  if (syntax === "blockdev") {
    return [
      `-blockdev driver=host_device,filename=${path},node-name=hdc-optical0`,
      "-device virtio-scsi-pci,id=hdcscsi0",
      "-device scsi-generic,drive=hdc-optical0,bus=hdcscsi0.0,id=hdcoptical0",
    ].join(" ");
  }
  if (syntax === "drive") {
    return [
      `-drive file=${path},if=none,format=raw,id=hdc-optical0,cache=none`,
      "-device virtio-scsi-pci,id=hdcscsi0",
      "-device scsi-generic,drive=hdc-optical0,bus=hdcscsi0.0,id=hdcoptical0",
    ].join(" ");
  }
  throw new Error(`unknown QEMU args syntax ${JSON.stringify(syntax)}`);
}

/**
 * @param {string} versionText qemu-system-x86_64 --version or pveversion output
 * @returns {"blockdev" | "drive"}
 */
export function qemuArgsSyntaxFromVersion(versionText) {
  const text = String(versionText ?? "");
  const qemu = text.match(/QEMU(?: emulator)? version (\d+)/i) || text.match(/qemu[^0-9]*(\d+)\./i);
  if (qemu) return Number(qemu[1]) >= 9 ? "blockdev" : "drive";
  const pve = text.match(/pve-manager\/(\d+)/i) || text.match(/\b(\d+)\.\d+/);
  if (pve && /pve/i.test(text)) return Number(pve[1]) >= 9 ? "blockdev" : "drive";
  return "blockdev";
}

/**
 * @param {number} vmid
 * @param {string} args
 */
export function renderQmSetArgsCommand(vmid, args) {
  const quoted = `'${args.replace(/'/g, `'\\''`)}'`;
  return `qm set ${vmid} --args ${quoted}`;
}

/**
 * Host collector. Prints one JSON object per sr device. Read-only.
 */
export function opticalDiscoveryScript() {
  return `python3 - <<'PY'
import json, os, glob
devices = []
for sys in sorted(glob.glob("/sys/block/sr*")):
    name = os.path.basename(sys)
    dev = "/dev/" + name
    def read(path):
        try:
            return open(path).read().strip()
        except OSError:
            return ""
    typ = read(sys + "/device/type")
    serial = read(sys + "/device/serial")
    vendor = read(sys + "/device/vendor")
    model = read(sys + "/device/model")
    serial_env = "sysfs" if serial else ""
    id_serial = ""
    id_serial_short = ""
    try:
        import subprocess
        props = subprocess.check_output(["udevadm", "info", "--query=property", "--name=" + dev], text=True)
        for line in props.splitlines():
            if line.startswith("ID_SERIAL="):
                id_serial = line.split("=", 1)[1].strip()
            if line.startswith("ID_SERIAL_SHORT="):
                id_serial_short = line.split("=", 1)[1].strip()
            if line.startswith("ID_VENDOR=") and not vendor:
                vendor = line.split("=", 1)[1].strip().replace("_", " ")
            if line.startswith("ID_MODEL=") and not model:
                model = line.split("=", 1)[1].strip().replace("_", " ")
    except Exception:
        pass
    if not serial and id_serial:
        serial = id_serial
        serial_env = "ID_SERIAL"
    elif not serial and id_serial_short:
        serial = id_serial_short
        serial_env = "ID_SERIAL_SHORT"
    elif serial and serial == id_serial:
        serial_env = "ID_SERIAL"
    elif serial and serial == id_serial_short:
        serial_env = "ID_SERIAL_SHORT"
    sg = ""
    sgdir = sys + "/device/scsi_generic"
    if os.path.isdir(sgdir):
        kids = os.listdir(sgdir)
        if kids:
            sg = "/dev/" + kids[0]
    holders = []
    hdir = sys + "/holders"
    if os.path.isdir(hdir):
        holders = sorted(os.listdir(hdir))
    mounts = []
    try:
        for line in open("/proc/mounts"):
            src = line.split()[0]
            if src == dev or src.startswith(dev):
                mounts.append(line.split()[1])
    except OSError:
        pass
    md = False
    try:
        mdstat = open("/proc/mdstat").read()
        md = name in mdstat or (sg and os.path.basename(sg) in mdstat)
    except OSError:
        pass
    devices.append({
        "name": dev,
        "type": int(typ) if typ.isdigit() else -1,
        "serial": serial,
        "serial_env": serial_env,
        "vendor": vendor,
        "model": model,
        "sg": sg,
        "holders": holders,
        "mounts": mounts,
        "md": md,
        "lvm": False,
        "zfs": False,
    })
print(json.dumps(devices))
PY
# Mark LVM and ZFS membership without changing anything.
`;
}

/**
 * Refine LVM/ZFS flags using command output collected separately.
 * @param {OpticalDevice[]} devices
 * @param {{ pvs?: string, zpool?: string }} texts
 */
export function markStorageMembership(devices, texts) {
  const pvs = texts.pvs ?? "";
  const zpool = texts.zpool ?? "";
  return devices.map((d) => ({
    ...d,
    lvm: pvs.includes(d.name) || (d.sg ? pvs.includes(d.sg) : false),
    zfs: zpool.includes(d.name) || (d.sg ? zpool.includes(d.sg) : false),
  }));
}
