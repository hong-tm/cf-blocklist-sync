/*
This oracle owns the promise that decides what a feed line becomes before it
reaches Cloudflare and the two WAF panels: `parseEntry` turns one line into
the single canonical string of the range it names, or null, and
`isPrivateOrLocal` says whether that range touches non-public space. It owns
`src/ip.js#parseEntry` and `src/ip.js#isPrivateOrLocal`.

```js
parseEntry('2001:0DB8::0001/128 # x') // → '2001:db8::1': one string per range
parseEntry('::ffff:1.2.3.0/120')      // → '1.2.3.0/24': a mapped range is an IPv4 range
parseEntry('1.2.3.4/7')               // → null: outside the Cloudflare prefix limits
isPrivateOrLocal('::fffe:0:0/95')     // → true: it covers ::ffff:10.0.0.0/104
isPrivateOrLocal('23.0.0.0/8')        // → false: public space passes
```

`10.0.0.1` is rejected, and so is `::ffff:10.0.0.1`, because the code reads a
mapped address as the IPv4 address it carries. So what about
`::fffe:0:0/95`? It is a plain IPv6 range, but it contains every mapped
address, `::ffff:10.0.0.1` among them, so it must be rejected too. The same
goes for `255.255.255.254/31`, which contains the broadcast address.

Two parts make this easy to get wrong. The mapped block: IPv4 is the block
`::ffff:0:0/96` of the IPv6 space, so an IPv4 range and the mapped IPv6
range with 96 added to its prefix are one range and must give one string.
The block table: the non-public ranges, which the code checks in two ways,
by ipaddr's range name for one address and by overlap with `BLOCKED_CIDRS`
for a range. One table must decide both.

canonical form: for every line whose first whitespace-separated token is a
strict address (four-part decimal IPv4, or IPv6 without a zone ID) with an
optional prefix inside the limits, `parseEntry` returns the canonical string
of the range: the network address, lowercase RFC 5952 for IPv6, no prefix on
a single host, and IPv4 for a mapped range. That string parses to itself.
(`src/ip.js` parseEntry JSDoc: "Notation variants ... normalize to the same
string, which is what makes set-based deduplication exact".)

rejected lines: for every blank line, comment, or line whose first token is
shorthand, hex, octal, a zero-padded octet, a zone ID, more than one slash,
`::` followed directly by a dotted quad (`::8.8.8.8`, the deprecated
IPv4-compatible form), or a prefix outside IPv4 /8-/32, IPv6 /12-/128, or
mapped /104-/128, `parseEntry` returns null. (`src/ip.js` PREFIX_LIMITS and
parseStrictAddr comments; AGENTS.md "strict four-part IPv4, Cloudflare prefix
limits"; the `::8.8.8.8` rule by decision of Yihong, GitHub hong-tm,
2026-12-11, because ipaddr.js 2.5.0 reads it as `::ffff:8.8.8.8` while
`0:0:0:0:0:0:8.8.8.8`, the same address, parses as `::808:808`.)

non-public ranges: for every line, `isPrivateOrLocal` is true exactly when
the line is an entry whose range overlaps the block table: IPv4 0/8, 10/8,
100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 224/4 and
255.255.255.255, those same blocks inside the mapped block, and IPv6 ::, ::1,
fe80::/10, fc00::/7 and ff00::/8. A line that is not an entry gives false.
(`src/ip.js` NON_PUBLIC_RANGES: "must never land on a WAF blocklist", and
BLOCKED_CIDRS: "a spanning range cannot smuggle internal space onto the
WAFs"; decisions by Yihong, GitHub hong-tm, 2026-12-10.) A break here puts
internal space on a production WAF, or drops a public range from all three.

no throw: for every string, both functions return. `fetchFeed` does not
guard `parseEntry` per line, so one throw fails the whole feed.

The model reads only the history: it places the written address in the
128-bit space (IPv4 inside the mapped block), applies the limits, masks the
host bits, renders the string, and intersects the range with the block table.
It never calls ipaddr.js. The histories spell each address many ways (case,
zero padding, which zero run is compressed, a dotted IPv4 tail, leading
whitespace, trailing columns) and pick values at the edges of every block.
The driver records `parseEntry(line)`, `parseEntry` of that result, and
`isPrivateOrLocal(line)`, with any throw recorded as an error value.

Limits: prefixes are never written with leading zeros (`/024`), so whether
they are accepted is not checked. Lines contain only ASCII spaces and tabs as
whitespace. The private verdict is checked on the written line, not on
Cloudflare items that are kept raw.
*/
import fc from 'fast-check'
import { oracleProperty, differs, pass, violation } from '@tanstack/oracles'
import type { Observation, Verdict } from '@tanstack/oracles'
// Loaded in the driver, so a module that fails to load is an observation, not a crash of this file.
const loadIp = (): Promise<typeof import('../src/ip.js')> => import('../src/ip.js')

