# Automatic Ripping Machine

QEMU VM running the official `automaticrippingmachine/automatic-ripping-machine` image. ARM, the MakeMKV beta-key fetch, and the container all run inside the VM. `privileged: true` stays within that VM boundary. Disc media lands on an NFS share. The optical drive is passed through with `scsi-generic`. Raw files stay until an operator deletes them: `DELRAWFILES` is false.

## Commands

```bash
hdc run service arm deploy -- --dry-run
hdc run service arm deploy --
hdc run service arm maintain -- --dry-run
hdc run service arm query --
hdc run service arm health --
hdc run service arm teardown -- --dry-run
hdc run service arm teardown -- --yes
```

`--help` prints usage and exits 0 before any config, vault, or SSH work. `--dry-run` is accepted on deploy, maintain, and teardown.

Teardown never deletes NFS data. It removes the VM only after `--yes` or an interactive confirmation.

## MakeMKV key

ARM 2.25.0 already fetches the current beta key. When `MAKEMKV_PERMA_KEY` is empty, `scripts/update_key.sh` downloads the key from the MakeMKV forum at rip time and writes it only to `/home/arm/.MakeMKV/settings.conf` inside the guest. hdc does not fetch, log, or store that beta key, and it is not placed in hdc-private or the vault.

A purchased permanent key may be stored in the vault as `HDC_ARM_MAKEMKV_PERMA_KEY`. Deploy copies it into the guest `arm.yaml` over SSH stdin. Leave that vault entry unset to keep using the beta key.

## No-overwrite guard

ARM has no config option that stops HandBrake from overwriting. `HandBrakeCLI -o` replaces an existing file. `check_for_dupe_folder` only adds a `_<stage>` suffix when the job folder exists and duplicates are allowed. The completed-folder move already refuses an existing destination (`move_files_main`).

Deploy installs two wrappers and points `HANDBRAKE_CLI` at the HandBrake wrapper:

- `HandBrakeCLI` exits 1 if the `-o` path already exists.
- `makemkvcon` exits 1 if an `mkv` or `backup` output directory already contains files.

The job fails. Nothing is overwritten. `ALLOW_DUPLICATES` stays false, so a disc already in the ARM database is refused.

## Web UI

The published port is bound to the guest LAN address only. Login stays enabled. The admin password comes from vault key `HDC_ARM_ADMIN_PASSWORD`.

## Optical passthrough

The onboard AHCI controller also serves the local-lvm-data disks, so the controller is not passed through. Deploy finds the drive by serial, or by model when serial is empty, and refuses the device unless:

- SCSI type is 5 (ROM/CD)
- it is not a member of md, LVM, or ZFS
- it is not mounted and has no holders

SCSI and SATA optical drives have no sysfs `serial` attribute. The udev rule matches the parent scsi_device with `ATTRS{type}=="5"`, `ATTRS{vendor}`, and `ATTRS{model}` (trailing spaces trimmed; udev ignores that padding, so the match is exact). When a serial is configured, the rule also imports `scsi_id` and matches the same udev property discovery reads: `ID_SERIAL` when that property holds the serial, otherwise `ID_SERIAL_SHORT`. `scsi_id` is invoked with `--export` so the import sets those properties. The rule creates `/dev/hdc-optical-<serial>` pointing at the current `/dev/sgN`. Deploy then runs `udevadm control --reload && udevadm trigger --subsystem-match=scsi_generic --action=add` and checks that the symlink resolves to an sg device whose SCSI type is 5. A failed check stops before `qm set`. `qm set <vmid> --args ...` adds a virtio-scsi controller and a `scsi-generic` device backed by that symlink. Setting `args` requires `root@pam`.

PVE 9 / QEMU 9 and newer use `-blockdev driver=host_device`. PVE 8 / QEMU 8 use legacy `-drive file=...,if=none`. Live deploy reads `qemu-system-x86_64 --version` and picks the form. Dry-run prints the udev rule and the QEMU 9 `qm set` command, plus the QEMU 8 fallback note.

Side effects while the device is attached:

- no live migration
- no snapshot that includes RAM state
- `hdc` migrate refuses the VM when `args` contains `scsi-generic`, `host_device`, or `/dev/hdc-optical-`

