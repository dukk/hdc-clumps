# BIND DNS (`bind`)

Authoritative DNS on Proxmox QEMU VMs: primary/secondary pair, zone files from `config.json`, TSIG zone transfers.

## Prerequisites

- **Config:** [`config.example.json`](config.example.json) → `config.json` (root lists `zones[]` via `{ "$hdc.include": "zones/<id>.json" }`; one zone object per file under `zones/`; `deployments[].proxmox.qemu.ip` for static cloud-init CIDR; no per-deployment `vmid`). Inline `zones[]` in a single file remains supported. Large `records[]` may use nested includes inside a zone file.
- **Inventory:** [`inventory/manual/systems/vm-bind-a.json`](../../../inventory/manual/systems/vm-bind-a.json), [`vm-bind-b.json`](../../../inventory/manual/systems/vm-bind-b.json)
- **TSIG:** The vault key `HDC_BIND_TSIG_KEY` (or `bind.tsig_vault_key`) is the source of truth. Deploy does not write the secret to `config.json`. A leftover `bind.tsig_secret` only warns, and is used only when the vault is empty. `--regenerate-tsig` is refused. Rotate with `--only tsig`.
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
| `maintain` | Grow root disk when `rootfs_gb` exceeds live size; re-push dnscrypt-proxy (when ODoH) and `named.conf.options` on all nodes; rewrite `named.conf.local` from the current zone list on both servers; re-render zones on primary; verify SOA serial; install log-purge cron; guest Linux baseline (local admin from `HDC_ADMIN_USER` + ClamAV; `--skip-admin-user`, `--skip-clamav`). `--only record` updates one owner on the live zone and skips those steps. `--only zones` republishes zone files and `named.conf.local` and skips those steps. `--only tsig` rotates the TSIG key and skips those steps. Reverse PTR owners are relative to the zone origin: a `/24` owner is the last octet only. |
| `query` | `named` status; per-zone `dig SOA` |

```bash
hdc run service bind deploy -- --destroy-existing
hdc run service bind maintain --
hdc run service bind maintain -- --only record --zone example.invalid --name projects --dry-run
hdc run service bind maintain -- --only record --zone example.invalid --name projects
hdc run service bind maintain -- --only zones --zone 2.0.192.in-addr.arpa --dry-run
hdc run service bind maintain -- --only zones --zone 2.0.192.in-addr.arpa
hdc run service bind maintain -- --only tsig --dry-run
hdc run service bind maintain -- --only tsig
hdc run service bind maintain -- --only tsig --phase acme --dry-run
hdc run service bind maintain -- --only tsig --phase acme
hdc run service bind maintain -- --only tsig --phase retire --acme-updated
```

## TSIG rotation

`--only tsig` changes only `/etc/bind/hdc/tsig.key` and `/etc/bind/hdc/local.conf` on the primary and secondary. It does not rewrite zones, named options, dnscrypt-proxy, or guest passwords.

BIND cannot keep two secrets under one key name. Phase one (`--only tsig`) saves a new secret to vault `HDC_BIND_TSIG_KEY_NEXT` before either server uses it, adds key `hdc-bind-xfer-next`, leaves `hdc-bind-xfer` on the old secret, and points the secondary transfer at the new key. ACME clients that still use `hdc-bind-xfer` and the old secret keep working.

Between the phases, run `--only tsig --phase acme`. It finds nginx and nginx-waf nodes from their configs, and in `/etc/letsencrypt/hdc-dns-rfc2136.ini` and `hdc-dns-rfc2136-*.ini` changes only `dns_rfc2136_name` and `dns_rfc2136_secret`. The secret is sent on SSH stdin. It does not run certbot, reload nginx, or call nginx-waf maintain. Files whose key name is neither `hdc-bind-xfer` nor `hdc-bind-xfer-next` are left alone and reported. nginx and nginx-waf maintain read the current vault key and the configured name `hdc-bind-xfer`, so running them between the phases would write the old secret back.

Phase two (`--only tsig --phase retire --acme-updated`) refuses to run without `--acme-updated`. It also reads the credential files, and any renewal config that names another credentials file, and refuses if a host cannot be checked or a file still holds the old secret. It puts the new secret on both key names, points transfers back at `hdc-bind-xfer`, and confirms a transfer signed with the live secret read before the change is refused. Only after that does it save the new secret to `HDC_BIND_TSIG_KEY` with a confirmed vault write, remove this run's backups, then delete `HDC_BIND_TSIG_KEY_NEXT`. Saving the vault after the servers change means a failed save can roll the servers back to the overlap state, and the pending copy stays until the main key readback matches. If the main key is already confirmed, a later failure leaves the servers retired and asks for a rerun instead of restoring the old secret. `hdc-bind-xfer-next` stays as an alias with the new secret. A later prepare refuses to replace that alias unless the ACME files have been checked and use `hdc-bind-xfer`.