// ---------- Histories: one feed line, described by what it names and how it is spelled ----------

type Spelling = {
  /** Uppercase hex digits. */
  upper: boolean
  /** Pad every hextet to four digits. */
  pad: boolean
  /** Which run of zero hextets to write as '::' (-1: none; taken modulo the runs present). */
  compress: number
  /** Write the last 32 bits as a dotted quad. */
  dottedTail: boolean
}

type Decor = { lead: string; trail: string }

type V4Line = Decor & { kind: 'v4'; value: bigint; prefix: number | null }
type V6Line = Decor & { kind: 'v6'; value: bigint; prefix: number | null; spelling: Spelling }
type BadLine = Decor & { kind: 'bad'; shape: number; n: number }
type QuietLine = { kind: 'blank'; text: string } | { kind: 'comment'; lead: string; text: string }
type Line = V4Line | V6Line | BadLine | QuietLine

const V4_MAX = (1n << 32n) - 1n
const V6_MAX = (1n << 128n) - 1n
// The mapped block, ::ffff:0:0/96 (RFC 4291 2.5.5.2): IPv4 lives here.
const MAPPED = 0xffffn << 32n

const v4 = (a: number, b: number, c: number, d: number) => BigInt(((a << 24) >>> 0) + (b << 16) + (c << 8) + d)

// The block table, as [first address, prefix] in 128-bit space. Authority:
// src/ip.js NON_PUBLIC_RANGES and BLOCKED_CIDRS; 255.255.255.255 and the
// mapped copies by decision of Yihong (GitHub hong-tm), 2026-12-10.
const V4_BLOCKS: ReadonlyArray<[bigint, number]> = [
  [v4(0, 0, 0, 0), 8], [v4(10, 0, 0, 0), 8], [v4(100, 64, 0, 0), 10], [v4(127, 0, 0, 0), 8],
  [v4(169, 254, 0, 0), 16], [v4(172, 16, 0, 0), 12], [v4(192, 168, 0, 0), 16], [v4(224, 0, 0, 0), 4],
  [v4(255, 255, 255, 255), 32],
]
const V6_BLOCKS: ReadonlyArray<[bigint, number]> = [
  [0n, 128], [1n, 128], [0xfe80n << 112n, 10], [0xfc00n << 112n, 7], [0xff00n << 112n, 8],
]
const BLOCKS: ReadonlyArray<[bigint, number]> = [
  ...V4_BLOCKS.map(([first, p]): [bigint, number] => [MAPPED | first, p + 96]),
  ...V6_BLOCKS,
]

const hostMask = (p128: number) => (1n << BigInt(128 - p128)) - 1n

// Values at the edges of every block, of the mapped block, and of the
// ranges that span it. The random draws around them cover the rest.
const v4Edges = V4_BLOCKS.flatMap(([first, p]) => {
  const last = first | ((1n << BigInt(32 - p)) - 1n)
  return [first, last, first - 1n, last + 1n].filter((x) => x >= 0n && x <= V4_MAX)
})
const v6Edges = [
  ...BLOCKS.flatMap(([first, p]) => [first, first | hostMask(p), first - 1n, (first | hostMask(p)) + 1n]),
  MAPPED - 1n, MAPPED, MAPPED | V4_MAX, (MAPPED | V4_MAX) + 1n, 0xfffen << 32n, 0x8000n << 32n,
].filter((x) => x >= 0n && x <= V6_MAX)

