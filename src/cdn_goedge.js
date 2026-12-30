// GoEdge (EdgeAdmin v1.x) sync — session-based (no API key), every POST guarded by a single-use CSRF token.
// Protocol, verified live against this build, 2026-09:
// - GET /csrf/token -> {"code":200,"data":{"token":...}}
// - Login: POST / form-urlencoded with token (from window.X_VIEW_DATA on the login page), username,
//   password = MD5 hex (plaintext is rejected), otp_code, remember=on, csrfToken.
// - Session cookie name is build-specific: capture it from Set-Cookie, never hardcode.
// - Authenticated requests need a browser-like User-Agent, else a bare 403.
// - Export: GET /servers/iplists/exportData?listId=N&format=txt -> lines `value,expiredAt,type,eventLevel,reason`
//   (camelCase `listId` here, unlike upstream `list_id`).
// - Import: multipart POST /servers/iplists/import (listId, csrfToken, *.txt file) -> {"code":200,"data":{"count":N,"countIgnore":M}};
//   entries are written `value,<expiredAt>` in unix seconds (a bare IP = permanent).
// - Two global lists (v4/v6) routed by family, batches of 500; a failed batch re-exports + re-diffs, then retries once.

import { createHash } from 'node:crypto';
import { normalizeCfItem } from './ip.js';
import { ACCEPT_ENCODING, FETCH_TIMEOUT_MS, PUSH_TIMEOUT_MS, discardBody, timedOut, trimTrailingSlash } from './http.js';
import { computeToAdd } from './diff.js';

const IMPORT_BATCH = 500;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

/**
 * @typedef {{baseUrl: string, username: string, password: string, v4ListId: string, v6ListId: string}} GoedgeCfg
 */

/**
 * @typedef {{ok: boolean, added: number, existing: number, error?: string}} GoedgeResult
 */

/**
 * MD5 hex — the panel's LoginAdmin compares against the stored MD5 hash.
 * @param {string} s
 * @returns {string}
 */
export function md5hex(s) {
  return createHash('md5').update(s, 'utf-8').digest('hex');
}

/**
 * Extract the window.X_VIEW_DATA JSON object from an SPA shell page.
 * @param {string} html
 * @returns {Record<string, any> | null}
 */
