/**
 * OctoPrint HTTP helpers. Secrets stay in headers or request bodies and are not logged.
 */

/**
 * @param {string} base
 * @param {string} path
 */
export function apiUrl(base, path) {
  return `${base.replace(/\/$/, "")}${path}`;
}

/**
 * @param {string} user
 * @param {string} password
 */
export function basicAuthHeader(user, password) {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

/**
 * @param {object} opts
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {string} opts.url
 * @param {string} [opts.method]
 * @param {Record<string, string>} [opts.headers]
 * @param {unknown} [opts.body]
 */
export async function octoRequest(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers = { Accept: "application/json", ...(opts.headers ?? {}) };
  /** @type {RequestInit} */
  const init = { method: opts.method ?? "GET", headers };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const response = await fetchImpl(opts.url, init);
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { ok: response.ok, status: response.status, json, text };
}

/**
 * Settings patch for OctoPrint 2.0.3 on the pinned image.
 * Serial port and baud live under printerConnection on this release.
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 */
export function settingsPatch(deployment) {
  const serial = deployment.octoprint.serial;
  return {
    printerConnection: {
      autoconnect: serial.autoconnect,
      preferred: {
        connector: "serial",
        parameters: {
          port: serial.port,
          baudrate: serial.baudrate,
        },
      },
    },
    webcam: {
      webcamEnabled: deployment.octoprint.webcam,
    },
    plugins: {
      tracking: {
        enabled: deployment.octoprint.tracking,
      },
    },
    server: {
      onlineCheck: {
        enabled: deployment.octoprint.onlineCheck,
      },
    },
  };
}

/**
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 */
export function printerProfileBody(deployment) {
  const profile = deployment.octoprint.printerProfile;
  return {
    profile: {
      id: profile.id,
      name: profile.name,
      model: profile.model,
      default: true,
      volume: profile.volume,
      heatedBed: profile.heatedBed,
      extruder: {
        count: profile.extruder.count,
        nozzleDiameter: profile.extruder.nozzleDiameter,
        offsets: [{ x: 0, y: 0 }],
      },
    },
  };
}

/**
 * Deploy HTTP plan with secrets omitted.
 * @param {ReturnType<import("./octopi-config.mjs").normalizeDeployment>} deployment
 */
export function deployApiPlan(deployment) {
  const base = `http://${deployment.host}`;
  return [
    { method: "GET", url: apiUrl(base, "/api/version") },
    { method: "POST", url: apiUrl(base, "/plugin/corewizard/acl"), note: "first admin; password in body, not logged" },
    { method: "POST", url: apiUrl(base, "/api/plugin/appkeys"), note: "generate hdc application key" },
    { method: "POST", url: apiUrl(base, "/api/printerprofiles") },
    { method: "POST", url: apiUrl(base, "/api/settings") },
    { method: "POST", url: apiUrl(base, "/setup/wizard"), body: { handled: ["corewizard"] } },
  ];
}