const decor = {
  lead: fc.constantFrom('', ' ', '\t', '  '),
  trail: fc.constantFrom('', ' ', '\t', ' # note', '\t; SBL123', '  2026-01-01 scanner'),
}
const prefix = fc.oneof(
  fc.constant(null),
  fc.integer({ min: 0, max: 40 }),
  fc.integer({ min: 0, max: 140 }),
)
const v4Line: fc.Arbitrary<V4Line> = fc.record({
  kind: fc.constant('v4' as const),
  value: fc.oneof(fc.bigInt({ min: 0n, max: V4_MAX }), fc.constantFrom(...v4Edges)),
  prefix,
  ...decor,
})
const v6Line: fc.Arbitrary<V6Line> = fc.record({
  kind: fc.constant('v6' as const),
  value: fc.oneof(
    fc.bigInt({ min: 0n, max: V6_MAX }),
    fc.constantFrom(...v6Edges),
    fc.bigInt({ min: MAPPED, max: MAPPED | V4_MAX }),
    fc.bigInt({ min: 0n, max: 1n << 48n }),
  ),
  prefix,
  spelling: fc.record({
    upper: fc.boolean(),
    pad: fc.boolean(),
    compress: fc.integer({ min: -1, max: 3 }),
    dottedTail: fc.boolean(),
  }),
  ...decor,
})
const BAD_SHAPES = 15
const badLine: fc.Arbitrary<BadLine> = fc.record({
  kind: fc.constant('bad' as const),
  shape: fc.integer({ min: 0, max: BAD_SHAPES - 1 }),
  n: fc.integer({ min: 0, max: 300 }),
  ...decor,
})
const quietLine: fc.Arbitrary<QuietLine> = fc.oneof(
  fc.record({ kind: fc.constant('blank' as const), text: fc.constantFrom('', ' ', '\t', '   ') }),
  fc.record({
    kind: fc.constant('comment' as const),
    lead: decor.lead,
    text: fc.constantFrom('#', '# 10.0.0.0/8', '#1.2.3.4', '## header'),
  }),
)
const line: fc.Arbitrary<Line> = fc.oneof(
  { arbitrary: v4Line, weight: 3 },
  { arbitrary: v6Line, weight: 3 },
  { arbitrary: badLine, weight: 1 },
  { arbitrary: quietLine, weight: 1 },
)

// ---------- Rendering a history to the text of the line (the plan) ----------

const dotted = (n: bigint) => [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 255n)).join('.')

function spellV6(value: bigint, s: Spelling): string {
  const groups = Array.from({ length: 8 }, (_, i) => Number((value >> BigInt(112 - 16 * i)) & 0xffffn))
  const hexCount = s.dottedTail ? 6 : 8
  const tokens = groups.slice(0, hexCount).map((g) => {
    const h = s.pad ? g.toString(16).padStart(4, '0') : g.toString(16)
    return s.upper ? h.toUpperCase() : h
  })
  if (s.dottedTail) tokens.push(dotted(value & V4_MAX))
  // Runs of zero hextets; RFC 4291 2.2 lets '::' stand for any one of them.
  const runs: Array<[number, number]> = []
  for (let i = 0; i < hexCount; ) {
    if (groups[i] !== 0) { i++; continue }
    let j = i
    while (j < hexCount && groups[j] === 0) j++
    runs.push([i, j])
    i = j
  }
  if (s.compress < 0 || runs.length === 0) return tokens.join(':')
  const [from, to] = runs[s.compress % runs.length]
  return `${tokens.slice(0, from).join(':')}::${tokens.slice(to).join(':')}`
}

// Each shape is invalid on its own terms, whatever n is.
function spellBad(shape: number, n: number): string {
  switch (shape) {
    case 0: return `1.2.3.${256 + n}` // octet above 255
    case 1: return `0${1 + (n % 9)}.2.3.4` // zero-padded octet (octal reading)
    case 2: return `${n}.2.3` // three parts
    case 3: return String(n) // shorthand number such as 404
    case 4: return `0x${(n % 256).toString(16)}.1.1.1` // hex octet
    case 5: return `fe80::${n.toString(16)}%eth0` // zone ID
    case 6: return `1.2.3.0/24/${n}` // two slashes
    case 7: return '1.2.3.0/' // empty prefix
    case 8: return `1.2.3.0/+${n % 33}` // signed prefix
    case 9: return `1.2.3.0/x${n}` // non-numeric prefix
    case 10: return `2001:${(0x10000 + n).toString(16)}::1` // five-digit hextet
    case 11: return `1::${n.toString(16)}::3` // two '::'
    case 12: return `host${n}.example.com` // a name
    case 13: return `1.2.3.${n % 256};x` // trailing text glued to the token
    default: return `1:2:3:4:5:6:7:8:${n.toString(16)}` // nine hextets
  }
}

