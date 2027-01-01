# Synology NAS (`synology-nas`)

Query and maintain Synology DSM hosts over SSH: versions, RAID, disk usage, DSM upgrades, package updates, and Docker/Container Manager.

## Prerequisites

- **Config:** copy [`config.example.json`](config.example.json) to `config.json`.
- **Inventory:** [`operations/inventory/systems/nas-a.json`](../../../operations/inventory/systems/nas-a.json), [`nas-b.json`](../../../operations/inventory/systems/nas-b.json).
- **DSM:** enable SSH (Control Panel → Terminal & SNMP).
- **Vault:** `HDC_SYNOLOGY_SSH_USER` (optional); `HDC_SYNOLOGY_SSH_PASSWORD_NAS_1`, `HDC_SYNOLOGY_SSH_PASSWORD_NAS_2` for first bootstrap unless pubkey auth already works.

## Commands

| Verb | Purpose |
|------|---------|
| `query` | DSM version, volumes, RAID, disks, Docker status (JSON on stdout); `--import-hardware --yes` upserts `hardware[]` on NAS system sidecars; `--users` lists users, groups, shares, share permissions, and user home |
| `maintain` | SSH keys, Docker ensure, DSM upgrade, `synopkg upgradeall` (one NAS at a time). `--only users` and `--only shares` run only that step |

```bash
hdc run infrastructure synology-nas query --
hdc run infrastructure synology-nas query -- --import-hardware --yes
hdc run infrastructure synology-nas query -- --users --system-id nas-b
hdc run infrastructure synology-nas maintain --
hdc run infrastructure synology-nas maintain -- --only shares --system-id nas-b --dry-run
hdc run infrastructure synology-nas maintain -- --only users --system-id nas-b --dry-run
hdc help run infrastructure synology-nas
```

## Common flags

`--instance a|b`, `--system-id nas-a`, `--skip-dsm-upgrade`, `--skip-package-upgrade`, `--skip-ssh-keys`, `--skip-docker-ensure`, `--only users|shares`, `--reset-password <name>`, `--users`, `--dry-run`, `--no-report`, `--report <path>`, `--help`.

## Users and shares

`--only users` and `--only shares` do not run DSM upgrade, package upgrade, SSH key install, or Docker ensure. `--help` prints usage and exits before config, vault, or SSH.

nas-b user example:

```json
"users":[{"name":"dylan","email":"dylan@dukk.org","groups":["users"],"home":true,"password_vault_key":"HDC_SYNOLOGY_USER_DYLAN_PASSWORD","shares":[{"share":"Media","access":"rw"}]}]
```

That example has no `folders` and no `must_change_password`. Both stay optional in config. `folders[]` adds an allow ACE only, and only under `/volume*/`. It never removes other ACEs and never writes an ACE on a share root.

`rips` share example. Omit `volume` to place the share on the same volume as `Media`. Dry-run prints the path from `synoshare --get Media`.

```json
"shares":[{"name":"rips","description":"ARM rips","nfs":[{"client":"192.0.2.70","access":"rw","squash":"root_squash","security":"sys"}]}]
```

The public example uses `192.0.2.70`. The live ARM client belongs in hdc-private. NFS updates add a listed client only when that client is absent. Every existing rule is kept unchanged, including a listed client whose live privilege differs. Maintain creates `arm/raw`, `arm/transcode`, and `arm/completed` under `rips` when they are missing.

Share access is `ro` or `rw`. `none` is rejected, so maintain never revokes a share permission. A change from `rw` to `ro` removes the write grant and then adds read-only.

New users get the vault password. An existing user's password changes only with `--reset-password <name>`. The user password and the DSM login password are sent on SSH stdin, as the SSH user, into a mode-700 temp directory. A later root command reads those files and POSTs `SYNO.Core.User` `set` to `https://127.0.0.1:<ssl.port>/webapi/entry.cgi`. The HTTPS port comes from `ssl.port` in `/usr/syno/etc/www/DSM.json`. The password is in the POST body. Login uses the SSH account and the DSM 7 Noise handshake, so the session can change a user password. The directory is shredded afterward. Neither password is placed on a process command line, in the environment, in logs, or in dry-run output.

The SSH account must be a DSM administrator, and that account must not require OTP. When SSH already used that password, maintain reuses the session password. When SSH uses a key, maintain reads the DSM login password from the vault. For `nas-b` the keys are `HDC_SYNOLOGY_SSH_PASSWORD_NAS_B`, then `HDC_SYNOLOGY_SSH_PASSWORD_NAS_2`. For `nas-a` the keys are `HDC_SYNOLOGY_SSH_PASSWORD_NAS_A`, then `HDC_SYNOLOGY_SSH_PASSWORD_NAS_1`. Live maintain logs in and reads the SSH account before it creates a user that needs a password. If that login fails, maintain stops and no user is created. DSM login errors 403, 404, and 406 mean 2FA or OTP is required on that account; use an account without OTP, or set the password manually.

