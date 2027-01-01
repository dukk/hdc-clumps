import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { HB_ARGS_BD, HB_ARGS_DVD, renderArmYaml, renderHandbrakeWrapper, renderMakemkvWrapper } from "./arm-render.mjs";
import { guestSecretApplyCommand } from "./arm-secrets.mjs";
import { mergeFstab, NFS_DEFAULT_OPTIONS, renderFstabLine } from "./nfs-client-mount.mjs";
import {
  applyOpticalPassthrough,
  qemuArgsSyntaxFromVersion,
  renderQemuOpticalArgs,
  renderQmSetArgsCommand,
  renderUdevRule,
  selectOpticalDevice,
} from "./optical-passthrough.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");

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

function runStep(verb, args, env = {}) {
  const script = join(packageRoot, verb, "run.mjs");
  return spawnSync(process.execPath, ["--import", hooksUrl(), script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function writePrivateConfig() {
  const root = mkdtempSync(join(tmpdir(), "hdc-arm-"));
  const dir = join(root, "clumps", "services", "arm");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "operations", "inventory"), { recursive: true });
  const cfg = {
    schema_version: 2,
    defaults: {
      mode: "proxmox-qemu",
      proxmox: {
        network: { gateway: "192.0.2.1" },
        qemu: { template_vmid: 9022, storage: "local-lvm", cores: 6, memory_mb: 6144, rootfs_gb: 64 },
      },
      arm: {
        image_tag: "2.25.0",
        host_port: 8080,
        rip_method: "mkv",
        skip_transcode: false,
        del_raw_files: false,
        main_feature: false,
        dest_ext: "mkv",
        max_concurrent_transcodes: 1,
      },
      nfs_mounts: [{ server: "192.0.2.10", export: "/export/rips", mountpoint: "/mnt/rips" }],
      optical: { serial: "DRIVE123", model: "BD-ROM" },
      install: { compose_dir: "/opt/arm", media_root: "/mnt/rips/arm" },
    },
    deployments: [
      {
        system_id: "vm-arm-a",
        hostname: "arm-a",
        proxmox: { host_id: "pve-d", qemu: { vmid: 604, template_vmid: 9022, ip: "192.0.2.70/24" } },
        configure: { ssh: { host: "192.0.2.70" } },
      },
    ],
  };
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(cfg, null, 2)}\n`);
  return root;
}

describe("arm.yaml rendering", () => {
  it("renders the requested defaults and exact HandBrake arguments", () => {
    const yaml = renderArmYaml({});
    expect(yaml).toContain('RIPMETHOD: "mkv"');
    expect(yaml).toContain("SKIP_TRANSCODE: false");
    expect(yaml).toContain("DELRAWFILES: false");
    expect(yaml).toContain("MAINFEATURE: false");
    expect(yaml).toContain("DEST_EXT: mkv");
    expect(yaml).toContain("MAX_CONCURRENT_TRANSCODES: 1");
    expect(yaml).toContain(`HB_ARGS_BD: ${JSON.stringify(HB_ARGS_BD)}`);
    expect(yaml).toContain(`HB_ARGS_DVD: ${JSON.stringify(HB_ARGS_DVD)}`);
    expect(HB_ARGS_BD).toBe(
      "-e x265 --encoder-preset slow -q 20 --vfr --all-audio -E copy --subtitle-lang-list eng --all-subtitles",
    );
    expect(HB_ARGS_DVD).toBe(
      "-e x265 --encoder-preset slow -q 18 --vfr --all-audio -E copy --subtitle-lang-list eng --all-subtitles",
    );
  });

  it("never writes a MakeMKV beta key", () => {
    const yaml = renderArmYaml({});
    expect(yaml).toContain('MAKEMKV_PERMA_KEY: ""');
    expect(yaml).not.toMatch(/T-[A-Za-z0-9@]{20,}/);
    const apply = guestSecretApplyCommand("/opt/arm");
    expect(apply).not.toMatch(/T-[A-Za-z0-9@]{20,}/);
    expect(apply).toContain("sys.stdin");
  });
});

describe("no-overwrite guard", () => {
  function runHandbrakeGuard(argsFor) {
    const dir = mkdtempSync(join(tmpdir(), "hdc-arm-hb-"));
    const wrapper = join(dir, "HandBrakeCLI");
    writeFileSync(wrapper, renderHandbrakeWrapper());
    chmodSync(wrapper, 0o755);
    const out = join(dir, "movie.mkv");
    writeFileSync(out, "existing");
    return spawnSync("bash", [wrapper, ...argsFor(out)], {
      encoding: "utf8",
      env: { ...process.env },
    });
  }

  it("HandBrake wrapper fails when the -o output file exists", () => {
    const result = runHandbrakeGuard((out) => ["-i", "/dev/sr0", "-o", out]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing to overwrite/);
  });

  it("HandBrake wrapper fails when the --output output file exists", () => {
    const result = runHandbrakeGuard((out) => ["-i", "/dev/sr0", "--output", out]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing to overwrite/);
  });

  it("HandBrake wrapper fails when the --output= output file exists", () => {
    const result = runHandbrakeGuard((out) => ["-i", "/dev/sr0", `--output=${out}`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing to overwrite/);
  });

  it("HandBrake wrapper fails when the -oPATH output file exists", () => {
    const result = runHandbrakeGuard((out) => ["-i", "/dev/sr0", `-o${out}`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing to overwrite/);
  });

  it("MakeMKV wrapper fails when the output directory is not empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "hdc-arm-mkv-"));
    const wrapper = join(dir, "makemkvcon");
    writeFileSync(wrapper, renderMakemkvWrapper());
    chmodSync(wrapper, 0o755);
    const out = join(dir, "job");
    mkdirSync(out);
    writeFileSync(join(out, "title.mkv"), "raw");
    const result = spawnSync("bash", [wrapper, "mkv", "disc:0", "all", out], {
      encoding: "utf8",
      env: { ...process.env },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/non-empty directory/);
  });
});

describe("fstab", () => {
  it("is idempotent and uses the default NFS options", () => {
    const mount = {
      server: "192.0.2.10",
      export: "/export/rips",
      mountpoint: "/mnt/rips",
      options: NFS_DEFAULT_OPTIONS,
    };
    const line = renderFstabLine(mount);
    expect(line).toBe("192.0.2.10:/export/rips /mnt/rips nfs nfsvers=4.1,_netdev,hard,noatime 0 0");
    const once = mergeFstab("# base\n", [mount]);
    const twice = mergeFstab(once, [mount]);
    expect(twice).toBe(once);
    expect(twice.split(line).length - 1).toBe(1);
  });
});

describe("optical device checks", () => {
  const base = {
    name: "/dev/sr0",
    type: 5,
    serial: "DRIVE123",
    serial_env: "ID_SERIAL",
    vendor: "HL-DT-ST",
    model: "BD-ROM",
    sg: "/dev/sg2",
    holders: [],
    mounts: [],
    md: false,
    lvm: false,
    zfs: false,
  };

  it("refuses a device whose SCSI type is not 5", () => {
    const result = selectOpticalDevice([{ ...base, type: 0 }], { serial: "DRIVE123" });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/not 5/);
  });

  it("refuses a disk that is in use", () => {
    const result = selectOpticalDevice([{ ...base, lvm: true }], { serial: "DRIVE123" });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/LVM/);
  });

  it("renders the udev rule with vendor and model, with and without serial", () => {
    const withSerial = renderUdevRule({
      vendor: "HL-DT-ST  ",
      model: "BD-ROM  ",
      serial: "DRIVE123",
      serialEnv: "ID_SERIAL",
    });
    expect(withSerial).toContain('ATTRS{type}=="5"');
    expect(withSerial).toContain('ATTRS{vendor}=="HL-DT-ST"');
    expect(withSerial).toContain('ATTRS{model}=="BD-ROM"');
    expect(withSerial).not.toContain("ATTRS{serial}");
    expect(withSerial).toContain(
      'IMPORT{program}="/usr/lib/udev/scsi_id --export --whitelisted --replace-whitespace --device=$devnode"',
    );
    expect(withSerial).toContain('ENV{ID_SERIAL}=="DRIVE123"');
    expect(withSerial).toContain('SYMLINK+="hdc-optical-DRIVE123"');
    const shortSerial = renderUdevRule({
      vendor: "HL-DT-ST",
      model: "BD-ROM",
      serial: "DRIVE123",
      serialEnv: "ID_SERIAL_SHORT",
    });
    expect(shortSerial).toContain('ENV{ID_SERIAL_SHORT}=="DRIVE123"');
    const withoutSerial = renderUdevRule({ vendor: "HL-DT-ST", model: "BD-ROM" });
    expect(withoutSerial).toContain('ATTRS{vendor}=="HL-DT-ST"');
    expect(withoutSerial).toContain('ATTRS{model}=="BD-ROM"');
    expect(withoutSerial).not.toContain("IMPORT{program}");
    expect(withoutSerial).not.toContain("ENV{ID_SERIAL}");
    expect(withoutSerial).toContain('SYMLINK+="hdc-optical-BD-ROM"');
  });

  it("renders QEMU args", () => {
    const blockdev = renderQemuOpticalArgs("/dev/hdc-optical-DRIVE123", "blockdev");
    expect(blockdev).toContain("-blockdev driver=host_device,filename=/dev/hdc-optical-DRIVE123");
    expect(blockdev).toContain("scsi-generic");
    expect(blockdev).not.toContain("readonly");
    const drive = renderQemuOpticalArgs("/dev/hdc-optical-DRIVE123", "drive");
    expect(drive).toContain("-drive file=/dev/hdc-optical-DRIVE123,if=none");
    expect(qemuArgsSyntaxFromVersion("QEMU emulator version 9.2.0")).toBe("blockdev");
    expect(qemuArgsSyntaxFromVersion("QEMU emulator version 8.1.5")).toBe("drive");
    expect(renderQmSetArgsCommand(604, blockdev)).toMatch(/^qm set 604 --args /);
  });

  it("stops before qm set when the optical symlink check fails", () => {
    const commands = [];
    expect(() =>
      applyOpticalPassthrough(
        (command) => {
          commands.push(command);
          return { status: 1, stderr: "optical symlink does not resolve to /dev/sgN" };
        },
        { vendor: "HL-DT-ST", model: "BD-ROM", serial: "DRIVE123", serial_env: "ID_SERIAL" },
        604,
        "blockdev",
      ),
    ).toThrow(/symlink check failed/);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("udevadm control --reload && udevadm trigger --subsystem-match=scsi_generic --action=add");
    expect(commands[0]).toContain("/dev/hdc-optical-DRIVE123");
    expect(commands.some((command) => command.startsWith("qm set"))).toBe(false);
  });
});

describe("arm --help and dry-run", () => {
  for (const verb of ["deploy", "maintain", "query", "health", "teardown"]) {
    it(`${verb} --help exits 0 before work`, () => {
      const result = runStep(verb, ["--help"], {
        HDC_PRIVATE_ROOT: join(tmpdir(), "hdc-arm-help-missing"),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toMatch(/Usage:/);
      expect(result.stdout).toBe("");
    });
  }

  it("deploy --dry-run prints fstab, udev, and qm set", () => {
    const privateRoot = writePrivateConfig();
    const result = runStep("deploy", ["--dry-run"], { HDC_PRIVATE_ROOT: privateRoot });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("192.0.2.10:/export/rips /mnt/rips nfs nfsvers=4.1,_netdev,hard,noatime 0 0");
    expect(result.stderr).toContain("hdc-optical-DRIVE123");
    expect(result.stderr).toContain('ATTRS{vendor}=="?*"');
    expect(result.stderr).toContain('ATTRS{model}=="BD-ROM"');
    expect(result.stderr).toContain("udevadm control --reload && udevadm trigger --subsystem-match=scsi_generic --action=add");
    expect(result.stderr).toContain("qm set 604 --args");
    expect(result.stderr).toContain("root@pam");
    expect(result.stderr).not.toMatch(/T-[A-Za-z0-9@]{20,}/);
  });

  it("maintain and teardown dry-run write nothing live", () => {
    const privateRoot = writePrivateConfig();
    const maintain = runStep("maintain", ["--dry-run"], { HDC_PRIVATE_ROOT: privateRoot });
    expect(maintain.status, maintain.stderr).toBe(0);
    expect(maintain.stderr).toContain("[dry-run]");
    const teardown = runStep("teardown", ["--dry-run"], { HDC_PRIVATE_ROOT: privateRoot });
    expect(teardown.status, teardown.stderr).toBe(0);
    expect(teardown.stderr).toMatch(/NFS/);
    expect(teardown.stdout).toMatch(/"nfs_deleted": false/);
  });
});
