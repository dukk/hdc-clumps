# OctoPi

OctoPrint host for a Prusa MK3 on a Raspberry Pi. The pinned image is Stable OctoPi 1.1.0 with OctoPrint 2.0.3, build `1.1.0-2.0.3-20261208112840`, published on [octoprint.org/download](https://octoprint.org/download/). That page lists the zip SHA-256 `440e94a55a71902591305400b8bcfb39a27adbd6b0e3b470e969c0c861e84191` and says the image supports the Pi 3 B+.

The zip contains one file, `octopi-1.1.0-2.0.3-20261208112840.img`. After the zip digest matched, the image digest was `a8146b8f8afe537ff15e8c285bed30e708a7ebd53edbd9fc4eb747aec61101c1`.

## First boot on this image

The boot partition of that image contains `custom.toml` support in `/usr/lib/raspberrypi-sys-mods/firstboot`, `userconf.txt`, an empty `ssh` file, and `wifi.nmconnection`. `octopi-network.txt` says network setup through that file is no longer supported. Flash writes:

- `custom.toml` for hostname, user, SSH public key, timezone, and Wi-Fi country
- `userconf.txt` so the default `pi` password is replaced
- `wifi.nmconnection` for the OctoPi NetworkManager copy service

Wi-Fi uses the existing IoT network. `wifi.ssid` may be a literal, or `wifi.ssid_vault_key` may name an existing vault key. `wifi.psk_vault_key` must name the existing UniFi passphrase key. Flash reads those keys and does not create them. The example key `HDC_UNIFI_SSID_EXAMPLE_A` is the public UniFi placeholder; replace it with the existing IoT passphrase key name. Country is `US`.

## Commands

Current hdc accepts `deploy`, `maintain`, `query`, `health`, and `teardown`. The flash script is packaged as `flash/run.mjs`. Until the CLI verb list includes `flash`, run that script with the same Node preload hdc uses, or add the verb in hdc.

```bash
hdc run service octopi flash -- --disk 1 --dry-run
hdc run service octopi flash -- --disk 1 --yes
hdc run service octopi deploy -- --dry-run
hdc run service octopi deploy --
hdc run service octopi maintain -- --update
hdc run service octopi maintain -- --update --os-upgrade
hdc run service octopi query --
hdc run service octopi health --
```

Flash is Windows only and needs an elevated shell. `--disk` is required. Live flash also requires `--yes`. `--dry-run` prints the disk identity and the first-boot files with secrets redacted.

## Disk checks

The confirmed reader is Windows Disk 1, USB, FriendlyName or Model `NORELSYS 1081CS0`, about 31200000000 bytes. SerialNumber may be empty. When the serial is empty, the model and size must match, with `flash.size_tolerance_bytes`. If neither the serial nor the model-and-size pair matches, flash refuses the disk.

A `D:` volume on that card is erased by the image write. Flash still refuses a boot disk, a system disk, the Windows volume, a OneDrive volume, a bus other than USB or SD, and a disk larger than 256 GB.

## OctoPrint

Deploy creates the first admin through `POST /plugin/corewizard/acl`, generates an application key with `POST /api/plugin/appkeys` command `generate`, and stores that key with `setSecretConfirmed` under `octoprint.api_key_env_name`. The key is not printed. A valid key already in the vault is reused.

The Prusa MK3 profile is 250 x 210 x 210, rectangular, origin lower left, heated bed, one 0.4 mm nozzle. Serial preference is `AUTO` at 115200. Webcam and tracking stay off unless the config enables them. The online connectivity check stays on unless `online_check` is false.

`maintain --update` runs the OctoPrint software update for OctoPrint itself. `maintain --os-upgrade` also runs apt upgrade.

## Config

Live values belong in hdc-private `services/octopi/config.json`. The public example uses documentation addresses only.

```json
{
  "schema_version": 1,
  "deployments": [
    {
      "system_id": "octopi-mk3",
      "hostname": "octopi-mk3",
      "ip": "192.0.2.80",
      "dns_name": "octopi-mk3.example.invalid",
      "ssh": { "user": "octopi", "key_path": "%USERPROFILE%\\.ssh\\id_ed25519.pub" },
      "network": "wifi",
      "wifi": {
        "ssid": "example-iot",
        "psk_vault_key": "HDC_UNIFI_SSID_EXAMPLE_A",
        "country": "US"
      },
      "timezone": "America/New_York",
      "flash": {
        "expected_model": "NORELSYS 1081CS0",
        "expected_size_bytes": 31200000000,
        "size_tolerance_bytes": 1000000000
      },
      "octoprint": {
        "admin_user": "admin",
        "admin_password_vault_key": "HDC_OCTOPI_MK3_ADMIN_PASSWORD",
        "api_key_env_name": "see config.example.json"
      }
    }
  ]
}
```

`wifi.ssid_vault_key` can replace the literal `ssid`. Do not set both. The application-key vault name is the `api_key_env_name` value in `config.example.json`.