A privileged LXC would be simpler for `/dev/sr0`, but the approved design is a QEMU VM. Passing the whole AHCI controller would also expose the RAID0 data disks, so device-level `scsi-generic` is the narrower choice.

## Config keys

Live values belong in hdc-private `clumps/services/arm/config.json`. Public examples use documentation addresses.

| Key | Meaning |
| --- | --- |
| `defaults.proxmox.qemu.template_vmid` | Cloud-init template, `9022` |
| `defaults.proxmox.qemu.cores` / `memory_mb` / `rootfs_gb` | `6`, `6144`, `64` |
| `defaults.proxmox.qemu.storage` | `local-lvm` |
| `defaults.arm.image_tag` | Pinned image tag |
| `defaults.arm.hb_args_bd` / `hb_args_dvd` | HandBrake arguments |
| `defaults.arm.del_raw_files` | Must stay false |
| `defaults.arm.admin_password_vault_key` | `HDC_ARM_ADMIN_PASSWORD` |
| `defaults.arm.makemkv_perma_key_vault_key` | Optional `HDC_ARM_MAKEMKV_PERMA_KEY` |
| `defaults.nfs_mounts[]` | `{server, export, mountpoint, options}` |
| `defaults.optical.serial` or `model` | Drive identity on the Proxmox node |
| `defaults.install.media_root` | Guest path whose `raw`, `transcode`, and `completed` folders are bind-mounted into the container |
| `deployments[].system_id` | `vm-arm-a` |
| `deployments[].proxmox.host_id` | Proxmox node id |
| `deployments[].proxmox.qemu.vmid` / `ip` | VM id and CIDR |
| `deployments[].configure.ssh.host` | Guest SSH address |

```json
{
  "schema_version": 2,
  "defaults": {
    "mode": "proxmox-qemu",
    "proxmox": {
      "network": { "gateway": "192.0.2.1" },
      "qemu": {
        "template_vmid": 9022,
        "storage": "local-lvm",
        "cores": 6,
        "memory_mb": 6144,
        "rootfs_gb": 64,
        "bridge": "vmbr0"
      }
    },
    "arm": {
      "image": "automaticrippingmachine/automatic-ripping-machine",
      "image_tag": "2.25.0",
      "host_port": 8080,
      "admin_password_vault_key": "HDC_ARM_ADMIN_PASSWORD",
      "makemkv_perma_key_vault_key": "HDC_ARM_MAKEMKV_PERMA_KEY",
      "rip_method": "mkv",
      "skip_transcode": false,
      "del_raw_files": false,
      "main_feature": false,
      "dest_ext": "mkv",
      "max_concurrent_transcodes": 1,
      "hb_args_bd": "-e x265 --encoder-preset slow -q 20 --vfr --all-audio -E copy --subtitle-lang-list eng --all-subtitles",
      "hb_args_dvd": "-e x265 --encoder-preset slow -q 18 --vfr --all-audio -E copy --subtitle-lang-list eng --all-subtitles"
    },
    "nfs_mounts": [
      {
        "server": "192.0.2.10",
        "export": "/export/rips",
        "mountpoint": "/mnt/rips"
      }
    ],
    "optical": {
      "serial": "REPLACE_OPTICAL_SERIAL",
      "model": "REPLACE_OPTICAL_MODEL"
    },
    "install": {
      "compose_dir": "/opt/arm",
      "media_root": "/mnt/rips/arm"
    }
  },
  "deployments": [
    {
      "system_id": "vm-arm-a",
      "hostname": "arm-a",
      "proxmox": {
        "host_id": "REPLACE_PVE_NODE",
        "qemu": {
          "vmid": 1,
          "ip": "192.0.2.70/24"
        }
      },
      "configure": {
        "ssh": { "host": "192.0.2.70" }
      }
    }
  ]
}
```

NFS default options, used when `options` is omitted: `nfsvers=4.1,_netdev,hard,noatime`. Deploy installs `nfs-common`, writes `/etc/fstab` idempotently, and checks each mount with `findmnt`.

## Vault keys

| Key | Required |
| --- | --- |
| `HDC_ARM_ADMIN_PASSWORD` | Yes |
| `HDC_ARM_MAKEMKV_PERMA_KEY` | Only for a purchased MakeMKV key |
