// Orchestration: feeds -> Cloudflare list -> CDN mirrors, all add-only/incremental
// (per-run transfer is just the delta).
//
// Must not auto-run here: pm2 loads the entry point via import() (ProcessContainerFork),
// which breaks argv[1] entry guards. Entry point: ../run_sync.js.

import { loadConfig } from './config.js';
import { fetchFeed, mergeFeeds } from './feed.js';
import { parseEntry, isPrivateOrLocal } from './ip.js';
import { computeToAdd } from './diff.js';
import { fetchCfItems, addItemsToCf, MAX_ITEMS } from './cloudflare.js';
import { syncCdnfly } from './cdn_cdnfly.js';
import { syncGoedge, prefetchGoedge } from './cdn_goedge.js';

/** @typedef {import('./config.js').Config} Config */
/** @typedef {import('./cdn_goedge.js').GoedgePrefetch} GoedgePrefetch */

/**
 * Remove private/local entries from a merged feed set in place.
 * @param {Set<string>} merged
 * @returns {number} how many were dropped
 */
export function dropPrivateEntries(merged) {
  let dropped = 0;
  for (const e of merged) {
    if (isPrivateOrLocal(e)) {
      merged.delete(e);
      dropped += 1;
    }
  }
  return dropped;
}

/**
 * The part of the Cloudflare reference set that may go to the CDN mirrors.
 * The Cloudflare side keeps unparseable or out-of-range items raw so the diff
 * leaves them alone. They must not spread to the WAFs.
 * @param {Set<string>} refSet
 * @returns {Set<string>}
 */
export function mirrorSetOf(refSet) {
  /** @type {Set<string>} */
  const mirror = new Set();
  for (const e of refSet) {
    if (parseEntry(e) !== null && !isPrivateOrLocal(e)) mirror.add(e);
  }
  return mirror;
}

/**
 * Push a computed feed delta to Cloudflare and widen `current.set` on success.
 * @param {Config} cfg
 * @param {Set<string>} feedSet
 * @param {{total: number, set: Set<string>}} current
 * @param {string[]} toAdd
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ok: boolean, refSet: Set<string>}>}
 */
async function pushCloudflareDelta(cfg, feedSet, current, toAdd, fetchImpl) {
  let ok = true;
  const refSet = current.set; // the Cloudflare list, as it stands after this run
  if (toAdd.length === 0) {
    console.log(`[SUCCESS] Cloudflare list already up to date (feed: ${feedSet.size} entries, list: ${current.total} items, nothing to add)`);
  } else {
    if (current.total + toAdd.length > MAX_ITEMS) {
      console.warn(`[WARN] Cloudflare list would reach ${current.total + toAdd.length} items, over the ${MAX_ITEMS} capacity; continuing anyway`);
    }
    ok = await addItemsToCf(cfg, toAdd, fetchImpl);
    if (ok) {
      console.log(`[SUCCESS] added ${toAdd.length} new items to the Cloudflare list (feed: ${feedSet.size}, list total now ~${current.total + toAdd.length})`);
      for (const e of toAdd) refSet.add(e);
    } else {
      console.error('[ABORT] some Cloudflare batches were rejected; re-run to retry (already-added items are safe to re-POST)');
    }
  }
  return { ok, refSet };
}

/**
 * Cloudflare step: read the list, add the feed delta (add-only).
 * @param {Config} cfg
 * @param {Set<string>} feedSet - merged feed entries
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ok: boolean, refSet: Set<string>} | null>} null when the list read fails
 */
export async function syncCloudflare(cfg, feedSet, fetchImpl = fetch) {
  const current = await fetchCfItems(cfg, fetchImpl);
  if (current === null) {
    console.error('[ABORT] could not read current Cloudflare list; lists left untouched');
    return null;
  }
  return pushCloudflareDelta(cfg, feedSet, current, computeToAdd(feedSet, current.set), fetchImpl);
}

