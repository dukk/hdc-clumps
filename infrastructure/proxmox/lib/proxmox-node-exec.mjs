/**
 * SSH exec keyed by PVE node name for maintain steps that run on hypervisors.
 */
import { discoverLocalSshMaterial, sshBashLc } from "hdc/cli/lib/ssh-host-access.mjs";

import { loadProxmoxHostsByCluster } from "./proxmox-config.mjs";
import { listProxmoxHypervisorSshTargets } from "./proxmox-host-os-maintain.mjs";

/**
 * @param {object} opts
 * @param {unknown} opts.cfg
 * @param {NodeJS.ProcessEnv} opts.env
 * @param {typeof import("node:child_process").spawnSync} opts.spawnSync
 */
export function createProxmoxNodeExec(opts) {
  const { cfg, env, spawnSync } = opts;
  const targets = listProxmoxHypervisorSshTargets(cfg, env);
  const byId = new Map(targets.map((t) => [t.id, t]));
  const byCluster = loadProxmoxHostsByCluster(cfg, {
    configPath: "",
    configRel: "",
    onSkip: () => {},
  });
  /** @type {Map<string, { id: string, user: string, host: string, clusterId: string | null }>} */
  const byNode = new Map();
  for (const members of byCluster.values()) {
    for (const m of members) {
      const t = byId.get(m.id);
      if (t && m.pveNode) byNode.set(m.pveNode, t);
    }
  }
  const { identities } = discoverLocalSshMaterial();
  return {
    nodes: [...byNode.keys()],
    /**
     * @param {string} pveNode
     * @param {string} cmd
     * @param {number} [timeoutMs]
     */
    run(pveNode, cmd, timeoutMs) {
      const target = byNode.get(pveNode);
      if (!target) {
        return { status: 1, stdout: "", stderr: `no SSH target for node ${pveNode}` };
      }
      const r = sshBashLc(target, cmd, {
        spawnSync,
        env,
        mode: "pubkey",
        identities,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60_000,
      });
      return {
        status: typeof r.status === "number" ? r.status : 1,
        stdout: String(r.stdout ?? ""),
        stderr: String(r.stderr ?? ""),
      };
    },
  };
}
