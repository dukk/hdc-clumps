# Pi-hole DNS filtering (`pi-hole`)

Deploy Pi-hole on Proxmox LXC (multi-instance), sync allowlist exceptions, update blocklists, and query status.

## Prerequisites

- **Config:** [`config.example.json`](config.example.json) → `config.json` (in hdc-private for production)
- **Inventory:** optional [`inventory/manual/systems/pi-hole-a.json`](../../../inventory/manual/systems/pi-hole-a.json), [`pi-hole-b.json`](../../../inventory/manual/systems/pi-hole-b.json)
- **Secrets:** vault key `HDC_PIHOLE_WEBPASSWORD` (override with `webpassword_vault_key`) is read before plain-text `defaults.pihole.webpassword`. LXC root password uses `proxmox.lxc.password_vault_key` or `HDC_LXC_ROOT_PASSWORD_<SYSTEM_ID>`. Plain text still works and prints a warning that names the field, not the value. Adding the vault value does not by itself change a live Pi-hole password; maintain does not rewrite the web password.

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
hdc run service pi-hole query -- --instance a
hdc run service pi-hole query -- --api
```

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

`--instance a|b`, `--system-id pi-hole-b`, `--skip-install`, `--skip-existing`, `--redeploy-existing`, `--skip-core-update` (maintain), `--apply-network` (maintain: stop CT, set Proxmox `net0` from `proxmox.lxc.ip_config` or `ip` + `proxmox.network.gateway`), `--webpassword` (override config), `--dry-run` (maintain: only with `--only groups,lists,clients`), `--api` (query: require the groups/lists/clients listing), `--no-report`.

Static IP in config: use `deployments[].proxmox.lxc.ip_config` as `192.0.2.4/24,gw=192.0.2.1` (or `ip: 192.0.2.4/24` with `defaults.proxmox.network.gateway`). Not the QEMU-style `ip` field alone on deploy without gateway.

**Multi-VLAN DNS:** Set `defaults.pihole.listening_mode` to `ALL` (default in `config.example.json`) so clients outside the Pi-hole subnet (e.g. `192.0.2.0/24`) can query Pi-hole. `LOCAL` only answers for the same subnet as the CT.

## After deploy

1. Get IP: `hdc run service pi-hole query --` or set `access.nodes[].ip` in inventory sidecars.
2. **Web admin:** `http://<guest-ip>/admin` (password from `pihole.webpassword` in config).
3. **DNS:** point clients or DHCP (e.g. UniFi) at both Pi-hole IPs for redundancy.

## Related

- [AGENTS.md — Pi-hole](../../../AGENTS.md)
