# Proxmox virtualization (`proxmox`)

HDC automation for Proxmox VE hypervisors: API provisioning (LXC/QEMU), host maintenance, and cluster inventory queries. Other service packages call into these capabilities indirectly.

## Prerequisites

- **Config:** copy [`config.example.json`](config.example.json) to `config.json` (gitignored).
- **Inventory:** hypervisors in `inventory/manual/systems/` with tag `proxmox` or `automation_targets: ["proxmox"]`; [`inventory/manual/targets/proxmox.json`](../../../inventory/manual/targets/proxmox.json).
- **Vault / env:** Proxmox API token and SSH credentials per `.env.example` (e.g. `HDC_PROXMOX_*`).

## Commands

| Verb | Purpose |
|------|---------|
| `deploy` | Subcommands: create LXC, clone QEMU VM, list templates |
| `maintain` | Host hygiene: templates, firewall, API token, service accounts, access roles and ACLs, upgrades, scheduled backups, replication, HA, pvestatd drop-in, storage nodes, guest startup order, guest package tags, guest-agent report. `--only` limits the run to `ha`, `storage`, `pvestatd`, `access`, `power`, and/or `startup`. `--migrate` moves one guest. |
| `query` | Cluster/guest snapshot (JSON on stdout); `--import-hardware --yes` upserts `operations/inventory/systems/pve-*.json` with `hardware[]` (API + SSH; OEM MSDM/SLIC presence) |

```bash
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --system-id pi-hole-a --dry-run
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --system-id pi-hole-a
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --system-id pi-hole-a --resume
hdc run infrastructure proxmox maintain -- verify-templates
hdc run infrastructure proxmox query --
hdc run infrastructure proxmox query -- --import-hardware --yes
hdc run infrastructure proxmox query -- --import-hardware --dry-run
hdc run infrastructure proxmox deploy -- create-container
hdc run infrastructure proxmox deploy -- create-vm
hdc run infrastructure proxmox deploy -- list-templates
hdc help run infrastructure proxmox
```

### LXC root password rotate

One guest per run. The live cluster node is used, even when config names a different host. The guest is never started.

```bash
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --system-id <system-id> --dry-run
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --system-id <system-id>
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --system-id <system-id> --resume
hdc run infrastructure proxmox maintain -- --rotate-lxc-root --vmid <id> --node <node> --hostname <live-hostname> --vault-key <KEY>
```

The `--vmid` form resolves the Proxmox host from `--node` before the vault is unlocked. A node that matches no configured host, or more than one, is refused. A host with no `pve_node` matches its host id. SSH uses the live node, and a live node that is not configured is refused instead of falling back to the config host. The `--vmid` form is only for a guest that no service config declares. All four of `--vmid`, `--node`, `--hostname`, and `--vault-key` are required together, and they cannot be combined with `--system-id`. The live node, type, and hostname must match exactly. A VMID that a service config declares is refused; use `--system-id`. A vault key that a configured guest already uses is refused, so a copy cannot overwrite the live guest password. The declared-guest scan skips a service only when its config file is missing, and lists those names. A malformed config, a broken `$hdc.include`, a missing hdc-private repo, or a scan that finds no declared guests is refused. Guest fields use the same defaults merge as deploy. The vault is treated as exposed when it matches any plain-text root password on that guest, including a defaults or legacy value that deploy would override. Two guests that resolve to the same vault key are refused.

`--resume` never generates a new password. A normal run resumes automatically when the vault password does not match the guest, so an interrupted run does not mint a second password. When the vault password already matches the guest and is not the exposed config value, a normal run is an explicit rotate and generates a new password.

Configured guest:

| Vault | Guest | Action |
| --- | --- | --- |
| missing | any | generate, save, then set |
| equals any plain-text root password on that guest | any | treat as exposed and generate a new one |
| differs from the guest | guest still has the old password | apply the saved vault password |
| equals the guest, not exposed | already rotated | generate a new password, unless `--resume` |

Unconfigured guest (`--vmid` form). There is no plain-text config value to compare:

| Vault | Guest | Action |
| --- | --- | --- |
| missing | any | generate, save, then set |
| differs from the guest | guest still has the old password | apply the saved vault password |
| equals the guest | already rotated | generate a new password, unless `--resume` |

A `$6$` hash is compared with the vault password. This tool writes only `$6$` hashes (`openssl passwd -6`). A different scheme, including yescrypt `$y$`, cannot have been written by this tool, so vault-equals-guest is treated as differs and the saved vault password is applied. An unreadable lock state or an unreadable guest hash stops the run before the vault is written.