`--dry-run` with `--only tsig` lists the files that would change and writes nothing on any host or in the vault. Prepare dry-run also says that it will add and remove TXT `hdc-tsig-test`. BIND `check-names` rejects a leading underscore, so the reserved owner has none. A rerun reuses a pending vault secret. Each run backs up the live files on both servers before changing either, and a failure restores those backups. After a successful retire the backups are removed because they hold the old secret. Key file bytes go over SSH stdin, not the remote command line.

`--only tsig --phase acme` and `--phase retire`, including `--dry-run`, stop when the nginx or nginx-waf config cannot be loaded, or when that package resolves to zero hosts. The error names the package. Pass `--skip-acme-package nginx` or `--skip-acme-package nginx-waf` only when that package is unused. The skip is printed in the report. Prepare treats a load failure as ACME files not yet back on `hdc-bind-xfer`.

`--skip-acme-host <system-id>` is repeatable on `--only tsig --phase acme` and `--phase retire`, and on `bind deploy`. The value must exactly match one system id declared by the nginx or nginx-waf config. An unknown or ambiguous id, a missing value, use without those phases, or skipping every ACME host is an error before SSH or vault access. Each skipped host is checked once with a short connect timeout and the configured SSH user. Only a connect-stage failure counts as off: `connect to host ... port N: Connection timed out`, `Connection refused`, `No route to host`, or `Network is unreachable`. A failure after TCP connect, including `Connection timed out during banner exchange`, a kex reset, or a connection closed by the remote host, refuses the skip because the host is on and must be updated. Permission denied and a host key problem refuse it the same way. A spawn timeout before any connect result also refuses the skip. Every other host that cannot be reached still stops the run. Retire does not remember an earlier skip: without the flag it stops on that host, and the error names `--skip-acme-host`. Skipped hosts are listed on stderr and as `skipped_acme_hosts` in the JSON output and the saved report. A skipped host may still hold the old key, so its certificate renewals can fail once the old key is retired, until nginx-waf maintain rewrites its credential files.

Prepare does not take `--skip-acme-host`. It still contacts every ACME host through `checkAcmeCredentialFiles`, after resolving each SSH user. A host that is off fails that read, so prepare does not treat the ACME files as back on `hdc-bind-xfer`.

Uploads use the same SSH user and options as the guest exec for that host. The user is resolved once. Before a live change, rotation uploads a non-secret probe to a temporary file, reads it back, and deletes it, on both DNS servers and on the ACME hosts for that phase. `--dry-run` writes nothing: it only checks that the upload SSH command can run `true`.

After retire, the ACME files still say `hdc-bind-xfer-next`. A normal nginx maintain does not rewrite them. `nginx maintain --renew-certs` rewrites `/etc/letsencrypt/hdc-dns-rfc2136.ini` only when it obtains a missing certificate, using `letsencrypt.dns.key_name` (default `hdc-bind-xfer`) and vault `HDC_BIND_TSIG_KEY`. A normal nginx-waf maintain rewrites the credential files when cert HA is enabled. Without cert HA, nginx-waf rewrites them only when it obtains or expands a certificate, using `acme.dns.key_name` (default `hdc-bind-xfer`) and the vault secret.

`bind deploy` checks the live key files once, before it resolves the vault secret, changes a server, or destroys a VM. It refuses while `hdc-bind-xfer-next` is still on a server and the ACME files do not all use `hdc-bind-xfer`, and while the next key secret differs from `hdc-bind-xfer`. `test -f` skips that check only when the key file is absent (exit 1), or when the guest is being created for the first time. Any other SSH failure refuses deploy. `--destroy-existing` on an unreachable host also needs `--allow-unreachable-destroy`.

## Single-record maintain

`--only record --zone <zone> --name <owner>` reads the live primary zone file (path from the clump: `/var/lib/bind/zones/<zone_with_underscores>.zone`), replaces only that owner with the merged config records, bumps the SOA serial, and reloads that zone. Hosts come from `bind.primary_ip` / `bind.secondary_ip` and `deployments[].configure.ssh`. It does not rewrite other zones, named options, or dnscrypt-proxy, and it does not run log purge, guest-agent, disk resize, guest baseline, or password setup.

