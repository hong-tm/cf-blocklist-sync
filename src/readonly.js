// Read-only network guard for the verification probe (verify_readonly.js).
//
// Two independent layers, so the probe can PROVE it wrote nothing:
// 1. readOnlyFetch wraps fetch and refuses every non-GET/HEAD request before it
//    leaves the process (throws, never forwards). Cloudflare can never be
//    allowlisted. The only exception is an explicit exact-URL POST allowlist,
//    used for the GoEdge login form (a session, not a list write).
// 2. watchWire subscribes to undici's diagnostics channel, which sees every
//    request Node's fetch actually puts on the wire, below any wrapper. The
//    probe checks that log independently of layer 1.

import dc from 'node:diagnostics_channel';

const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Canonical URL as it goes on the wire: the fragment is never sent, so it
 * must not decide a match (allowlist or wire log).
 * @param {string} url
 */
const wireHref = (url) => {
  const u = new URL(url);
  u.hash = '';
  return u.href;
};

/** @param {string} url */
const isCloudflare = (url) => new URL(url).hostname.replace(/\.$/, '').toLowerCase() === 'api.cloudflare.com';

export class ReadOnlyViolation extends Error {
  /** @param {string} method @param {string} url */
  constructor(method, url) {
    super(`read-only probe blocked ${method} ${describeUrl(url)}`);
    this.name = 'ReadOnlyViolation';
  }
}

/**
 * Host plus path, without the query string: feed URLs carry a secret there.
 * @param {string} url
 */
export function describeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return '<unparseable url>';
  }
}

/**
 * @param {string | URL | Request} input
 * @param {RequestInit} [init]
 * @returns {{method: string, url: string}}
 */
function requestOf(input, init) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const url = isRequest ? input.url : String(input);
  const method = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
  return { method, url: wireHref(url) };
}

/**
 * @typedef {{method: string, url: string}} RequestRecord
 * @typedef {{fetch: typeof fetch, forwarded: RequestRecord[], blocked: RequestRecord[]}} GuardedFetch
 */

/**
 * Wrap fetch so that only reads (plus allowlisted exact-URL POSTs) go out.
 * @param {{allowPost?: string[]}} [options]
 * @param {typeof fetch} [fetchImpl]
 * @returns {GuardedFetch}
 */
export function readOnlyFetch({ allowPost = [] } = {}, fetchImpl = fetch) {
  const allowed = new Set(allowPost.map(wireHref));
  for (const u of allowed) {
    if (isCloudflare(u)) throw new Error('Cloudflare URLs cannot be allowlisted for writes');
  }
  /** @type {RequestRecord[]} */
  const forwarded = [];
  /** @type {RequestRecord[]} */
  const blocked = [];
  /** @type {typeof fetch} */
  const guarded = async (input, init) => {
    const { method, url } = requestOf(input, init);
    const ok = READ_METHODS.has(method) || (method === 'POST' && allowed.has(url));
    if (!ok) {
      blocked.push({ method, url });
      throw new ReadOnlyViolation(method, url);
    }
    forwarded.push({ method, url });
    // A 307/308 would resend an allowed POST (and its body) to another URL.
    return fetchImpl(input, method === 'POST' ? { ...init, redirect: 'error' } : init);
  };
  return { fetch: guarded, forwarded, blocked };
}

/**
 * Record every request Node's fetch (undici) creates on the wire.
 * @returns {{requests: RequestRecord[], stop: () => void}}
 */
export function watchWire() {
  /** @type {RequestRecord[]} */
  const requests = [];
  /** @param {any} message */
  const onCreate = (message) => {
    const { request } = message;
    requests.push({ method: String(request.method).toUpperCase(), url: `${request.origin}${request.path}` });
  };
  dc.subscribe('undici:request:create', onCreate);
  return { requests, stop: () => dc.unsubscribe('undici:request:create', onCreate) };
}

/**
 * Wire requests that are neither reads nor allowlisted POSTs. Must be empty.
 * @param {RequestRecord[]} wire
 * @param {string[]} [allowPost]
 * @returns {RequestRecord[]}
 */
export function wireWrites(wire, allowPost = []) {
  const allowed = new Set(allowPost.map(wireHref));
  return wire.filter((r) => !READ_METHODS.has(r.method) && !(r.method === 'POST' && allowed.has(wireHref(r.url))));
}

/**
 * Forwarded requests with no matching wire record (same method and URL),
 * matched one-to-one. Extra wire records (redirect hops) are fine; an
 * unmatched forwarded request means the wire log is blind to it. Must be empty.
 * @param {RequestRecord[]} forwarded
 * @param {RequestRecord[]} wire
 * @returns {RequestRecord[]}
 */
export function unobserved(forwarded, wire) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  const key = (/** @type {RequestRecord} */ r) => `${r.method} ${wireHref(r.url)}`;
  for (const r of wire) seen.set(key(r), (seen.get(key(r)) ?? 0) + 1);
  return forwarded.filter((r) => {
    const n = seen.get(key(r)) ?? 0;
    if (n > 0) seen.set(key(r), n - 1);
    return n === 0;
  });
}