Old snapshots are left in place. The run warns that they still contain the old password. A snapshot, backup, or other lock that is in progress is refused. Just before the vault write and again before the guest write, the live node, running state, and lock are checked again.

Default vault key: `HDC_LXC_ROOT_PASSWORD_<SYSTEM_ID>` with the system id uppercased and non-alphanumerics turned into underscores. `pi-hole-a` becomes `HDC_LXC_ROOT_PASSWORD_PI_HOLE_A`. An explicit `proxmox.lxc.password_vault_key` wins. postfix-relay requires that explicit key.

Remote scripts are sent as one single-quoted `bash -lc` payload. The password stays on stdin. A running guest is updated with `pct exec <vmid> -- chpasswd -e`, and a locked root keeps its lock prefix. A live run of a stopped guest mounts it once at `/var/lib/lxc/<vmid>/rootfs`; a symlinked `/etc` or `shadow` is refused. `pct mount` sets the container lock to `mounted` until `pct unmount`. That lock is accepted only after this run mounted the guest. A `mounted` lock that was already present is refused.

`--dry-run` writes nothing. For a stopped guest it does not mount, so the root lock is reported as `unread (guest is stopped)`. The state case is decided only as far as the vault allows. When the guest hash is required, the dry run says what the live run will check.

CT 488 is always refused. If a stopped-guest run is interrupted or unmount fails, recover with `pct unmount <vmid>`. An unmount failure fails the run and says whether the guest password was changed. A stop during `pct mount` waits for the mount to settle and then unmounts. If `pct mount` times out or ssh drops, the run polls for the `mounted` lock and rootfs mountpoint. If the mount still has not appeared, the result is uncertain: the run fails and prints `pct unmount <vmid>`. A plain non-zero exit from `pct` itself remains a definite failure. A `verify-failed` result is an unknown password state; re-run with `--resume`. Words printed before the guest write (`empty`, `hash-failed`, `missing`) mean the password was not changed.

Once the guest password apply has started, an interrupt still reports whether the password was changed, and the exit code is non-zero. If the apply SSH call times out or drops, the password state is unknown; re-run with `--resume`.

A live rotate saves the new password and the `_PREVIOUS` copy with `setSecretConfirmed`, and removes `_PREVIOUS` with `deleteSecret(key, { includeLocal: true })`. If hdc does not provide that confirmed save, a live rotate is refused before the vault or guest is touched. A dry run still works and says hdc needs updating.

When a previous vault password was kept as `<vault-key>_PREVIOUS`, a successful verified rotate or resume removes that copy.

### Deploy / maintain capabilities

| Service id | Verb | Invoke | Summary |
|------------|------|--------|---------|
| `lxc-create` | deploy | `create-container` | Create LXC from ostemplate. After create, memory/cores from config are applied; a running container is not force-stopped for those live cgroup changes |
| `qemu-clone` | deploy | `create-vm` | Full clone from QEMU template (`agent=1` after clone) |
| `qemu-list-templates` | deploy | `list-templates` | List template VMIDs |
| `verify-templates` | maintain | — | SSH keys, APT sources, firewall, templates, NAS storage, `local-lvm-data` nodes, pvestatd drop-in, scheduled backup jobs, replication jobs, HA groups/resources/rules, guest startup order, host upgrades, QEMU guest agent report |
| `cluster-snapshot` | query | — | Hypervisors and guests JSON |

Bootstrap the local `hdc` user on Ubuntu hosts with `run infrastructure ubuntu maintain` or `users bootstrap-hdc` — not from `proxmox maintain`.

### LXC memory and cores

Service deploy and guest maintain sync `memory_mb` and `cores` through `applyLxcGuestResources`. Config values are MiB; `/status/current` `maxmem` is bytes.

- Matching values: no config write and no restart.
- Running container, memory increase or cores change: live `PUT .../lxc/{vmid}/config`, then read back stored config and running `maxmem`. No shutdown.
- Running container, memory decrease: live only when current `mem` is at or below the new limit; otherwise graceful `/status/shutdown` with `timeout` and `forceStop=0`. A failed or timed-out shutdown leaves the config unchanged and never calls `/status/stop`.
- Already stopped: config is updated and the container is left stopped. Deploy starts it later with `ensureLxcStarted` when install needs `pct exec`.
- QEMU CPU-type changes still stop/start the VM (`/status/stop`); that path is separate.

Swap, disk growth, and `features` are not applied by this helper.

## Common flags