const withPrefix = (text: string, p: number | null) => (p === null ? text : `${text}/${p}`)

function render(l: Line): string {
  switch (l.kind) {
    case 'v4': return l.lead + withPrefix(dotted(l.value), l.prefix) + l.trail
    case 'v6': return l.lead + withPrefix(spellV6(l.value, l.spelling), l.prefix) + l.trail
    case 'bad': return l.lead + spellBad(l.shape, l.n) + l.trail
    case 'blank': return l.text
    case 'comment': return l.lead + l.text
  }
}

type Plan = { history: Line; text: string }
const resolve = (history: Line): Plan => ({ history, text: render(history) })

// ---------- The model ----------

/** `::` followed directly by a dotted quad, the deprecated IPv4-compatible spelling (RFC 4291 2.5.5.1). */
const compatibleSpelling = (l: V6Line) => /^::\d+\.\d+\.\d+\.\d+$/.test(spellV6(l.value, l.spelling))

/** The written address and prefix in 128-bit space, or null for a line that names no address. */
function written(l: Line): { base: bigint; p128: number } | null {
  if (l.kind === 'v4') return { base: MAPPED | l.value, p128: (l.prefix ?? 32) + 96 }
  if (l.kind === 'v6' && compatibleSpelling(l)) return null
  if (l.kind === 'v6') return { base: l.value, p128: l.prefix ?? 128 }
  return null
}

function rfc5952(n: bigint): string {
  const g = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(112 - 16 * i)) & 0xffffn))
  let best = -1
  let bestLen = 1
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) { i++; continue }
    let j = i
    while (j < 8 && g[j] === 0) j++
    if (j - i > bestLen) { best = i; bestLen = j - i }
    i = j
  }
  const hex = g.map((x) => x.toString(16))
  return best < 0 ? hex.join(':') : `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`
}

type Range = { first: bigint; p128: number }
type Expected = { entry: string | null; range: Range | null; nonPublic: boolean }

function model(plan: Plan): Expected {
  const w = written(plan.history)
  if (w === null) return { entry: null, range: null, nonPublic: false }
  // The mapped block decides the limits: a written mapped address is an IPv4
  // address, so its prefix limits are IPv4's plus 96.
  const mapped = w.base >> 32n === 0xffffn
  const [lo, hi] = mapped ? [104, 128] : [12, 128]
  if (w.p128 < lo || w.p128 > hi) return { entry: null, range: null, nonPublic: false }
  const first = w.base & ~hostMask(w.p128)
  const text = mapped ? dotted(first & V4_MAX) : rfc5952(first)
  const p = mapped ? w.p128 - 96 : w.p128
  const entry = p === (mapped ? 32 : 128) ? text : `${text}/${p}`
  const last = first | hostMask(w.p128)
  const nonPublic = BLOCKS.some(([b, bp]) => first <= (b | hostMask(bp)) && b <= last)
  return { entry, range: { first, p128: w.p128 }, nonPublic }
}

// ---------- The driver ----------

type Failure = { error: string }
const attempt = <T>(f: () => T): T | Failure => {
  try {
    return f()
  } catch (e) {
    return { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }
  }
}

async function driver(plan: { text: string }, observe: (checkpoint: string, value: unknown) => void) {
  let ip: typeof import('../src/ip.js')
  try {
    ip = await loadIp()
  } catch (e) {
    observe('load', attempt(() => { throw e }))
    return
  }
  const { parseEntry, isPrivateOrLocal } = ip
  const entry = attempt(() => parseEntry(plan.text))
  observe('entry', entry)
  if (typeof entry === 'string') observe('reparse', attempt(() => parseEntry(entry)))
  observe('nonPublic', attempt(() => isPrivateOrLocal(plan.text)))
}

const seen = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((o) => o.checkpoint === checkpoint)?.value

// ---------- Reach: the states each law needs, read off the plan ----------

