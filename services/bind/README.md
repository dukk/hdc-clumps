# BIND DNS (`bind`)

Authoritative DNS on Proxmox QEMU VMs: primary/secondary pair, zone files from `config.json`, TSIG zone transfers.

## Prerequisites

- **Config:** [`config.example.json`](config.example.json) → `config.json` (root lists `zones[]` via `{ "$hdc.include": "zones/<id>.json" }`; one zone object per file under `zones/`; `deployments[].proxmox.qemu.ip` for static cloud-init CIDR; no per-deployment `vmid`). Inline `zones[]` in a single file remains supported. Large `records[]` may use nested includes inside a zone file.
- **Inventory:** [`inventory/manual/systems/vm-bind-a.json`](../../../inventory/manual/systems/vm-bind-a.json), [`vm-bind-b.json`](../../../inventory/manual/systems/vm-bind-b.json)
- **TSIG:** Deploy auto-generates `bind.tsig_secret` in `config.json` (and syncs `HDC_BIND_TSIG_KEY` in the vault) when missing. Rotate with `--regenerate-tsig`. Manual: `dnssec-keygen -a HMAC-SHA256 -b 256 -n HOST .`
- **Forwarders (plain):** `bind.forwarders` defaults to `1.1.1.1` and `1.0.0.1` when `forward_upstream` is absent or `mode` is `plain`.
- **Forwarders (ODoH):** Set `bind.forward_upstream.mode` to `odoh` to install **dnscrypt-proxy** on each BIND VM and forward recursive queries to Cloudflare via Oblivious DoH (RFC 9230, experimental). BIND uses `127.0.0.1:5300` locally; configure `server` (default `odoh-cloudflare`), `relay` (default `odohrelay-crypto-sx`), and `listen` in config.
- **Cloudflare fallback:** On a forward zone, set `cloudflare_fallback` to merge records from `clumps/infrastructure/cloudflare/config.json` at deploy/maintain time. Local `records[]` override Cloudflare on conflict. Default `exclude_types: ["NS"]`. Refresh Cloudflare config after public DNS edits, then run `bind maintain`.

## Provisioning

- **Static IP:** each `proxmox-qemu` deployment must set `proxmox.qemu.ip` (e.g. `192.0.2.2/24`) plus matching `configure.ssh.host`.
- **VMID:** not stored in config. Deploy allocates the next free cluster VMID (from `defaults.proxmox.qemu.vmid_start`, default `100`) and rediscovers existing guests by `hostname` (Proxmox guest name).
- **Root disk:** set `defaults.proxmox.qemu.rootfs_gb` (e.g. `16`). Deploy resizes `scsi0` after clone; maintain grows the Proxmox disk and guest filesystem when config exceeds live size (`--skip-disk-resize` to skip).
- **Logging:** maintain pushes `/etc/bind/hdc/logging.conf` to discard BIND `security` and `queries` categories (stops high-volume cache/recursion deny lines on syslog from clients outside `allow_query_cidrs`).
- **Log purge:** maintain/deploy install `/etc/cron.d/hdc-bind-log-purge` — daily check; when root free space is below `bind.log_purge.threshold_free_percent` (default 15%), purge journal, apt cache, and old syslog rotations. Disable with `bind.log_purge.enabled: false` or `--skip-log-purge`.

## Commands

| Verb | Purpose |
|------|---------|
| `deploy` | Clone Ubuntu VMs, auto-allocate VMID, cloud-init static IP, install BIND (primary before secondary) |
| `maintain` | Grow root disk when `rootfs_gb` exceeds live size; re-push dnscrypt-proxy (when ODoH) and `named.conf.options` on all nodes; re-render zones on primary; verify SOA serial; install log-purge cron; guest Linux baseline (local admin from `HDC_ADMIN_USER` + ClamAV; `--skip-admin-user`, `--skip-clamav`). `--only record` updates one owner on the live zone and skips those steps. |
| `query` | `named` status; per-zone `dig SOA` |

```bash
hdc run service bind deploy -- --destroy-existing
hdc run service bind maintain --
hdc run service bind maintain -- --only record --zone example.invalid --name projects --dry-run
hdc run service bind maintain -- --only record --zone example.invalid --name projects
```

## Single-record maintain