Pass after `--` (varies by subcommand). Shared: `--dry-run`, `--no-report`, `--report <path>`. Unknown flags are an error. `--dry-run` writes the local report (unless `--no-report`) and does not change hosts or post to Discord or any other notifier.

Maintain `verify-templates` writes a report under `clumps/infrastructure/proxmox/reports/` in hdc-private when that repo is available, otherwise under public hdc.

## Scoped maintain (`--only`)

`--only` takes a comma-separated list of `ha`, `storage`, `pvestatd`, `access`, `power`, and `startup`. Every other maintain step is skipped (backups, firewall, Postfix, local-lvm growth, baseline, and the rest). Prune runs only for a selected scope, and only when `--no-prune` is absent. An unknown scope is an error. `--only` does not combine with `--thin-overmap`, `--backups`, `--migrate`, `--repair-console`, or `--regen-cloudinit`, or with `--skip-*` for a scope that is included. `--vmid` is accepted with `--only power` and `--only startup` only.

Dry-run first:

```bash
hdc run infrastructure proxmox maintain -- --only ha --dry-run
hdc run infrastructure proxmox maintain -- --only ha

hdc run infrastructure proxmox maintain -- --only storage --dry-run
hdc run infrastructure proxmox maintain -- --only storage

hdc run infrastructure proxmox maintain -- --only pvestatd --dry-run
hdc run infrastructure proxmox maintain -- --only pvestatd

hdc run infrastructure proxmox maintain -- --only access --no-prune --dry-run
hdc run infrastructure proxmox maintain -- --only access --no-prune
```

| Scope | What it does |
|-------|----------------|
| `ha` | Ensures HA resources and PVE 9 node-affinity rules from config. With prune (the default), deletes hdc-managed HA resources whose sid is not in config, and deletes HA rules (PVE 9) or HA groups (older PVE) whose id is not in `provision.ha.groups`. `--only ha` still prunes when that desired list and the group map are both empty. Dry-run prints `would remove ha resource <sid>` and `would remove rule <id>` and does not delete. |
| `storage` | Ensures the NAS storage ids from config (API) and sets `nodes` on `local-lvm-data` with `pvesm set`. Does not grow LVM, remove storage, or remove volumes. |
| `pvestatd` | Installs the restart drop-in on each selected hypervisor, runs `systemctl daemon-reload` only when the file changed, and `systemctl start pvestatd` only when the unit is inactive or failed. A running pvestatd is not restarted. |
| `access` | Ensures custom roles and additive ACLs from `provision.access` on one node per cluster. Does not create users, set passwords, change groups, or remove ACL entries. |
| `power` | Starts or gracefully shuts down the listed guests. Requires `--vmid` and `--power shutdown\|start`. A guest already in the target state is reported unchanged. Shutdown uses `--timeout` (default 120) and hard-stops only with `--force-stop`. |
| `startup` | The existing guest startup-order step. With `--vmid`, only those guests are reconciled. Without `--vmid`, every startup target is reconciled as before. |

A maintain run without `--only` still runs every existing step, and also the pvestatd drop-in, the `local-lvm-data` node restriction, and `provision.access` when that block is present. Power is scoped only: a full maintain does not start or stop guests.

## Guest migration and scoped power

`--migrate` moves one guest. `--target-host` is the config host id. Preflight reads cluster resources, the guest config, and target storage status before any write, including on `--dry-run`. Dry-run prints the `pct` or `qm` command and does not run it. A running container uses restart migration. A stopped container migrates offline. A running VM needs `--online`; a stopped VM uses a plain offline migration even if `--online` is passed. `--timeout` defaults to 180 and is passed to `pct migrate --restart`.

Move CT 153 to `pve-a` and place its disks on `local-lvm-data`:

```bash
hdc run infrastructure proxmox maintain -- --migrate --vmid 153 --target-host pve-a --target-storage local-lvm-data --dry-run
hdc run infrastructure proxmox maintain -- --migrate --vmid 153 --target-host pve-a --target-storage local-lvm-data
```

Live-migrate VM 101 to `pve-b`:

```bash
hdc run infrastructure proxmox maintain -- --migrate --vmid 101 --target-host pve-b --online --dry-run
hdc run infrastructure proxmox maintain -- --migrate --vmid 101 --target-host pve-b --online
```

Shut down the small tools on VMIDs 507, 513, and 516:

```bash
hdc run infrastructure proxmox maintain -- --only power --vmid 507,513,516 --power shutdown --dry-run
hdc run infrastructure proxmox maintain -- --only power --vmid 507,513,516 --power shutdown
```

Limit startup-order reconcile to those same guests:

```bash
hdc run infrastructure proxmox maintain -- --only startup --vmid 507,513,516 --dry-run
```

## Access roles and ACLs

`provision.access` grants existing users a custom role on a path. The Lab Ops example creates `HDCVMOperator` with the PVE 9.0.2+ `PVEVMUser` privileges plus `VM.Snapshot` and `VM.Snapshot.Rollback`, and grants it on `/vms/100` to `squeaky@pve` with propagate true. That role can view, console, power, and snapshot the guest. It does not include hardware privileges (`VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Disk`, `VM.Config.Network`, `VM.Config.HWType`, `VM.Config.Options`). The role includes `VM.Backup`, which lets the user back up the VM only if they also have `Datastore.AllocateSpace` on a storage. No storage ACL is granted here, so in practice there are no backups and no restores.

Maintain reads `pveum role list`, `pveum user list`, and `pveum acl list` with `--output-format json`, then issues a command only when a role is missing or its privileges differ, or when the ACL entry is missing or has a different propagate flag. A second run prints `access: no changes.` Role writes reuse the same `pveum role add` / `pveum role modify -privs` commands as the API token step. ACL writes are `pveum acl modify <path> --users|--groups <id> --roles <role> --propagate 0|1`. Other ACL entries, including another role for the same user on the same path, stay in place.

`manage_user` must be `false`. The step does not create a user, set a password, or change groups. If a referenced user is missing, it stops before any write. Built-in roles (`PVE*`, `Administrator`, `NoAccess`) are refused as role definitions. Custom role privileges starting with `Permissions.`, `Sys.`, `Realm.`, `User.`, `Group.`, `Pool.Allocate`, or `Datastore.Allocate` are refused. Each ACL role is resolved to privileges from config when that role is defined there, otherwise from the live `pveum role list` row, including built-in roles. The whole run is refused before any write if an ACL role is missing from both config and the live list, or if any of its privileges match those prefixes. Paths `/` and `/access` are refused. A `/vms/<id>` path whose VMID is absent from the cluster is a warning, and the ACL is still planned.

The step runs once per cluster, on the first configured member, because `/etc/pve` is shared. `--dry-run` prints each planned `pveum` command and does not write. No API token or vault key is required for this step.

Flags: `--skip-access`, `--only access`, `--dry-run`.

## Scheduled backups

`proxmox maintain` ensures Proxmox **Datacenter → Backup** jobs for managed guests when `provision.backups.enabled` is true (default). Targets come from service `deployments[]` / `deployment_groups[].deployments[]` (plus legacy `deploy`+`proxmox` layouts). Non-template cluster guests not covered by packages get a **weekly** job when `include_cluster_orphans` is true (default).

To skip specific orphan guests, list them in `provision.backups.exclude_vmids` (numbers) and/or `provision.backups.exclude_names` (guest names, case-insensitive). Maintain then creates no job for them. With prune (the default), an existing `hdc-backup-<name>` job is deleted; with `--no-prune` it is disabled instead. Existing backup archives on storage are never touched. These lists only apply to orphans; package deployments opt out with `backup.enabled: false`.

### Profiles and retention

| Profile | Tag | Schedule | Prune |
|---------|-----|----------|-------|
| `hourly` | `backup-hourly` | every hour | `keep-last=3,keep-daily=7` |
| `daily` | `backup-daily` | staggered `HH:MM` in **00:00–06:00** | `keep-last=3` |
| `weekly` (default) | `backup-weekly` | staggered `{dow} HH:MM` across Mon–Sun, 00:00–06:00 | `keep-last=3` |
| `twice-weekly` | `backup-twice-weekly` | two weekdays ≥3 days apart + staggered night time | `keep-last=3` |

All jobs use `default_storage` (site: `nas-1`). Maintain **staggers** daily / weekly / twice-weekly start times so backups do not pile onto the same minute.

### Config

Global profiles live in `provision.backups` in [`config.json`](config.json) (see [`config.example.json`](config.example.json)).

Per-service overrides use `defaults.backup` or `deployments[].backup` (or root `backup` on legacy layouts):

```json
"backup": { "profile": "hourly" }
```

Opt out with `"backup": { "enabled": false }`. Jobs are named `hdc-backup-<system_id>`; only hdc-prefixed jobs are updated or removed (`maintain` prune / `--no-prune` to skip deletes).

### Frequency tags

Maintain stamps exactly one mutually exclusive guest tag matching the profile (`backup-hourly`, `backup-daily`, `backup-weekly`, `backup-twice-weekly`) and validates it against the live job schedule. Package tags (`bind`, `vaultwarden`, …) are unchanged and additive.

