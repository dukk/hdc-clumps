import { stderr as errout } from "node:process";

/**
 * @param {string[]} argv
 */
export function homepageHelpRequested(argv) {
  return argv.includes("--help") || argv.includes("-h");
}

/**
 * @param {string} usage
 */
export function printHomepageUsage(usage) {
  errout.write(`${usage.trim()}\n`);
}

export const HOMEPAGE_MAINTAIN_USAGE = `Usage: homepage maintain [--instance a | --system-id homepage-a] [--skip-upgrade] [--skip-clamav] [--dry-run]
  --help, -h    Show this help and exit
  --dry-run     Plan widget env and config refresh; write nothing`;

export const HOMEPAGE_DEPLOY_USAGE = `Usage: homepage deploy [--instance a | --system-id homepage-a] [--skip-install] [--skip-existing | --redeploy-existing]
  --help, -h    Show this help and exit`;

export const HOMEPAGE_QUERY_USAGE = `Usage: homepage query [--instance a] [--live] [--lint] [--failing-only]
  --help, -h    Show this help and exit`;

export const HOMEPAGE_TEARDOWN_USAGE = `Usage: homepage teardown [--instance a | --system-id homepage-a] [--dry-run] [--yes] [--skip-compose-down]
  --help, -h    Show this help and exit`;

export const HOMEPAGE_HEALTH_USAGE = `Usage: homepage health [--instance a]
  --help, -h    Show this help and exit`;
