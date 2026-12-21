import { stderr as errout } from "node:process";

import { composeFileUrl, releaseTag, renderImmichEnv } from "./immich-render.mjs";

/** Official Immich Postgres image repository. */
export const IMMICH_POSTGRES_REPO = "ghcr.io/immich-app/postgres";

/**
 * Default database image for in-place upgrades onto Immich v4 / Postgres 19.
 * Immich documents this `-upgrade` tag; the digest must not be pinned (pull the moving tag).
 */
export const IMMICH_PG19_UPGRADE_IMAGE = `${IMMICH_POSTGRES_REPO}:19-vectorchord1.5.0-upgrade`;

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Strip a `@sha256:…` pin so a replacement image cannot leave a dangling digest.
 * @param {string} image
 */
export function stripImageDigest(image) {
  const raw = typeof image === "string" ? image.trim() : "";
  if (!raw) return "";
  const at = raw.indexOf("@");
  return (at === -1 ? raw : raw.slice(0, at)).trim();
}

/**
 * Parse `repository:tag` from a compose `image:` value (digest optional).
 * @param {string} image
 * @returns {{ repository: string; tag: string; digest: string | null }}
 */
export function parseComposeImage(image) {
  const raw = typeof image === "string" ? image.trim() : "";
  const digestMatch = raw.match(/@(sha256:[0-9a-fA-F]+)$/);
  const digest = digestMatch ? digestMatch[1] : null;
  const withoutDigest = digest ? raw.slice(0, raw.length - digestMatch[0].length) : raw;
  const slash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  if (colon > slash) {
    return {
      repository: withoutDigest.slice(0, colon),
      tag: withoutDigest.slice(colon + 1),
      digest,
    };
  }
  return { repository: withoutDigest, tag: "", digest };
}

/**
 * Convert an Immich Postgres image to its `-upgrade` sibling.
 * Leaves non-Immich images unchanged. Idempotent when already `-upgrade`.
 * Always drops `@sha256:…` so Compose does not keep the previous pin.
 * @param {string} image
 */
export function toPostgresUpgradeImage(image) {
  const parsed = parseComposeImage(image);
  if (!parsed.repository) return stripImageDigest(image);
  const isImmichPostgres =
    parsed.repository === IMMICH_POSTGRES_REPO || parsed.repository.endsWith("/immich-app/postgres");
  if (!isImmichPostgres || !parsed.tag) {
    return stripImageDigest(image);
  }
  const tag = parsed.tag.endsWith("-upgrade") ? parsed.tag : `${parsed.tag}-upgrade`;
  return `${parsed.repository}:${tag}`;
}

/**
 * Read the `database` service `image:` value from an Immich compose file.
 * @param {string} composeYaml
 * @returns {string | null}
 */
export function readDatabaseServiceImage(composeYaml) {
  const found = findDatabaseImageLine(composeYaml);
  return found ? found.image : null;
}

/**
 * @param {string} composeYaml
 * @returns {{ index: number; indent: string; quote: string; image: string } | null}
 */
