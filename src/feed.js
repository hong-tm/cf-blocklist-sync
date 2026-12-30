// Feed fetching plus feed merging (the union of all feed entries).

import { parseEntry } from './ip.js';
import { ACCEPT_ENCODING, FETCH_TIMEOUT_MS, discardBody, timedOut } from './http.js';

/**
 * @typedef {{entries: Set<string>, rejected: number, ok: boolean}} FeedResult
 */

/**
 * Fetch one feed; returns its entries, normalized and deduplicated.
 * ok is false when the fetch failed or the feed yielded no valid entry, so
 * the caller can report the run as failed instead of silently syncing less.
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<FeedResult>}
 */
export async function fetchFeed(url, fetchImpl = fetch) {
  const host = new URL(url).hostname;
  const entries = new Set();
  let rejected = 0;
  try {
    const res = await fetchImpl(url, {
      headers: {
        'User-Agent': 'cf-blocklist-sync/1.0',
        'Accept-Encoding': ACCEPT_ENCODING,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      discardBody(res);
      console.error(`[ERROR] feed fetch failed (${host}): HTTP ${res.status}`);
      return { entries, rejected, ok: false };
    }
    const content = await res.text();
    const len = content.length;
    let pos = 0;
    while (pos < len) {
      const nl = content.indexOf('\n', pos);
      let end = nl === -1 ? len : nl;
      if (end > pos && content.charCodeAt(end - 1) === 13) end -= 1;
      const trimmed = content.slice(pos, end).trim();
      pos = nl === -1 ? len : nl + 1;
      if (!trimmed || trimmed.charCodeAt(0) === 35) continue;
      const entry = parseEntry(trimmed);
      if (entry === null) {
        rejected += 1;
      } else {
        entries.add(entry);
      }
    }
    if (entries.size === 0) {
      console.error(`[ERROR] feed ${host} returned no valid entries (${rejected} unparseable lines)`);
      return { entries, rejected, ok: false };
    }
    console.log(`[INFO] ${host}: ${entries.size} unique entries (${rejected} unparseable lines discarded)`);
    return { entries, rejected, ok: true };
  } catch (e) {
    console.error(`[ERROR] feed fetch failed (${host}): ${timedOut(e) ? 'timeout' : e.message}`);
    return { entries, rejected, ok: false };
  }
}

/**
 * Union of all feed entries; duplicates collapse to one canonical form.
 * @param {...FeedResult} results
 * @returns {Set<string>}
 */
export function mergeFeeds(...results) {
  let largest = -1;
  let largestSize = 0;
  for (let i = 0; i < results.length; i++) {
    const size = results[i].entries.size;
    if (size > largestSize) {
      largestSize = size;
      largest = i;
    }
  }
  if (largest === -1) return new Set();
  const merged = new Set(results[largest].entries);
  for (let i = 0; i < results.length; i++) {
    if (i === largest) continue;
    for (const e of results[i].entries) merged.add(e);
  }
  return merged;
}

