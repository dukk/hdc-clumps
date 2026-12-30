# Pi-hole DNS filtering (`pi-hole`)

Deploy Pi-hole on Proxmox LXC (multi-instance), sync allowlist exceptions, update blocklists, and query status.

## Prerequisites

- **Config:** [`config.example.json`](config.example.json) → `config.json` (in hdc-private for production)
- **Inventory:** optional [`inventory/manual/systems/pi-hole-a.json`](../../../inventory/manual/systems/pi-hole-a.json), [`pi-hole-b.json`](../../../inventory/manual/systems/pi-hole-b.json)
- **Secrets:** vault key `HDC_PIHOLE_WEBPASSWORD` (override with `webpassword_vault_key`) is read before plain-text `defaults.pihole.webpassword`. LXC root password uses `proxmox.lxc.password_vault_key` or `HDC_LXC_ROOT_PASSWORD_<SYSTEM_ID>`. Plain text still works and prints a warning that names the field, not the value. Adding the vault value does not by itself change a live Pi-hole password. A normal maintain does not rewrite the web password. Use `--only webpassword` for a rotation.

## Commands

| Verb | Purpose |
|------|---------|
| `deploy` | LXC provision + unattended Pi-hole install + allowlist sync |
| `maintain` | Re-apply config/allowlist; gravity update; optional core update; `--apply-network` to set static `ip_config` on existing CTs. When `pihole.groups`, `pihole.lists`, or `pihole.clients` is declared, also sync those over the Pi-hole v6 REST API |
| `query` | Per-instance status via `pct exec`; `--live` compares configured vs live allowlist. Also tries a read-only listing of groups, lists, and clients. If that listing is unavailable, status still succeeds unless those sections are declared or `--api` was passed |

```bash
hdc run service pi-hole deploy --
hdc run service pi-hole maintain --
hdc run service pi-hole query -- --live
hdc run service pi-hole maintain -- --only groups,lists,clients --dry-run
hdc run service pi-hole maintain -- --only groups,lists,clients
hdc run service pi-hole maintain -- --only webpassword --dry-run
hdc run service pi-hole maintain -- --only webpassword
hdc run service pi-hole query -- --instance a
hdc run service pi-hole query -- --api
```

## Admin password rotation

`hdc run service pi-hole maintain -- --only webpassword` rotates the admin password on every configured Pi-hole and updates the homepage Pi-hole widget key. It skips gravity, core update, allowlist, group sync, guest baseline, and network apply. `--instance` and `--system-id` are refused because both Pi-holes must change together. `--dry-run` lists the planned writes and changes nothing.

The vault key is `HDC_PIHOLE_WEBPASSWORD`, or `webpassword_vault_key` when that is set. If the instances resolve to different keys, the run stops. A live run also stops unless hdc provides `setSecretConfirmed` and `deleteSecret`.

Order:

1. Read-only preflight: both Pi-holes are v6, `curl` is installed, two-factor login is off, a password is set, the password is not locked by an environment variable or read-only config, API login works, and the homepage host has a compose file and each widget key exactly once. The core version comes from `pihole -v`. If `/etc/pihole/versions` is missing, the run stops without calling `pihole -v`, because that command would write the versions file.
2. Save the new password to `<KEY>_NEXT` with a confirmed vault write. The main key still holds the old password.
3. Set the password on each Pi-hole through the local API and confirm the new password logs in and the old password is refused.
4. Write only the homepage `HOMEPAGE_VAR_PIHOLE_*_KEY` lines, recreate the homepage container, and verify both the `.env` file and the running container environment.
5. Save the new password to the main key, delete the pending key, then delete every homepage `.env.hdc-pihole-webpassword-*` backup and report how many were removed.

The pending key is written first so a crash still leaves the new password in the vault. The main key stays on the old value until both Pi-holes and homepage accept the new password. A rerun reuses `<KEY>_NEXT`. If the homepage `.env` was written but the container was not recreated, the rerun recreates it and compares the container environment, not only the file.

Pi-hole v6 is changed with `PATCH /api/config` after a login on the guest itself. The login body, the new password, and the session id stay off argv: `curl` reads its config from stdin, and request bodies are mode-600 files removed by a trap. `pihole setpassword` is not used. With no argument it reads stdin, then runs `pihole-FTL --config webserver.api.password <password>`, which puts the password in the process list. Pi-hole v5 is refused for the same reason. The existing configure path still passes `pihole setpassword '<password>'` on argv; this rotation does not use that path.

