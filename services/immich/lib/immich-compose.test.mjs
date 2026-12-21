import { describe, expect, it } from "vitest";

import {
  IMMICH_PG19_UPGRADE_IMAGE,
  planImmichComposeArtifacts,
  readDatabaseServiceImage,
  renderImmichComposeYaml,
  replaceDatabaseServiceImage,
  stripImageDigest,
  toPostgresUpgradeImage,
} from "./immich-compose.mjs";
import { buildMaintainScript } from "./immich-install.mjs";

const PINNED_PG14 =
  "ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0@sha256:bcf63357191b76a916ae5eb93464d65c07511da41e3bf7a8416db519b40b1c23";
const PINNED_PG19 =
  "ghcr.io/immich-app/postgres:19-vectorchord1.5.0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function composeWithDatabaseImage(image) {
  return [
    "name: immich",
    "services:",
    "  immich-server:",
    "    image: ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}",
    "  redis:",
    "    image: docker.io/valkey/valkey:9@sha256:3add1a336a920ea54770a001ab6feb3da5fceea96a40373a3a2cd469b815f0b7",
    "  database:",
    "    container_name: immich_postgres",
    `    image: ${image}`,
    "    environment:",
    "      POSTGRES_PASSWORD: ${DB_PASSWORD}",
    "",
  ].join("\n");
}

describe("postgres upgrade image rewrite", () => {
  it("strips a digest pin", () => {
    expect(stripImageDigest(PINNED_PG19)).toBe("ghcr.io/immich-app/postgres:19-vectorchord1.5.0");
  });

  it("appends -upgrade and drops the digest", () => {
    expect(toPostgresUpgradeImage("ghcr.io/immich-app/postgres:19-vectorchord1.5.0")).toBe(
      IMMICH_PG19_UPGRADE_IMAGE,
    );
    expect(toPostgresUpgradeImage(PINNED_PG19)).toBe(IMMICH_PG19_UPGRADE_IMAGE);
    expect(toPostgresUpgradeImage(PINNED_PG14)).toBe(
      "ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0-upgrade",
    );
  });

  it("is idempotent when the image is already an upgrade tag", () => {
    expect(toPostgresUpgradeImage(IMMICH_PG19_UPGRADE_IMAGE)).toBe(IMMICH_PG19_UPGRADE_IMAGE);
    expect(toPostgresUpgradeImage(`${IMMICH_PG19_UPGRADE_IMAGE}@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`)).toBe(
      IMMICH_PG19_UPGRADE_IMAGE,
    );
  });

  it("replaces a pinned database image line and leaves redis digest alone", () => {
    const yaml = composeWithDatabaseImage(PINNED_PG19);
    const next = replaceDatabaseServiceImage(yaml, IMMICH_PG19_UPGRADE_IMAGE);
    expect(readDatabaseServiceImage(next)).toBe(IMMICH_PG19_UPGRADE_IMAGE);
    expect(next).not.toContain("@sha256:aaaaaaaa");
    expect(next).toContain(
      "docker.io/valkey/valkey:9@sha256:3add1a336a920ea54770a001ab6feb3da5fceea96a40373a3a2cd469b815f0b7",
    );
    expect(replaceDatabaseServiceImage(next, IMMICH_PG19_UPGRADE_IMAGE)).toBe(next);
  });

  it("rewrites v4 maintain compose to the upgrade image without a config field", () => {
    const yaml = composeWithDatabaseImage("ghcr.io/immich-app/postgres:19-vectorchord1.5.0");
    const rendered = renderImmichComposeYaml(yaml, { release: "v4.0.1" }, { upgradeDatabase: true });
    expect(readDatabaseServiceImage(rendered)).toBe(IMMICH_PG19_UPGRADE_IMAGE);
    expect(renderImmichComposeYaml(rendered, { release: "v4.0.1" }, { upgradeDatabase: true })).toBe(
      rendered,
    );
  });

  it("keeps the upstream non-upgrade image on fresh deploy", () => {
    const yaml = composeWithDatabaseImage("ghcr.io/immich-app/postgres:19-vectorchord1.5.0");
    const rendered = renderImmichComposeYaml(yaml, { release: "v4.0.1" }, { upgradeDatabase: false });
    expect(readDatabaseServiceImage(rendered)).toBe("ghcr.io/immich-app/postgres:19-vectorchord1.5.0");
  });

  it("honors an optional database_image override and strips its digest", () => {
    const yaml = composeWithDatabaseImage(PINNED_PG19);
    const rendered = renderImmichComposeYaml(
      yaml,
      {
        release: "v4.0.1",
        database_image: `${IMMICH_PG19_UPGRADE_IMAGE}@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc`,
      },
      { upgradeDatabase: true },
    );
    expect(readDatabaseServiceImage(rendered)).toBe(IMMICH_PG19_UPGRADE_IMAGE);
  });
});

describe("planImmichComposeArtifacts dry-run / idempotency", () => {
  it("plans v-prefixed IMMICH_VERSION and the upgrade database image", async () => {
    const composeYaml = composeWithDatabaseImage(PINNED_PG19);
    const plan = await planImmichComposeArtifacts(
      { release: "4.0.1", timezone: "UTC" },
      { compose_dir: "/opt/immich" },
      "dry-run-placeholder",
      { upgradeDatabase: true, composeYaml },
    );
    expect(plan.release_tag).toBe("v4.0.1");
    expect(plan.env_content).toContain("IMMICH_VERSION=v4.0.1");
    expect(plan.database_image).toBe(IMMICH_PG19_UPGRADE_IMAGE);
    expect(plan.compose_url).toContain("/download/v4.0.1/docker-compose.yml");

    const again = await planImmichComposeArtifacts(
      { release: "4.0.1", timezone: "UTC" },
      { compose_dir: "/opt/immich" },
      "dry-run-placeholder",
      { upgradeDatabase: true, composeYaml: plan.compose_yaml },
    );
    expect(again.compose_yaml).toBe(plan.compose_yaml);
    expect(again.database_image).toBe(plan.database_image);
    expect(again.env_content).toBe(plan.env_content);
  });

  it("writes the rewritten compose into the maintain script", async () => {
    const composeYaml = composeWithDatabaseImage(PINNED_PG19);
    const plan = await planImmichComposeArtifacts(
      { release: "v4.0.1", timezone: "UTC" },
      { compose_dir: "/opt/immich" },
      "secret",
      { upgradeDatabase: true, composeYaml },
    );
    const script = buildMaintainScript("/opt/immich", plan.env_content, {
      composeYaml: plan.compose_yaml,
    });
    expect(script).toContain("IMMICH_VERSION=v4.0.1");
    expect(script).toContain(`image: ${IMMICH_PG19_UPGRADE_IMAGE}`);
    expect(script).not.toContain(PINNED_PG19);
    expect(script).toContain("docker compose pull");
    expect(script).not.toContain("curl -fsSL 'https://github.com/immich-app/immich/releases/download/v4.0.1/docker-compose.yml'");
  });

  it("skip-upgrade maintain script does not rewrite compose", () => {
    const script = buildMaintainScript("/opt/immich", "IMMICH_VERSION=v4.0.1\n", {
      skipUpgrade: true,
      composeYaml: composeWithDatabaseImage(IMMICH_PG19_UPGRADE_IMAGE),
    });
    expect(script).not.toContain("HDCIMMICHCOMPOSE");
    expect(script).not.toContain("docker compose pull");
    expect(script).toContain("docker compose up -d");
  });
});