export function parseXViewData(html) {
  const m = html.match(/window\.X_VIEW_DATA = (.*);/m);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/**
 * Fetch a single-use CSRF token from /csrf/token (GET, read timeout).
 * Does not catch: errors propagate to the caller's handler, as before.
 * @param {string} base - base URL with the trailing slash already stripped
 * @param {{'User-Agent': string, 'Accept-Encoding': string, Cookie?: string}} headers
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{res: Response, data: {code?: number, data?: {token?: string}} | null, token: string | null | undefined}>}
 */
async function fetchCsrfToken(base, headers, fetchImpl) {
  const res = await fetchImpl(`${base}/csrf/token`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = /** @type {{code?: number, data?: {token?: string}} | null} */ (await res.json().catch(() => null));
  const token = data && data.data && data.data.token;
  return { res, data, token };
}

/**
 * Fetch the login page shell (GET /, read timeout).
 * @param {string} base - base URL with the trailing slash already stripped
 * @param {{'User-Agent': string, 'Accept-Encoding': string}} headers
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Response>}
 */
async function fetchLoginPage(base, headers, fetchImpl) {
  return fetchImpl(`${base}/`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

/**
 * First name=value pair of the Set-Cookie header ('' when absent), plus the
 * index of '=' (-1 when missing); login validates eq >= 1.
 * @param {Headers} headers
 * @returns {{firstPair: string, eq: number}}
 */
function firstCookiePair(headers) {
  const cookieHeader = (headers && headers.get('set-cookie')) || '';
  const firstPair = cookieHeader.split(';')[0].trim();
  return { firstPair, eq: firstPair.indexOf('=') };
}

/**
 * @typedef {{cookie: string}} GoedgeSession
 */

/**
 * @typedef {{session: GoedgeSession, lists: [Set<string> | null, Set<string> | null]}} GoedgePrefetch
 */

/**
 * Log in to the panel. Captures the session cookie generically from the
 * login response (the cookie name differs between builds).
 * @param {GoedgeCfg} cfg
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<GoedgeSession | null>}
 */
export async function goedgeLogin(cfg, fetchImpl = fetch) {
  const base = trimTrailingSlash(cfg.baseUrl);
  const baseHeaders = { 'User-Agent': UA, 'Accept-Encoding': ACCEPT_ENCODING };

  try {
    // Both GET /csrf/token and GET / are stateless and independent; overlap them.
    const [csrfOutcome, pageOutcome] = await Promise.allSettled([
      fetchCsrfToken(base, baseHeaders, fetchImpl),
      fetchLoginPage(base, baseHeaders, fetchImpl),
    ]);
    if (csrfOutcome.status === 'rejected') {
      if (pageOutcome.status === 'fulfilled') discardBody(pageOutcome.value);
      throw csrfOutcome.reason;
    }
    const { res: csrfRes, data: csrfData, token: csrfToken } = csrfOutcome.value;
    if (!csrfRes.ok || !csrfToken) {
      if (pageOutcome.status === 'fulfilled') discardBody(pageOutcome.value);
      console.error(`[ERROR] goedge /csrf/token HTTP ${csrfRes.status}: ${JSON.stringify(csrfData)}`);
      return null;
    }
    if (pageOutcome.status === 'rejected') {
      throw pageOutcome.reason;
    }

    const pageRes = pageOutcome.value;
    const pageData = parseXViewData(await pageRes.text());
    const pageToken = pageData && pageData.token;
    if (!pageRes.ok || !pageToken) {
      console.error(`[ERROR] goedge login page HTTP ${pageRes.status}`);
      return null;
    }

    const form = new URLSearchParams();
    form.set('token', pageToken);
    form.set('username', cfg.username);
    form.set('password', md5hex(cfg.password));
    form.set('otp_code', '');
    form.set('remember', 'on');
    form.set('csrfToken', csrfToken);
    const loginRes = await fetchImpl(`${base}/`, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    const loginData = /** @type {{code?: number} | null} */ (await loginRes.json().catch(() => null));
    const { firstPair, eq } = firstCookiePair(loginRes.headers);
    if (!loginRes.ok || !loginData || loginData.code !== 200 || eq < 1) {
      console.error(`[ERROR] goedge login HTTP ${loginRes.status}: ${JSON.stringify(loginData)}`);
      return null;
    }
    console.log(`[INFO] goedge: logged in as ${cfg.username}`);
    return { cookie: firstPair };
  } catch (e) {
    console.error(`[ERROR] goedge login: ${timedOut(e) ? 'timeout' : e.message}`);
    return null;
  }
}

/**
 * @param {GoedgeCfg} cfg
 * @param {GoedgeSession} session
 * @param {string} path - e.g. /servers/iplists/exportData?listId=4&format=txt
 * @param {typeof fetch} fetchImpl
 */
async function goedgeFetch(cfg, session, path, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${trimTrailingSlash(cfg.baseUrl)}${path}`, {
      headers: { 'User-Agent': UA, 'Accept-Encoding': ACCEPT_ENCODING, Cookie: session.cookie },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(`[ERROR] goedge GET ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
      return null;
    }
    return res;
  } catch (e) {
    console.error(`[ERROR] goedge GET ${path}: ${timedOut(e) ? 'timeout' : e.message}`);
    return null;
  }
}

/**
 * Export one IP list; returns the set of normalized entries in it.
 * @param {GoedgeCfg} cfg
 * @param {GoedgeSession} session
 * @param {string} listId
 * @param {typeof fetch} fetchImpl
 * @param {number} [nowMs] - clock injection for deterministic tests
 * @returns {Promise<Set<string> | null>}
 */
export async function goedgeExportList(cfg, session, listId, fetchImpl = fetch, nowMs = Date.now()) {
  const res = await goedgeFetch(cfg, session, `/servers/iplists/exportData?listId=${listId}&format=txt`, fetchImpl);
  if (res === null) return null;
  let text;
  try {
    text = await res.text();
  } catch (e) {
    console.error(`[ERROR] goedge export of list ${listId}: ${timedOut(e) ? 'timeout' : e.message}`);
    return null;
  }
  // An expired session can answer 200 with a login page or a JSON error. Reading
  // that as an empty list would re-import everything.
  if (/^\s*[<{]/.test(text)) {
    console.error(`[ERROR] goedge export of list ${listId}: response is not a list export`);
    return null;
  }
  const set = new Set();
  const nowSec = Math.floor(nowMs / 1000);
  const len = text.length;
  let nextComma = text.indexOf(',');
  let pos = 0;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    let end = nl === -1 ? len : nl;
    if (end > pos && text.charCodeAt(end - 1) === 13) end -= 1;
    const nextPos = nl === -1 ? len : nl + 1;
    if (end > pos) {
      if (nextComma !== -1 && nextComma < pos) {
        nextComma = text.indexOf(',', pos);
      }
      const c1 = nextComma !== -1 && nextComma < end ? nextComma : -1;
      let field0End = end;
      let expired = false;
      if (c1 !== -1) {
        field0End = c1;
        const c2raw = text.indexOf(',', c1 + 1);
        nextComma = c2raw;
        const expStart = c1 + 1;
        const expEnd = c2raw !== -1 && c2raw < end ? c2raw : end;
        if (expEnd > expStart && !(expEnd === expStart + 1 && text.charCodeAt(expStart) === 48)) {
          // Entries carry an expiry (unix seconds, 0 = never). An expired entry is
          // dead weight: count it as absent so the sync re-adds it with a fresh
          // expiry instead of trusting a dead entry as coverage. Harmless if the
          // panel already filters expired entries out of the export.
          const expiredAt = Number(text.slice(expStart, expEnd));
          if (Number.isFinite(expiredAt) && expiredAt > 0 && expiredAt < nowSec) {
            expired = true;
          }
        }
      }
      if (!expired && field0End > pos) {
        const norm = normalizeCfItem(text.slice(pos, field0End));
        if (norm !== null) set.add(norm);
      }
    }
    pos = nextPos;
  }
  return set;
}

/**
 * Unix seconds one calendar year after `nowMs`. GoEdge stores list items with
 * `expiredAt` as unix seconds (0 = never); new entries are stamped with this
 * so they expire a year after import instead of living forever.
 * @param {number} [nowMs]
 * @returns {number}
 */
export function oneYearExpiry(nowMs = Date.now()) {
  const d = new Date(nowMs);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return Math.floor(d.getTime() / 1000);
}

/**
 * Import one batch of entries into an IP list (multipart upload).
 * @param {GoedgeCfg} cfg
 * @param {GoedgeSession} session
 * @param {string} listId
 * @param {string[]} entries
 * @param {number} expiredAt - unix seconds stamped onto every entry
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ok: boolean, landed: number}>} landed = count − countIgnore
 */
async function goedgeImportBatch(cfg, session, listId, entries, expiredAt, fetchImpl = fetch) {
  const base = trimTrailingSlash(cfg.baseUrl);
  const authHeaders = { 'User-Agent': UA, 'Accept-Encoding': ACCEPT_ENCODING, Cookie: session.cookie };
  try {
    const { res: tokenRes, token: csrfToken } = await fetchCsrfToken(base, authHeaders, fetchImpl);
    if (!tokenRes.ok || !csrfToken) {
      console.error(`[ERROR] goedge /csrf/token (import) HTTP ${tokenRes.status}`);
      return { ok: false, landed: 0 };
    }

    const fd = new FormData();
    fd.append('listId', listId);
    fd.append('csrfToken', csrfToken);
    const suffix = `,${expiredAt}\n`;
    const body = entries.length > 0 ? `${entries.join(suffix)}${suffix}` : '\n';
    fd.append('file', new Blob([body], { type: 'text/plain' }), 'blocklist-sync.txt');
    const res = await fetchImpl(`${base}/servers/iplists/import`, {
      method: 'POST',
      headers: authHeaders,
      body: fd,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    const data = /** @type {{code?: number, data?: {count?: number, countIgnore?: number}} | null} */ (await res.json().catch(() => null));
    if (res.ok && data && data.code === 200) {
      const { count = 0, countIgnore = 0 } = data.data || {};
      if (countIgnore > 0) console.warn(`[WARN] goedge import: ${countIgnore} lines ignored by the panel`);
      return { ok: true, landed: count - countIgnore };
    }
    console.error(`[ERROR] goedge import HTTP ${res.status}: ${JSON.stringify(data)}`);
    return { ok: false, landed: 0 };
  } catch (e) {
    console.error(`[ERROR] goedge import: ${timedOut(e) ? 'timeout' : e.message}`);
    return { ok: false, landed: 0 };
  }
}

/**
 * True for normalized IPv6 entries (contain ':').
 * @param {string} entry
 * @returns {boolean}
 */
function isV6(entry) {
  return entry.includes(':');
}

/**
 * Import entries into one list with batched uploads. A failed batch may
 * have been partially applied, so we re-export and re-diff before
 * continuing; if nothing landed we retry the same batch once, then give
 * up on this list (the next daily run picks the rest back up — the diff
 * is recomputed from a fresh export every time).
 * @param {GoedgeCfg} cfg
 * @param {GoedgeSession} session
 * @param {string} listId
 * @param {string[]} toAdd
 * @param {number} expiredAt - unix seconds stamped onto every entry
 * @param {typeof fetch} fetchImpl
 * @param {number} nowMs - clock injection; expired re-exports skip dead entries
 * @returns {Promise<number>} number of entries confirmed added
 */
async function importIntoList(cfg, session, listId, toAdd, expiredAt, fetchImpl = fetch, nowMs = Date.now()) {
  let pending = toAdd;
  let offset = 0;
  let added = 0;
  while (offset < pending.length) {
    const batch = pending.slice(offset, offset + IMPORT_BATCH);
    const first = await goedgeImportBatch(cfg, session, listId, batch, expiredAt, fetchImpl);
    if (first.ok) {
      added += first.landed;
      offset += batch.length;
      continue;
    }
    const existing = await goedgeExportList(cfg, session, listId, fetchImpl, nowMs);
    if (existing === null) break;
    const remainingCount = pending.length - offset;
    /** @type {string[]} */
    const remaining = [];
    for (let i = offset; i < pending.length; i++) {
      if (!existing.has(pending[i])) remaining.push(pending[i]);
    }
    if (remaining.length < remainingCount) {
      // Part of the batch was applied: count it and continue with the rest.
      added += remainingCount - remaining.length;
      pending = remaining;
      offset = 0;
      continue;
    }
    // Nothing landed: retry the same batch once.
    const retry = await goedgeImportBatch(cfg, session, listId, batch, expiredAt, fetchImpl);
    if (!retry.ok) break;
    added += retry.landed;
    offset += batch.length;
  }
  return added;
}

/**
 * Read-only GoEdge prefetch: log in and export both v4 and v6 lists concurrently.
 * Returns null if login fails; individual list slots are null if that export fails.
 * @param {GoedgeCfg} cfg
 * @param {typeof fetch} [fetchImpl]
 * @param {number} [nowMs] - clock injection for deterministic tests
 * @returns {Promise<GoedgePrefetch | null>}
 */
export async function prefetchGoedge(cfg, fetchImpl = fetch, nowMs = Date.now()) {
  const session = await goedgeLogin(cfg, fetchImpl);
  if (session === null) return null;
  const [v4, v6] = await Promise.all([
    goedgeExportList(cfg, session, cfg.v4ListId, fetchImpl, nowMs),
    goedgeExportList(cfg, session, cfg.v6ListId, fetchImpl, nowMs),
  ]);
  return { session, lists: [v4, v6] };
}

/**
 * Sync the two goedge blacklists against a reference set (the Cloudflare
 * list). IPv4 entries go to the v4 list, IPv6 to the v6 list. Add-only.
 * @param {GoedgeCfg} cfg
 * @param {Set<string>} cfSet - normalized entries the CDN should also have
 * @param {typeof fetch} [fetchImpl]
 * @param {number} [nowMs] - clock injection for deterministic tests
 * @param {GoedgePrefetch | null} [prefetched] - optional prefetched login+exports (null means login already failed)
 * @returns {Promise<GoedgeResult>}
 */
export async function syncGoedge(cfg, cfSet, fetchImpl = fetch, nowMs = Date.now(), prefetched = undefined) {
  const expiredAt = oneYearExpiry(nowMs);
  const state = prefetched === undefined ? await prefetchGoedge(cfg, fetchImpl, nowMs) : prefetched;
  if (state === null) return { ok: false, added: 0, existing: 0, error: 'login failed' };

  const { session, lists } = state;
  let ok = true;
  let added = 0;
  let existing = 0;

  /** @type {string[]} */
  const v4Wanted = [];
  /** @type {string[]} */
  const v6Wanted = [];
  for (const e of cfSet) {
    if (isV6(e)) v6Wanted.push(e);
    else v4Wanted.push(e);
  }

  /** @type {[string, string[], Set<string> | null][]} */
  const targets = [
    [cfg.v4ListId, v4Wanted, lists[0]],
    [cfg.v6ListId, v6Wanted, lists[1]],
  ];

  // Imports stay strictly sequential (v4 then v6) so single-use CSRF tokens and
  // panel writes never contend.
  for (const [listId, wanted, cur] of targets) {
    if (cur === null) {
      ok = false;
      continue;
    }
    existing += cur.size;
    const toAdd = computeToAdd(wanted, cur);
    console.log(`[INFO] goedge list ${listId}: existing=${cur.size} missing=${toAdd.length} (wanted: ${wanted.length})`);
    if (toAdd.length > 0) {
      const n = await importIntoList(cfg, session, listId, toAdd, expiredAt, fetchImpl, nowMs);
      added += n;
      if (n < toAdd.length) ok = false;
    }
  }

  if (ok) console.log(`[SUCCESS] goedge: added ${added} entries total (existing: ${existing})`);
  return { ok, added, existing };
}
