# Cloudflare (`cloudflare`)

Discover zones in your Cloudflare account and apply declarative DNS records, Page Rules, Email Routing rules, and optional Zero Trust Access apps from clump config.

## Prerequisites

- **Config:** copy [`config.example.json`](config.example.json) to `config.json` in hdc-private (same path).
- **API token:** `HDC_CLOUDFLARE_API_TOKEN` in repo `.env` or the hdc vault (`secrets set`; used when `.env` is unset).
- **Permissions:** Zone **Read**, DNS **Edit**, Page Rules **Edit**, Email Routing Rules **Edit** (for full sync). Optional **Registrar** read for native expiry via API; otherwise query uses public **RDAP** for `expires_at`.
- **Access permissions** (only when `access` is present): Account **Access: Apps and Policies Edit**, **Access: Organizations, Identity Providers, and Groups Edit**, and **Access: Organizations, Identity Providers, and Groups Read** (organization `auth_domain` / team domain). API docs call the write scopes **Write**.
- **Optional env:** `HDC_CLOUDFLARE_ACCOUNT_ID` when listing zones requires an account filter.

See [`docs/manually-deployed/cloudflare.md`](../../../docs/manually-deployed/cloudflare.md) for token setup.

**Domain portfolio:** `query` always includes `domains[]` (apex, zone status, RDAP expiry). Persist automated inventory with `--export-inventory --yes` → `operations/automated/domains/<apex>.json` (skips the full DNS/page-rule/email scan). Manual purpose/mail/renewal live under `operations/inventory/domains/`. Implementation: `lib/cloudflare-domain-registrar.mjs` (DomainRegistrar interface).

## Commands

| Verb | Purpose |
|------|---------|
| `query` | List account zones, diff DNS/page rules/email routing vs config; include `domains[]` (JSON on stdout) |
| `maintain` | Apply managed DNS, page rules, email routing, and Access apps for zones in config |

```bash
hdc run infrastructure cloudflare query --
hdc run infrastructure cloudflare query -- --export-inventory --yes
hdc run infrastructure cloudflare query -- --export-inventory --skip-domain-expiry --yes
hdc run infrastructure cloudflare maintain -- --dry-run
hdc run infrastructure cloudflare maintain -- --only access --dry-run
hdc run infrastructure cloudflare maintain -- --help
hdc help run infrastructure cloudflare
```

## Bootstrap config from live Cloudflare

Import DNS for all zones matching `cloudflare.zone_filter` (default: entire account):

```bash
hdc run infrastructure cloudflare query -- --import-zones --yes
```

Import page rules or email routing into **existing** config zones (merge):

```bash
hdc run infrastructure cloudflare query -- --import-page-rules --yes
hdc run infrastructure cloudflare query -- --import-email-routing --yes
```

Preview without writing: omit import flags and inspect `discovered_zones[]` in query JSON.

Limit to one apex: `--zone example.invalid` (with or without import flags).

## Config

- **`cloudflare.zone_filter`:** `all`, `include`, or `exclude` zone names (apex FQDN).
- **`zones[]`:** zones hdc **manages**. `--import-zones` replaces the whole `zones[]` array (DNS only).
- **Records:** `type`, `name` (`@` for apex), `data`, optional `ttl`, `priority` (MX), `proxied` (A/AAAA/CNAME).
- **`page_rules[]`:** optional per zone; include key (even `[]`) to manage. Stable `id`, optional `cf_id`, `priority`, `status`, `target`, `actions`.
- **`email_routing_rules[]`:** optional per zone; literal `to` matchers and forward/drop/worker actions.
- **`email_routing.catch_all`:** optional catch-all rule when the key is present under `email_routing`.

Omit `page_rules`, `email_routing_rules`, or `email_routing` entirely to leave live Cloudflare rules untouched.

Omit top-level `access` to leave Zero Trust Access untouched. When `access` is present, maintain manages only apps and reusable policies whose names start with `hdc-managed:`. Dashboard-created apps are left alone. `--prune` deletes managed apps and policies that are no longer in config. `--zone` limits Access changes to applications whose hostname is in that zone. `--skip-access` skips the Access step. `--only access` runs only the Access sync: it does not plan or apply DNS, page rules, or email routing, and it does not take the post-apply DNS snapshot. `--dry-run` prints planned Access creates, updates, and deletes and makes no write calls.

Access uses the account-level API. Do not set top-level `cloudflare.account_id` just to pick the Access account: that field also filters `listZones` and would hide zones in other accounts. Resolve Access as follows:

