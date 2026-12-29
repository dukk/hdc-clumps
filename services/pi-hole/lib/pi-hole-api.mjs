/**
 * Pi-hole v6 REST client.
 *
 * Documented endpoints (FTL OpenAPI, served at /api/docs):
 *   POST   /api/auth
 *   DELETE /api/auth
 *   GET    /api/groups
 *   POST   /api/groups
 *   PUT    /api/groups/{name}
 *   DELETE /api/groups/{name}
 *   GET    /api/lists
 *   POST   /api/lists?type=allow|block
 *   PUT    /api/lists/{list}?type=allow|block
 *   DELETE /api/lists/{list}?type=allow|block
 *   GET    /api/clients
 *   POST   /api/clients
 *   PUT    /api/clients/{client}
 *   DELETE /api/clients/{client}
 *   POST   /api/action/gravity
 *
 * Session id is sent as the X-FTL-SID header. Passwords, app passwords, and
 * session ids are never included in thrown messages.
 */

const SECRET_KEYS = new Set(["password", "sid", "csrf", "session"]);

/**
 * @param {unknown} value
 * @param {string[]} secrets
 * @returns {unknown}
 */
export function redactSecrets(value, secrets) {
  const needles = secrets.filter((s) => typeof s === "string" && s.length > 0);
  if (typeof value === "string") {
    let out = value;
    for (const secret of needles) {
      if (secret) out = out.split(secret).join("[redacted]");
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, needles));
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.has(key)) {
        out[key] = "[redacted]";
      } else {
        out[key] = redactSecrets(item, needles);
      }
    }
    return out;
  }
  return value;
}

/**
 * @param {unknown} err
 * @param {string[]} secrets
 */
export function safeErrorMessage(err, secrets) {
  const raw = err instanceof Error ? err.message : String(err ?? "error");
  return String(redactSecrets(raw, secrets));
}

/**
 * @param {string} baseUrl
 */
export function normalizeApiBase(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Pi-hole API base URL is required");
  return trimmed;
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.password
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(line: string) => void} [opts.log]
 * @param {string} [opts.label]
 */
