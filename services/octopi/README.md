# OctoPi

OctoPrint host for a Prusa MK3 on a Raspberry Pi. The pinned image is Stable OctoPi 1.1.0 with OctoPrint 2.0.3, build `1.1.0-2.0.3-20261208112840`, published on [octoprint.org/download](https://octoprint.org/download/). That page lists the zip SHA-256 `440e94a55a71902591305400b8bcfb39a27adbd6b0e3b470e969c0c861e84191` and says the image supports the Pi 3 B+.

The zip contains one file, `octopi-1.1.0-2.0.3-20261208112840.img`. After the zip digest matched, the image digest was `a8146b8f8afe537ff15e8c285bed30e708a7ebd53edbd9fc4eb747aec61101c1`.

## First boot on this image

The boot partition of that image contains `custom.toml` support in `/usr/lib/raspberrypi-sys-mods/firstboot`, `userconf.txt`, an empty `ssh` file, and `wifi.nmconnection`. `octopi-network.txt` says network setup through that file is no longer supported. Flash writes:

- `custom.toml` for hostname, user, SSH public key, timezone, and Wi-Fi country when a wifi interface is listed
- `userconf.txt` so the default `pi` password is replaced
- `wifi.nmconnection` only when a wifi interface is listed

Listed interfaces use DHCP. `eth0` is optional. Moving the Pi to Ethernet later is a config change: keep `host`, drop the wifi interface or leave both listed. Flash writes Wi-Fi credentials only when `interfaces` contains a wifi entry named `wlan0`.

Wi-Fi uses the existing IoT network. `wifi.ssid` may be a literal, or `wifi.ssid_vault_key` may name an existing vault key. `wifi.psk_vault_key` must name the existing UniFi passphrase key. Flash reads those keys and does not create them. The example key in `config.example.json` is the public UniFi placeholder; replace it with the existing IoT passphrase key name. Country is `US`.

## Host

`host` is the only SSH and API target. It may be an IP address or a DNS name. SSH, deploy, query, health, and maintain never derive an address from an interface.

## Commands

The flash entrypoint is `services/octopi/flash/run.mjs`, declared in `manifest.json` the same way as `deploy` and `maintain`. Once hdc accepts the `flash` verb, this command runs that script:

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

Deploy reads `octoprint.admin_password_vault_key`. If that vault key already exists, the stored password is reused. If it does not exist, deploy generates a strong password and stores it with `setSecretConfirmed` in the HDC Vaultwarden collection, using that key name as `ENV_NAME`, before the password is used. The password is not printed. `--dry-run` reports whether the admin password key and the application-key vault entry would be created, and does not write either secret.

Deploy creates the first admin through `POST /plugin/corewizard/acl`, generates an application key with `POST /api/plugin/appkeys` command `generate`, and stores that key with `setSecretConfirmed` under the vault name in `config.example.json`. The key is not printed. A valid key already in the vault is reused.

The Prusa MK3 profile is 250 x 210 x 210, rectangular, origin lower left, heated bed, one 0.4 mm nozzle. Serial preference is `AUTO` at 115200. Webcam and tracking stay off unless the config enables them. The online connectivity check stays on unless `online_check` is false.

`maintain --update` runs the OctoPrint software update for OctoPrint itself. `maintain --os-upgrade` also runs apt upgrade.

## Config

Live values belong in hdc-private `services/octopi/config.json`. Copy the shape from `config.example.json`. The public example uses documentation addresses only.

`host` is required. `interfaces` is a non-empty array. A wifi interface carries the `wifi` object. An ethernet interface has no `wifi` object. `wifi.ssid_vault_key` can replace the literal `ssid`. Do not set both. The admin password vault name and the application-key vault name are the `octoprint` fields in `config.example.json`.