1. Optional `access.account_id` wins and does not filter zone listing.
2. Otherwise, for each Access app domain and destination hostname, use the listed zone with the longest matching suffix (`projects.example.invalid` → `example.invalid`) and that zone's `account.id`.
3. If zone listing cannot supply an account, fall back to top-level `cloudflare.account_id`, then `HDC_CLOUDFLARE_ACCOUNT_ID`.
4. The first listed zone is never used as an Access fallback.

Maintain fails before planning when Access hostnames map to more than one account, or when no listed zone matches a hostname and `access.account_id` is unset. The error names the hostname and the accounts involved. Plan output logs the resolved Access account id. An existing One-time PIN IdP is reused by type and name even when it is not `hdc-managed:`; Cloudflare allows only one `onetimepin` IdP per account.

**Path precedence:** Cloudflare evaluates the most specific matching Access application, and that app does not inherit the parent app's policies ([Application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)). Protect `projects.example.invalid` with an Allow policy, and add a second app for `projects.example.invalid/.well-known/acme-challenge/*` with a Bypass / everyone policy so Let's Encrypt HTTP-01 is never challenged. A path wildcard does not cover the parent path, so the bypass app also lists `projects.example.invalid/.well-known/acme-challenge`. Cloudflare also documents public path overrides on a single app; this clump uses the separate path app so the bypass is explicit in config.

**Home network without a login:** put a Service Auth policy (`decision: "non_identity"`) with `include.ip_ranges` at precedence 1, then the existing Allow policy at precedence 2. Access evaluates Service Auth before Allow ([policy order](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/#cloudflare-access-policy-order-of-execution)). Each range is rendered as `{ "ip": { "ip": "<cidr>" } }` ([IP ranges](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/policies/methods/create/)). A Bypass policy would skip Access and the origin JWT check would 403. `non_identity` cannot use `include.everyone`. Unknown `include` keys are refused.

```json
{
  "id": "projects",
  "domain": "projects.example.invalid",
  "policies": [
    {
      "id": "home-network",
      "decision": "non_identity",
      "precedence": 1,
      "include": { "ip_ranges": ["99.129.209.232/29"] }
    },
    {
      "id": "allow-owners",
      "decision": "allow",
      "precedence": 2,
      "include": { "emails": ["owner@example.invalid"] }
    }
  ]
}
```

A bare address is stored as `/32` or `/128`. Dry-run Access only:

```bash
hdc run infrastructure cloudflare maintain -- --only access --dry-run
```

After a live maintain, stderr logs each managed app AUD and the Access team domain (`auth_domain`). nginx-waf does not fetch those values; copy them into the vhost policy.

## Common flags

**query:** `--zone <name>`, `--import-zones`, `--import-page-rules`, `--import-email-routing`, `--yes` (skip import confirm)

**maintain:** `--zone <name>`, `--record <fqdn>` (repeatable exact DNS name), `--dry-run`, `--prune` (delete live resources not in config for managed keys), `--skip-dns`, `--skip-page-rules`, `--skip-email-routing`, `--skip-access`, `--only <sections>` (comma list of `dns`, `page-rules`, `email-routing`, `access`), `--no-report`, `--report <path>`, `--help` / `-h`

`--only` selects sections; omitted sections are skipped. `--only access` works with `--dry-run`, `--zone`, and `--prune`. Unknown flags print an error plus usage and exit non-zero before any API call. `--help` prints usage and exits 0.

`--record` is an exact FQDN (case and a trailing dot are ignored). Apex records match the zone name. Every record type at that name is in scope; other names are not planned or written, including `--prune` deletes. Use it with `--only dns` (or skip page rules, email routing, and Access). Combining `--record` with those other sections exits non-zero. Each name must match a configured record in the selected zones before any write; an unmatched or empty name writes nothing. Example dry run for one hostname:

```bash
hdc run infrastructure cloudflare maintain -- --only dns --zone dukk.org --record projects.dukk.org --dry-run
```

List helpers stop paginating on an empty page, when the running count reaches `total_count`, when `page >= total_pages` (if present), or when a page returns fewer than `per_page` items. A hard cap of 1000 pages throws instead of looping. Email Routing list responses may omit `total_pages`; maintain still finishes the post-plan DNS snapshot.

## Notes

- **Page Rules** are a legacy Cloudflare product; new rule creation may fail on some accounts. Query/import/update of existing rules is the primary use case.
- **Email forwarding** requires destination addresses verified in the Cloudflare dashboard (account-level).

## Related

- Internal authoritative DNS: [`clumps/services/bind/`](../../services/bind/)
- [AGENTS.md](../../../AGENTS.md)