A wrong password is only HTTP 401 with `session.valid` false. HTTP 400 is not treated as a refusal: with two-factor login on, FTL answers 400 when the code is missing, and preflight stops if two-factor login is on. Preflight also stops when no password is set, because any login then looks valid. FTL allows three password checks per second and answers 429 above that. Logins on one host are spaced, and a 429 is retried after a delay.

If one host fails, the report says for each host whether the new password works, the old password works, or the state is unknown. Neither password is printed. After a timeout or an SSH exit 255, the guest command may still finish, so the run polls for a few seconds. If the new password still does not work, the state is `unknown, may still change; rerun`.

The homepage backup is mode 600, or the original `.env` mode when that mode is stricter. It holds the old widget password and the other homepage secrets. If recreate or verification fails after the Pi-holes already have the new password, the backup is kept and named in the failure, and the `.env` is left on the new password. Restoring the old homepage password at that point would make the widget use a password the Pi-holes reject. Every matching backup is deleted only after the main key is saved and the pending key is deleted, including backups left by an earlier failed run. `--dry-run` lists existing backup names and does not delete them. If that delete fails, the rotation itself is finished, `rerun_safe` is false, and the report names the files to delete, because a rerun would start a new rotation. A pending-key delete succeeds only when Vaultwarden reports the delete, or a fresh vault read returns exactly `missing`. A failed read is not treated as gone.

Ctrl-C reports the hosts, whether homepage was updated, whether the main key was saved, and the backup path when one remains.

The homepage widget key in this clump is the admin web password, injected as `HOMEPAGE_VAR_PIHOLE_<LETTER>_KEY`. The letter comes from the same `pi-hole-<letter>` mapping the homepage widget uses. If the live `.env` value is neither the current nor the pending web password, the run stops and treats that key as an app password. Other consumers: Pi-hole query, deploy, configure, and group sync read the vault at run time. Uptime Kuma and Gatus examples check the admin URL or DNS and do not store this password. This repo has no nebula-sync, gravity-sync, or Pi-hole exporter that reads it. A leftover plain-text `defaults.pihole.webpassword` is only a fallback when the vault key is missing; rotation does not rewrite it.

## Allowlist (exceptions)

Add domains under `defaults.pihole.allowlist[]` (or per-deployment override). Deploy and maintain run `pihole allow` on each instance so listed domains bypass blocklists.

```json
"allowlist": [
  "marketingplatform.google.com",
  { "domain": "www.googletagmanager.com", "comment": "Google Analytics / GTM" }
]
```

This is **not** the same as `local_dns[]` (custom A records). Allowlist entries only stop Pi-hole from blocking those hostnames.

**Google Analytics:** the example bundle includes `marketingplatform.google.com`, GTM, and common GA hostnames. Browser privacy extensions may still block tracking scripts even when DNS is allowed.

| Flag | Effect |
|------|--------|
| `--skip-allowlist` | Skip allowlist sync (gravity-only maintain) |
| `--prune` | Remove allowlist entries not in config (maintain only; may delete UI-added entries) |

## Groups, lists, and clients

Declare the same `groups`, `lists`, and `clients` under `defaults.pihole`. Maintain applies that declaration to every selected instance. Group **names** are resolved to ids on each instance, because the numeric ids can differ.

`config.example.json` does not include these keys. Copying the example does not turn the sync on. Add the keys only when you want maintain to apply them. An empty array declares the section and changes nothing. It does not delete live items. `--prune` refuses an empty declared section.

```json
"groups": [
  { "name": "Default", "enabled": true, "comment": "The default group" },
  { "name": "Kids", "enabled": true, "comment": "Example client group" }
],
"lists": [
  {
    "address": "https://lists.example.invalid/block.txt",
    "type": "block",
    "enabled": true,
    "comment": "Example block list",
    "groups": ["Default"]
  }
],
"clients": [
  { "client": "192.0.2.0/25", "comment": "Example LAN subnet", "groups": ["Default"] },
  { "client": "aa:bb:cc:dd:ee:ff", "comment": "Example device", "groups": ["Kids"] }
]
```