- `--dry-run` with `--only record` prints the owner before and after, checks that no other record would change, and writes nothing on any host.
- A plain `--dry-run` on full maintain exits before any host call. Full maintain still has no dry-run.
- `--only record` can name a reverse zone and one owner, but it replaces only that owner. It does not remove an old doubled PTR owner, and it does not add a zone that the secondary `named.conf.local` does not already serve.
- `--only zones [--zone <origin>]...` renders the listed zones, or every configured zone when `--zone` is omitted, replaces those primary zone files, bumps their serials, and rewrites `/etc/bind/hdc/local.conf` on the primary and every secondary. An in-progress TSIG overlap key is kept. Uploads still use a private umask, then maintain sets explicit owners: zone files `bind:bind 0644`, `local.conf` `root:bind 0640`, and the primary zone directory `bind:bind 0775`. `sudo -u bind named-checkzone` and `sudo -u bind named-checkconf` run on staged files before any live file is replaced, and again before `rndc reconfig`. A failed check aborts and thaws any zone this run froze. It does not change named options, dnscrypt-proxy, guest setup, or passwords.
- `--dry-run` with `--only zones` prints, for each server, the diff of each zone file and `local.conf`, the planned owner and mode fixes, the freeze and thaw plan, and the `rndc` commands, and writes nothing.
- Dynamic zones (`allow-update` is set on clump masters), any `.jnl` file, and a zone `rndc zonestatus` reports as frozen are frozen once, edited, then thawed. A zone left frozen by an earlier failed run is accepted (`already frozen`) and thawed at the end. Thaw also runs if publish fails or the process gets `SIGINT` or `SIGTERM`. `rndc reload` is refused by BIND on a dynamic zone.
- Full maintain and `--only zones` set `/var/lib/bind/secondary` to `bind:bind 0775` on the secondary so zone transfers can write there. A re-run repairs zone files and `local.conf` that were left `0600`.
- The live file is kept except for the target owner and the SOA serial. `$INCLUDE` / `$GENERATE` abort the edit.
- Apex, `@`, wildcards, unknown zones, names outside the zone, owners with no merged-config records, and NS updates that would hide live children are refused. Unknown flags and unsupported `--only` values are refused.
- If install, reload, or the primary serial check fails, the previous file is restored and reloaded. The error says whether that rollback worked.
- After the primary serves the new serial, maintain waits (time-limited) until the secondary serves the same serial and owner records. A secondary timeout exits non-zero, reports that the primary is already updated, and does not roll back.

Local `records[]` win over Cloudflare fallback at the same owner, so a local CNAME (or any other local type) at `projects` keeps a fallback `CNAME` from being merged.

NS below the apex is unreliable on these servers: they recurse with global forwarders, so a lookup follows the forwarder when it has data and only sometimes follows the NS set. Mixed types, SERVFAIL on empty answers, and `dnssec-validation auto` failures showed up in a BIND 9.18 lab. Use a CNAME or A/AAAA instead.

## Common flags

`--instance a|b`, `--destroy-existing`, `--allow-unreachable-destroy`, `--skip-provision`, `--skip-install`, `--skip-disk-resize`, `--skip-log-purge`, `--skip-admin-user`, `--skip-clamav`, `--skip-guest-agent`, `--skip-apt`, `--only record --zone <zone> --name <owner>`, `--only zones [--zone <origin>]...`, `--only tsig [--phase prepare|acme|retire] [--acme-updated] [--skip-acme-package nginx|nginx-waf] [--skip-acme-host <system-id>]`, `--dry-run` (only with `--only record`, `--only zones`, or `--only tsig`), `--no-report`. `--regenerate-tsig` is refused.

## After deploy

1. **DNS service:** UDP/TCP port **53** on each VM IP (from `deployments[].proxmox.qemu.ip` or query).
2. **No web UI.** Test: `dig @<primary-ip> SOA <your-zone>`.
3. Point resolvers or downstream DNS at the primary/secondary IPs. Recursive queries use plain forwarders or ODoH per `bind.forward_upstream` / `bind.forwarders`.
4. For Let's Encrypt DNS-01 elsewhere, reuse `HDC_BIND_TSIG_KEY` in nginx/nginx-waf packages.

## Related

- [AGENTS.md — BIND](../../../AGENTS.md)
- Schema: [`apps/hdc-cli/schema/bind.config.schema.json`](../../../apps/hdc-cli/schema/bind.config.schema.json)