`--only record --zone <zone> --name <owner>` reads the live primary zone file (path from the clump: `/var/lib/bind/zones/<zone_with_underscores>.zone`), replaces only that owner with the merged config records, bumps the SOA serial, and reloads that zone. Hosts come from `bind.primary_ip` / `bind.secondary_ip` and `deployments[].configure.ssh`. It does not rewrite other zones, named options, or dnscrypt-proxy, and it does not run log purge, guest-agent, disk resize, guest baseline, or password setup.

- `--dry-run` with `--only record` prints the owner before and after, checks that no other record would change, and writes nothing on any host.
- A plain `--dry-run` on full maintain exits before any host call. Full maintain still has no dry-run.
- Dynamic zones (`allow-update` is set on clump masters) and any `.jnl` file are frozen, edited, then thawed. `rndc reload` is refused by BIND on a dynamic zone.
- The live file is kept except for the target owner and the SOA serial. `$INCLUDE` / `$GENERATE` abort the edit.
- Apex, `@`, wildcards, unknown zones, names outside the zone, owners with no merged-config records, and NS updates that would hide live children are refused. Unknown flags and unsupported `--only` values are refused.
- If install, reload, or the primary serial check fails, the previous file is restored and reloaded. The error says whether that rollback worked.
- After the primary serves the new serial, maintain waits (time-limited) until the secondary serves the same serial and owner records. A secondary timeout exits non-zero, reports that the primary is already updated, and does not roll back.

Local `records[]` win over Cloudflare fallback at the same owner, so NS (or any other local type) at `projects` keeps a fallback `CNAME` from being merged.

### NS delegation lab result

A local BIND 9.18 lab used the clump `named.conf.options` shape: recursion yes, `dnssec-validation` as rendered, global forwarders, no `forward only`, no views, no `minimal-responses`. An internal zone held `projects NS` records. Findings:

- Recursive A/AAAA/HTTPS answers followed the **forwarders** when the forwarder returned data. `+norecurse` returned the NS referral. Answers had `qr rd ra` and no `aa` bit.
- When the forwarder returned NODATA for AAAA/HTTPS and the delegated servers had those records, BIND then followed the NS set. A still came from the forwarder, so the types were mixed across sources.
- When both the forwarder and the delegated servers returned NODATA for AAAA or HTTPS, the internal servers answered **SERVFAIL**, not a clean empty NOERROR. The delegated SOA owner was the parent zone.
- `dig NS projects.<zone>` returned SERVFAIL.
- With `dnssec-validation auto`, recursive lookups for the delegated name timed out or returned SERVFAIL; names still inside the internal zone continued to resolve.
- A cached NXDOMAIN from before the NS records were installed did not delay the next lookup in this BIND 9.18 lab.
- A CNAME at the same owner to a name that exists **in the internal zone** returned authoritative answers. Empty AAAA/HTTPS were clean NODATA.

NS records below the apex are accepted by merge and by the zone renderer. They do not make the name resolve reliably on these recursive authoritative servers. Prefer a CNAME (or A/AAAA) to a name the internal zone already serves.

## Common flags

`--instance a|b`, `--destroy-existing`, `--skip-provision`, `--skip-install`, `--regenerate-tsig`, `--skip-disk-resize`, `--skip-log-purge`, `--skip-admin-user`, `--skip-clamav`, `--skip-guest-agent`, `--skip-apt`, `--only record --zone <zone> --name <owner>`, `--dry-run` (only with `--only record`), `--no-report`.

## After deploy

1. **DNS service:** UDP/TCP port **53** on each VM IP (from `deployments[].proxmox.qemu.ip` or query).
2. **No web UI.** Test: `dig @<primary-ip> SOA <your-zone>`.
3. Point resolvers or downstream DNS at the primary/secondary IPs. Recursive queries use plain forwarders or ODoH per `bind.forward_upstream` / `bind.forwarders`.
4. For Let's Encrypt DNS-01 elsewhere, reuse `HDC_BIND_TSIG_KEY` in nginx/nginx-waf packages.

## Related

- [AGENTS.md — BIND](../../../AGENTS.md)
- Schema: [`apps/hdc-cli/schema/bind.config.schema.json`](../../../apps/hdc-cli/schema/bind.config.schema.json)
