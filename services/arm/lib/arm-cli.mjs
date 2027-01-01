import { stderr as errout } from "node:process";

/**
 * @param {string[]} argv
 */
export function helpRequested(argv) {
  return argv.includes("--help") || argv.includes("-h");
}

/**
 * @param {string} usage
 */
export function printUsage(usage) {
  errout.write(`${usage.trim()}\n`);
}

export const ARM_DEPLOY_USAGE = `Usage: arm deploy [--instance a | --system-id vm-arm-a] [--dry-run] [--skip-install] [--skip-existing | --redeploy-existing | --destroy-existing] [--skip-provision]
  --help, -h    Show this help and exit
  --dry-run     Print the VM plan, fstab lines, udev rule, and qm set args; write nothing
  Setting VM args requires root@pam on the Proxmox node.`;

export const ARM_MAINTAIN_USAGE = `Usage: arm maintain [--instance a | --system-id vm-arm-a] [--dry-run] [--skip-upgrade] [--skip-clamav]
  --help, -h    Show this help and exit
  --dry-run     Print the compose, fstab, and arm.yaml refresh; write nothing`;

export const ARM_QUERY_USAGE = `Usage: arm query [--instance a] [--live]
  --help, -h    Show this help and exit`;

export const ARM_HEALTH_USAGE = `Usage: arm health [--instance a]
  --help, -h    Show this help and exit`;

export const ARM_TEARDOWN_USAGE = `Usage: arm teardown [--instance a | --system-id vm-arm-a] [--dry-run] [--yes] [--skip-compose-down]
  --help, -h    Show this help and exit
  --dry-run     Show the VM that would be removed; NFS data is never deleted
  --yes         Confirm VM removal without a prompt`;
