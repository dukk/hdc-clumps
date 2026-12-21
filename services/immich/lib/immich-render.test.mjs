import { describe, expect, it } from "vitest";

import {
  composeFileUrl,
  envExampleUrl,
  immichVersionForEnv,
  releaseTag,
  renderImmichEnv,
} from "./immich-render.mjs";

const install = { compose_dir: "/opt/immich" };

describe("releaseTag / IMMICH_VERSION", () => {
  it("keeps a leading v on GitHub release tags", () => {
    expect(releaseTag("v4.0.1")).toBe("v4.0.1");
    expect(releaseTag("4.0.1")).toBe("v4.0.1");
    expect(releaseTag("latest")).toBe("latest");
  });

  it("renders IMMICH_VERSION with the ghcr.io v-prefixed tag", () => {
    expect(immichVersionForEnv("v4.0.1")).toBe("v4.0.1");
    expect(immichVersionForEnv("4.0.1")).toBe("v4.0.1");
    expect(immichVersionForEnv("latest")).toBeNull();

    const pinned = renderImmichEnv({ release: "v4.0.1", timezone: "UTC" }, install, "secret");
    expect(pinned).toContain("IMMICH_VERSION=v4.0.1");
    expect(pinned).not.toContain("IMMICH_VERSION=4.0.1");

    const bare = renderImmichEnv({ release: "4.0.1", timezone: "UTC" }, install, "secret");
    expect(bare).toContain("IMMICH_VERSION=v4.0.1");
  });

  it("omits IMMICH_VERSION when release is latest", () => {
    const env = renderImmichEnv({ release: "latest", timezone: "UTC" }, install, "secret");
    expect(env).not.toContain("IMMICH_VERSION=");
  });

  it("builds GitHub asset URLs with the v-prefixed tag", () => {
    expect(composeFileUrl("4.0.1")).toBe(
      "https://github.com/immich-app/immich/releases/download/v4.0.1/docker-compose.yml",
    );
    expect(composeFileUrl("v4.0.1")).toBe(
      "https://github.com/immich-app/immich/releases/download/v4.0.1/docker-compose.yml",
    );
    expect(envExampleUrl("v4.0.1")).toBe(
      "https://github.com/immich-app/immich/releases/download/v4.0.1/example.env",
    );
  });
});
