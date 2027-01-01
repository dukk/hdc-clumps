# UniFi Network (`unifi-network`)

Pull sites, clients, networks, Wi-Fi SSIDs, firewall zones and policies, and port forwards from the UniFi Network API. Maintain applies declared `networks[]`, `firewall`, `ssids[]`, and `port_forwards[]` from config to the controller, optional IP blocks, and optional **client alias** sync for Proxmox guests.

## Prerequisites

- **Config:** copy [`config.example.json`](config.example.json) to `config.json` (hdc-private).
- **Vault:** `HDC_UNIFI_NETWORK_API_KEY` — API key from Settings → Control Plane → Integrations (local admin with API access).
- **Env (optional):** `HDC_UNIFI_CONTROLLER_URL`, `HDC_UNIFI_SITE_ID`, `HDC_UNIFI_TLS_INSECURE=1` for self-signed gateway certs.

## Commands

| Verb | Purpose |
|------|---------|
| `query` | Network snapshot (JSON on stdout), including SSID ids and fields; optional `--export-inventory`, `--import-port-forwards`, `--ssid`, `--switch-ports` |
| `maintain` | Apply managed `port_forwards[]`, declared `ssids[]`, `switch_ports[]`, IP blocks, and client aliases |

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

Query lists every live network with the Integration API `id`, VLAN, subnet, gateway, DHCP mode, range, DNS servers, and mDNS membership. It also lists active fixed-IP reservations for that network: MAC, IP, name, whether a local DNS record is set, and a missing or mismatched `network_id`. A client is reserved only when `use_fixedip` is true. A leftover `fixed_ip` with `use_fixedip` false is ignored. The reservation network is the one whose subnet contains `fixed_ip`.

Maintain matches `networks[]` by `id` (rename is in-place). Without `id`, the exact unique live name is used. A missing network is created only with `create: true`. Omitted fields keep live values. Writes are Integration API read-merge-write and keep unknown fields, including `dhcpGuarding` and IPv6. `--prune` can delete an undeclared network only when reservations were read and that network has no active reservation in its subnet, besides the existing default, controller, SSID, and client checks. If reservations cannot be read, network prune is still refused.

Subnet, gateway, and VLAN changes require `--allow-readdress`. The controller address comes from optional `controller_address`, otherwise from a literal IPv4 `controller_base_url` host, otherwise from a DNS lookup of that hostname. If the address cannot be resolved or does not match exactly one live network, every subnet, gateway, or VLAN change is refused, including with `--allow-readdress`. A subnet, gateway, or VLAN change on the controller's own network is refused even with that flag. DHCP DNS, range, and mDNS changes do not need the flag. Dry-run lists known clients, the hdc host, and the controller when their current address is on the old subnet and outside the new one. Clients must renew the DHCP lease after subnet, gateway, VLAN, or DHCP changes.