`synouser --filesetpw` is not used: DSM help names the flag, and no source documents the file layout. If the password set fails after `synouser --add`, maintain stops and says to set the password in DSM or rerun with `--reset-password`. Share names are matched without regard to case, and later commands use the name DSM returned.

Users `admin`, `root`, and `guest` are refused. Adding anyone to `administrators` is refused. User names are compared with DSM without regard to case. Maintain never deletes or disables a user, never deletes a share, and never changes a user who is not in `users[]`.

`home: true` turns user home on when it is off. The location is `user_home.location` when set, otherwise the volume that hosts the `Media` share. Dry-run prints that location. User home is never turned off. `user_home.enabled` can also turn the service on.

`password_policy.force_change_after_admin_reset` is applied only when that field is set. Justin has not approved turning it on. When the field is absent, the policy is left unchanged. DSM documents this as a global Advanced setting. `must_change_password` is logged and not applied per user, because no per-user DSM flag was found.

Share permission and folder ACLs are both checked by DSM. A read-only share permission does not reliably allow writes just because a subfolder has a write ACE. Dylan's example grants `rw` on `Media`. A folder write ACE is for a path inside a share the user can already write. If the path already has a deny ACE for that user, maintain skips the allow ACE and warns.

API notes:

- `SYNO.Core.Group` `list` does not return members. Members are read with `SYNO.Core.Group.Member` `list` (`group`, `ingroup=true`, `data.users[].name`). A missing or empty member list stops the group change. The user is added with `SYNO.Core.Group.Member` `change` and `add_member`, which does not replace the other members. `synogroup --member` replaces the list and is not used.
- `SYNO.Core.Share.Permission` uses `list`. The response is `data.items[]` with `is_writable`, `is_readonly`, and `is_deny`.
- NFS load returns `rule`. Save sends `rule=` and replaces the rule set, so maintain loads, adds missing clients, and saves the union.
- `SYNO.Core.User.Home` `set` needs `enable` and `location` as a volume name such as `volume1`. String parameters are JSON-quoted for `synowebapi`.
- The Synology CLI Administrator Guide documents `synouser --add` and `synoshare --setuser`. `synoshare --setuser` with `=` replaces the whole list and is not used. DSM 7 `synouser --modify` takes name, description, expired, and email, and does not take a password.

## Docker / Container Manager

Maintain (by default) ensures **Container Manager** (DSM 7.2+) or legacy **Docker** package is installed and started via `synopkg`, then verifies `docker info`. Query reports package name, running state, version, and compose plugin availability (read-only).

If unattended `synopkg install` fails (EULA or Package Center constraints), install Container Manager manually in DSM, then re-run maintain.

Config defaults:

- `defaults.maintain.docker_ensure`: `true`
- `defaults.docker.compose_base_dir`: `/volume1/docker`

## Library API (for service packages)

Import from `clumps/infrastructure/synology-nas/lib/`:

| Module | Exports |
|--------|---------|
| `synology-exec-context.mjs` | `createSynologyExecContext` — deployment + SSH auth + `execOpts` |
| `synology-docker-ensure.mjs` | `ensureSynologyDocker`, `probeSynologyDocker`, `parseDockerSectionOutput` |
| `synology-docker-compose.mjs` | `deployComposeStack`, `maintainComposeStack`, `teardownComposeStack`, `composeDirFromStack`, `buildComposeUpScript` |
| `synology-docker-host-provisioner.mjs` | `createSynologyDockerHostProvisioner` — `HostProvisioner` with `backendId: synology-docker` |

Example:

```js
import { createSynologyExecContext } from "../../../infrastructure/synology-nas/lib/synology-exec-context.mjs";
import { deployComposeStack } from "../../../infrastructure/synology-nas/lib/synology-docker-compose.mjs";

const { execOpts, log } = await createSynologyExecContext({ cfg, flags, deps });
await deployComposeStack(
  execOpts,
  { dir: "/volume1/docker/myapp", composeYaml: rendered, pull: true },
  log,
);
```

Service deploy configs can use `mode: synology-docker` (same pattern as Ollama `ubuntu-docker`) with `createSynologyDockerHostProvisioner({ execOpts })`.

## After deploy / Using the service

1. **DSM web UI:** `https://<nas-ip>:5001` (or your DSM port from inventory `access.nodes[].web_ui`).
2. **SSH:** used by hdc for query/maintain; credentials from vault after bootstrap.
3. **Query output:** use JSON on stdout for automated inventory; update manual sidecar IPs when they change.

## Related

- [AGENTS.md — Synology NAS](../../../AGENTS.md)
- Schema: [`apps/hdc-cli/schema/synology-nas.config.schema.json`](../../../apps/hdc-cli/schema/synology-nas.config.schema.json)