function reached(plan: Plan): Array<string> {
  const states: Array<string> = []
  const l = plan.history
  const e = model(plan)
  const w = written(l)
  if (l.kind === 'bad') states.push('malformed token')
  if (l.kind === 'v6' && compatibleSpelling(l)) states.push('ipv4-compatible spelling')
  if (l.kind === 'v6' && w && w.base >> 32n === 0xffffn && (w.p128 === 104 || w.p128 === 128)) states.push(`mapped /${w.p128}`)
  if (l.kind === 'blank' || l.kind === 'comment') states.push('blank or comment')
  if (w && e.entry === null) states.push(w.base >> 32n === 0xffffn && l.kind === 'v6' ? 'mapped prefix out of limits' : 'prefix out of limits')
  if (e.range) {
    const { first, p128 } = e.range
    if (w && w.base !== first) states.push('host bits set')
    if (l.kind === 'v6' && first >> 32n === 0xffffn) states.push('mapped address')
    if (l.kind === 'v6' && l.spelling.dottedTail) states.push('dotted tail')
    if (first <= MAPPED && (MAPPED | V4_MAX) <= (first | hostMask(p128)) && p128 < 96) states.push('covers the mapped block')
    if (first <= (MAPPED | V4_MAX) && (MAPPED | V4_MAX) <= (first | hostMask(p128)) && first >> 32n === 0xffffn && p128 < 128) states.push('contains broadcast')
    states.push(e.nonPublic ? 'non-public range' : 'public range')
  }
  return states
}

// ---------- Constructed histories ----------

const plainSpelling: Spelling = { upper: false, pad: false, compress: 0, dottedTail: false }
const asV6 = (g: Line, value: bigint, p: number | null): V6Line => ({
  kind: 'v6', value, prefix: p,
  spelling: g.kind === 'v6' ? g.spelling : plainSpelling,
  lead: g.kind === 'v6' || g.kind === 'v4' || g.kind === 'bad' ? g.lead : '',
  trail: g.kind === 'v6' || g.kind === 'v4' || g.kind === 'bad' ? g.trail : '',
})
const asV4 = (g: Line, value: bigint, p: number | null): V4Line => ({
  kind: 'v4', value, prefix: p,
  lead: g.kind === 'v6' || g.kind === 'v4' || g.kind === 'bad' ? g.lead : '',
  trail: g.kind === 'v6' || g.kind === 'v4' || g.kind === 'bad' ? g.trail : '',
})
const genV4 = (g: Line) => (g.kind === 'v4' ? g.value : v4(23, 1, 2, 3))

const constructed = [
  { name: 'v4 range with host bits', enters: ['host bits set', 'public range'],
    build: (g: Line): Line => asV4(g, v4(23, 9, 8, 7), 20) },
  { name: 'mapped range', enters: ['mapped address', 'host bits set'],
    build: (g: Line): Line => asV6(g, MAPPED | genV4(g) | 1n, 120) },
  { name: 'dotted tail', enters: ['dotted tail'],
    build: (g: Line): Line => ({ ...asV6(g, (0x2400n << 112n) | genV4(g), null), spelling: { ...plainSpelling, dottedTail: true } }) },
  { name: 'v4 prefix out of limits', enters: ['prefix out of limits'],
    build: (g: Line): Line => asV4(g, genV4(g), 7) },
  { name: 'mapped /104', enters: ['mapped /104'],
    build: (g: Line): Line => asV6(g, MAPPED | genV4(g), 104) },
  { name: 'mapped /128', enters: ['mapped /128'],
    build: (g: Line): Line => asV6(g, MAPPED | genV4(g), 128) },
  { name: 'mapped prefix out of limits', enters: ['mapped prefix out of limits'],
    build: (g: Line): Line => asV6(g, MAPPED | genV4(g), 103) },
  { name: 'ipv4-compatible spelling', enters: ['ipv4-compatible spelling'],
    build: (g: Line): Line => ({ ...asV6(g, genV4(g), null), spelling: { ...plainSpelling, dottedTail: true } }) },
  { name: 'malformed token', enters: ['malformed token'],
    build: (g: Line): Line => (g.kind === 'bad' ? g : { kind: 'bad', shape: 3, n: 255, lead: '', trail: '' }) },
  { name: 'blank or comment', enters: ['blank or comment'],
    build: (g: Line): Line => (g.kind === 'blank' || g.kind === 'comment' ? g : { kind: 'comment', lead: '', text: '# 10.0.0.0/8' }) },
  { name: 'range spanning 172.16/12', enters: ['non-public range', 'host bits set'],
    build: (g: Line): Line => asV4(g, v4(172, 0, 0, 1), 8) },
  { name: 'range containing broadcast', enters: ['contains broadcast', 'non-public range'],
    build: (g: Line): Line => asV4(g, v4(255, 255, 255, 254), 31) },
  { name: 'range covering the mapped block', enters: ['covers the mapped block', 'non-public range'],
    build: (g: Line): Line => asV6(g, 0xfffen << 32n, 95) },
] as const

