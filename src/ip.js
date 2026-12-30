// IP entry normalization, shared by the feed parser and both CDN clients.
// It lives in its own module so the CDN clients depend on this, not on the
// orchestrator that imports them.

import ipaddr from 'ipaddr.js';

// Strict four-part decimal IPv4 (no leading zeros, octets 0..255).
const V4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

// Blocked ranges by family, as [first, last] inclusive pairs. Both bare
// addresses and CIDRs are checked by overlap — 172.0.0.0/8 contains
// 172.16.0.0/12 — so a spanning range cannot smuggle internal space onto
// the WAFs. ::ffff:0:0/96 holds every IPv4-mapped address; any non-mapped
// IPv6 CIDR overlapping it has prefix < 96 and covers ::ffff:0:0 itself.
/** @type {ReadonlyArray<readonly [number, number]>} */
const BLOCKED_V4 = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 (unspecified)
  [0x0a000000, 0x0affffff], // 10.0.0.0/8 (private)
  [0x64400000, 0x647fffff], // 100.64.0.0/10 (carrierGradeNat)
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (linkLocal)
  [0xac100000, 0xac1fffff], // 172.16.0.0/12 (private)
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 (private)
  [0xe0000000, 0xefffffff], // 224.0.0.0/4 (multicast)
  [0xffffffff, 0xffffffff], // 255.255.255.255/32 (broadcast)
];

const MAPPED_BASE = 0xffffn << 32n;

/** @type {ReadonlyArray<readonly [bigint, bigint]>} */
const BLOCKED_V6 = [
  [0n, 1n],                                  // ::/128 (unspecified) and ::1/128 (loopback)
  [MAPPED_BASE, MAPPED_BASE],                // ::ffff:0:0/96 (mapped block)
  [0xfc00n << 112n, (0xfe00n << 112n) - 1n], // fc00::/7 (uniqueLocal)
  [0xfe80n << 112n, (0xfec0n << 112n) - 1n], // fe80::/10 (linkLocal)
  [0xff00n << 112n, (1n << 128n) - 1n],      // ff00::/8 (multicast)
];

/**
 * @typedef {{ first: number, last: number, prefix: number }
 *   | { parts: number[], prefix: number }} ParsedRange
 */

/**
 * @param {number} prefix
 * @param {number} min
 * @param {number} max
 * @returns {boolean}
 */
function validPrefix(prefix, min, max) {
  return prefix >= min && prefix <= max;
}

/**
 * Mask a 32-bit unsigned IPv4 address to its CIDR range within Cloudflare's /8../32 bounds.
 * @param {number} addr
 * @param {number} prefix
 * @returns {ParsedRange | null}
 */
function makeV4Range(addr, prefix) {
  if (!validPrefix(prefix, 8, 32)) return null;
  const hostMask = (1 << (32 - prefix)) - 1;
  const first = (addr & ~hostMask) >>> 0;
  return { first, last: (first | hostMask) >>> 0, prefix };
}

/**
 * Parse one feed line into its canonical range representation, or null for
 * blank/comment/malformed/out-of-bounds lines.
 * Strict four-part decimal IPv4 rejects shorthand ('404'), hex, octal and
 * leading zeros; IPv6 rejects zone IDs and the deprecated '::a.b.c.d'
 * IPv4-compatible form (ipaddr.js reads it as ::ffff:a.b.c.d while the
 * expanded form parses as ::aabb:ccdd).
 * @param {string} raw
 * @returns {ParsedRange | null}
 */
