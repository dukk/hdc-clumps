# UniFi Network (`unifi-network`)

Pull sites, clients, networks, Wi-Fi SSIDs, firewall policies, and port forwards from the UniFi Network API. Maintain applies declared `networks[]`, `ssids[]`, and `port_forwards[]` from config to the controller, optional IP blocks, and optional **client alias** sync for Proxmox guests.

## Prerequisites

- **Config:** copy [`config.example.json`](config.example.json) to `config.json` (hdc-private).
- **Vault:** `HDC_UNIFI_NETWORK_API_KEY` — API key from Settings → Control Plane → Integrations (local admin with API access).
- **Env (optional):** `HDC_UNIFI_CONTROLLER_URL`, `HDC_UNIFI_SITE_ID`, `HDC_UNIFI_TLS_INSECURE=1` for self-signed gateway certs.

## Commands

| Verb | Purpose |
|------|---------|
| `query` | Network snapshot (JSON on stdout), including SSID ids and fields; optional `--export-inventory`, `--import-port-forwards`, `--ssid` |
| `maintain` | Apply managed `port_forwards[]`, declared `ssids[]`, IP blocks, and client aliases |

```bash
hdc run infrastructure unifi-network query --
hdc run infrastructure unifi-network maintain --
hdc help run infrastructure unifi-network
```

### Export live inventory (drift discovery)

Persist the live controller snapshot as automated inventory sidecars (hdc-private preferred). This is **live truth** for catching manual UniFi changes that are not yet in clump configs / deploy scripts — not a replacement for managed `port_forwards[]` in `config.json`.

Writes under:

- `operations/automated/networks/net-*.json`
- `operations/automated/systems/` (`unifi-device-*`, `sys-*`, `unifi-pending-*`)
- `operations/automated/policies/` (`fw-*`, `pf-*`)

```bash
hdc run infrastructure unifi-network query -- --export-inventory --yes
hdc run infrastructure unifi-network query -- --export-inventory --prune --yes
```

`--prune` removes UniFi-automated sidecars whose ids are no longer present in the live snapshot. Manual inventory under `operations/inventory/` is never modified.

### Bootstrap port forwards from live

```bash
hdc run infrastructure unifi-network query -- --import-port-forwards --yes
```

Replaces `port_forwards[]` in hdc-private `config.json` with the current controller rules (all marked `managed: true`). Imported rules include `destination_ip` (WAN bind address) when the controller provides it.

## Networks

Query lists every live network with the Integration API `id`, VLAN, subnet, gateway, DHCP mode, range, DNS servers, and mDNS membership. Fixed-IP reservations are not shown: Integration API v1 has no reservation read, and classic `rest/user` fixed-IP field names are not confirmed by this clump, fixtures, or official docs.

Maintain matches `networks[]` by `id` (rename is in-place). Without `id`, the exact unique live name is used. A missing network is created only with `create: true`. Omitted fields keep live values. Writes are Integration API read-merge-write and keep unknown fields, including `dhcpGuarding` and IPv6. `--prune` does not delete networks: fixed-IP reservations cannot be read, so a network that only has reservations could otherwise be removed.

Subnet, gateway, and VLAN changes require `--allow-readdress`. The controller address comes from optional `controller_address`, otherwise from a literal IPv4 `controller_base_url` host, otherwise from a DNS lookup of that hostname. If the address cannot be resolved or does not match exactly one live network, every subnet, gateway, or VLAN change is refused, including with `--allow-readdress`. A subnet, gateway, or VLAN change on the controller's own network is refused even with that flag. DHCP DNS, range, and mDNS changes do not need the flag. Dry-run lists known clients, the hdc host, and the controller when their current address is on the old subnet and outside the new one. Clients must renew the DHCP lease after subnet, gateway, VLAN, or DHCP changes.

Declared `reservations[]` are validated (MAC, IP inside the subnet, no duplicate MAC or IP) and then refused before any write. A MAC the controller has never seen is not created. Client alias sync still PUTs only `_id` and `name` on `rest/user`, so alias updates cannot clear reservation fields.

mDNS on this API version is the per-network boolean `mdnsForwardingEnabled`. Changing one declared network does not rewrite the others. The site-wide mDNS default is mentioned by the official schema and is not writable through a confirmed endpoint.

```json
"networks": [
  {
    "id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "name": "lan-example",
    "vlan_id": 20,
    "subnet": "192.0.2.0/24",
    "gateway": "192.0.2.1",
    "dhcp": {
      "mode": "server",
      "start": "192.0.2.100",
      "end": "192.0.2.200",
      "dns": ["192.0.2.53"]
    },
    "mdns": true
  }
]
```

`dhcp.dns` may be an ordered IPv4 list or `"automatic"`.