const states = [
  'host bits set', 'public range', 'mapped address', 'dotted tail', 'prefix out of limits',
  'mapped prefix out of limits', 'malformed token', 'blank or comment', 'non-public range',
  'contains broadcast', 'covers the mapped block', 'ipv4-compatible spelling',
  'mapped /104', 'mapped /128',
]

const histories = (names: ReadonlyArray<string>) => ({
  arbitrary: line,
  states: states.filter((s) => constructed.some((c) => names.includes(c.name) && (c.enters as ReadonlyArray<string>).includes(s))),
  measured: states.filter((s) => !constructed.some((c) => names.includes(c.name) && (c.enters as ReadonlyArray<string>).includes(s))),
  runs: 300,
  fixedSeeds: [1],
  constructed: constructed.filter((c) => names.includes(c.name)),
})

const shared = {
  resolve,
  model: (plan: Plan) => model(plan),
  reached: (plan: Plan) => reached(plan),
  driver,
}

// ---------- canonical form ----------

oracleProperty({
  id: 'ip-entry/canonical-form',
  law: {
    statement:
      'For every line whose first token is a strict address with an optional prefix inside the limits, parseEntry returns the canonical string of the range (network address, lowercase RFC 5952 IPv6, no prefix on a host, IPv4 for a mapped range), and that string parses to itself.',
    authority:
      'src/ip.js parseEntry JSDoc ("Notation variants ... normalize to the same string, which is what makes set-based deduplication exact"); README "removing duplicates". Approved by Yihong (GitHub hong-tm), 2026-12-10.',
    limits: 'Prefixes are never written with leading zeros; whitespace is ASCII space and tab only.',
  },
  histories: histories(['v4 range with host bits', 'mapped range', 'dotted tail', 'mapped /104', 'mapped /128']),
  ...shared,
  owns: ['src/ip.js#parseEntry', 'src/ip.js#isPrivateOrLocal'],
  // The early returns (blank or comment, extra slashes) and the overlap test's
  // short circuit are fast paths: losing one gives the same answers with more work.
  work: { ratio: 1 },
  check: (_plan, trace, expected): Verdict => {
    if (expected.entry === null) return pass
    return (
      differs('entry', 'canonical form', seen(trace, 'entry'), expected.entry) ??
      differs('reparse', 'canonical form', seen(trace, 'reparse'), expected.entry, 'the canonical string does not parse to itself') ??
      pass
    )
  },
  calibrations: [
    {
      name: 'host prefix kept',
      law: 'canonical form',
      history: { constructed: 'dotted tail' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'entry' && typeof o.value === 'string' ? { ...o, value: `${o.value}/128` } : o)),
    },
    {
      name: 'host bits kept',
      law: 'canonical form',
      history: { constructed: 'v4 range with host bits' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'entry' ? { ...o, value: '23.9.8.7/20' } : o)),
    },
  ],
})

// ---------- rejected lines ----------

oracleProperty({
  id: 'ip-entry/rejected-lines',
  law: {
    statement:
      'For every blank line, comment, or line whose first token is shorthand, hex, octal, a zero-padded octet, a zone ID, more than one slash, "::" followed directly by a dotted quad, or a prefix outside IPv4 /8-/32, IPv6 /12-/128 or mapped /104-/128, parseEntry returns null.',
    authority:
      'src/ip.js PREFIX_LIMITS and parseStrictAddr comments; AGENTS.md "strict four-part IPv4, Cloudflare prefix limits (/8-/32, /12-/128)"; test_sync_blocklist.js "numeric shorthand, hex and octal are garbage". Approved by Yihong (GitHub hong-tm), 2026-12-10; the "::" plus dotted quad rule by his decision of 2026-12-11.',
    limits: 'Malformed tokens come from fifteen shapes; prefixes with leading zeros are not generated.',
  },
  histories: histories(['v4 prefix out of limits', 'mapped prefix out of limits', 'ipv4-compatible spelling', 'malformed token', 'blank or comment']),
  ...shared,
  owns: ['src/ip.js#parseEntry', 'src/ip.js#isPrivateOrLocal'],
  check: (_plan, trace, expected): Verdict =>
    expected.entry !== null ? pass : differs('entry', 'rejected lines', seen(trace, 'entry'), null) ?? pass,
  calibrations: [
    {
      name: 'shorthand accepted',
      law: 'rejected lines',
      history: { constructed: 'malformed token' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'entry' ? { ...o, value: '0.0.1.148' } : o)),
    },
    {
      name: '::8.8.8.8 read as IPv4',
      law: 'rejected lines',
      history: { constructed: 'ipv4-compatible spelling' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'entry' ? { ...o, value: '23.1.2.3' } : o)),
    },
  ],
})