### Rollout

1. Confirm `nas-1` (or your `default_storage`) includes **Backup** in Proxmox Datacenter → Storage → Content.
2. Copy `provision.backups` into hdc-private `clumps/infrastructure/proxmox/config.json`.
3. Set service `defaults.backup.profile` values (e.g. vaultwarden `hourly`, DNS/edge `daily`).
4. Run `hdc run infrastructure proxmox maintain -- --dry-run`, then without `--dry-run`.
5. Verify jobs and guest tags in Proxmox UI (Datacenter → Backup; guest **Tags**).

Flags: `--skip-backups`, `--skip-notifications`, `--dry-run`, `--no-prune` (skip deleting stale `hdc-backup-*` jobs).

### Backup failure notifications only

When `provision.notifications` is set in [`config.json`](config.json) (see [`config.example.json`](config.example.json)), `proxmox maintain`:

1. Ensures a **Sendmail** notification target and a **matcher** that routes only `vzdump` **error** events (failed backups).
2. Disables other matchers that would notify on successful backups (`vzdump` **info**), including catch-all matchers with no severity filter.
3. Sets each hdc-managed backup job to **`notification-mode: notification-system`** and clears legacy `mailto` fields.

Successful scheduled backups no longer email; failures still do. Requires outbound mail on hypervisors (Postfix satellite via `provision.host_os.mail_relay`).

Optional overrides:

```json
"notifications": {
  "enabled": true,
  "mailto": "ops@example.invalid",
  "sendmail_target": "hdc-mail",
  "backup_failure_matcher": "hdc-backup-failures",
  "disable_matchers": ["default"],
  "disable_legacy_backup_success_matchers": true
}
```

Flags: `--skip-notifications` (skip target/matcher ensure; backup jobs keep prior notification settings unless also skipped).

## Storage replication

`proxmox maintain` ensures Proxmox **Datacenter → Replication** jobs for guests with `replication` in service `deployments[]` when `provision.replication.enabled` is true (default).

Replication copies local-storage guests to a peer node on a schedule. Pair with HA (below) for automatic failover when a hypervisor fails.

### Config

Global profiles in `provision.replication` (see [`config.example.json`](config.example.json)):

- **`frequent`** (default): every 15 minutes (`*/15`)
- **`hourly`**: top of each hour (`*/00`)
- **`daily`**: once per day

Per-service overrides on `defaults.replication` or `deployments[].replication`:

```json
"replication": {
  "enabled": true,
  "target_host_id": "pve-c",
  "profile": "frequent"
}
```

Job ids use Proxmox format `{vmid}-{suffix}` (default suffix `0`). Hdc-managed jobs are tagged `comment: hdc-managed: <system_id>` and pruned with `maintain --prune`.

**Storage prerequisite:** Proxmox **pvesr** replication supports **ZFS local storage only** (`zfs`, `zfspool`). Guests on `lvmthin` / `local-lvm` cannot replicate — migrate DNS VM/CT disks to a ZFS pool on each node first. Each disk must also have `replicate=1` (hdc maintain sets this automatically on supported storage).

**Cross-peer DNS pattern:** replicate bind-a on `pve-b` → `pve-c`, bind-b on `pve-c` → `pve-b` (same for pi-hole-a/b). Until disks are on ZFS, maintain reports a clear skip reason instead of Proxmox HTTP 500.

Flags: `--skip-replication`, `--dry-run`, `--no-prune`.

## High availability (HA)

`proxmox maintain` ensures **Datacenter → HA** groups and resources when `provision.ha.enabled` is true (default). Requires cluster quorum, `ha-manager`, and **fencing** in production.

### Config

```json
"ha": {
  "enabled": true,
  "groups": {
    "hdc-dns": { "nodes": ["pve-b", "pve-c"] }
  },
  "prune_rules": ["prefer-pve-c"],
  "defaults": {
    "group": "hdc-dns",
    "max_restart": 3,
    "max_relocate": 2,
    "state": "started"
  }
}
```

Per deployment:

```json
"ha": { "enabled": true }
```

Guests with HA should also have replication configured (maintain warns otherwise). Initial replication sync must complete before HA failover is reliable.