function parseRange(raw) {
  const stripped = raw.trim();
  if (!stripped || stripped.startsWith('#')) return null;
  const ws = stripped.search(/\s/);
  const token = ws === -1 ? stripped : stripped.slice(0, ws);
  const slash = token.indexOf('/');
  let host = token;
  let prefix = -1;
  if (slash !== -1) {
    host = token.slice(0, slash);
    const prefixStr = token.slice(slash + 1);
    if (!/^\d+$/.test(prefixStr)) return null;
    prefix = Number(prefixStr);
  }
  if (!host.includes(':')) {
    const m = V4_RE.exec(host);
    if (m === null) return null;
    const addr = ((Number(m[1]) << 24) | (Number(m[2]) << 16) | (Number(m[3]) << 8) | Number(m[4])) >>> 0;
    return makeV4Range(addr, prefix === -1 ? 32 : prefix);
  }
  if (/^::[^:]*\./.test(host)) return null;
  let addr;
  try {
    addr = ipaddr.IPv6.parse(host);
  } catch {
    return null;
  }
  if (addr.zoneId) return null;
  const parts = addr.parts;
  let mapped = parts[5] === 0xffff;
  for (let i = 0; i < 5; i++) {
    if (parts[i] !== 0) mapped = false;
  }
  if (mapped) {
    const v4 = ((parts[6] << 16) | parts[7]) >>> 0;
    return makeV4Range(v4, prefix === -1 ? 32 : prefix - 96);
  }
  const p = prefix === -1 ? 128 : prefix;
  if (!validPrefix(p, 12, 128)) return null;
  const full = p >> 4;
  const rem = p & 15;
  if (rem !== 0) parts[full] &= 0xffff << (16 - rem);
  parts.fill(0, rem === 0 ? full : full + 1);
  return { parts, prefix: p };
}

/**
 * @param {number} n
 * @returns {string}
 */
function formatV4(n) {
  return `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

/**
 * Render eight 16-bit IPv6 hextets in canonical lowercase RFC 5952 form.
 * @param {number[]} g
 * @returns {string}
 */
function formatV6(g) {
  let bestStart = -1;
  let bestLen = 1;
  let runStart = -1;
  for (let i = 0; i < 8; i++) {
    if (g[i] === 0) {
      if (runStart === -1) runStart = i;
      const runLen = i - runStart + 1;
      if (runLen > bestLen) {
        bestStart = runStart;
        bestLen = runLen;
      }
    } else {
      runStart = -1;
    }
  }
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === bestStart) {
      out += '::';
      i += bestLen - 1;
    } else {
      if (i > 0 && i !== bestStart + bestLen) out += ':';
      out += g[i].toString(16);
    }
  }
  return out;
}

/**
 * @template {number | bigint} T
 * @param {ReadonlyArray<readonly [T, T]>} table
 * @param {T} first
 * @param {T} last
 * @returns {boolean}
 */
function overlaps(table, first, last) {
  for (let i = 0; i < table.length; i++) {
    const r = table[i];
    if (first <= r[1] && r[0] <= last) return true;
  }
  return false;
}

/**
 * Normalize one feed line to a canonical IP or CIDR string, or null for
 * blank/comment/garbage lines. Notation variants (expanded vs compressed
 * IPv6, host bits in a CIDR, /32 or /128 on a host, IPv4-mapped IPv6)
 * normalize to the same string, which is what makes set-based deduplication
 * exact.
 * @param {string} raw
 * @returns {string | null}
 */
export function parseEntry(raw) {
  const range = parseRange(raw);
  if (range === null) return null;
  if ('parts' in range) {
    const text = formatV6(range.parts);
    return range.prefix === 128 ? text : `${text}/${range.prefix}`;
  }
  const text = formatV4(range.first);
  return range.prefix === 32 ? text : `${text}/${range.prefix}`;
}

/**
 * Normalize a Cloudflare list item for comparison against feed entries.
 * Returns null for empty values; unparseable values keep their raw (trimmed)
 * form so they never collide with feed entries and are left in place.
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function normalizeCfItem(raw) {
  const stripped = (raw ?? '').trim();
  if (!stripped) return null;
  return parseEntry(stripped) ?? stripped;
}

/**
 * True for a canonical IP or CIDR that is private or local, or overlaps one.
 * Bare addresses and CIDRs are both judged by overlap against the blocked
 * tables (a public /8 containing 172.16.0.0/12 is blocked). Documentation
 * ranges (2001:db8::/32, 240.0.0.0/4) are left alone: they never reach a
 * real origin, and rejecting them would churn every test fixture.
 * @param {string} entry
 * @returns {boolean}
 */
export function isPrivateOrLocal(entry) {
  const range = parseRange(entry);
  if (range === null) return false;
  if (!('parts' in range)) return overlaps(BLOCKED_V4, range.first, range.last);
  let first = 0n;
  for (let i = 0; i < 8; i++) first = (first << 16n) | BigInt(range.parts[i]);
  const last = first | ((1n << BigInt(128 - range.prefix)) - 1n);
  return overlaps(BLOCKED_V6, first, last);
}
