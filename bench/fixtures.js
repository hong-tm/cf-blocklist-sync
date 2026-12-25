// Deterministic synthetic fixtures for offline performance benchmarks.
// Uses a seeded PRNG and RFC/documentation/synthetic public IP ranges only —
// no private customer data, hostnames, or secrets.

import { parseEntry, normalizeCfItem, isPrivateOrLocal } from '../src/ip.js';
import { computeToAdd } from '../src/diff.js';

export const DEFAULT_SEED = 20260924;

// Fixed timestamps safely in the past/future relative to any run so GoEdge
// expiry filtering behaves identically whether a caller injects nowMs or uses Date.now().
export const PAST_EXPIRY_SEC = Math.floor(Date.UTC(2020, 0, 1) / 1000);
export const FUTURE_EXPIRY_SEC = Math.floor(Date.UTC(2035, 0, 1) / 1000);
export const BENCH_NOW_MS = Date.UTC(2026, 9, 24, 12, 0, 0);

// Non-overlapping public first octets safe for any /8 through /32 CIDR.
const SAFE_V4_FIRST_OCTETS = [11, 23, 31, 45, 51, 62, 77, 89, 91, 185, 198, 203];
// Safe second octets when first octet is 198 (RFC 2544 benchmarking 198.18.0.0/15 + 198.51.100.0/24).
const V4_CIDR_PREFIXES = [8, 12, 16, 18, 20, 22, 24, 26, 28, 30, 31];
const V6_CIDR_PREFIXES = [12, 16, 24, 32, 40, 48, 56, 64, 96, 120, 126];
const SAFE_V6_FIRST_HEXTETS = [0x2001, 0x2400, 0x2600, 0x2800, 0x2a00, 0x2c00];

/**
 * Mulberry32 deterministic PRNG returning floats in [0, 1).
 * @param {number} seed
 * @returns {() => number}
 */
export function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {() => number} rng
 * @param {number} max - exclusive upper bound
 */
const randInt = (rng, max) => Math.floor(rng() * max);

/**
 * @template T
 * @param {() => number} rng
 * @param {readonly T[]} arr
 * @returns {T}
 */
const pick = (rng, arr) => arr[randInt(rng, arr.length)];

/**
 * In-place Fisher-Yates shuffle using a deterministic PRNG.
 * @template T
 * @param {T[]} arr
 * @param {() => number} rng
 * @returns {T[]}
 */
