/**
 * Run the exec-backed maintain scopes (storage nodes, pvestatd) and an injected HA step.
 * Used by tests to prove each scope issues only its own commands. Live maintain calls
 * the same runners from maintain/run.mjs.
 */
import { runLocalLvmDataNodesMaintain } from "./proxmox-storage-nodes.mjs";
import { runProxmoxPvestatdMaintain } from "./proxmox-pvestatd-maintain.mjs";
import { maintainReportShouldNotify } from "./proxmox-maintain-argv.mjs";

/**
 * @param {object} opts
 * @param {Set<string>} opts.scopes
 * @param {{ run: Function }} opts.exec
 * @param {boolean} [opts.dryRun]
 * @param {unknown} [opts.cfg]
 * @param {string[]} [opts.nodes]
 * @param {string | null} [opts.dropInText]
 * @param {(line: string) => void} [opts.log]
 * @param {(line: string) => void} [opts.warn]
 * @param {(ctx: object) => unknown} [opts.notify]
 * @param {(ctx: object) => Promise<unknown> | unknown} [opts.runHa]
 * @param {boolean} [opts.pruneHa]
 */
export async function runScopedMaintainExec(opts) {
  const {
    scopes,
    exec,
    dryRun = false,
    cfg = null,
    nodes = [],
    dropInText = null,
    log = () => {},
    warn = () => {},
    notify = null,
    runHa = null,
    pruneHa = false,
  } = opts;

  /** @type {{ node: string, cmd: string, scope: string }[]} */
  const issued = [];
  const recording = {
    /**
     * @param {string} node
     * @param {string} cmd
     */
    run(node, cmd) {
      const text = String(cmd);
      const scope = /pvesm|\/etc\/pve\/storage\.cfg/.test(text)
        ? "storage"
        : /pvestatd|systemctl/.test(text)
          ? "pvestatd"
          : "other";
      issued.push({ node, cmd: text, scope });
      return exec.run(node, cmd);
    },
  };

  /** @type {Record<string, unknown>} */
  const results = {};
  if (scopes.has("pvestatd")) {
    results.pvestatd = await runProxmoxPvestatdMaintain({
      cfg,
      nodes,
      dropInText,
      dropInSource: "config",
      exec: recording,
      dryRun,
      log,
      warn,
    });
  }
  if (scopes.has("storage")) {
    results.storage = await runLocalLvmDataNodesMaintain({
      cfg,
      exec: recording,
      dryRun,
      log,
      warn,
      sshNodes: nodes,
    });
  }
  if (scopes.has("ha") && runHa) {
    results.ha = await runHa({ dryRun, prune: pruneHa, log, warn });
  }

  const reportCtx = { dryRun, flags: { dryRun, noDiscordNotify: false } };
  let notified = false;
  if (notify && maintainReportShouldNotify(reportCtx)) {
    notify(reportCtx);
    notified = true;
  }

  return { issued, results, notified };
}
