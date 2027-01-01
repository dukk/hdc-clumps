/**
 * Poll a controller readback until the write is visible.
 * UniFi can accept a PUT and still return the previous object on the next read.
 */

export const DEFAULT_READBACK_DELAYS_MS = [1000, 2000, 3000, 4000, 5000];

/**
 * @param {number} ms
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Read immediately, then retry after each delay until `problem` returns "".
 * @template T
 * @param {object} opts
 * @param {() => Promise<T>} opts.read
 * @param {(value: T) => string} opts.problem
 * @param {number[]} [opts.delaysMs]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @returns {Promise<{ ok: true, value: T, error: "" } | { ok: false, value: T | null, error: string }>}
 */
export async function pollReadback(opts) {
  const delays = Array.isArray(opts.delaysMs) ? opts.delaysMs : DEFAULT_READBACK_DELAYS_MS;
  const sleep = opts.sleep ?? defaultSleep;
  /** @type {T | null} */
  let last = null;
  let error = "readback did not match";
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    last = await opts.read();
    error = opts.problem(last);
    if (!error) return { ok: true, value: last, error: "" };
  }
  return { ok: false, value: last, error };
}

/**
 * @param {{ readbackDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> }} [opts]
 */
export function readbackPollOptions(opts = {}) {
  return {
    delaysMs: opts.readbackDelaysMs,
    sleep: opts.sleep,
  };
}