export function createPiHoleApi(opts) {
  const baseUrl = normalizeApiBase(opts.baseUrl);
  const password = String(opts.password ?? "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? (() => {});
  const label = opts.label ?? "pi-hole";
  /** @type {string | null} */
  let sid = null;
  const secrets = () => [password, sid].filter(Boolean);

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ body?: unknown, auth?: boolean, timeoutMs?: number }} [req]
   */
  async function request(method, path, req = {}) {
    const url = `${baseUrl}${path}`;
    /** @type {Record<string, string>} */
    const headers = { Accept: "application/json" };
    if (req.body !== undefined) headers["Content-Type"] = "application/json";
    if (req.auth !== false && sid) headers["X-FTL-SID"] = sid;
    log(`${label}: ${method} ${path.split("?")[0]}`);
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: AbortSignal.timeout(req.timeoutMs ?? 15000),
      });
    } catch (e) {
      throw new Error(`${label}: ${method} ${path.split("?")[0]} failed: ${safeErrorMessage(e, secrets())}`);
    }
    const text = await res.text();
    /** @type {unknown} */
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const safe = redactSecrets(data, secrets());
      const detail =
        safe && typeof safe === "object" && !Array.isArray(safe) && "error" in safe
          ? JSON.stringify(/** @type {Record<string, unknown>} */ (safe).error)
          : typeof safe === "string"
            ? safe.slice(0, 180)
            : `HTTP ${res.status}`;
      throw new Error(
        `${label}: ${method} ${path.split("?")[0]} failed (HTTP ${res.status}): ${String(redactSecrets(detail, secrets()))}`,
      );
    }
    return { status: res.status, data, text };
  }

  async function login() {
    if (!password) throw new Error(`${label}: Pi-hole password is required for the v6 API`);
    const result = await request("POST", "/api/auth", {
      auth: false,
      body: { password },
    });
    const session =
      result.data && typeof result.data === "object" && !Array.isArray(result.data)
        ? /** @type {Record<string, unknown>} */ (result.data).session
        : null;
    const sess = session && typeof session === "object" && !Array.isArray(session)
      ? /** @type {Record<string, unknown>} */ (session)
      : null;
    if (!sess || sess.valid !== true) {
      throw new Error(`${label}: Pi-hole API authentication failed`);
    }
    if (typeof sess.sid === "string" && sess.sid) {
      sid = sess.sid;
    } else {
      // No password configured on the instance: docs say a SID may be absent.
      sid = null;
    }
    log(`${label}: API session opened`);
  }

  async function logout() {
    if (!sid) return;
    const closing = sid;
    sid = null;
    try {
      await fetchImpl(`${baseUrl}/api/auth`, {
        method: "DELETE",
        headers: { Accept: "application/json", "X-FTL-SID": closing },
        signal: AbortSignal.timeout(8000),
      });
      log(`${label}: API session closed`);
    } catch (e) {
      log(`${label}: API session close failed: ${safeErrorMessage(e, [password, closing])}`);
    }
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withSession(fn) {
    await login();
    try {
      return await fn();
    } finally {
      await logout();
    }
  }

  async function getGroups() {
    const result = await request("GET", "/api/groups");
    const groups = result.data && typeof result.data === "object" ? /** @type {any} */ (result.data).groups : null;
    if (!Array.isArray(groups)) throw new Error(`${label}: GET /api/groups returned no groups array`);
    return groups;
  }

  async function getLists() {
    const result = await request("GET", "/api/lists");
    const lists = result.data && typeof result.data === "object" ? /** @type {any} */ (result.data).lists : null;
    if (!Array.isArray(lists)) throw new Error(`${label}: GET /api/lists returned no lists array`);
    return lists;
  }

  async function getClients() {
    const result = await request("GET", "/api/clients");
    const clients = result.data && typeof result.data === "object" ? /** @type {any} */ (result.data).clients : null;
    if (!Array.isArray(clients)) throw new Error(`${label}: GET /api/clients returned no clients array`);
    return clients;
  }

  /**
   * @param {Record<string, unknown>} body
   */
  async function createGroup(body) {
    await request("POST", "/api/groups", { body });
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} body
   */
  async function replaceGroup(name, body) {
    await request("PUT", `/api/groups/${encodeURIComponent(name)}`, { body });
  }

  /**
   * @param {string} name
   */
  async function deleteGroup(name) {
    await request("DELETE", `/api/groups/${encodeURIComponent(name)}`);
  }

  /**
   * @param {"allow" | "block"} type
   * @param {Record<string, unknown>} body
   */
  async function createList(type, body) {
    await request("POST", `/api/lists?type=${encodeURIComponent(type)}`, { body });
  }

  /**
   * @param {string} address
   * @param {"allow" | "block"} type
   * @param {Record<string, unknown>} body
   */
  async function replaceList(address, type, body) {
    await request("PUT", `/api/lists/${encodeURIComponent(address)}?type=${encodeURIComponent(type)}`, { body });
  }

  /**
   * @param {string} address
   * @param {"allow" | "block"} type
   */
  async function deleteList(address, type) {
    await request("DELETE", `/api/lists/${encodeURIComponent(address)}?type=${encodeURIComponent(type)}`);
  }

  /**
   * @param {Record<string, unknown>} body
   */
  async function createClient(body) {
    await request("POST", "/api/clients", { body });
  }

  /**
   * @param {string} client
   * @param {Record<string, unknown>} body
   */
  async function replaceClient(client, body) {
    await request("PUT", `/api/clients/${encodeURIComponent(client)}`, { body });
  }

  /**
   * @param {string} client
   */
  async function deleteClient(client) {
    await request("DELETE", `/api/clients/${encodeURIComponent(client)}`);
  }

  async function updateGravity() {
    const result = await request("POST", "/api/action/gravity", { timeoutMs: 300000 });
    return { ok: true, status: result.status };
  }

  return {
    baseUrl,
    withSession,
    login,
    logout,
    getGroups,
    getLists,
    getClients,
    createGroup,
    replaceGroup,
    deleteGroup,
    createList,
    replaceList,
    deleteList,
    createClient,
    replaceClient,
    deleteClient,
    updateGravity,
    secrets,
  };
}
