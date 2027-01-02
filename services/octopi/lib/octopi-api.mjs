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
 * @param {Headers | { get?: Function, getSetCookie?: Function } | undefined} headers
 */
function setCookieLines(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = typeof headers.get === "function" ? headers.get("set-cookie") : "";
  return single ? [single] : [];
}

/**
 * Session cookie jar for OctoPrint CSRF. GET / sets csrf_token_P<port>.
 * @param {string} base
 * @param {typeof fetch} [fetchImpl]
 */
export function createOctoSession(base, fetchImpl = fetch) {
  /** @type {Map<string, string>} */
  const cookies = new Map();
  let csrf = "";

  function absorb(response) {
    for (const line of setCookieLines(response.headers)) {
      const pair = String(line).split(";")[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      cookies.set(name, value);
      if (name.startsWith("csrf_token")) csrf = value;
    }
  }

  function cookieHeader() {
    return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  async function refresh() {
    const response = await fetchImpl(apiUrl(base, "/"), { method: "GET", headers: { Accept: "text/html" } });
    absorb(response);
    if (typeof response.text === "function") await response.text();
    if (!csrf) throw new Error("OctoPrint did not set a csrf_token cookie");
    return csrf;
  }

  /**
   * @param {typeof fetch} urlFetch
   */
  function wrap(urlFetch) {
    return async (url, init = {}) => {
      const headers = { ...(init.headers ?? {}) };
      const cookie = cookieHeader();
      if (cookie) headers.Cookie = cookie;
      const method = String(init.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        if (!csrf) await refresh();
        headers["X-CSRF-Token"] = csrf;
      }
      const response = await urlFetch(url, { ...init, headers });
      absorb(response);
      return response;
    };
  }

  return { refresh, wrap, csrfToken: () => csrf };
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
    { method: "GET", url: apiUrl(base, "/") , note: "session cookie and csrf_token" },
    { method: "GET", url: apiUrl(base, "/api/version") },
    { method: "GET", url: apiUrl(base, "/api/settings"), note: "firstRun probe; 403 means access control is already on" },
    { method: "POST", url: apiUrl(base, "/plugin/corewizard/acl"), note: "first admin only when first-run is still open; 403/404 means already configured" },
    { method: "POST", url: apiUrl(base, "/api/login"), note: "session login as admin_user; password in body, not logged" },
    { method: "POST", url: apiUrl(base, "/api/plugin/appkeys"), note: "generate hdc application key" },
    { method: "POST", url: apiUrl(base, "/api/printerprofiles") },
    { method: "POST", url: apiUrl(base, "/api/settings") },
    { method: "POST", url: apiUrl(base, "/setup/wizard"), body: { handled: ["corewizard"] } },
  ];
}
