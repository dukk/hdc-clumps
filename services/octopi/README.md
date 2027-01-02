# OctoPi

OctoPrint host for a Prusa MK3 on a Raspberry Pi. The pinned image is Stable OctoPi 1.1.0 with OctoPrint 2.0.3, build `1.1.0-2.0.3-20261208112840`, published on [octoprint.org/download](https://octoprint.org/download/). That page lists the zip SHA-256 `440e94a55a71902591305400b8bcfb39a27adbd6b0e3b470e969c0c861e84191` and says the image supports the Pi 3 B+.

The zip contains one file, `octopi-1.1.0-2.0.3-20261208112840.img`. After the zip digest matched, the image digest was `a8146b8f8afe537ff15e8c285bed30e708a7ebd53edbd9fc4eb747aec61101c1`.

## First boot on this image

The boot partition of that image contains `custom.toml` support in `/usr/lib/raspberrypi-sys-mods/firstboot`, `userconf.txt`, an empty `ssh` file, and `wifi.nmconnection`. `octopi-network.txt` says network setup through that file is no longer supported. Flash writes:

- `custom.toml` for hostname, user, SSH public key, timezone, and Wi-Fi country when a wifi interface is listed
- `userconf.txt` so the default `pi` password is replaced
- `wifi.nmconnection` only when a wifi interface is listed

Listed interfaces use DHCP. `eth0` is optional. Moving the Pi to Ethernet later is a config change: keep `host`, drop the wifi interface or leave both listed. Flash writes Wi-Fi credentials only when `interfaces` contains a wifi entry named `wlan0`.

Wi-Fi uses the existing IoT network. `wifi.ssid` may be a literal, or `wifi.ssid_vault_key` may name an existing vault key. `wifi.psk_vault_key` must name the existing UniFi passphrase key. Flash reads those keys and does not create them. The example key in `config.example.json` is the public UniFi placeholder; replace it with the existing IoT passphrase key name. `wifi.country` is a two-letter uppercase country code. The public example uses `US`. A wifi interface must be named `wlan0`, because this image copies Wi-Fi from that interface.

Flash stores the Pi console password in Vaultwarden with `setSecretConfirmed` under the vault key named in `config.example.json`, and reuses that key when it already exists. The password is not printed. The `$6$` hash is produced with `openssl`. Flash uses `openssl` from `PATH`, and if that is missing it probes Git for Windows at `Git\usr\bin\openssl.exe` and `Git\mingw64\bin\openssl.exe` under Program Files and `%LOCALAPPDATA%\Programs`. Dry-run reports whether that key would be created and whether `openssl` was found. If a required vault key is missing, the error says to run `bw sync` when the key was added recently. hdc has no separate vault-sync helper for this read.

## Host

`host` is the only SSH and API target. It may be an IP address or a DNS name. Optional `dns_name` is an informational FQDN and is not used as the SSH or API target. SSH, deploy, query, health, and maintain never derive an address from an interface. `ssh.key_path` must end in `.pub`.

## Commands

The flash entrypoint is `services/octopi/flash/run.mjs`, declared in `manifest.json` the same way as `deploy` and `maintain`. Once hdc accepts the `flash` verb, this command runs that script:

```bash
hdc run service octopi flash -- --disk 1 --dry-run
hdc run service octopi flash -- --disk 1 --yes
hdc run service octopi flash -- --disk 1 --firstboot-only --yes
hdc run service octopi deploy -- --dry-run
hdc run service octopi deploy --
hdc run service octopi maintain -- --update
hdc run service octopi maintain -- --update --os-upgrade
hdc run service octopi query --
hdc run service octopi health --
```

Flash is Windows only and needs an elevated shell. `--disk` is required. Live flash also requires `--yes`. A live run checks elevation before any vault write and before the image download. `--dry-run` prints the disk identity, removable flag, media type, elevation status, and the first-boot files with secrets redacted, and it does not fail when the shell is not elevated. `--firstboot-only` rewrites only the boot-partition files on an already-flashed card, using the same disk identity checks. The pinned zip is extracted with the Node zip reader, not `tar` from `PATH`, so Git's GNU tar cannot intercept the extract. The image SHA-256 is checked after extract.

## Disk checks

The confirmed reader is Windows Disk 1, USB, FriendlyName or Model `NORELSYS 1081CS0`, about 31200000000 bytes. SerialNumber may be empty. When the serial is empty, the model and size must match, with `flash.size_tolerance_bytes`. If neither the serial nor the model-and-size pair matches, flash refuses the disk.

A `D:` volume on that card is erased by the image write. Flash still refuses a boot disk, a system disk, the Windows volume, a OneDrive volume, a bus other than USB or SD, and a disk larger than 256 GB. Volumes without drive letters are included in the system and OneDrive checks. USB readers may report as non-removable; that is recorded and allowed. A non-removable disk on any other bus is refused.

Immediately before the write, flash re-queries the disk and repeats the identity and refusal checks. If anything differs from the first check, the write is aborted. Drive-letter and mount-folder paths are removed next. Volume GUID paths (`\\?\Volume{...}\`) are left in place because Windows refuses to remove them. Flash then opens each `\\.\Volume{GUID}` path from `Get-Volume` `UniqueId` with no trailing slash, and locks and dismounts that volume with `FSCTL_LOCK_VOLUME` and `FSCTL_DISMOUNT_VOLUME`. Those handles stay open for the write. A lock failure aborts and says whether the card was erased. After the volumes are locked, flash runs `Clear-Disk`. If that fails, it logs the `Clear-Disk` error and zeros the first and last 1 MB of the physical disk. Removable media, and USB or SD readers, stay online: Windows rejects `Set-Disk -IsOffline` on those readers. Flash takes the disk offline only when it is not removable and not on USB or SD. Flash keeps the first 4 MB of the image in memory, writes zeros over those first 4 MB on disk, writes the rest of the image from offset 4 MB on 512-byte boundaries, flushes, then seeks to 0 and writes the saved first 4 MB. An image smaller than 4 MB is saved in full, the first 4 MB of the disk are zeroed, and that saved block is written last. The write is then flushed and read back. Flash compares the read-back SHA-256 to `img_sha256`, then releases the volume locks. A mismatch fails. If the card was cleared and the write has not started, flash reports that the card was erased but not written and must be reflashed. If a write fails after bytes were written, flash reports that the card was partially written and must be reflashed. If flash took the disk offline, it tries to bring the disk back online after a failure.

## OctoPrint

`--dry-run` reports whether the admin password key and the application-key vault entry would be created, and does not write either secret. A live deploy checks OctoPrint first-run state before it creates an admin password. It reads `GET /api/settings`, then `/api/server` or a passive `POST /api/login` when needed. `firstRun: false`, a 403 from settings after access control is on, or a 403 or 404 from `POST /plugin/corewizard/acl`, means first-run is already done.

When first-run is still open, deploy reads `octoprint.admin_password_vault_key`. If that vault key already exists, the stored password is reused. If it does not exist, deploy generates a strong password and stores it with `setSecretConfirmed` in the HDC Vaultwarden collection, using that key name as `ENV_NAME`, before the password is used. Deploy then creates the first admin through `POST /plugin/corewizard/acl`.

When first-run is already done, deploy does not generate or store a new admin password. The configured `admin_password_vault_key` must already exist. If it is missing, the error says to run `bw sync` when the key was added recently. Deploy logs in as `octoprint.admin_user` with `POST /api/login`, the CSRF cookie, and the session cookie.

After login, deploy creates or reuses the `hdc` application key with the appkeys plugin and stores that key with `setSecretConfirmed` under the vault name in `config.example.json`. If the logged-in user is not an admin, or appkeys returns 403, deploy names the user, says the missing right is SETTINGS/admin or application-key permission, and stops before settings writes. OctoPrint 2.0.3 rejects those posts without CSRF. Deploy reads `GET /`, keeps the session cookies, and sends the `csrf_token_P<port>` value back as `X-CSRF-Token`. The password and the key are not printed. A valid key already in the vault is reused without login. Settings and printer-profile writes need an admin-capable key; a 403 on those writes reports that the key lacks SETTINGS/admin rights.

The Prusa MK3 profile is 250 x 210 x 210, rectangular, origin lower left, heated bed, one 0.4 mm nozzle. Serial preference is `AUTO` at 115200. Webcam and tracking stay off unless the config enables them. The online connectivity check stays on unless `online_check` is false.

`maintain --update` runs the OctoPrint software update for OctoPrint itself. `maintain --os-upgrade` also runs apt upgrade.

## Config

Live values belong in hdc-private `services/octopi/config.json`. Copy the shape from `config.example.json`. The public example uses documentation addresses only.

`host` is required. Optional `dns_name` is an informational FQDN. `interfaces` is a non-empty array. A wifi interface must be named `wlan0` and carries the `wifi` object. An ethernet interface has no `wifi` object. `wifi.ssid_vault_key` can replace the literal `ssid`. Do not set both. `wifi.country` is a two-letter uppercase code. `ssh.user` must match `^[a-z_][a-z0-9_-]{0,31}$`. `ssh.key_path` must end in `.pub`. The admin password vault name, the Pi console password vault name, and the application-key vault name are the fields in `config.example.json`.