function findDatabaseImageLine(composeYaml) {
  const lines = String(composeYaml ?? "").split(/\r?\n/);
  let inDatabase = false;
  let databaseIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const serviceMatch = line.match(/^(\s*)database:\s*(?:#.*)?$/);
    if (serviceMatch) {
      inDatabase = true;
      databaseIndent = serviceMatch[1].length;
      continue;
    }
    if (!inDatabase) continue;

    if (line.trim() === "" || /^\s*#/.test(line)) continue;

    const indent = (line.match(/^(\s*)/) || ["", ""])[1].length;
    if (indent <= databaseIndent) {
      inDatabase = false;
      continue;
    }

    const imageMatch = line.match(/^(\s*)image:\s*(['"]?)([^'"\s]+)\2\s*(?:#.*)?$/);
    if (imageMatch) {
      return {
        index: i,
        indent: imageMatch[1],
        quote: imageMatch[2],
        image: imageMatch[3],
      };
    }
  }
  return null;
}

/**
 * Replace the `database` service image, including any `@sha256:…` pin.
 * Idempotent when the line already equals `nextImage`.
 * @param {string} composeYaml
 * @param {string} nextImage
 */
export function replaceDatabaseServiceImage(composeYaml, nextImage) {
  const yaml = String(composeYaml ?? "");
  const target = typeof nextImage === "string" ? nextImage.trim() : "";
  if (!target) {
    throw new Error("database image replacement requires a non-empty image");
  }
  const found = findDatabaseImageLine(yaml);
  if (!found) {
    throw new Error("docker-compose.yml: database service image line not found");
  }
  if (found.image === target) {
    return yaml.endsWith("\n") || yaml === "" ? yaml : `${yaml}\n`;
  }
  const lines = yaml.split(/\r?\n/);
  const quote = found.quote || "";
  lines[found.index] = `${found.indent}image: ${quote}${target}${quote}`;
  const out = lines.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

/**
 * Optional explicit override from Immich config (`database_image` or `postgres_image`).
 * @param {Record<string, unknown>} immich
 * @returns {string | null}
 */
export function databaseImageOverrideFromConfig(immich) {
  if (!isObject(immich)) return null;
  for (const key of ["database_image", "postgres_image"]) {
    const raw = immich[key];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  return null;
}

/**
 * True when maintain should rewrite the compose database image to an `-upgrade` tag.
 * Fresh deploys keep the upstream non-upgrade image. Existing configs need no new field.
 * @param {string} release
 * @param {{ upgradeDatabase?: boolean }} [opts]
 */
export function shouldUsePostgresUpgradeImage(release, opts = {}) {
  if (opts.upgradeDatabase === false) return false;
  if (opts.upgradeDatabase === true) return true;
  const tag = releaseTag(release);
  if (tag === "latest") return true;
  const major = Number.parseInt(tag.replace(/^v/, "").split(".")[0] || "", 10);
  return Number.isFinite(major) && major >= 4;
}

/**
 * Choose the database image for a rendered compose file.
 * @param {string} composeYaml
 * @param {Record<string, unknown>} immich
 * @param {{ upgradeDatabase?: boolean }} [opts]
 */
export function resolveDatabaseImage(composeYaml, immich, opts = {}) {
  const override = databaseImageOverrideFromConfig(immich);
  if (override) return stripImageDigest(override);

  const current = readDatabaseServiceImage(composeYaml);
  if (!current) {
    throw new Error("docker-compose.yml: database service image line not found");
  }

  const release = typeof immich?.release === "string" ? immich.release : "latest";
  if (!shouldUsePostgresUpgradeImage(release, opts)) {
    return current;
  }
  return toPostgresUpgradeImage(current);
}

/**
 * Apply database-image selection to upstream compose YAML.
 * @param {string} composeYaml
 * @param {Record<string, unknown>} immich
 * @param {{ upgradeDatabase?: boolean }} [opts]
 */
export function renderImmichComposeYaml(composeYaml, immich, opts = {}) {
  const next = resolveDatabaseImage(composeYaml, immich, opts);
  const current = readDatabaseServiceImage(composeYaml);
  if (current === next) {
    const yaml = String(composeYaml ?? "");
    return yaml.endsWith("\n") || yaml === "" ? yaml : `${yaml}\n`;
  }
  return replaceDatabaseServiceImage(composeYaml, next);
}

/**
 * Fetch the official Immich docker-compose.yml for a release.
 * @param {string} release
 * @param {{ fetchImpl?: typeof fetch }} [opts]
 */
export async function fetchImmichComposeYaml(release, opts = {}) {
  const url = composeFileUrl(release);
  const fetchImpl = opts.fetchImpl ?? fetch;
  errout.write(`[hdc] immich: fetching compose from ${url} …\n`);
  const res = await fetchImpl(url);
  if (!res.ok) {
    throw new Error(`fetch compose failed: HTTP ${res.status} for ${url}`);
  }
  const text = await res.text();
  errout.write(`[hdc] immich: fetched compose (${text.length} bytes).\n`);
  return text;
}

/**
 * Plan the `.env` + compose artifacts for install or maintain (no host I/O).
 * Used by dry-run and unit tests. `dbPassword` may be a placeholder.
 * @param {Record<string, unknown>} immich
 * @param {Record<string, unknown>} install
 * @param {string} dbPassword
 * @param {{ upgradeDatabase?: boolean; composeYaml?: string; fetchImpl?: typeof fetch }} [planOpts]
 */
export async function planImmichComposeArtifacts(immich, install, dbPassword, planOpts = {}) {
  const release = typeof immich.release === "string" ? immich.release : "latest";
  const composeYaml =
    typeof planOpts.composeYaml === "string"
      ? planOpts.composeYaml
      : await fetchImmichComposeYaml(release, { fetchImpl: planOpts.fetchImpl });
  const renderedCompose = renderImmichComposeYaml(composeYaml, immich, {
    upgradeDatabase: planOpts.upgradeDatabase,
  });
  const envContent = renderImmichEnv(immich, install, dbPassword);
  return {
    release,
    release_tag: releaseTag(release),
    compose_url: composeFileUrl(release),
    database_image: readDatabaseServiceImage(renderedCompose),
    compose_yaml: renderedCompose,
    env_content: envContent,
    upgrade_database: shouldUsePostgresUpgradeImage(release, {
      upgradeDatabase: planOpts.upgradeDatabase,
    }),
  };
}