// ---------- non-public ranges ----------

oracleProperty({
  id: 'ip-entry/non-public-ranges',
  law: {
    statement:
      'For every line, isPrivateOrLocal is true exactly when the line is an entry whose range overlaps the block table: IPv4 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 224/4 and 255.255.255.255, the same blocks inside ::ffff:0:0/96, and IPv6 ::, ::1, fe80::/10, fc00::/7, ff00::/8.',
    authority:
      'src/ip.js NON_PUBLIC_RANGES ("must never land on a WAF blocklist") and BLOCKED_CIDRS ("a spanning range cannot smuggle internal space onto the WAFs"); test_sync_blocklist.js isPrivateOrLocal test. Decision by Yihong (GitHub hong-tm), 2026-12-10: a range containing 255.255.255.255 is rejected, and an IPv6 range covering mapped non-public addresses is rejected.',
    limits: 'Checked on written lines; Cloudflare items kept raw are not generated.',
  },
  histories: histories(['range spanning 172.16/12', 'range containing broadcast', 'range covering the mapped block', 'v4 range with host bits']),
  ...shared,
  owns: ['src/ip.js#parseEntry', 'src/ip.js#isPrivateOrLocal'],
  check: (_plan, trace, expected): Verdict =>
    differs('nonPublic', 'non-public ranges', seen(trace, 'nonPublic'), expected.nonPublic) ?? pass,
  calibrations: [
    {
      name: 'spanning range let through',
      law: 'non-public ranges',
      history: { constructed: 'range spanning 172.16/12' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'nonPublic' ? { ...o, value: false } : o)),
    },
    {
      name: 'public range rejected',
      law: 'non-public ranges',
      history: { constructed: 'v4 range with host bits' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'nonPublic' ? { ...o, value: true } : o)),
    },
  ],
})

// ---------- no throw ----------

type AnyText = { kind: 'text'; text: string }
const anyText: fc.Arbitrary<Line | AnyText> = fc.oneof(
  line,
  fc.record({ kind: fc.constant('text' as const), text: fc.string({ unit: 'binary', maxLength: 120 }) }),
)

oracleProperty({
  id: 'ip-entry/no-throw',
  law: {
    statement: 'For every string, parseEntry and isPrivateOrLocal return instead of throwing.',
    authority: 'src/feed.js fetchFeed calls parseEntry on every line inside one try, so a throw fails the whole feed; AGENTS.md "Every IO entry point catches its own errors".',
    limits: 'Strings up to 120 code points.',
  },
  histories: {
    arbitrary: anyText,
    states: ['arbitrary text'],
    runs: 300,
    fixedSeeds: [1],
    constructed: [
      { name: 'arbitrary text', enters: ['arbitrary text'],
        build: (g: Line | AnyText): Line | AnyText => (g.kind === 'text' ? g : { kind: 'text', text: render(g) + '/\u0000' }) },
    ],
  },
  resolve: (h: Line | AnyText) => ({ text: h.kind === 'text' ? h.text : render(h), raw: h.kind === 'text' }),
  model: () => null,
  reached: (plan) => (plan.raw ? ['arbitrary text'] : []),
  driver,
  owns: ['src/ip.js#parseEntry', 'src/ip.js#isPrivateOrLocal'],
  check: (_plan, trace): Verdict => {
    const thrown = trace.find((o) => typeof o.value === 'object' && o.value !== null && 'error' in o.value)
    return thrown ? violation(thrown.checkpoint, `threw ${(thrown.value as Failure).error}`, 'no throw') : pass
  },
  calibrations: [
    {
      name: 'a throw is caught',
      law: 'no throw',
      history: { constructed: 'arbitrary text' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'entry' ? { ...o, value: { error: 'TypeError: boom' } } : o)),
    },
  ],
})
