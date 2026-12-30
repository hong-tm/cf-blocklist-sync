// Read-only dry run of one sync: every read the real run does (feeds,
// Cloudflare list, cdnfly config, GoEdge exports), the same diffs, and no
// write call at all. The caller wraps fetchImpl in readOnlyFetch (src/readonly.js)
// so a write would be refused even if one were added here by mistake.

import { fetchFeed, mergeFeeds } from './feed.js';
import { fetchCfItems, MAX_ITEMS } from './cloudflare.js';
import { fetchCdnflyWafConfig, cdnflyBlackSet } from './cdn_cdnfly.js';
import { goedgeLogin, goedgeExportList } from './cdn_goedge.js';
import { dropPrivateEntries, mirrorSetOf } from './main.js';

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
  /** @type {ProbeReport['cloudflare']} */
  let cloudflare = null;
  // main() aborts on an empty feed set before Cloudflare, and on a failed
  // Cloudflare read before the mirrors. The mirrors follow the Cloudflare
  // list as it would stand after the run.
  /** @type {Set<string> | null} */
  let mirrorSet = null;
  if (current !== null) {
    let cfToAdd = null;
    if (merged.size > 0) {
      cfToAdd = 0;
      for (const e of merged) {
        if (!current.set.has(e)) {
          current.set.add(e);
          cfToAdd += 1;
        }
      }
      mirrorSet = mirrorSetOf(current.set);
    }
    cloudflare = { total: current.total, toAdd: cfToAdd, capacity: MAX_ITEMS };
  }
  /**
   * Mirror entries a real run would add to `existing`, limited to `family`.
   * @param {Set<string>} existing @param {(e: string) => boolean} [family]
   * @returns {number | null}
   */
  const plan = (existing, family) => {
    if (mirrorSet === null) return null;
    let count = 0;
    if (family) {
      for (const e of mirrorSet) {
        if (family(e) && !existing.has(e)) count += 1;
      }
    } else {
      for (const e of mirrorSet) {
        if (!existing.has(e)) count += 1;
      }
    }
    return count;
  };

  /** @type {ProbeReport['cdnfly']} */
  let cdnfly = 'disabled';
  if (cfg.cdnfly) {
    const value = await fetchCdnflyWafConfig(cfg.cdnfly, fetchImpl);
    if (value === null) {
      cdnfly = null;
    } else {
      const existing = cdnflyBlackSet(value.custom_black);
      cdnfly = { existing: existing.size, toAdd: plan(existing) };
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
        goedge.push(cur === null ? null : { listId, existing: cur.size, toAdd: plan(cur, family) });
      }
    }
  }

  const ok = feeds.every((f) => f.ok)
    && merged.size > 0
    && cloudflare !== null
    && cdnfly !== null
    && goedge !== null
    && (goedge === 'disabled' || goedge.every((l) => l !== null));
  return { ok, feeds, feedEntries: merged.size, privateDropped, cloudflare, cdnfly, goedge };
}
