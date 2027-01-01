/**
 * Pinned OctoPi image. The zip SHA-256 is the digest published on
 * https://octoprint.org/download/ for Stable OctoPi 1.1.0 and OctoPrint 2.0.3.
 * The img SHA-256 is of the single file inside that zip, measured after the zip
 * digest matched.
 */
export const OCTOPI_IMAGE = {
  version: "1.1.0",
  octoprint: "2.0.3",
  build: "1.1.0-2.0.3-20261208112840",
  url: "https://github.com/OctoPrint/OctoPi-UpToDate/releases/download/1.1.0-2.0.3-20261208112840/octopi-1.1.0-2.0.3-20261208112840.zip",
  zipName: "octopi-1.1.0-2.0.3-20261208112840.zip",
  imgName: "octopi-1.1.0-2.0.3-20261208112840.img",
  sha256: "440e94a55a71902591305400b8bcfb39a27adbd6b0e3b470e969c0c861e84191",
  imgSha256: "a8146b8f8afe537ff15e8c285bed30e708a7ebd53edbd9fc4eb747aec61101c1",
};

export const MAX_FLASH_BYTES = 256 * 1024 * 1024 * 1024;
export const DEFAULT_SIZE_TOLERANCE_BYTES = 1_000_000_000;
