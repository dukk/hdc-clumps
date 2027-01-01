/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export const ARM_IMAGE = "automaticrippingmachine/automatic-ripping-machine";
export const ARM_IMAGE_TAG = "2.25.0";
export const HB_ARGS_BD =
  "-e x265 --encoder-preset slow -q 20 --vfr --all-audio -E copy --subtitle-lang-list eng --all-subtitles";
export const HB_ARGS_DVD =
  "-e x265 --encoder-preset slow -q 18 --vfr --all-audio -E copy --subtitle-lang-list eng --all-subtitles";
export const ARM_ADMIN_PASSWORD_VAULT_KEY = "HDC_ARM_ADMIN_PASSWORD";
export const ARM_MAKEMKV_PERMA_VAULT_KEY = "HDC_ARM_MAKEMKV_PERMA_KEY";
export const HANDBRAKE_WRAPPER = "/opt/hdc/bin/HandBrakeCLI";
export const MAKEMKV_WRAPPER_DIR = "/opt/hdc/bin";

/**
 * @param {Record<string, unknown>} arm
 */
export function normalizeImageTag(arm) {
  const tag = typeof arm.image_tag === "string" ? arm.image_tag.trim() : "";
  if (!tag || tag === "latest") {
    throw new Error("arm.image_tag must be a pinned tag, not latest");
  }
  return tag;
}

/**
 * @param {Record<string, unknown>} arm
 */
export function imageName(arm) {
  const image = typeof arm.image === "string" && arm.image.trim() ? arm.image.trim() : ARM_IMAGE;
  return `${image}:${normalizeImageTag(arm)}`;
}

/**
 * @param {Record<string, unknown>} arm
 */
export function hostPort(arm) {
  const p = typeof arm.host_port === "number" ? arm.host_port : Number(arm.host_port);
  if (Number.isFinite(p) && p >= 1 && p <= 65535) return Math.floor(p);
  return 8080;
}

/**
 * @param {Record<string, unknown>} arm
 */
export function adminPasswordVaultKey(arm) {
  const key =
    typeof arm.admin_password_vault_key === "string" ? arm.admin_password_vault_key.trim() : "";
  return key || ARM_ADMIN_PASSWORD_VAULT_KEY;
}

/**
 * Optional purchased MakeMKV key. Empty means the guest image fetches the beta key.
 * @param {Record<string, unknown>} arm
 */
export function makemkvPermaVaultKey(arm) {
  const key =
    typeof arm.makemkv_perma_key_vault_key === "string" ? arm.makemkv_perma_key_vault_key.trim() : "";
  return key || ARM_MAKEMKV_PERMA_VAULT_KEY;
}

/**
 * @param {Record<string, unknown>} install
 */
export function composeDir(install) {
  const dir = typeof install.compose_dir === "string" ? install.compose_dir.trim() : "";
  return dir || "/opt/arm";
}

/**
 * @param {Record<string, unknown>} install
 */
export function mediaRoot(install) {
  const dir = typeof install.media_root === "string" ? install.media_root.trim() : "";
  return dir || "/mnt/rips/arm";
}

function yamlQuote(value) {
  return JSON.stringify(String(value));
}

function boolYaml(value, fallback) {
  if (typeof value === "boolean") return value ? "true" : "false";
  return fallback ? "true" : "false";
}

/**
 * Render arm.yaml. MAKEMKV_PERMA_KEY is always empty here.
 * A purchased key, when present, is injected later on the guest and is never part of this text.
 * The beta key is never rendered: ARM's update_key.sh fetches it at rip time.
 *
 * @param {Record<string, unknown>} arm
 * @param {{ webIp?: string }} [opts]
 */
export function renderArmYaml(arm, opts = {}) {
  const cfg = isObject(arm) ? arm : {};
  const rip = typeof cfg.rip_method === "string" && cfg.rip_method.trim() ? cfg.rip_method.trim() : "mkv";
  const dest = typeof cfg.dest_ext === "string" && cfg.dest_ext.trim() ? cfg.dest_ext.trim() : "mkv";
  const hbBd = typeof cfg.hb_args_bd === "string" && cfg.hb_args_bd.trim() ? cfg.hb_args_bd.trim() : HB_ARGS_BD;
  const hbDvd =
    typeof cfg.hb_args_dvd === "string" && cfg.hb_args_dvd.trim() ? cfg.hb_args_dvd.trim() : HB_ARGS_DVD;
  const max =
    typeof cfg.max_concurrent_transcodes === "number"
      ? cfg.max_concurrent_transcodes
      : Number(cfg.max_concurrent_transcodes);
  const concurrent = Number.isFinite(max) && max >= 0 ? Math.floor(max) : 1;
  const webIp = typeof opts.webIp === "string" && opts.webIp.trim() ? opts.webIp.trim() : "x.x.x.x";
  const port = hostPort(cfg);
  const lines = [
    "# Rendered by hdc arm deploy. Do not put MakeMKV keys in this file from hdc.",
    'ARM_NAME: "arm"',
    `SKIP_TRANSCODE: ${boolYaml(cfg.skip_transcode, false)}`,
    "VIDEOTYPE: \"auto\"",
    "MINLENGTH: \"600\"",
    "MAXLENGTH: \"99999\"",
    "MANUAL_WAIT: true",
    "MANUAL_WAIT_TIME: 60",
    "ALLOW_DUPLICATES: false",
    `MAX_CONCURRENT_TRANSCODES: ${concurrent}`,
    "DISABLE_LOGIN: false",
    `WEBSERVER_IP: ${webIp}`,
    `WEBSERVER_PORT: ${port}`,
    'RAW_PATH: "/home/arm/media/raw/"',
    'TRANSCODE_PATH: "/home/arm/media/transcode/"',
    'COMPLETED_PATH: "/home/arm/media/completed/"',
    'LOGPATH: "/home/arm/logs/"',
    'DBFILE: "/home/arm/db/arm.db"',
    'INSTALLPATH: "/opt/arm/"',
    'MAKEMKV_PERMA_KEY: ""',
    `RIPMETHOD: ${yamlQuote(rip)}`,
    'MKV_ARGS: ""',
    `DELRAWFILES: ${boolYaml(cfg.del_raw_files, false)}`,
    `DEST_EXT: ${dest}`,
    `HANDBRAKE_CLI: ${HANDBRAKE_WRAPPER}`,
    `HANDBRAKE_LOCAL: ${HANDBRAKE_WRAPPER}`,
    `MAINFEATURE: ${boolYaml(cfg.main_feature, false)}`,
    `HB_ARGS_DVD: ${yamlQuote(hbDvd)}`,
    `HB_ARGS_BD: ${yamlQuote(hbBd)}`,
    "AUTO_EJECT: true",
    "LOGLEVEL: \"INFO\"",
    "",
  ];
  return lines.join("\n");
}

