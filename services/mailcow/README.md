# Mailcow (HDC service package)

Deploy [mailcow-dockerized](https://github.com/mailcow/mailcow-dockerized) on Proxmox **LXC** or **QEMU VM** with Docker. Manages mail **domains**, **mailboxes**, and **aliases** via the Mailcow API, documents DNS (MX/SPF/DKIM/DMARC), and supports per-domain outbound delivery:

| `outbound.mode` | Behavior |
| --- | --- |
| `direct` | Mailcow sends mail directly from its public IP |
| `postfix-relay` | Outbound via the internal hdc [postfix-relay](../postfix-relay/) smarthost (no SMTP auth; same LAN trust as guest satellites) |

## Deploy modes

| Mode | System id | Guest access |
| --- | --- | --- |
| `proxmox-lxc` | `mailcow-a` | `pct exec` (privileged LXC + Docker nesting) |
| `proxmox-qemu` | `vm-mailcow-a` | SSH + optional `data_disk_gb` on `data_disk_storage` (e.g. `local-lvm-data`) |

QEMU sizing example: 32 GiB root on `local-lvm`, 64 GiB data disk for mail + Docker (`install_dir` under `/data/mailcow/…`, Docker `data-root` on the data mount).

## Config

Copy [`config.example.json`](config.example.json) to hdc-private `clumps/services/mailcow/config.json`.

Key blocks:

- `mailcow.hostname` — `MAILCOW_HOSTNAME` FQDN (e.g. `mailcow-a.home.example.invalid`), **not** a mail domain
- `mailcow.admin_url` — browser UI URL (often nginx-waf front door)
- `mailcow.api_url` — optional Mailcow API base (defaults to `https://{hostname}`); set to `https://<guest-ip>` when running `maintain` from a LAN workstation (uses insecure TLS for self-signed certs on the guest IP)
- `mailcow.domains[]` — domains to add in Mailcow; each has `outbound.mode`, `dns` templates, optional `mailboxes[]` and `aliases[]`
- `mailcow.dns_publish.cloudflare_dkim` — when true (default), publish DKIM TXT to Cloudflare after reconcile
- `install.install_dir` — default `/opt/mailcow-dockerized` (LXC); use `/data/mailcow/mailcow-dockerized` on QEMU with a data disk

LXC defaults: 6 GiB RAM, 4 vCPU, 40 GiB rootfs (privileged LXC + Docker nesting).

QEMU defaults (typical): 8 GiB RAM, 4 vCPU, 32 GiB rootfs + optional `data_disk_gb` / `data_disk_storage`.

## Vault secrets

| Key | When |
| --- | --- |
| `HDC_MAILCOW_DBPASS` | Auto-generated on first deploy if missing |
| `HDC_MAILCOW_DBROOT` | Auto-generated on first deploy if missing |
| `HDC_MAILCOW_REDISPASS` | Auto-generated on first deploy if missing |
| `HDC_MAILCOW_API_KEY` | Required for domain/mailbox/alias reconciliation on `deploy` / `maintain` (create in Mailcow UI after first boot) |
| `HDC_CLOUDFLARE_API_TOKEN` | Required for automatic DKIM TXT publish (repo `.env` or vault; same token as cloudflare package) |

Per-mailbox passwords use `domains[].mailboxes[].password_vault_key` (auto-generated on first maintain when missing).

```bash
hdc secrets set HDC_MAILCOW_API_KEY
hdc secrets set HDC_MAILCOW_MAILBOX_ADMIN_EXAMPLE_INVALID_PASSWORD
```

## Commands

```bash
hdc run service mailcow deploy -- --instance a
hdc run service mailcow deploy -- --instance a --destroy-existing
hdc run service mailcow maintain --
hdc run service mailcow maintain -- --only remove-domain --domain dead.example.invalid --dry-run
hdc run service mailcow maintain -- --only remove-domain --domain dead.example.invalid
hdc run service mailcow query -- --live
hdc run service mailcow teardown -- --dry-run
```

### Flags

| Verb | Flags |
| --- | --- |
| `deploy` | `--skip-install`, `--skip-existing`, `--redeploy-existing`, `--destroy-existing`, `--skip-provision` (QEMU), `--skip-domains`, `--skip-cloudflare-dkim`, `--skip-mailboxes`, `--skip-aliases`, `--prune` |
| `maintain` | `--skip-upgrade`, `--skip-domains`, `--skip-cloudflare-dkim`, `--skip-mailboxes`, `--skip-aliases`, `--prune`, `--rotate-mailbox-passwords`, `--skip-baseline`, `--skip-clamav`, `--only remove-domain --domain <name>`, `--dry-run` (only with `--only remove-domain`) |
| `query` | `--live` (reports domain/mailbox/alias drift vs config) |
| `teardown` | `--dry-run`, `--yes`, `--skip-compose-down` |

### Targeted domain removal

`--only remove-domain --domain <name>` talks only to the Mailcow REST API. It does not upgrade the stack, run the guest baseline, reconcile other domains, publish DNS, or change mailboxes.

The name is lowercased and must be one exact valid domain. Wildcards, empty names, and partial matches are rejected: `example.invalid` never matches `mail.example.invalid`.

Before any write, maintain refuses if the domain is still declared in this clump config, if it is the server hostname domain (`mailcow.hostname` or a parent of it), or if any of these exist for that exact domain, active or not: mailboxes, aliases (including catch-all), alias domains pointing to or from it, resources, sync jobs, domain admins that manage only this domain, a sender-dependent transport tied to a mailbox, or a transport map for the domain. A failed or unexpected API response is a refusal, not an empty list. Mailcow list endpoints often return `{}` when empty; that is treated as empty. An error object is not.

The domain's own `relayhost` assignment does not block removal. Mailcow builds each relayhost's `used_by_domains` from `SELECT domain FROM domain WHERE relayhost = id`, so that list is the same assignment seen from the other side. The relayhost entry is kept and is never edited or deleted. Dry-run and live output say `relayhost <id> is assigned to this domain and will be kept`. Relayhost usernames, passwords, and raw relayhost objects are not printed. Before a live delete, maintain snapshots the relayhost entries and every other domain's relayhost assignment, then reads them back. It exits non-zero if a relayhost is missing or changed, if another domain is missing, or if another domain's assignment changed. The kept relayhost may lose only the removed domain from `used_by_domains`. A failed read-back is a failure and says that the delete already happened.

The dry run and the live run print the other mailcow domain names, sorted. The API reports domain message counts only for existing mailboxes, so leftover mail files cannot be checked through the API; the check relies on the mailbox count.

Mailcow does not create default aliases such as `postmaster@` when a domain is added. Any alias that is present, including a catch-all, blocks removal and is listed.

On a live run the domain is deleted first and read back. Only then is the DKIM key deleted and read back. If the domain is already gone but the key remains, only the key is deleted. If both are gone, nothing changes. If domain deletion fails, the key is left alone. Mailcow can return HTTP 200 with an error body, so the body is checked.

`--dry-run` with this mode writes nothing. It shows each check, the other domain names, the kept relayhost, the DKIM selector, and exactly what would be deleted. A second live run after the domain and key are gone changes nothing. A full `maintain --dry-run` without `--only remove-domain` refuses to start, because the previous maintain path ignored `--dry-run` and would have changed the live stack.

The DKIM private key cannot be recovered after deletion. Dry-run and live output say so. The private key and API key are never printed.

This mode does not remove leftover DNS records, certificates, or reverse-proxy names.

## DNS

`deploy` and `maintain` reconcile domains on the Mailcow server (add domain, DKIM, relayhost). When `HDC_CLOUDFLARE_API_TOKEN` is available and `mailcow.dns_publish.cloudflare_dkim` is not false, hdc **publishes DKIM TXT** to each matching Cloudflare zone automatically.

MX, SPF, and DMARC remain manual via BIND or [`cloudflare`](../infrastructure/cloudflare/) config. `maintain` and `query --live` also print a checklist:

- **MX** → `mailcow.hostname`
- **SPF** / **DMARC** — from `domains[].dns` in config
- **DKIM** — live from Mailcow API; auto-published to Cloudflare when enabled
- **Autodiscover** CNAME (optional)

For `postfix-relay` outbound domains, SPF in the example uses SMTP2GO-style includes; add provider DKIM CNAMEs per your relay upstream (see existing `example.invalid` Cloudflare records when using SMTP2GO).

## Guest baseline

`maintain` runs the standard Linux baseline (hdc user, admin, ClamAV) with **`--skip-mail-relay`** — Mailcow is the mail server, not a satellite client.

## Dependencies (manual)

- **BIND / Cloudflare** — publish DNS checklist records
- **nginx-waf** — optional HTTPS for admin UI
- **postfix-relay** — must exist when any domain uses `outbound.mode: postfix-relay`
