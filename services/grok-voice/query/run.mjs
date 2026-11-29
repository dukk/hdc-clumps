#!/usr/bin/env node
/**
 * Verify grok-voice end to end: LAN /healthz, each nginx-waf node (SNI + Host, cert must not be the
 * hdc-waf-default fallback), and public HTTPS with strict TLS. Read-only.
 *
 * Usage: hdc run service grok-voice query -- [--instance a | --system-id grok-voice-a] [--skip-public] [--timeout 10]
 * Exit 0 only when every non-skipped layer passes.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgvFlags } from "hdc/package/parse-argv-flags.mjs";
import { runVerify } from "../lib/grok-voice-verify.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const flags = parseArgvFlags(process.argv.slice(2));
const result = await runVerify({ clumpRoot: join(here, ".."), flags });
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exit(result.ok ? 0 : 1);
