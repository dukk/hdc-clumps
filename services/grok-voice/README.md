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
| `maintain` | `query` checks; with `--deploy`, rebuild and re-install the app in the LXC first; with `--sync-config`, add `outbound_allowlist` entries; with `--sync-env`, add the whitelisted `UI_*` keys to the host env file | only with `--deploy` / `--sync-config` / `--sync-env` |

```bash
hdc run service grok-voice query --
hdc run service grok-voice query -- --skip-public          # LAN + WAF only
hdc run service grok-voice maintain -- --deploy --dry-run   # show build/copy/install steps
hdc run service grok-voice maintain -- --deploy --repo C:/dev/dukk/grok-voice
hdc run service grok-voice maintain -- --sync-config --dry-run   # show allowlist:add commands, no SSH
hdc run service grok-voice maintain -- --sync-config --instance a
hdc run service grok-voice maintain -- --sync-env --env-file <ui:enroll output> --dry-run   # key names only, no SSH
hdc run service grok-voice maintain -- --sync-env --env-file <ui:enroll output> [--restart]
```

### Outbound allowlist (`--sync-config`)

`defaults.grok_voice.outbound_allowlist` is an array of `{ "pattern": "+E164" | "+prefix*", "note"?: "short text" }`.
`--sync-config` runs `grok-voice-cli allowlist:list` over SSH, then `grok-voice-cli allowlist:add <pattern> --note <note>`
for each pattern not already in the DB. It is add-only: entries removed from config stay in the DB (remove them with
`grok-voice-cli` by hand), existing notes are not overwritten, and it never restarts the service, writes the env file,
or touches a number's `allowed_callers`. Patterns and notes are validated and single-quoted for the remote shell.

### Operator console login keys (`--sync-env`)

The operator console at `/ui` (grok-voice repo) needs `UI_USERNAME`, `UI_PASSWORD_HASH`, `UI_TOTP_SECRET` and `UI_SESSION_SECRET`
(all required, else `/ui` returns 404) plus optional `UI_TRANSFER_NUMBER`. `--sync-env` puts them in `/etc/grok-voice/grok-voice.env`:

- **Whitelist only.** It may touch only those five keys (`MANAGED_KEYS` in `lib/grok-voice-sync-env.mjs`). Every other line is kept
  byte-for-byte and in order; nothing is removed.
- **Add-only, change-only.** A missing key is appended (under one `# managed by hdc` header); an existing key is rewritten in place only
  when its value differs; if everything matches, nothing is written.
- **Safe write.** The file is backed up first (`cp -p` to `grok-voice.env.bak-<timestamp>`, same mode/owner), the new content goes to a
  temp file that copies mode and owner from the original, then is renamed over it, then read back and checked. Values travel on ssh
  stdin only, never argv or logs. Values are written literally, so the `$` in `UI_PASSWORD_HASH` survives (systemd `EnvironmentFile`
  does not expand `$`). Values with whitespace, quotes, backslashes or `#` are refused.
- **Config vs secrets.** `defaults.grok_voice.managed_env.plain` holds non-secret keys (`UI_USERNAME`, `UI_TRANSFER_NUMBER`);
  `managed_env.secret_vault_keys` holds vault-key **references** only. Secret values are resolved, in order, from `--env-file <path>`
  (or `$HDC_GROK_VOICE_UI_ENV_FILE`; the file produced by `grok-voice-cli ui:enroll --out`, of which only `UI_*=` lines are read, never
  the comment lines holding the otpauth URI or password), then `$HDC_GROK_VOICE_UI_*` from the clump `.env`, then the hdc vault
  (`hdc secrets set HDC_GROK_VOICE_UI_PASSWORD_HASH` ...). Output lists sources and key names, never values.
- **`--dry-run`** makes no SSH connection and shows key names only. Add `--read-host` for one read-only `cat` of the env file and a
  per-key `added` / `updated` / `unchanged` result (still no values).
- **Restart.** The result carries `restart_needed`. The service is restarted only with an explicit `--restart`, and only when
  something changed. `--sync-env` runs before `--deploy` in the same invocation, and `install.sh` restarts the service anyway.
- **Rollback.** `cp -p /etc/grok-voice/grok-voice.env.bak-<timestamp> /etc/grok-voice/grok-voice.env && systemctl restart grok-voice`
  (the backup path is in the result).
- Note: the host wrapper `grok-voice-cli` sources the env file in bash, which would expand `$` in the hash. The service itself reads
  it through systemd and is unaffected; do not run `ui:enroll` on the host.
### Publishing the site

The public vhost and certificate are deployed by nginx-waf, not this clump:

```bash
hdc run service nginx-waf maintain -- --group public --site grok-voice
hdc run service grok-voice query --
```

`query` explains common failures: `nginx-waf default site (vhost not deployed)`, `cert is hdc-waf-default`,
Cloudflare `522` (origin node unreachable) and `526` (origin has no valid cert for the host).

## What this clump never does

- Write `/etc/grok-voice/grok-voice.env` except the whitelisted `UI_*` keys via `--sync-env` (install.sh only seeds it from `.env.example` when missing).
- Set an LLM/xAI key, change Twilio numbers or webhooks, or expose port 8080 beyond the LAN.

## Secrets (vault; never in git)

`HDC_GROK_VOICE_ADMIN_TOKEN`, `HDC_GROK_VOICE_BOT_TOKEN_*`, `HDC_TWILIO_ACCOUNT_SID`, `HDC_TWILIO_AUTH_TOKEN`,
`HDC_GROK_VOICE_XAI_API_KEY`, and for `--sync-env` `HDC_GROK_VOICE_UI_PASSWORD_HASH`, `HDC_GROK_VOICE_UI_TOTP_SECRET`, `HDC_GROK_VOICE_UI_SESSION_SECRET`.
`--deploy` uses only the SSH key in `configure.ssh.key`.