/**
 * HandBrake wrapper. Refuses to start when the output path already exists.
 * Catches -o PATH, -oPATH, --output PATH, and --output=PATH.
 * ARM has no config flag for this: HandBrakeCLI overwrites, and check_for_dupe_folder
 * only suffixes the job folder when ALLOW_DUPLICATES is on.
 */
export function renderHandbrakeWrapper() {
  return `#!/bin/bash
set -euo pipefail
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ] || [ "$prev" = "--output" ]; then
    out="$arg"
  elif [[ "$arg" == --output=* ]]; then
    out="\${arg#--output=}"
  elif [[ "$arg" == -o?* ]]; then
    out="\${arg#-o}"
  fi
  prev="$arg"
done
if [ -n "$out" ] && [ -e "$out" ]; then
  echo "hdc: refusing to overwrite existing HandBrake output: $out" >&2
  exit 1
fi
exec /usr/bin/HandBrakeCLI "$@"
`;
}

/**
 * MakeMKV wrapper. The mkv/backup output directory is the last argument.
 * A non-empty existing directory fails the job instead of mixing or replacing files.
 */
export function renderMakemkvWrapper() {
  return `#!/bin/bash
set -euo pipefail
mode=""
for arg in "$@"; do
  case "$arg" in
    mkv|backup) mode="$arg" ;;
  esac
done
if [ "$mode" = "mkv" ] || [ "$mode" = "backup" ]; then
  out="\${@: -1}"
  if [ -d "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null || true)" ]; then
    echo "hdc: refusing to write MakeMKV output into non-empty directory: $out" >&2
    exit 1
  fi
fi
real=""
for candidate in /usr/bin/makemkvcon /usr/local/bin/makemkvcon; do
  if [ -x "$candidate" ]; then
    real="$candidate"
    break
  fi
done
if [ -z "$real" ]; then
  echo "hdc: makemkvcon not found" >&2
  exit 1
fi
exec "$real" "$@"
`;
}

/**
 * @param {Record<string, unknown>} arm
 * @param {Record<string, unknown>} install
 * @param {{ guestIp: string }} opts
 */
export function renderComposeYaml(arm, install, opts) {
  const cfg = isObject(arm) ? arm : {};
  const inst = isObject(install) ? install : {};
  const dir = composeDir(inst);
  const media = mediaRoot(inst);
  const ip = opts.guestIp;
  const port = hostPort(cfg);
  const tz = typeof cfg.timezone === "string" && cfg.timezone.trim() ? cfg.timezone.trim() : "America/Chicago";
  return `services:
  arm:
    image: ${imageName(cfg)}
    container_name: automatic-ripping-machine
    privileged: true
    restart: unless-stopped
    ports:
      - "${ip}:${port}:8080"
    environment:
      TZ: ${tz}
      ARM_UID: "1000"
      ARM_GID: "1000"
    devices:
      - /dev/sr0:/dev/sr0
    volumes:
      - ${dir}/home:/home/arm
      - ${dir}/home/music:/home/arm/music
      - ${dir}/home/logs:/home/arm/logs
      - ${dir}/config:/etc/arm/config
      - ${media}/raw:/home/arm/media/raw
      - ${media}/transcode:/home/arm/media/transcode
      - ${media}/completed:/home/arm/media/completed
      - ${dir}/bin:${MAKEMKV_WRAPPER_DIR}:ro
    entrypoint: ["/opt/hdc/bin/arm-entrypoint.sh"]
`;
}

/**
 * Puts the no-overwrite wrappers ahead of the image PATH, then starts ARM.
 */
export function renderEntrypoint() {
  return `#!/bin/bash
set -euo pipefail
export PATH="/opt/hdc/bin:\${PATH}"
exec /sbin/my_init
`;
}

/**
 * @param {string} guestIp
 * @param {Record<string, unknown>} arm
 */
export function resolveWebUrl(guestIp, arm) {
  return `http://${guestIp}:${hostPort(arm)}/`;
}
