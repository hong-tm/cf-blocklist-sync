// Read-only dry run of one sync: every read the real run does (feeds,
// Cloudflare list, cdnfly config, GoEdge exports), the same diffs, and no
// write call at all. The caller wraps fetchImpl in readOnlyFetch (src/readonly.js)
// so a write would be refused even if one were added here by mistake.

import { fetchFeed, mergeFeeds } from './feed.js';
import { computeToAdd } from './diff.js';
import { fetchCfItems, MAX_ITEMS } from './cloudflare.js';
import { fetchCdnflyWafConfig, cdnflyBlackSet } from './cdn_cdnfly.js';
import { goedgeLogin, goedgeExportList } from './cdn_goedge.js';
import { dropPrivateEntries, mirrorSetOf } from './main.js';
import { trimTrailingSlash } from './http.js';
import { readOnlyFetch, watchWire, wireWrites, unobserved, describeUrl } from './readonly.js';

/** @typedef {import('./config.js').Config} Config */

/**
 * Per target: counts when the read worked, null when it failed, 'disabled'
 * when the CDN is not configured. toAdd is what a real run would write, or
 * null when the real run would abort before that step (no feed entries, or
 * no Cloudflare read): the reads still run, but there is no plan to show.
 * @typedef {{
 *   ok: boolean,
 *   feeds: Array<{host: string, ok: boolean, entries: number}>,
 *   feedEntries: number,
 *   privateDropped: number,
 *   cloudflare: {total: number, toAdd: number | null, capacity: number} | null,
 *   cdnfly: {existing: number, toAdd: number | null} | null | 'disabled',
 *   goedge: Array<{listId: string, existing: number, toAdd: number | null} | null> | null | 'disabled',
 *   planned: {
 *     cloudflare: string[] | null,
 *     cdnfly: string[] | null,
 *     goedge: Array<{listId: string, entries: string[] | null}>,
 *   },
 * }} ProbeReport
 */

/**
 * @param {Config} cfg
 * @param {typeof fetch} fetchImpl - pass the read-only guarded fetch
 * @param {number} [nowMs] - clock injection for the GoEdge expiry filter
 * @returns {Promise<ProbeReport>}
 */
export async function probe(cfg, fetchImpl, nowMs = Date.now()) {
  const results = await Promise.all(cfg.feedUrls.map((url) => fetchFeed(url, fetchImpl)));
  const feeds = cfg.feedUrls.map((url, i) => ({ host: new URL(url).hostname, ok: results[i].ok, entries: results[i].entries.size }));
  const merged = mergeFeeds(...results);
  const privateDropped = dropPrivateEntries(merged);

  const current = await fetchCfItems(cfg, fetchImpl);
  /** @type {ProbeReport['planned']} */
  const planned = { cloudflare: null, cdnfly: null, goedge: [] };
  /** @type {ProbeReport['cloudflare']} */
  let cloudflare = null;
  // main() aborts on an empty feed set before Cloudflare, and on a failed
  // Cloudflare read before the mirrors. The mirrors follow the Cloudflare
  // list as it would stand after the run.
  /** @type {Set<string> | null} */
  let mirrorSet = null;
  if (current !== null) {
    const toAdd = merged.size > 0 ? computeToAdd(merged, current.set) : null;
    cloudflare = { total: current.total, toAdd: toAdd && toAdd.length, capacity: MAX_ITEMS };
    planned.cloudflare = toAdd;
    if (toAdd) mirrorSet = mirrorSetOf(new Set([...current.set, ...toAdd]));
  }
  /**
   * Mirror entries a real run would add to `existing`, limited to `family`.
   * @param {Set<string>} existing @param {(e: string) => boolean} [family]
   */
  const plan = (existing, family = () => true) => (mirrorSet === null ? null : computeToAdd([...mirrorSet].filter(family), existing));

  /** @type {ProbeReport['cdnfly']} */
  let cdnfly = 'disabled';
  if (cfg.cdnfly) {
    const value = await fetchCdnflyWafConfig(cfg.cdnfly, fetchImpl);
    if (value === null) {
      cdnfly = null;
    } else {
      const existing = cdnflyBlackSet(value.custom_black);
      planned.cdnfly = plan(existing);
      cdnfly = { existing: existing.size, toAdd: planned.cdnfly && planned.cdnfly.length };
    }
  }

  /** @type {ProbeReport['goedge']} */
  let goedge = 'disabled';
  if (cfg.goedge) {
    const g = cfg.goedge;
    const session = await goedgeLogin(g, fetchImpl);
    if (session === null) {
      goedge = null;
    } else {
      // Same v4/v6 routing as syncGoedge: normalized IPv6 entries contain ':'.
      /** @type {Array<[string, (e: string) => boolean]>} */
      const targets = [[g.v4ListId, (e) => !e.includes(':')], [g.v6ListId, (e) => e.includes(':')]];
      goedge = [];
      for (const [listId, family] of targets) {
        const cur = await goedgeExportList(g, session, listId, fetchImpl, nowMs);
        const entries = cur === null ? null : plan(cur, family);
        planned.goedge.push({ listId, entries });
        goedge.push(cur === null ? null : { listId, existing: cur.size, toAdd: entries && entries.length });
      }
    }
  }

  const ok = feeds.every((f) => f.ok)
    && merged.size > 0
    && cloudflare !== null
    && cdnfly !== null
    && goedge !== null
    && (goedge === 'disabled' || goedge.every((l) => l !== null));
  return { ok, feeds, feedEntries: merged.size, privateDropped, cloudflare, cdnfly, goedge, planned };
}

/**
 * Run the probe behind both write guards (the code-level read-only fetch and
 * the independent wire log) and collect what each saw. Shared by
 * verify_readonly.js and the sync --dry-run, so both enforce the same rule:
 * the only POST that may leave the process is the GoEdge login form.
 * globalThis.fetch is the guard for the duration of the call, so a client
 * that falls back to the default `fetch` is refused too.
 * @param {Config} cfg
 * @param {number} [nowMs]
 * @returns {Promise<{
 *   report: ProbeReport,
 *   wire: import('./readonly.js').RequestRecord[],
 *   guard: import('./readonly.js').GuardedFetch,
 *   allowPost: string[],
 *   failures: string[],
 * }>}
 */
export async function guardedProbe(cfg, nowMs = Date.now()) {
  const allowPost = cfg.goedge ? [`${trimTrailingSlash(cfg.goedge.baseUrl)}/`] : [];
  const realFetch = globalThis.fetch;
  const wire = watchWire();
  const guard = readOnlyFetch({ allowPost }, realFetch);
  globalThis.fetch = guard.fetch;
  /** @type {ProbeReport} */
  let report;
  try {
    report = await probe(cfg, guard.fetch, nowMs);
  } finally {
    wire.stop();
    globalThis.fetch = realFetch;
  }
  const failures = [
    ...guard.blocked.map((r) => `guard refused ${r.method} ${describeUrl(r.url)} (a code path tried to write)`),
    ...wireWrites(wire.requests, allowPost).map((r) => `write request reached the wire: ${r.method} ${describeUrl(r.url)}`),
    // Every forwarded request must appear in the wire log, or its "no writes"
    // would be vacuous. Redirect hops only add wire records.
    ...unobserved(guard.forwarded, wire.requests).map((r) => `wire log missed a forwarded ${r.method} ${describeUrl(r.url)}`),
    ...(report.ok ? [] : ['at least one read failed (see [ERROR] lines above)']),
  ];
  return { report, wire: wire.requests, guard, allowPost, failures };
}