```bash
hdc run infrastructure unifi-network query -- --network aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
hdc run infrastructure unifi-network maintain -- --dry-run --only networks --network aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
hdc run infrastructure unifi-network maintain -- --only networks --network aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
hdc run infrastructure unifi-network maintain -- --dry-run --only ssids,networks
```

`--only networks` skips SSID, port-forward, IP-block, and client-alias maintain. `--only ssids,networks` applies networks first, then SSIDs. `--network` is repeatable and fails if it matches nothing. A full maintain with `networks[]` present also syncs networks before SSIDs, then continues with port forwards and aliases.

## Wi-Fi SSIDs

Query lists every live SSID with the controller `id` so config can match by id. Passphrases appear only as `passphrase_set: yes|no`.

Maintain matches `ssids[]` by `id` when present (rename is in-place). Without `id`, the exact unique live name is used; a missing name is a create only when `create: true`. Omitted fields keep live values. Undeclared SSIDs are deleted only with `--prune`. System-managed broadcasts (`metadata.origin` `DERIVED` or `ORCHESTRATED`) are never pruned.

Passphrases come only from `passphrase_vault_key`. With no key, the live passphrase is left unchanged. Diffs say `passphrase: will change` or `unchanged`.

```json
"ssids": [
  {
    "id": "11111111-2222-4333-8444-555555555555",
    "name": "example-wifi-a",
    "network": "lan-example",
    "bands": ["2.4", "5"],
    "client_isolation": false,
    "security": "wpa2-wpa3",
    "pmf": "optional",
    "hidden": false,
    "enabled": true,
    "passphrase_vault_key": "HDC_UNIFI_SSID_EXAMPLE_A"
  }
]
```

```bash
hdc run infrastructure unifi-network query -- --ssid 11111111-2222-4333-8444-555555555555
hdc run infrastructure unifi-network maintain -- --dry-run --only ssids --ssid 11111111-2222-4333-8444-555555555555
hdc run infrastructure unifi-network maintain -- --only ssids --ssid 11111111-2222-4333-8444-555555555555
```

`--only ssids` skips port-forward, IP-block, and client-alias maintain. `--ssid` is repeatable and fails if it matches nothing. `--help` prints usage and does not call the API.

## Port forward maintain behavior

Maintain **creates** managed `port_forwards[]` entries that are missing on the controller and **deletes** unmatched live rules only with `--prune`. When a live rule matches by `unifi_id` (or destination/protocol/ports) and `fwd`/`enabled`/other fields drifted, maintain **PUTs** that same `_id` (not a new overlapping rule). Cosmetic case-only interface/proto differences are unchanged.

## Client aliases (Proxmox guests)

When `client_aliases.enabled` is `true`, full `maintain` sets each UniFi client **alias** (`name`) to the matching inventory **system id** for Proxmox guests (`system_class: virtual`, `hosted_on_system_id` matching `pve-*`). Match is by `access.nodes[].ip` (primary) or `mac` when present.

```json
"client_aliases": {
  "enabled": true
}
```

```bash
hdc run infrastructure unifi-network maintain -- --dry-run
hdc run infrastructure unifi-network maintain --
hdc run infrastructure unifi-network maintain -- --skip-client-aliases
```

Selective maintain (`--block` / `--unblock` / `--rule`) does not run alias sync. Non-Proxmox clients (phones, `lan-*`, APs) are never renamed.

## Multi-WAN public IPs

When the gateway has multiple public WAN addresses, each port forward must set UniFi **`destination_ip`** (not just `pfwd_interface: "wan"`). Otherwise UniFi treats rules as competing for the same WAN port.

1. Add a top-level **`wan_ips`** map (`.234` → your public IP) and keep rule names like `NGINX-WAF-A HTTP (.234)`, **or**
2. Set **`destination_ip`** explicitly on each `port_forwards[]` entry.

Use `any` only when a single public IP or intentionally binding to all WAN addresses.

## Common flags

**query:** `--export-inventory`, `--import-port-forwards`, `--prune` (with export-inventory only), `--yes` (skip confirmation), `--ssid <id-or-name>` (repeatable), `--network <id-or-name>` (repeatable), `--help`

**maintain:** `--dry-run`, `--prune` (delete live rules / undeclared SSIDs; network prune is refused until reservations can be read), `--rule <id>`, `--only ssids`, `--only networks`, `--only ssids,networks`, `--ssid <id-or-name>` (repeatable), `--network <id-or-name>` (repeatable), `--allow-readdress`, `--skip-client-aliases`, `--skip-port-forwards`, `--no-report`, `--report <path>`, `--help`

## Related

- Schema: [`apps/hdc-cli/schema/unifi-network.config.schema.json`](../../../hdc/apps/hdc-cli/schema/unifi-network.config.schema.json)