Declared `networks[].reservations` are `{ mac, ip, name? }`. Maintain writes them with a partial `rest/user` PUT of `_id`, `use_fixedip`, `fixed_ip`, and the target network `legacy_id` as `network_id`. It does not send `local_dns_record`, `name`, `note`, `blocked`, or override fields. After the write it reads the client back and fails if the reservation fields did not take, or if the local DNS record, name, note, or blocked state changed. Conflicts are checked before any write: another active reservation for that IP, the gateway address, or an IP outside the network. An IP held now by a different connected client is a dry-run warning. A chain is ordered so an IP is freed before another client takes it. A swap is refused. A MAC the controller has never seen stops before any write. If a reservation has a local DNS record and its IP changes, the dry run says so, because it is unknown whether the record follows. `--prune-reservations` clears undeclared reservations only on networks that declare a non-empty `reservations` list, sets `use_fixedip` to false, and never deletes the client record. Prune looks only at reservations on the network whose list is being pruned, and it leaves a MAC alone when that MAC is still declared on another configured network. When a printer moves from LAN to IoT, remove it from the LAN `reservations` list and add it to the IoT list. If the LAN list no longer includes that MAC and prune runs while the live reservation is still on LAN, prune would clear it unless the IoT list still declares the same MAC. `--only reservations` applies reservation changes only. A subnet change lists reservations that would fall outside the new subnet and refuses unless each is redeclared inside it. Client alias sync still PUTs only `_id` and `name`. Reservation writes run before alias sync, and a later alias write is checked so it does not clear the reservation.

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
    "mdns": true,
    "reservations": [
      { "mac": "02:00:00:00:00:01", "ip": "192.0.2.20", "name": "example-host" }
    ]
  }
]
```

`dhcp.dns` may be an ordered IPv4 list or `"automatic"`. `dhcp.relay_servers` is compared in order, because the API schema does not say that order is ignored. An undeclared relay list is kept.

```bash
hdc run infrastructure unifi-network query -- --network aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
hdc run infrastructure unifi-network maintain -- --dry-run --only networks --network aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
hdc run infrastructure unifi-network maintain -- --only networks --network aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
hdc run infrastructure unifi-network maintain -- --dry-run --only ssids,networks
hdc run infrastructure unifi-network query --
hdc run infrastructure unifi-network maintain -- --dry-run --only reservations
hdc run infrastructure unifi-network maintain -- --only reservations
hdc run infrastructure unifi-network maintain -- --dry-run --only reservations --prune-reservations
```

`--only networks` skips SSID, port-forward, IP-block, and client-alias maintain. `--only ssids,networks` applies networks first, then SSIDs. `--network` is repeatable and fails if it matches nothing. A full maintain with `networks[]` present also syncs networks before SSIDs, then continues with port forwards and aliases.

## Firewall

Query lists firewall zones with member networks, then policies in the effective order for each source and destination zone pair. Each policy shows its id and origin (`SYSTEM_DEFINED`, `DERIVED`, or `USER_DEFINED`). NAT rules are not listed: Integration API v1 11.1.65 has no NAT rule read.

Maintain matches zones by `id`, or by exact unique `name`. Zone names are case-sensitive. Policy name matches look only at `USER_DEFINED` policies, because a `DERIVED` return-traffic policy can share the user policy name. A name that matches more than one user policy fails. A missing zone or policy is created only with `create: true`. Omitted policy fields keep the live values. If `source` or `destination` is declared, restate any live address or port filter on that side, or clear it with `null` (`ports`, `port`, `ip`, `subnet`, or `network`). `protocol: null` and `connection_states: null` clear those filters. Omitting the filter while declaring the side is refused, because that could widen the rule. `match_opposite` may be set on a policy or on `source` or `destination`. `allow_return_traffic` is valid only on an allow rule. BLOCK and REJECT writes send `action.type` only. Changing a block or reject rule to allow requires `allow_return_traffic`. The dry run checks each policy write body against the Integration API create/update schema before any live call. A declared policy field is compared after port and IP order, duplicates, numeric strings, and protocol case are normalised. An absent API boolean is not treated as false. The dry run prints the old and new value of each changed field, and warns when the change widens an enabled allow rule. After a live create or update, the policy is read back and maintain fails if a declared field does not match. Writes send only the Integration API create/update fields. `id`, `index`, and `metadata` are left out. A missing `connectionStateFilter` or `protocolFilter` stays missing. Built-in zones cannot be renamed or deleted. Network membership can change only on user zones and on built-in zones whose `metadata.configurable` is true. `Gateway`, `Vpn`, and `External` are refused before any write. `SYSTEM_DEFINED` and `DERIVED` policies are never changed, pruned, reordered, or matched by name. A network belongs to one zone, so a dry run shows it leaving the old zone. The dry run also shows the built-in default action between the destination zone and each other zone when the policy list shows it. A zone that does not exist yet has no default actions to read, and the dry run says so. Moving a network can make devices lose access to other networks, the internet, DNS, or DHCP. `--prune` deletes undeclared user policies and custom zones. It does not delete system policies, derived policies, or built-in zones.

Policy and zone lists are read until `totalCount` is reached. A short list fails, and that partial list is not used for ordering or prune. For each zone pair, every user policy id must appear in the ordering, and every ordering id must be a user policy for that pair.

Declared `firewall.policy_order` is the relative order of those user policies inside each source and destination zone pair. Undeclared user policies keep their relative order and stay on the same side of the system rules. New policies are appended to `beforeSystemDefined`, which is where the live user policies sit, ahead of the built-in rules. If that cannot be done, maintain fails and explains why. The dry run prints the full resulting order for each affected pair, including undeclared and system policies. No reorder call is sent when the order already matches.

The apply sequence is: validate everything, create zones with no networks, update existing policies, create allow policies, create block and reject policies disabled, reorder, enable those block and reject policies, then move networks between zones. If a step fails, maintain stops and reports what was applied and what was not.

A block or reject toward the controller zone, toward `Internal` when that zone contains the controller, toward `Gateway`, or toward the zone of the machine running hdc, is a lockout risk. So is a block of DNS or DHCP ports 53, 67, or 68, a zone move of the controller network, or a zone move of a network used by the machine running hdc. The dry run warns, and the write requires `--allow-lockout-risk`. If the controller zone cannot be identified, any block, reject, or zone membership change requires the same flag. The check does not prove that a path stays open.

`firewall.nat_dns_redirect` is validated and then refused before any write. Query may read `/proxy/network/v2/api/site/<site>/nat` and report the count. That path returned an empty list, and there is no rule sample, so NAT writes stay blocked.

```json
"firewall": {
  "zones": [
    { "name": "Lab", "networks": ["lan-example"], "create": true }
  ],
  "policies": [
    {
      "name": "lab-to-gateway-dns",
      "enabled": true,
      "action": "allow",
      "allow_return_traffic": true,
      "source": { "zone": "Lab", "network": "lan-example" },
      "destination": { "zone": "Gateway", "port": 53 },
      "protocol": "tcp_udp",
      "ip_version": "ipv4",
      "connection_states": ["NEW"],
      "logging": false,
      "create": true
    }
  ],
  "policy_order": ["lab-to-gateway-dns"]
}
```

```bash
hdc run infrastructure unifi-network query --
hdc run infrastructure unifi-network maintain -- --dry-run --only firewall
hdc run infrastructure unifi-network maintain -- --only firewall
hdc run infrastructure unifi-network maintain -- --dry-run --only networks,firewall,ssids
```

`--only firewall` skips networks, SSIDs, port forwards, IP blocks, and client aliases. Combined `--only` sections run networks, then firewall, then SSIDs. Networks run first so a new network id exists before zone membership and SSID attachment. Firewall runs before SSIDs so zone policies exist before Wi-Fi changes. Zone membership moves happen after the policies for the destination zone exist. A full maintain with `firewall` present uses that same order, then continues with port forwards and aliases. With no `firewall` object, maintain does not touch zones or policies, and the existing IP-block address group and port-forward sync stay separate.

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

**query:** `--export-inventory`, `--import-port-forwards`, `--prune` (with export-inventory only), `--yes` (skip confirmation), `--ssid <id-or-name>` (repeatable), `--network <id-or-name>` (repeatable), `--switch-ports`, `--device <id-or-mac>` (with `--switch-ports`), `--help`

**maintain:** `--dry-run`, `--prune` (delete live rules / undeclared SSIDs / undeclared networks with no active reservation / undeclared user firewall policies and custom zones), `--prune-reservations`, `--rule <id>`, `--only ssids`, `--only networks`, `--only firewall`, `--only reservations`, `--only switch-ports`, `--only ssids,networks`, `--only networks,firewall,ssids`, `--ssid <id-or-name>` (repeatable), `--network <id-or-name>` (repeatable), `--allow-readdress`, `--allow-lockout-risk`, `--skip-client-aliases`, `--skip-port-forwards`, `--no-report`, `--report <path>`, `--help`

## Switch ports

`query --switch-ports` reads classic `stat/device` (`port_table`, `port_overrides`, uplink and LLDP), `rest/portconf`, `rest/networkconf`, and `stat/sta`. Each port shows `port_idx`, name, profile, native network, tagged networks (`all` when the profile trunks every VLAN), uplink/aggregate flags, PoE, link speed, and connected MACs. Wired clients in the normal client list include the switch MAC and `sw_port`.

Declare access-port native networks in `switch_ports[]`. `device` is the switch `_id` or MAC. `native_network` is the classic network `_id` (legacy id or official id also match when unique). Optional `name` sets the port name. Optional `allow_convert_trunk` defaults to false. Optional `allow_empty_port` defaults to false. Optional `protected_clients` is a list of MACs whose ports must not be changed. Query lists `usw` switches. A gateway with switch ports is included only when `--device` or `switch_ports[].device` is that gateway's `_id`.

Use `query -- --switch-ports --device <id-or-mac>` to inspect one switch, then `maintain -- --only switch-ports --dry-run` to print the exact port override before and after.

Maintain reads the switch, merges the listed port into the full `port_overrides` array, and `PUT`s `rest/device/<id>`. Other ports stay as the controller has them. When the port has no override yet, the new entry copies the effective `port_table` settings (forward, excluded networks, STP, storm control, PoE, autoneg, and the other port settings) and then applies the access-port change. Live `speed` and `full_duplex` are copied only when a stored profile has `autoneg` false. The write sets `setting_preference` to `manual`, sets `native_networkconf_id`, clears tagged and excluded network lists, and blocks tagged VLANs with `tagged_vlan_mgmt: block_all` and `forward: native` when `tagged_vlan_mgmt` is present, or with `forward: native` on an older payload that only has `forward`. If neither field is present, the run refuses. After a successful `PUT`, maintain polls `stat/device` until the override matches, waiting 1s, 2s, 3s, 4s, then 5s. A successful `PUT` counts as applied. If the override still does not match after that window, the run fails with `applied, readback not confirmed`. The same poll applies to reservation, network, SSID, and firewall readbacks. Readback fails if `tagged_vlan_mgmt` is not `block_all` or `forward` is not `native`. A port already on the target native network and already access (`block_all` with `forward: native`, or `forward: native` on the older shape) prints `already` and is not written.

UniFi treats the default `All` profile as a trunk. An `All` port, or a port with no profile whose `port_table` still shows tagged VLANs, is converted only when it is an edge port: not the uplink, not aggregate or mirror, no LLDP or UniFi-device neighbor, no other UniFi device uplink pointing at it, and exactly one client MAC from `stat/sta`, `port_table.mac_table`, and those uplinks. Zero MACs is refused with `no client seen; plug in the device or set allow_empty_port: true` unless that entry sets `allow_empty_port: true`. That MAC must not be in `protected_clients`. A port with no profile and no override whose `port_table` shows `tagged_vlan_mgmt: custom`, `forward: customize`, or a non-empty tagged or excluded network list is a custom trunk. A custom trunk, a voice VLAN, or a manual `forward: customize` port with tagged networks is refused unless that `switch_ports[]` entry sets `allow_convert_trunk: true`. Uplink, aggregate, multi-client, controller-uplink, and protected-client ports are refused, and nothing is written for that run. After a native network change, the client must renew DHCP or the port must be bounced before it receives an address on the new network.

`--only reservations` updates the existing `rest/user` record for a MAC (`network_id`, `fixed_ip`, `use_fixedip`). Moving that reservation from a LAN network to an IoT network does not create a second client. Remove the printer from the LAN network's `reservations` list when it moves to IoT, and add it to the IoT list. A LAN list that no longer includes the printer, combined with `--prune-reservations`, can clear the moved reservation if the IoT list does not still declare that MAC.

## Related

- Schema: [`apps/hdc-cli/schema/unifi-network.config.schema.json`](../../../hdc/apps/hdc-cli/schema/unifi-network.config.schema.json)
