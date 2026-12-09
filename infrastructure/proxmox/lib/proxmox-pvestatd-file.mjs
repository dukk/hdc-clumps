/**
 * Load the pvestatd drop-in. Private repo wins when the file is present there,
 * then the package example under infrastructure/proxmox/files/.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "hdc/cli/paths.mjs";
import { hdcPrivateRoot } from "hdc/cli/lib/private-repo.mjs";

import { pvestatdDropInRelFromConfig } from "./proxmox-pvestatd-maintain.mjs";

/**
 * @param {string} clumpRoot
 * @param {unknown} cfg
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ text: string | null, source: string, path: string | null }}
 */
export function loadPvestatdDropInFromDisk(clumpRoot, cfg, env = process.env) {
  const rel = pvestatdDropInRelFromConfig(cfg);
  const root = repoRoot(env);
  const privateRoot = hdcPrivateRoot(root, env);
  if (privateRoot) {
    const privatePath = join(privateRoot, rel);
    if (existsSync(privatePath)) {
      return { text: readFileSync(privatePath, "utf8"), source: "private", path: privatePath };
    }
  }
  const tail = rel.startsWith("clumps/infrastructure/proxmox/")
    ? rel.slice("clumps/infrastructure/proxmox/".length)
    : rel;
  const packagePath = join(clumpRoot, tail);
  if (existsSync(packagePath)) {
    return { text: readFileSync(packagePath, "utf8"), source: "package", path: packagePath };
  }
  return { text: null, source: "missing", path: null };
}
