#!/usr/bin/env node
/**
 * Health check for grok-voice (layered DNS / WAF / direct / guest).
 *
 * Usage: hdc run service grok-voice health -- [--instance a]
 * For a strict end-to-end check (JSON body, SNI cert per WAF node, public TLS) use `query`.
 */
import { runServiceHealth, clumpRootFromHealthScript } from "hdc/package/service-health/run-health.mjs";

const payload = await runServiceHealth({
  clumpRoot: clumpRootFromHealthScript(import.meta.url),
  packageId: "grok-voice",
  family: "docker-lxc",
});
process.exit(payload.ok ? 0 : 1);