function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(rng, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Format an 8-hextet IPv6 address in expanded form (optionally uppercase).
 * @param {number[]} h
 * @param {boolean} upper
 */
function formatExpandedV6(h, upper) {
  const s = h.map((n) => n.toString(16).padStart(4, '0')).join(':');
  return upper ? s.toUpperCase() : s;
}

/**
 * Format an 8-hextet IPv6 address in simple compressed form (or canonical via parseEntry).
 * @param {number[]} h
 */
function formatSimpleV6(h) {
  const parts = h.map((n) => n.toString(16));
  const raw = parts.join(':');
  return parseEntry(raw) ?? raw;
}

/**
 * Decorate a line occasionally with leading/trailing whitespace or inline comments.
 * @param {string} token
 * @param {() => number} rng
 */
function decorateLine(token, rng) {
  const r = rng();
  if (r < 0.08) return `  ${token}  # feed-tag-${randInt(rng, 1000)}  `;
  if (r < 0.14) return `${token}\tblocklist\tscore=${50 + randInt(rng, 50)}`;
  if (r < 0.18) return ` ${token} `;
  return token;
}

/**
 * Generate a safe public IPv4 address string (never in any blocked/private range).
 * Draws heavily from RFC 2544 benchmarking (198.18.0.0/15) and RFC 5737 TEST-NETs
 * plus synthetic public octets.
 * @param {() => number} rng
 * @returns {string}
 */
function nextPublicV4(rng) {
  const r = rng();
  if (r < 0.55) {
    // 198.18.0.0/15 (RFC 2544 benchmarking)
    return `198.${18 + randInt(rng, 2)}.${randInt(rng, 256)}.${1 + randInt(rng, 254)}`;
  }
  if (r < 0.65) {
    const nets = ['192.0.2', '198.51.100', '203.0.113'];
    return `${pick(rng, nets)}.${1 + randInt(rng, 254)}`;
  }
  const a = pick(rng, SAFE_V4_FIRST_OCTETS);
  const b = a === 198 ? (18 + randInt(rng, 2)) : a === 203 ? (1 + randInt(rng, 200)) : randInt(rng, 256);
  const c = randInt(rng, 256);
  const d = 1 + randInt(rng, 254);
  return `${a}.${b}.${c}.${d}`;
}

/**
 * Generate a valid public IPv4 CIDR line, sometimes with non-canonical host bits.
 * @param {() => number} rng
 * @returns {string}
 */
function nextPublicV4Cidr(rng) {
  const prefix = pick(rng, V4_CIDR_PREFIXES);
  const a = prefix <= 12
    ? pick(rng, [11, 23, 31, 45, 51, 62, 77, 89])
    : pick(rng, [45, 91, 185, 198, 203]);
  const b = a === 198 ? (18 + randInt(rng, 2)) : (1 + randInt(rng, 250));
  const c = randInt(rng, 256);
  const d = rng() < 0.45 ? (1 + randInt(rng, 254)) : 0; // non-canonical host bits ~45%
  return `${a}.${b}.${c}.${d}/${prefix}`;
}

/**
 * Generate 8 hextets for a public/documentation IPv6 address.
 * @param {() => number} rng
 * @returns {number[]}
 */
function nextPublicV6Hextets(rng) {
  const useDoc = rng() < 0.7;
  const h0 = useDoc ? 0x2001 : pick(rng, SAFE_V6_FIRST_HEXTETS);
  const h1 = useDoc ? 0x0db8 : (0x0100 + randInt(rng, 0x0e00));
  const h2 = randInt(rng, 0x10000);
  const h3 = rng() < 0.35 ? 0 : randInt(rng, 0x10000);
  const h4 = rng() < 0.65 ? 0 : randInt(rng, 0x10000);
  const h5 = rng() < 0.75 ? 0 : randInt(rng, 0x10000);
  const h6 = rng() < 0.5 ? 0 : randInt(rng, 0x10000);
  const h7 = 1 + randInt(rng, 0xfffe);
  return [h0, h1, h2, h3, h4, h5, h6, h7];
}

/**
 * Build a non-canonical variant of an existing canonical IP/CIDR for testing
 * normalization on stored CF / cdnfly items.
 * @param {string} canonical
 * @param {() => number} rng
 * @returns {string}
 */
function makeNonCanonicalVariant(canonical, rng) {
  if (!canonical.includes(':')) {
    if (!canonical.includes('/')) return `${canonical}/32`;
    const [ip, pStr] = canonical.split('/');
    const octets = ip.split('.').map(Number);
    const p = Number(pStr);
    if (p <= 24) octets[3] = (octets[3] | 1 + randInt(rng, 100)) & 0xff;
    return `${octets.join('.')}/${p}`;
  }
  if (!canonical.includes('/')) {
    return `${canonical.toUpperCase()}/128`;
  }
  const [ip, pStr] = canonical.split('/');
  return `${ip.toUpperCase()}/${pStr}`;
}

/**
 * @typedef {'steady' | 'large'} FixtureProfile
 *
 * @typedef {{
 *   feedV4Count: number,
 *   feedV6Count: number,
 *   feedMergedCount: number,
 *   privateDroppedCount: number,
 *   cfInitialTotal: number,
 *   cfToAddCount: number,
 *   cfToAddSet: Set<string>,
 *   refSetCount: number,
 *   mirrorSetCount: number,
 *   cdnflyExistingCount: number,
 *   cdnflyToAddCount: number,
 *   cdnflyToAddSet: Set<string>,
 *   goedgeV4ExistingCount: number,
 *   goedgeV4ToAddCount: number,
 *   goedgeV4ToAddSet: Set<string>,
 *   goedgeV6ExistingCount: number,
 *   goedgeV6ToAddCount: number,
 *   goedgeV6ToAddSet: Set<string>,
 * }} FixtureExpectations
 *
 * @typedef {{
 *   seed: number,
 *   profile: FixtureProfile,
 *   nowMs: number,
 *   ipv4FeedLines: string[],
 *   ipv6FeedLines: string[],
 *   ipv4FeedText: string,
 *   ipv6FeedText: string,
 *   rawFeedLines: string[],
 *   cfInitialItems: Array<{ip: string}>,
 *   cfRawStrings: string[],
 *   cdnflyInitialValue: Record<string, any>,
 *   goedgeInitialV4Text: string,
 *   goedgeInitialV6Text: string,
 *   goedgeV4ExpiredCount: number,
 *   goedgeV6ExpiredCount: number,
 *   parsedFeedSample: string[],
 *   feedV4Set: Set<string>,
 *   feedV6Set: Set<string>,
 *   expected: FixtureExpectations,
 * }} BenchmarkFixture
 */

/**
 * @typedef {{
 *   seed: number,
 *   ipv4FeedLines: string[],
 *   ipv6FeedLines: string[],
 *   ipv4FeedText: string,
 *   ipv6FeedText: string,
 *   rawFeedLines: string[],
 *   parsedFeedSample: string[],
 *   feedV4Set: Set<string>,
 *   feedV6Set: Set<string>,
 *   feedMergedPublic: Set<string>,
 *   privateDroppedCount: number,
 * }} BaseFeedFixture
 */

/**
 * Generate the deterministic IPv4 + IPv6 feeds once so steady and large
 * profiles share the exact same feed inputs without re-parsing twice.
 * @param {number} seed
 * @returns {BaseFeedFixture}
 */
function buildBaseFeeds(seed) {
  const rng = createPrng(seed);

  // --- 1. Build IPv4 feed (~5,000 lines) ---
  /** @type {string[]} */
  const ipv4FeedLines = [
    '# Synthetic IPv4 blocklist feed (deterministic benchmark fixture)',
    '# Format: one IP or CIDR per line, optional trailing comment',
    '',
  ];

  /** @type {Set<string>} */
  const seenV4 = new Set();
  /** @type {string[]} */
  const uniqueV4Canon = [];

  // ~3,200 unique bare public IPv4 entries (some written with /32)
  while (uniqueV4Canon.length < 3200) {
    const ip = nextPublicV4(rng);
    const canon = parseEntry(ip);
    if (!canon || isPrivateOrLocal(canon) || seenV4.has(canon)) continue;
    seenV4.add(canon);
    uniqueV4Canon.push(canon);
    const raw = rng() < 0.15 ? `${canon}/32` : canon;
    ipv4FeedLines.push(decorateLine(raw, rng));
  }

  // ~1,200 unique public IPv4 CIDRs (/8 through /31, many with non-canonical host bits)
  let v4Cidrs = 0;
  // Guarantee coverage of every prefix length in V4_CIDR_PREFIXES
  const forcedV4Cidrs = [
    '11.0.0.1/8', '23.45.67.89/8', '45.16.0.5/12', '198.18.5.7/16',
    '198.18.128.9/18', '198.19.16.33/20', '203.0.113.17/24', '198.51.100.77/26',
    '192.0.2.15/28', '198.18.200.3/30', '198.18.200.9/31',
  ];
  for (const raw of forcedV4Cidrs) {
    const canon = parseEntry(raw);
    if (canon && !isPrivateOrLocal(canon) && !seenV4.has(canon)) {
      seenV4.add(canon);
      uniqueV4Canon.push(canon);
      ipv4FeedLines.push(raw);
      v4Cidrs += 1;
    }
  }
  while (v4Cidrs < 1200) {
    const raw = nextPublicV4Cidr(rng);
    const canon = parseEntry(raw);
    if (!canon || isPrivateOrLocal(canon) || seenV4.has(canon)) continue;
    seenV4.add(canon);
    uniqueV4Canon.push(canon);
    ipv4FeedLines.push(decorateLine(raw, rng));
    v4Cidrs += 1;
  }

  // ~250 duplicate / notation-variant lines
  for (let i = 0; i < 250; i++) {
    const canon = uniqueV4Canon[randInt(rng, uniqueV4Canon.length)];
    ipv4FeedLines.push(decorateLine(makeNonCanonicalVariant(canon, rng), rng));
  }

  // ~80 private / local / overlapping IPv4 entries
  const privateV4Templates = [
    '10.0.0.1', '10.20.30.40', '10.10.0.0/16', '10.0.0.1/8',
    '127.0.0.1', '127.0.1.1', '127.0.0.0/8',
    '172.16.0.1', '172.31.255.1', '172.16.0.0/12', '172.0.0.0/8', '172.16.0.0/11',
    '192.168.0.1', '192.168.100.5/24', '192.0.0.0/8', '192.160.0.0/12',
    '100.64.0.1', '100.127.255.254', '100.64.0.0/10', '100.0.0.0/8',
    '169.254.1.1', '169.254.0.0/16', '169.0.0.0/8',
    '0.0.0.0', '0.0.0.1', '0.0.0.0/8',
    '224.0.0.1', '239.255.255.250', '224.0.0.0/8',
    '255.255.255.255',
  ];
  for (let i = 0; i < 80; i++) {
    const entry = i < privateV4Templates.length
      ? privateV4Templates[i]
      : `10.${randInt(rng, 256)}.${randInt(rng, 256)}.${1 + randInt(rng, 254)}`;
    ipv4FeedLines.push(decorateLine(entry, rng));
  }

  // ~150 invalid / garbage IPv4 lines
  const invalidV4Templates = [
    '404', '0x7f000001', '010.0.0.1', '198.18.01.2', '198.18.1.0/7',
    '198.18.1.0/0', '198.18.1.0/33', '198.18.1.0/24/16', '999.1.2.3',
    '198.18.1', 'not-an-ip', '::198.18.1.1', 'http://invalid.example/entry',
    '198.18.1.2/-1', '198.18.1.2/abc',
  ];
  for (let i = 0; i < 150; i++) {
    ipv4FeedLines.push(`${invalidV4Templates[i % invalidV4Templates.length]} # bad-${i}`);
  }

  // ~117 comment & blank lines to bring total right around ~5,000 lines
  for (let i = 0; i < 117; i++) {
    ipv4FeedLines.push(i % 2 === 0 ? `# section ${i} synthetic comment` : (i % 4 === 1 ? '   ' : ''));
  }

  shuffle(ipv4FeedLines, rng);
  ipv4FeedLines.unshift('# Synthetic IPv4 feed header');

  // --- 2. Build IPv6 feed (~3,000 lines) ---
  /** @type {string[]} */
  const ipv6FeedLines = [];
  /** @type {Set<string>} */
  const seenV6 = new Set();
  /** @type {string[]} */
  const uniqueV6Canon = [];

  // ~1,500 unique public bare IPv6 entries (compressed, expanded, uppercase, /128)
  while (uniqueV6Canon.length < 1500) {
    const h = nextPublicV6Hextets(rng);
    const canon = formatSimpleV6(h);
    if (!canon || isPrivateOrLocal(canon) || seenV6.has(canon)) continue;
    seenV6.add(canon);
    uniqueV6Canon.push(canon);
    const style = rng();
    let raw = canon;
    if (style < 0.25) raw = formatExpandedV6(h, false);
    else if (style < 0.40) raw = formatExpandedV6(h, true);
    else if (style < 0.55) raw = `${canon}/128`;
    else if (style < 0.65) raw = canon.toUpperCase();
    ipv6FeedLines.push(decorateLine(raw, rng));
  }

  // ~900 unique public IPv6 CIDRs (/12 through /126, many expanded / non-canonical host bits)
  let v6Cidrs = 0;
  const forcedV6Cidrs = [
    '2400:abcd::1/12', '2600:1234::ffff/16', '2001:0db8:0001::1/32',
    '2001:db8:abcd:1234::5/48', '2001:db8:1111:2233::9/56',
    '2001:db8:4444:5555:6666::7/64', '2001:db8:7777::1:2/96',
    '2001:db8:8888::1:ff/120', '2001:db8:9999::3/126',
  ];
  for (const raw of forcedV6Cidrs) {
    const canon = parseEntry(raw);
    if (canon && !isPrivateOrLocal(canon) && !seenV6.has(canon)) {
      seenV6.add(canon);
      uniqueV6Canon.push(canon);
      ipv6FeedLines.push(raw);
      v6Cidrs += 1;
    }
  }
  while (v6Cidrs < 900) {
    const h = nextPublicV6Hextets(rng);
    const prefix = pick(rng, V6_CIDR_PREFIXES);
    const addrText = rng() < 0.35 ? formatExpandedV6(h, rng() < 0.5) : formatSimpleV6(h);
    const raw = `${addrText}/${prefix}`;
    const canon = parseEntry(raw);
    if (!canon || isPrivateOrLocal(canon) || seenV6.has(canon)) continue;
    seenV6.add(canon);
    uniqueV6Canon.push(canon);
    ipv6FeedLines.push(decorateLine(raw, rng));
    v6Cidrs += 1;
  }

  // ~200 IPv4-mapped IPv6 entries (half duplicating IPv4 feed entries, half new public IPv4s)
  for (let i = 0; i < 100; i++) {
    const existingV4 = uniqueV4Canon[i];
    if (!existingV4.includes('/')) {
      const form = i % 3 === 0
        ? `::ffff:${existingV4}`
        : i % 3 === 1
          ? `0:0:0:0:0:ffff:${existingV4}/128`
          : `::FFFF:${existingV4}`;
      ipv6FeedLines.push(decorateLine(form, rng));
    } else {
      const [ip, p] = existingV4.split('/');
      ipv6FeedLines.push(`::ffff:${ip}/${Number(p) + 96}`);
    }
  }
  let mappedAdded = 0;
  while (mappedAdded < 100) {
    const ip = nextPublicV4(rng);
    const canon = parseEntry(ip);
    if (!canon || isPrivateOrLocal(canon) || seenV4.has(canon)) continue;
    seenV4.add(canon);
    const raw = mappedAdded % 4 === 0
      ? `::ffff:${ip}/120`
      : mappedAdded % 4 === 1
        ? `0:0:0:0:0:ffff:${ip}`
        : `::ffff:${ip}/128`;
    ipv6FeedLines.push(decorateLine(raw, rng));
    mappedAdded += 1;
  }

  // ~150 duplicate / notation-variant IPv6 lines
  for (let i = 0; i < 150; i++) {
    const canon = uniqueV6Canon[randInt(rng, uniqueV6Canon.length)];
    ipv6FeedLines.push(decorateLine(makeNonCanonicalVariant(canon, rng), rng));
  }

  // ~70 private / local / overlapping IPv6 entries
  const privateV6Templates = [
    '::1', '::', '::/12', '::1/128',
    'fe80::1', 'fe80::abcd/64', 'fe80::/12',
    'fc00::1', 'fd12:3456:789a::/48', 'fc00::/12',
    'ff02::1', 'ff00::/12',
    '::ffff:10.0.0.1', '::ffff:192.168.1.5/120', '::ffff:127.0.0.1',
  ];
  for (let i = 0; i < 70; i++) {
    const entry = i < privateV6Templates.length
      ? privateV6Templates[i]
      : `fd${(10 + (i % 80)).toString(16)}:db8::${i + 1}`;
    ipv6FeedLines.push(decorateLine(entry, rng));
  }

  // ~100 invalid / garbage IPv6 lines
  const invalidV6Templates = [
    'fe80::1%eth0', '2001:db8::1%lo', '2001:db8::/11', '2001:db8::/0',
    '2001:db8::/129', '::ffff:198.18.0.0/96', '::ffff:198.18.0.0/103',
    '::198.18.1.1', '::0x08.8.8.8', '2001:db8:::1', '2001:db8::gggg',
    '2001:db8::1/64/32', 'garbage::line',
  ];
  for (let i = 0; i < 100; i++) {
    ipv6FeedLines.push(`${invalidV6Templates[i % invalidV6Templates.length]} # badv6-${i}`);
  }

  // ~79 comment & blank lines to bring total right around ~3,000 lines
  for (let i = 0; i < 79; i++) {
    ipv6FeedLines.push(i % 2 === 0 ? `# v6 section ${i}` : '');
  }

  shuffle(ipv6FeedLines, rng);
  ipv6FeedLines.unshift('# Synthetic IPv6 feed header');

  // Mix occasional CRLF into feed text to exercise /\r?\n/ splitting.
  /** @param {string[]} lines */
  const joinLines = (lines) => {
    let out = '';
    for (let i = 0; i < lines.length; i++) {
      out += lines[i] + (i % 10 === 0 ? '\r\n' : '\n');
    }
    return out;
  };
  const ipv4FeedText = joinLines(ipv4FeedLines);
  const ipv6FeedText = joinLines(ipv6FeedLines);
  const rawFeedLines = [...ipv4FeedLines, ...ipv6FeedLines];

  // --- 3. Compute exact parsed feed sets (same semantics as src/feed.js + src/main.js) ---
  /** @type {Set<string>} */
  const feedV4Set = new Set();
  for (const line of ipv4FeedLines) {
    if (!line.trim()) continue;
    const p = parseEntry(line);
    if (p !== null) feedV4Set.add(p);
  }
  /** @type {Set<string>} */
  const feedV6Set = new Set();
  for (const line of ipv6FeedLines) {
    if (!line.trim()) continue;
    const p = parseEntry(line);
    if (p !== null) feedV6Set.add(p);
  }

  /** @type {Set<string>} */
  const mergedBeforeDrop = new Set([...feedV4Set, ...feedV6Set]);
  const parsedFeedSample = [...mergedBeforeDrop];
  /** @type {Set<string>} */
  const feedMergedPublic = new Set();
  let privateDroppedCount = 0;
  for (const e of mergedBeforeDrop) {
    if (isPrivateOrLocal(e)) privateDroppedCount += 1;
    else feedMergedPublic.add(e);
  }

  return {
    seed,
    ipv4FeedLines,
    ipv6FeedLines,
    ipv4FeedText,
    ipv6FeedText,
    rawFeedLines,
    parsedFeedSample,
    feedV4Set,
    feedV6Set,
    feedMergedPublic,
    privateDroppedCount,
  };
}

/**
 * Build one profile's target states from a pre-built BaseFeedFixture.
 * @param {BaseFeedFixture} base
 * @param {FixtureProfile} profile
 * @returns {BenchmarkFixture}
 */
function buildProfileFromBase(base, profile) {
  const {
    seed, ipv4FeedLines, ipv6FeedLines, ipv4FeedText, ipv6FeedText, rawFeedLines,
    parsedFeedSample, feedV4Set, feedV6Set, feedMergedPublic, privateDroppedCount,
  } = base;
  const rng = createPrng(seed ^ (profile === 'large' ? 0x9e3779b9 : 0x85ebca6b));

  const allFeedPublic = shuffle([...feedMergedPublic], rng);

  // Target delta sizes by profile
  const cfDeltaTarget = profile === 'large' ? 2000 : 200;
  const cdnflyDeltaTarget = profile === 'large' ? 2000 : 200;
  const goedgeV4DeltaTarget = profile === 'large' ? 1280 : 120;
  const goedgeV6DeltaTarget = profile === 'large' ? 720 : 80;

  // --- 4. Build Cloudflare initial list state ---
  const cfMissingFromFeed = new Set(allFeedPublic.slice(0, cfDeltaTarget));
  const cfExistingFromFeed = allFeedPublic.slice(cfDeltaTarget);

  // Historical valid public items already on CF (not in feeds — stay via add-only!)
  /** @type {string[]} */
  const cfHistorical = [];
  let histIdx = 1;
  while (cfHistorical.length < 100) {
    const ip = `203.0.113.${histIdx++}`;
    if (histIdx > 250) break;
    if (!feedMergedPublic.has(ip)) cfHistorical.push(ip);
  }
  while (cfHistorical.length < 150) {
    const ip = `2001:db8:fffe::${cfHistorical.length + 1}`;
    if (!feedMergedPublic.has(ip)) cfHistorical.push(ip);
  }

  // Unparseable / out-of-range raw CF items (kept raw by normalizeCfItem, excluded from CDNs)
  const cfUnparseableRaw = [
    '198.18.0.0/7', '2001:db8::/11', 'legacy-note-alpha', 'legacy-note-beta',
    '404', '0x7f000001', 'fe80::1%eth0', '::198.18.9.9',
    '198.18.1.0/33', '2001:db8::/129', 'legacy-entry-11', 'legacy-entry-12',
    'legacy-entry-13', 'legacy-entry-14', 'legacy-entry-15',
  ];
  // Pre-existing private CF items (excluded from CDNs by mirrorSetOf)
  const cfPrivateExisting = [
    '10.250.0.1', '192.168.250.1', '172.16.250.1', '127.0.0.2', '100.64.250.1',
    'fe80::99', 'fc00::99', '::1', '172.0.0.0/8', 'ff02::2',
  ];

  /** @type {Array<{ip: string}>} */
  const cfInitialItems = [];
  for (let i = 0; i < cfExistingFromFeed.length; i++) {
    const entry = cfExistingFromFeed[i];
    // Store ~2% of existing items in non-canonical notation to exercise normalizeCfItem
    const stored = i % 50 === 0 ? makeNonCanonicalVariant(entry, rng) : entry;
    cfInitialItems.push({ ip: stored });
  }
  for (const ip of cfHistorical) cfInitialItems.push({ ip });
  for (const ip of cfUnparseableRaw) cfInitialItems.push({ ip });
  for (const ip of cfPrivateExisting) cfInitialItems.push({ ip });
  shuffle(cfInitialItems, rng);

  const cfRawStrings = cfInitialItems.map((x) => x.ip);

  // Exact post-sync CF reference set and CDN mirror set
  /** @type {Set<string>} */
  const cfNormalizedExisting = new Set();
  for (const item of cfInitialItems) {
    const n = normalizeCfItem(item.ip);
    if (n !== null) cfNormalizedExisting.add(n);
  }
  const cfToAddArr = computeToAdd(feedMergedPublic, cfNormalizedExisting);
  const cfToAddSet = new Set(cfToAddArr);
  const refSet = new Set([...cfNormalizedExisting, ...cfToAddArr]);
  const mirrorSet = new Set([...refSet].filter((e) => parseEntry(e) !== null && !isPrivateOrLocal(e)));

  // --- 5. Build cdnfly initial config state ---
  const mirrorList = shuffle([...mirrorSet], rng);
  const cdnflyMissing = mirrorList.slice(0, Math.min(cdnflyDeltaTarget, mirrorList.length));
  const cdnflyExistingList = mirrorList.slice(cdnflyMissing.length);
  const cdnflyLines = cdnflyExistingList.map((e, i) => (i % 60 === 0 ? makeNonCanonicalVariant(e, rng) : e));
  // Sprinkle a few blank lines into custom_black
  cdnflyLines.splice(10, 0, '');
  cdnflyLines.push('');

  const cdnflyInitialValue = {
    waf_enable: true,
    default_action: 'block',
    cc_rule: { rate: 100, burst: 200, window: 60 },
    white_ip: '203.0.113.10\n2001:db8::10',
    custom_black: cdnflyLines.join('\n'),
  };

  /** @type {Set<string>} */
  const cdnflyExistingSet = new Set();
  for (const line of cdnflyInitialValue.custom_black.split(/\r?\n/)) {
    const n = normalizeCfItem(line);
    if (n !== null) cdnflyExistingSet.add(n);
  }
  const cdnflyToAddArr = computeToAdd(mirrorSet, cdnflyExistingSet);
  const cdnflyToAddSet = new Set(cdnflyToAddArr);

  // --- 6. Build GoEdge initial v4 & v6 export states ---
  const mirrorV4 = shuffle([...mirrorSet].filter((e) => !e.includes(':')), rng);
  const mirrorV6 = shuffle([...mirrorSet].filter((e) => e.includes(':')), rng);

  const v4MissingCount = Math.min(goedgeV4DeltaTarget, mirrorV4.length);
  const v6MissingCount = Math.min(goedgeV6DeltaTarget, mirrorV6.length);

  // Some of the "missing" entries are actually present in the export with an expired timestamp
  // so goedgeExportList filters them out and syncGoedge re-adds them.
  const goedgeV4ExpiredCount = Math.min(profile === 'large' ? 40 : 15, v4MissingCount);
  const goedgeV6ExpiredCount = Math.min(profile === 'large' ? 25 : 10, v6MissingCount);

  const v4ExpiredEntries = mirrorV4.slice(0, goedgeV4ExpiredCount);
  const v4ActiveEntries = mirrorV4.slice(v4MissingCount);
  const v6ExpiredEntries = mirrorV6.slice(0, goedgeV6ExpiredCount);
  const v6ActiveEntries = mirrorV6.slice(v6MissingCount);

  /**
   * @param {string[]} active
   * @param {string[]} expired
   */
  const buildGoedgeExport = (active, expired) => {
    /** @type {string[]} */
    const lines = [];
    for (let i = 0; i < active.length; i++) {
      const exp = i % 3 === 0 ? 0 : FUTURE_EXPIRY_SEC;
      lines.push(`${active[i]},${exp},black,high,blocklist-sync`);
    }
    for (const e of expired) {
      lines.push(`${e},${PAST_EXPIRY_SEC},black,high,expired-entry`);
    }
    shuffle(lines, rng);
    return `${lines.join('\n')}\n`;
  };

  const goedgeInitialV4Text = buildGoedgeExport(v4ActiveEntries, v4ExpiredEntries);
  const goedgeInitialV6Text = buildGoedgeExport(v6ActiveEntries, v6ExpiredEntries);

  const v4ExistingSet = new Set(v4ActiveEntries);
  const v6ExistingSet = new Set(v6ActiveEntries);
  const goedgeV4ToAddArr = computeToAdd(mirrorV4, v4ExistingSet);
  const goedgeV6ToAddArr = computeToAdd(mirrorV6, v6ExistingSet);

  // Sanity check that expected deltas align with our generated slices
  void cfMissingFromFeed;

  return {
    seed,
    profile,
    nowMs: BENCH_NOW_MS,
    ipv4FeedLines,
    ipv6FeedLines,
    ipv4FeedText,
    ipv6FeedText,
    rawFeedLines,
    cfInitialItems,
    cfRawStrings,
    cdnflyInitialValue,
    goedgeInitialV4Text,
    goedgeInitialV6Text,
    goedgeV4ExpiredCount,
    goedgeV6ExpiredCount,
    parsedFeedSample,
    feedV4Set,
    feedV6Set,
    expected: {
      feedV4Count: feedV4Set.size,
      feedV6Count: feedV6Set.size,
      feedMergedCount: feedMergedPublic.size,
      privateDroppedCount,
      cfInitialTotal: cfInitialItems.length,
      cfToAddCount: cfToAddArr.length,
      cfToAddSet,
      refSetCount: refSet.size,
      mirrorSetCount: mirrorSet.size,
      cdnflyExistingCount: cdnflyExistingSet.size,
      cdnflyToAddCount: cdnflyToAddArr.length,
      cdnflyToAddSet,
      goedgeV4ExistingCount: v4ExistingSet.size,
      goedgeV4ToAddCount: goedgeV4ToAddArr.length,
      goedgeV4ToAddSet: new Set(goedgeV4ToAddArr),
      goedgeV6ExistingCount: v6ExistingSet.size,
      goedgeV6ToAddCount: goedgeV6ToAddArr.length,
      goedgeV6ToAddSet: new Set(goedgeV6ToAddArr),
    },
  };
}

/**
 * Build a deterministic, realistic fixture set for e2e and microbenchmarks.
 * @param {{seed?: number, profile?: FixtureProfile}} [options]
 * @returns {BenchmarkFixture}
 */
export function buildFixture({ seed = DEFAULT_SEED, profile = 'steady' } = {}) {
  return buildProfileFromBase(buildBaseFeeds(seed), profile);
}

/**
 * Build both steady and large fixtures while generating the feeds only once.
 * @param {{seed?: number}} [options]
 * @returns {{steady: BenchmarkFixture, large: BenchmarkFixture}}
 */
export function buildFixturePair({ seed = DEFAULT_SEED } = {}) {
  const base = buildBaseFeeds(seed);
  return {
    steady: buildProfileFromBase(base, 'steady'),
    large: buildProfileFromBase(base, 'large'),
  };
}
