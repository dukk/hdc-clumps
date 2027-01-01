#!/usr/bin/env node
/**
 * Health check for ARM.
 */
import { runServiceHealth, clumpRootFromHealthScript } from "hdc/package/service-health/run-health.mjs";

import { helpRequested, printUsage, ARM_HEALTH_USAGE } from "../lib/arm-cli.mjs";

if (helpRequested(process.argv.slice(2))) {
  printUsage(ARM_HEALTH_USAGE);
  process.exit(0);
}

const payload = await runServiceHealth({
  clumpRoot: clumpRootFromHealthScript(import.meta.url),
  packageId: "arm",
  family: "docker-qemu",
});
process.exit(payload.ok ? 0 : 1);