- A client identity is an IPv4/IPv6 address, a CIDR subnet, or a MAC address. CIDR values must be the network address (host bits clear) with a valid prefix.
- List `address` values must be `http` or `https` URLs. `type` is `block` or `allow`.
- Omitted fields keep the live value. An item that already matches is not written. A PUT sends every writable field, with declared values over the live ones, because Pi-hole replaces the row: an omitted comment becomes empty and an omitted `enabled` becomes true. Group PUT also sends the current name. A different name would rename the group; this sync does not rename.
- A declared `groups` array is the **complete** membership for that list or client. If `Default` is not in that array, the item leaves Default and **no longer receives Default's block lists**. The dry run prints that note.
- Undeclared groups, lists, and clients stay in place unless you pass `--prune`. `--prune` deletes undeclared items only in sections that are declared, and it refuses to prune a declared section that is empty. The Default group (id 0) is never deleted. It is not renamed or disabled unless that change is declared.
- Apply order is groups, then lists, then clients. Prune runs in reverse. Gravity (`POST /api/action/gravity`) runs once per instance, and only when a list changed.
- Both selected instances are checked and authenticated before either is written. The first instance is applied and read back before the second is touched. If one instance is unreachable, the run fails and writes nothing.
- Overlapping client subnets are a warning. Pi-hole keeps the match with the most prefix bits. If two matches have the same prefix length, FTL uses the matching client row with the highest id.
- `--dry-run` is accepted only together with `--only`. It prints a field-by-field diff per instance and where the instances currently differ, and it writes nothing. `maintain --dry-run` without `--only` exits before any call. Guest resource sync and `--apply-network` can honor `--dry-run`, but configure, gravity, core update, allowlist, and the guest baseline still write, so a full maintain dry-run is refused.
- `--only groups,lists,clients` runs only this sync. It skips the usual gravity update, core update, allowlist sync, guest baseline, and network apply.
- `--instance a` or `--system-id pi-hole-a` limits the run to one instance.
- Unknown flags fail before any Pi-hole call. `--help` prints usage and does not call an instance.
- With none of `groups`, `lists`, or `clients` declared, maintain behaves as it did before this sync.

The sync uses the Pi-hole v6 REST API (`POST /api/auth`, `GET/POST/PUT/DELETE` on `/api/groups`, `/api/lists`, and `/api/clients`, then `DELETE /api/auth`). It does not write `gravity.db` directly. The password, app password, and session id are not logged. Each API session is closed after use.

```bash
hdc run service pi-hole query --
hdc run service pi-hole maintain -- --only groups,lists,clients --dry-run
hdc run service pi-hole maintain -- --only groups,lists,clients --instance a
```

`query` still runs the existing `pct exec` status check. It also tries a read-only API listing of groups, lists, and clients. If the API is unreachable or the web password is missing, that section is reported as unavailable with the reason, and the status result stays as it was. Query exits non-zero for that listing only when `groups`, `lists`, or `clients` is declared, or when `--api` was passed. A normal `maintain` without `--only` still runs the previous maintain steps after the group sync, including `pihole -g` and the guest baseline, when those sections are declared. `maintain --dry-run` without `--only` does not run those steps.

## Common flags

`--instance a|b`, `--system-id pi-hole-b`, `--skip-install`, `--skip-existing`, `--redeploy-existing`, `--skip-core-update` (maintain), `--apply-network` (maintain: stop CT, set Proxmox `net0` from `proxmox.lxc.ip_config` or `ip` + `proxmox.network.gateway`), `--webpassword` (override config), `--dry-run` (maintain: only with `--only groups,lists,clients` or `--only webpassword`), `--api` (query: require the groups/lists/clients listing), `--no-report`.

Static IP in config: use `deployments[].proxmox.lxc.ip_config` as `192.0.2.4/24,gw=192.0.2.1` (or `ip: 192.0.2.4/24` with `defaults.proxmox.network.gateway`). Not the QEMU-style `ip` field alone on deploy without gateway.

**Multi-VLAN DNS:** Set `defaults.pihole.listening_mode` to `ALL` (default in `config.example.json`) so clients outside the Pi-hole subnet (e.g. `192.0.2.0/24`) can query Pi-hole. `LOCAL` only answers for the same subnet as the CT.

## After deploy

1. Get IP: `hdc run service pi-hole query --` or set `access.nodes[].ip` in inventory sidecars.
2. **Web admin:** `http://<guest-ip>/admin` (password from `pihole.webpassword` in config).
3. **DNS:** point clients or DHCP (e.g. UniFi) at both Pi-hole IPs for redundancy.

## Related

- [AGENTS.md — Pi-hole](../../../AGENTS.md)
