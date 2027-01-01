const SERIAL_SAFE = /[^A-Za-z0-9._-]+/g;

/**
 * @typedef {{
 *   name: string,
 *   type: number,
 *   serial: string,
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
  return { ok: true, device };
}

/**
 * @param {string} serial
 */
export function renderUdevRule(serial) {
  const link = opticalSymlinkName(serial);
  const safe = serial.replace(/"/g, "");
  return [
    "# hdc optical passthrough. sg numbering can change across boots.",
    `SUBSYSTEM=="scsi_generic", KERNEL=="sg*", ATTRS{type}=="5", ATTRS{serial}=="${safe}", SYMLINK+="${link}"`,
    "",
  ].join("\n");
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
    model = read(sys + "/device/model")
    try:
        import subprocess
        props = subprocess.check_output(["udevadm", "info", "--query=property", "--name=" + dev], text=True)
        for line in props.splitlines():
            if line.startswith("ID_SERIAL_SHORT=") and not serial:
                serial = line.split("=", 1)[1].strip()
            if line.startswith("ID_MODEL=") and not model:
                model = line.split("=", 1)[1].strip().replace("_", " ")
    except Exception:
        pass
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
