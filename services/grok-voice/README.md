# grok-voice (`grok-voice`)

Twilio ConversationRelay voice gateway for Grok/Cursor bots (repo [`dukk/grok-voice`](https://github.com/dukk/grok-voice)).
Node 24 systemd service on port 8080 in a Proxmox LXC; public **only** through nginx-waf at `https://voice.dukk.org`
(Cloudflare proxied CNAME -> `waf.dukk.org`).

Config: hdc-private `clumps/services/grok-voice/config.json` (see [`config.example.json`](config.example.json)).
The WAF vhost lives in the nginx-waf clump config (`deployment_groups[public].sites[id=grok-voice]`).

## Commands

| Verb | Purpose | Changes anything? |
|------|---------|-------------------|
| `health` | Shared layered health (DNS / WAF / direct / guest) | no |
| `query` | Strict end-to-end: LAN `/healthz` JSON, each WAF node with SNI (cert must not be `hdc-waf-default`), public HTTPS with strict TLS | no |
| `maintain` | `query` checks; with `--deploy`, rebuild and re-install the app in the LXC first; with `--sync-config`, add `outbound_allowlist` entries | only with `--deploy` / `--sync-config` |

```bash
hdc run service grok-voice query --
hdc run service grok-voice query -- --skip-public          # LAN + WAF only
hdc run service grok-voice maintain -- --deploy --dry-run   # show build/copy/install steps
hdc run service grok-voice maintain -- --deploy --repo C:/dev/dukk/grok-voice
hdc run service grok-voice maintain -- --sync-config --dry-run   # show allowlist:add commands, no SSH
hdc run service grok-voice maintain -- --sync-config --instance a
```

### Outbound allowlist (`--sync-config`)

`defaults.grok_voice.outbound_allowlist` is an array of `{ "pattern": "+E164" | "+prefix*", "note"?: "short text" }`.
`--sync-config` runs `grok-voice-cli allowlist:list` over SSH, then `grok-voice-cli allowlist:add <pattern> --note <note>`
for each pattern not already in the DB. It is add-only: entries removed from config stay in the DB (remove them with
`grok-voice-cli` by hand), existing notes are not overwritten, and it never restarts the service, writes the env file,
or touches a number's `allowed_callers`. Patterns and notes are validated and single-quoted for the remote shell.

### Publishing the site

The public vhost and certificate are deployed by nginx-waf, not this clump:

```bash
hdc run service nginx-waf maintain -- --group public --site grok-voice
hdc run service grok-voice query --
```

`query` explains common failures: `nginx-waf default site (vhost not deployed)`, `cert is hdc-waf-default`,
Cloudflare `522` (origin node unreachable) and `526` (origin has no valid cert for the host).

## What this clump never does

- Write `/etc/grok-voice/grok-voice.env` (install.sh only seeds it from `.env.example` when missing).
- Set an LLM/xAI key, change Twilio numbers or webhooks, or expose port 8080 beyond the LAN.

## Secrets (vault; never in git)

`HDC_GROK_VOICE_ADMIN_TOKEN`, `HDC_GROK_VOICE_BOT_TOKEN_*`, `HDC_TWILIO_ACCOUNT_SID`, `HDC_TWILIO_AUTH_TOKEN`,
`HDC_GROK_VOICE_XAI_API_KEY`. `--deploy` uses only the SSH key in `configure.ssh.key`.
