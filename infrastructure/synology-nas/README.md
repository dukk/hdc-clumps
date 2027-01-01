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

The public example uses `192.0.2.70`. The live ARM client belongs in hdc-private. NFS updates add or refresh only the listed clients and keep every other rule. Maintain creates `arm/raw`, `arm/transcode`, and `arm/completed` under `rips` when they are missing.

New users get the vault password. An existing user's password changes only with `--reset-password <name>`. The password is sent on SSH stdin into a mode-600 temp file, applied with `synouser --filesetpw`, and the file is deleted. It is never placed on a command line, in logs, or in dry-run output. The `--filesetpw` file layout is not in the official CLI guide; this package writes one tab-separated `username` and password line.

Users `admin`, `root`, and `guest` are refused. Adding anyone to `administrators` is refused. Maintain never deletes or disables a user, never deletes a share, and never changes a user who is not in `users[]`.

User home is turned on only when `user_home.enabled` is true. It is never turned off. `home: true` does not by itself enable the service.

`password_policy.force_change_after_admin_reset` is applied only when that field is set. Justin has not approved turning it on. When the field is absent, the policy is left unchanged. DSM documents this as a global Advanced setting, not a per-user `synouser` flag.

Share permission and folder ACLs are both checked by DSM. A read-only share permission does not reliably allow writes just because a subfolder has a write ACE. Dylan's example grants `rw` on `Media`. A folder write ACE is for a path inside a share the user can already write.

CLI notes: the Synology CLI Administrator Guide documents `synouser --add`, `synogroup --member` (the member list is replaced, so this package reads members and writes the union), and `synoshare --setuser`. DSM 7 `synouser --modify` takes name, description, expired, and email, and does not take a password. NFS rules on DSM 7.2+ use `SYNO.Core.FileServ.NFS.SharePrivilege` load/save; save replaces the rule list, so the package loads, merges, and saves.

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
