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

export const OCTOPI_FLASH_USAGE = `Usage: octopi flash --disk <number> [--system-id octopi-mk3] [--dry-run] [--yes]
  --disk <n>              Windows disk number from Get-Disk. Required.
  --expected-serial <s>   Override flash.expected_serial
  --expected-model <s>    Override flash.expected_model
  --expected-size <bytes> Override flash.expected_size_bytes
  --dry-run               Print disk identity and the files that would be written. Secrets are redacted.
  --firstboot-only        Rewrite only the boot-partition files on an already-flashed card.
  --yes                   Required for a live flash or a live first-boot rewrite.
  --help, -h              Show this help and exit
Live flash is Windows only and requires an elevated shell.`;

export const OCTOPI_DEPLOY_USAGE = `Usage: octopi deploy [--system-id octopi-mk3] [--dry-run]
  --help, -h    Show this help and exit
  --dry-run     Print the SSH and API plan. Secrets are redacted.`;

export const OCTOPI_MAINTAIN_USAGE = `Usage: octopi maintain [--system-id octopi-mk3] [--dry-run] [--update] [--os-upgrade]
  --help, -h     Show this help and exit
  --dry-run      Print the maintain plan. Secrets are redacted.
  --update       Update OctoPrint itself. Does not upgrade the OS.
  --os-upgrade   Also run an apt upgrade on the Pi.`;

export const OCTOPI_QUERY_USAGE = `Usage: octopi query [--system-id octopi-mk3]
  --help, -h    Show this help and exit`;

export const OCTOPI_HEALTH_USAGE = `Usage: octopi health [--system-id octopi-mk3]
  --help, -h    Show this help and exit`;