/**
 * @param {Config} cfg
 * @param {Set<string>} refSet
 * @param {typeof fetch} fetchImpl
 * @param {GoedgePrefetch | null} [goedgePrefetch]
 * @returns {Promise<boolean>}
 */
async function mirrorCdns(cfg, refSet, fetchImpl, goedgePrefetch) {
  const mirrorSet = mirrorSetOf(refSet);
  const skipped = refSet.size - mirrorSet.size;
  if (skipped > 0) console.warn(`[WARN] ${skipped} Cloudflare items are not valid blocklist entries; not mirrored to the CDNs`);
  if (!cfg.cdnfly) console.log('[INFO] cdnfly sync disabled (no CDNFLY_BASE_URL)');
  if (!cfg.goedge) console.log('[INFO] goedge sync disabled (no GOEDGE_BASE_URL)');
  // The panels are independent, so one slow panel does not delay the other.
  const results = await Promise.all([
    cfg.cdnfly && syncCdnfly(cfg.cdnfly, mirrorSet, fetchImpl),
    cfg.goedge && syncGoedge(cfg.goedge, mirrorSet, fetchImpl, Date.now(), goedgePrefetch),
  ]);
  return results.every((r) => !r || r.ok);
}

/**
 * CDN mirror step: push refSet to cdnfly and GoEdge when enabled.
 * @param {Config} cfg
 * @param {Set<string>} refSet
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<boolean>}
 */
export async function syncCdnMirrors(cfg, refSet, fetchImpl = fetch) {
  return mirrorCdns(cfg, refSet, fetchImpl);
}

/**
 * Full run. A failed feed does not stop the sync of the entries that were
 * fetched, but it makes the run exit 1 so pm2 retries it.
 * @param {Config} [cfg]
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<number>} exit code
 */
export async function main(cfg = loadConfig(), fetchImpl = fetch) {
  const results = await Promise.all(cfg.feedUrls.map((url) => fetchFeed(url, fetchImpl)));
  const merged = mergeFeeds(...results);
  const dropped = dropPrivateEntries(merged);
  if (dropped > 0) {
    console.warn(`[WARN] dropped ${dropped} private/local feed entries (never blocklist material)`);
  }
  if (merged.size === 0) {
    console.error('[ABORT] no valid entries fetched; all lists left untouched');
    return 1;
  }
  const failedFeeds = results.filter((r) => !r.ok).length;
  if (failedFeeds > 0) {
    console.warn(`[WARN] ${failedFeeds} of ${results.length} feeds failed; syncing the ${merged.size} entries that were fetched`);
  }

  const current = await fetchCfItems(cfg, fetchImpl);
  if (current === null) {
    console.error('[ABORT] could not read current Cloudflare list; lists left untouched');
    return 1;
  }
  const toAdd = computeToAdd(merged, current.set);
  // Overlap read-only GoEdge prefetch (login + v4/v6 export) with Cloudflare
  // bulk writes when there are items to add; cdnfly stays in mirrorCdns so its
  // full-value PUT read-modify-write window stays minimal.
  const [cf, goedgePrefetch] = await Promise.all([
    pushCloudflareDelta(cfg, merged, current, toAdd, fetchImpl),
    toAdd.length > 0 && cfg.goedge ? prefetchGoedge(cfg.goedge, fetchImpl) : undefined,
  ]);

  const cdnOk = await mirrorCdns(cfg, cf.refSet, fetchImpl, goedgePrefetch);
  if (cf.ok && cdnOk && failedFeeds === 0) {
    const targets = ['Cloudflare list', cfg.cdnfly && 'cdnfly', cfg.goedge && 'goedge'].filter(Boolean);
    console.log(`[DONE] sync done: ${targets.join(' + ')} in sync`);
    return 0;
  }
  console.error('[ERROR] sync incomplete: a feed, the Cloudflare write or a CDN mirror failed (see above); exit 1');
  return 1;
}