On **Proxmox VE 9+**, hdc uses **node-affinity rules** (`/cluster/ha/rules`) instead of legacy HA groups. HA resources are registered without a `group` field; the rule lists all managed resource sids. The rules API has no `nofailback` property. A group `nofailback: true` is written as `failback: 0` on each HA resource in that group (PVE's default `failback` is `1`, which fails back). The rule body does not include `nofailback`.

PVE 9 rejects an HA rule with no resources, and deleting a rule's last resource deletes the rule. Maintain never creates or updates a rule (or legacy group) whose desired member list is empty. It logs `skip rule <id>: no members`. If that rule still exists, it is planned for removal after resource removals. A missing rule (HTTP 404 after the auto-delete) is success. The next run does not recreate the empty rule.

Prune (default; `--no-prune` to skip) removes hdc-managed HA resources that are no longer in config. HA rules and legacy groups are removed only when their comment is the marker hdc writes by default, `hdc-managed group <id>` (any comment that starts with `hdc-managed`). A custom `comment` on the group is not that marker. Live rules without the marker are left and logged as `leave unmanaged rule <id>`.

`provision.ha.prune_rules` is an optional array of rule id strings. Each id is deleted when it is absent from `provision.ha.groups`, even if the live rule has no hdc-managed comment. A legacy rule such as `prefer-pve-c` needs to be listed there. Ids that are still in `groups` are not deleted by this list. Maintain reads the array from config. The JSON schema `provision_ha` in the sibling hdc repo (`apps/hdc-cli/schema/proxmox.config.schema.json`) still needs a `prune_rules` property (array of unique strings) before a strict schema check accepts the key. `--only ha` still prunes when no deployment is an HA member. A full maintain without `--only` still skips the case where both the target list and the group map are empty. Resource removals run before rule updates and deletes. Dry-run prints the skip, leave, and removal lines and does not call DELETE:

```text
skip rule hdc-dns: no members
leave unmanaged rule operator-affinity
would remove ha resource vm:101
would remove rule prefer-pve-c
```

Flags: `--skip-ha`, `--only ha`, `--dry-run`, `--no-prune`.

## pvestatd restart drop-in

`proxmox maintain` installs `files/pvestatd.service.d/restart.conf` (`Restart=on-failure`) to `/etc/systemd/system/pvestatd.service.d/restart.conf` on every selected hypervisor. The hdc-private copy at `clumps/infrastructure/proxmox/files/pvestatd.service.d/restart.conf` wins when it exists; otherwise the package file is used. Optional config (either `provision.pvestatd` or `provision.storage.pvestatd`, which the public schema already allows):

```json
"pvestatd": { "enabled": true, "drop_in": "files/pvestatd.service.d/restart.conf" }
```

Missing file or `enabled: false` skips the step and does not write a unit. `daemon-reload` runs only when the installed text differs. `systemctl start pvestatd` runs only when `is-active` is `inactive` or `failed`. A healthy daemon is left running, so the new policy applies the next time the process exits.

## local-lvm-data nodes

`/etc/pve/storage.cfg` is cluster-wide. When `local-lvm-data` is already defined, maintain sets its `nodes` line from config and does not create the storage, remove it, remove volumes, or shrink anything. Node list, first match wins:

1. `provision.storage.targets[]` entry with `"storage": "local-lvm-data"` and `nodes`
2. `provision.storage.local_lvm_data.nodes`
3. `pve_node` of hosts whose `local_lvm.pools[].storage_id` is `local-lvm-data`

Example (see [`config.example.json`](config.example.json)):

```json
{
  "storage": "local-lvm-data",
  "type": "lvmthin",
  "vgname": "pve-data",
  "thinpool": "data",
  "content": "images,rootdir",
  "nodes": "pve-a,pve-b,pve-d"
}
```

`nodes` may be a comma-separated string or an array. The id is not part of the NAS `storage.ids` list. The only command applied for this entry is `pvesm set local-lvm-data --nodes pve-a,pve-b,pve-d`, once, on one node that can SSH. Maintain does not create the storage, remove it, recreate it, or touch volumes. If the section is absent from `storage.cfg`, the step skips. If the node set already matches, it reports unchanged. Missing config skips with `missing config`. An explicit `nodes` list on any storage target is kept; targets without `nodes` still use every cluster member (NAS shared storage). `--only storage` does not run local-lvm growth.

## Guest startup order

`proxmox maintain` sets Proxmox **Start/Shutdown order** (`startup=order=…,up=…`) on priority guests when `provision.startup.enabled` is true (default).

### Config

Priorities live in `provision.startup` in [`config.json`](config.json) (see [`config.example.json`](config.example.json)):

```json
"startup": {
  "enabled": true,
  "default_up": 30,
  "manage_from_deployments": true,
  "priorities": {
    "bind": 1,
    "nginx-waf": 2,
    "postfix-relay": 3
  }
}
```

- Lower `order` starts first; guests with the same order start together.
- `default_up` is the delay in seconds before the next order group starts (30s default).
- Per-guest overrides: `proxmox.lxc.startup` / `proxmox.qemu.startup` in service config (or `defaults.proxmox.*`).
- Other guests keep `onboot` only; hdc does not clear existing startup order on unmanaged guests.
- `--only startup --vmid <list>` reconciles only the listed VMIDs. Other guests are left unchanged.
- A guest whose config sets `onboot` and no startup order is reconciled for `onboot` only (`pct set` / `qm set --onboot`). An existing startup order is left in place. Guests with neither `onboot` nor a startup order stay out of this step.

Service examples set explicit startup on bind (`order: 1`), nginx-waf (`order: 2`), and postfix-relay (`order: 3`) so deploy applies it immediately; maintain reconciles from service configs and the priorities map.

### Rollout

1. Copy `provision.startup` into hdc-private `clumps/infrastructure/proxmox/config.json`.
2. Run `hdc run infrastructure proxmox maintain -- --dry-run`, then without `--dry-run`.
3. Verify in Proxmox UI: VM/CT → Options → Start/Shutdown order.

Flags: `--skip-startup`, `--dry-run`.

## Guest package tags

`proxmox maintain` ensures each hdc-managed Proxmox guest has a **package tag** matching the service clump id (`pi-hole`, `bind`, `nginx-waf`, …) when `provision.guest_tags.enabled` is true (default). Existing unrelated tags are preserved (additive). Nested `deployment_groups[].deployments[]` are included.

### Backup frequency tags

Backup maintain (same `proxmox maintain` run) also ensures exactly one of:

`backup-hourly` | `backup-daily` | `backup-weekly` | `backup-twice-weekly`

from the guest’s backup profile, and fails the backup step if the live tag or job schedule drifts from the desired spec.

### Config

```json
"guest_tags": {
  "enabled": true,
  "manage_from_deployments": true
}
```

- **Deploy:** service `deploy` passes `clumpId` into `createProxmoxHostProvisioner`; post-create helpers apply the package tag after LXC/QEMU provision.
- **Maintain:** scans resolved `clumps/services/*/config.json` deployments (hdc-private) and PUTs missing package tags; backup maintain applies frequency tags.
- **Per-service maintain:** guest Linux baseline calls the same package-tag sync when `clumpId` is set.

Infrastructure `proxmox deploy` accepts optional `--package <service-id>` for manual creates.

Flags: `--skip-guest-tags`, `--skip-backups`, `--dry-run`.

## Service accounts (`provision.service_accounts[]`)

Declarative Proxmox **users** and **API tokens** for third-party consumers (separate from the hdc operator token on `root@pam`).

`proxmox maintain` on each cluster lead host:

1. Creates the PVE user when missing (`pveum user add`) and stores the password in vault (`password_vault_key`).
2. Creates the API token when missing (`pveum user token add --privsep 1`) and stores `user@realm!tokenid=secret` in vault (`token_vault_key`).
3. Ensures **user and token** ACL at `/` with the configured role (default built-in **PVEAuditor** for read-only widgets), both with propagate. Privilege-separated tokens need the owning user permission as well; token-only ACL returns a stripped `GET /cluster/resources` payload (no VM/LXC counts or node CPU/RAM), which breaks gethomepage Proxmox widgets.
4. Verifies the token against `GET /cluster/resources` and checks the response includes online nodes with `maxmem`/`maxcpu` and at least one non-template QEMU guest.

Example (see [`config.example.json`](config.example.json)):

```json
"service_accounts": [
  {
    "id": "homepage",
    "userid": "homepage@pam",
    "tokenid": "homepage",
    "role": "PVEAuditor",
    "password_vault_key": "HDC_PROXMOX_USER_HOMEPAGE_PASSWORD",
    "token_vault_key": "HDC_HOMEPAGE_PROXMOX_API_TOKEN"
  }
]
```

The **homepage** service references `id: homepage` and pushes widget credentials to the dashboard container.

Flags: `--skip-service-accounts`, `--regenerate-service-token <id>`, `--regenerate-service-password <id>`.

## Over-mapped thin LVs (`--thin-overmap`)

A thin LV can map more pool blocks than its size (LVM warns `Thin volume pve/vm-N-disk-0 maps X while the size is only Y`), e.g. after a disk shrink. The extra blocks are unreachable by the guest but waste pool space and can break thin snapshots.

```bash
# Report only (default): every node, or filter with --node / --vmid / --disk
hdc run infrastructure proxmox maintain -- --thin-overmap
# Reclaim one guest disk: move-disk round trip via temp storage (default nas-1)
hdc run infrastructure proxmox maintain -- --thin-overmap --apply --node pve-c --vmid 101 [--disk scsi0] [--temp-storage nas-1]
```

- Threshold: over-map > `--min-overmap-pct` (10) of LV size **and** > `--min-overmap-gib` (1). Inactive LVs report no usage and are not evaluated.
- `--apply` requires `--vmid`. Steps: check temp storage (active, content type, free space >= 1.1x disk size), `move_disk storage=<temp> delete=1`, verify config, move back to the original storage with `delete=1`, verify config, re-run `lvs` on the new LV. Stops on the first failure and leaves the current state in place.
- QEMU guests may stay running. LXC `move_volume` needs the CT stopped: skipped unless `--allow-ct` and already stopped. Guests with snapshots, templates and cloud-init volumes are skipped.
- Disk options (e.g. `replicate=1`), HA and replication settings carry over; the volume name may change (e.g. `vm-101-disk-0` -> `vm-101-disk-1`).
- SSH for `lvs`: pubkey, then vault `HDC_PROXMOX_SSH_PASSWORD_<HOST>`, then a hop through another cluster node.

## Backup check and fix (`--backups`)

Finds why scheduled vzdump jobs fail and fixes the safe, reversible causes. API only (SSH is used only as a fallback to clear a lock).

```bash
# Report only (default): every node, or filter with --node / --vmid
hdc run infrastructure proxmox maintain -- --backups [--since-days 7] [--min-free-pct 10]
# Apply safe fixes: stale backup locks, disabled/inactive job storage
hdc run infrastructure proxmox maintain -- --backups --apply
# Manual backup of fixed guests (one at a time, snapshot mode, keep-all so nothing is pruned)
hdc run infrastructure proxmox maintain -- --backups --backup-now --vmid 101,112 [--storage nas-1]
```

Checks:

- **Recent results:** vzdump tasks per guest in the last `--since-days` (7), with the failure reason from the task log and a cause (`missing-disk`, `locked`, `start-failed`, `storage`, `other`). A guest whose latest run succeeded shows as `recovered`.
- **Storage:** every storage an enabled job targets is configured, enabled, allowed on each node that has guests backing up to it, active on each online node, and above `--min-free-pct` free.
- **Stranded guests:** each backed-up disk (QEMU disks without `backup=0`; LXC rootfs and `backup=1` mount points) exists on the node that holds the guest config. If the volume lives on another node, that node is named and a config move is proposed.
- **Locks:** a `backup` lock with no vzdump running on that node is stale. Other locks (`snapshot`, `migrate`, ...) are reported with the guest's snapshots.
- **Passthrough:** stopped VMs with `hostpci*` in a job (stop-mode backup has to start QEMU with the device).
- **Job targets:** jobs that reference missing guests, templates, or guests tagged/named retired; guests sharing a hostname with another guest (old copy vs restored copy) and which one the job covers; guests with a `backup-*` tag that no enabled job covers.

`--apply` only clears stale `backup` locks, re-enables a disabled job storage, and activates an inactive one. Everything else (removing or retargeting a guest in a job, moving a guest config, clearing a non-backup lock, deleting snapshots, volumes or backups, stopping guests) is listed under `proposed` with its exact effect and needs a human decision.

## After deploy / Using the service

This package manages **hypervisors**, not end-user apps.

1. **Proxmox web UI:** `https://<hypervisor-host>:8006` (host IP from inventory or `config.json`).
2. **SSH:** use keys/bootstrap from maintain; allowed LANs are enforced by host firewall during `verify-templates`.
3. **Guests:** use service packages (`pi-hole`, `ollama`, etc.) or `deploy create-container` / `create-vm` for one-off provisioning.

QEMU clones enable the guest agent in VM config; Linux guests get `qemu-guest-agent` when a service deploys over SSH. See [`.cursor/rules/proxmox-qemu-guest-agent.mdc`](../../../.cursor/rules/proxmox-qemu-guest-agent.mdc).

## Related

- [AGENTS.md — Proxmox](../../../AGENTS.md)
- Schema: [`apps/hdc-cli/schema/proxmox.config.schema.json`](../../../apps/hdc-cli/schema/proxmox.config.schema.json)
- Resource planning: [`.cursor/skills/proxmox-resource-planning/SKILL.md`](../../../.cursor/skills/proxmox-resource-planning/SKILL.md)
