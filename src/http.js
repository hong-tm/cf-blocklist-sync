// Shared HTTP policy: one place for the read/write timeout budget, common
// transport headers, safe unread body disposal, and timeout classification.

export const FETCH_TIMEOUT_MS = 30_000; // reads
export const PUSH_TIMEOUT_MS = 60_000; // writes
export const ACCEPT_ENCODING = 'br, gzip, deflate';

/** @param {{name: string, message?: string}} e */
export const timedOut = (e) => e.name === 'AbortError' || e.name === 'TimeoutError';

/**
 * Safely cancel an unread response body so keep-alive sockets are not stalled.
 * Safe on null/undefined or minimal Response stubs lacking `.body`.
 * @param {{body?: {cancel?: () => unknown} | null} | null | undefined} res
 */
export function discardBody(res) {
  try {
    const p = res?.body?.cancel?.();
    if (p && typeof (/** @type {{catch?: unknown}} */ (p)).catch === 'function') {
      /** @type {Promise<unknown>} */ (p).catch(() => {});
    }
  } catch {
    // Best-effort disposal: ignore stub or already-closed stream errors.
  }
}

/**
 * Base URL with one trailing slash stripped (panel base URLs may or may not include it).
 * @param {string} url
 * @returns {string}
 */
export const trimTrailingSlash = (url) => url.replace(/\/$/, '');
