#!/usr/bin/env node

// Reproducible offline performance benchmark for cf-blocklist-sync.
// Runs end-to-end main() and probe() against a real local node:http mock server
// (127.0.0.1:0) with simulated RTT, response compression, and real TCP socket
// wire-byte accounting, plus CPU/wall microbenchmarks over realistic fixtures.
//
// Usage:
//   node bench/sync_bench.js [options]
//   npm run bench
//   npm run bench -- --json > baseline.json
//   npm run bench -- --compare baseline.json
//   npm run bench -- --compare baseline.json --candidate after.json

import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { main, dropPrivateEntries, mirrorSetOf } from '../src/main.js';
import { probe } from '../src/probe.js';
import { parseEntry, normalizeCfItem, isPrivateOrLocal } from '../src/ip.js';
import { mergeFeeds } from '../src/feed.js';
import { computeToAdd } from '../src/diff.js';
import { cdnflyBlackSet } from '../src/cdn_cdnfly.js';
import { trimTrailingSlash } from '../src/http.js';
import { readOnlyFetch, watchWire, wireWrites } from '../src/readonly.js';

import { buildFixturePair, DEFAULT_SEED } from './fixtures.js';
import { startMockServer } from './mock_server.js';

/** @typedef {import('./fixtures.js').BenchmarkFixture} BenchmarkFixture */
/** @typedef {import('./mock_server.js').MockServerState} MockServerState */
/** @typedef {import('../src/probe.js').ProbeReport} ProbeReport */
/** @typedef {import('../src/readonly.js').GuardedFetch} GuardedFetch */
/** @typedef {import('../src/readonly.js').RequestRecord} RequestRecord */

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   kind: 'main' | 'probe',
 *   profile: 'steady' | 'large',
 *   rttMs: number,
 *   iterations: number,
 *   wallMedianMs: number,
 *   wallP95Ms: number,
 *   wallMinMs: number,
 *   wallMaxMs: number,
 *   cpuMedianMs: number,
 *   cpuP95Ms: number,
 *   wireBytesSent: number,
 *   wireBytesReceived: number,
 *   wireSentKB: number,
 *   wireReceivedKB: number,
 *   httpRequests: number,
 *   tcpConnections: number,
 *   peakHeapUsedMB: number,
 *   peakRssMB: number,
 *   verified: boolean,
 *   summary: string,
 * }} E2eScenarioResult
 *
 * @typedef {{
 *   id: string,
 *   label: string,
 *   items: number,
 *   iterations: number,
 *   wallMedianMs: number,
 *   wallP95Ms: number,
 *   cpuMedianMs: number,
 *   cpuP95Ms: number,
 *   throughputOpsSec: number,
 *   peakHeapUsedMB: number,
 * }} MicroBenchResult
 *
 * @typedef {{
 *   meta: {
 *     timestamp: string,
 *     nodeVersion: string,
 *     platform: string,
 *     arch: string,
 *     seed: number,
 *     rttMs: number,
 *     compress: boolean,
 *     e2eIterations: number,
 *     microIterations: number,
 *     warmup: number,
 *     fixtureStats: {
 *       ipv4FeedLines: number,
 *       ipv6FeedLines: number,
 *       feedMergedPublic: number,
 *       privateDropped: number,
 *       steadyCfDelta: number,
 *       largeCfDelta: number,
 *     },
 *   },
 *   e2e: E2eScenarioResult[],
 *   micro: MicroBenchResult[],
 *   memory: {
 *     peakHeapUsedMB: number,
 *     peakRssMB: number,
 *     maxRssMB: number,
 *   },
 *   totalDurationMs: number,
 * }} BenchmarkReport
 */

/** @param {number} n @param {number} [digits] */
const round = (n, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

/** @param {number[]} values */
export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/** @param {number[]} values @param {number} p */
export function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** @param {NodeJS.CpuUsage} start */
const cpuElapsedMs = (start) => {
  const diff = process.cpuUsage(start);
  return (diff.user + diff.system) / 1000;
};

const MB = 1024 * 1024;

/**
 * Run an async function while silencing console.log/warn/error from src/.
 * Captures stderr lines so they can be surfaced if an error is thrown.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{result: T, errors: string[]}>}
 */
async function runSilently(fn) {
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  /** @type {string[]} */
  const errors = [];
  console.log = () => {};
  console.warn = () => {};
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const result = await fn();
    return { result, errors };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

/**
 * Check exact set equality.
 * @param {Set<string>} actual
 * @param {Set<string>} expected
 * @param {string} label
 */
function assertSetEqual(actual, expected, label) {
  if (actual.size !== expected.size) {
    throw new Error(`${label}: expected ${expected.size} unique items, got ${actual.size}`);
  }
  for (const item of expected) {
    if (!actual.has(item)) {
      throw new Error(`${label}: missing expected item ${item}`);
    }
  }
}

/**
 * Assert functional correctness of one mocked main() sync run.
 * @param {BenchmarkFixture} fixture
 * @param {number} exitCode
 * @param {MockServerState} state
 * @param {string[]} errors
 * @param {string} label
 */
function assertMainCorrect(fixture, exitCode, state, errors, label) {
  if (exitCode !== 0) {
    throw new Error(`${label}: main() exited ${exitCode}; errors: ${errors.join(' | ')}`);
  }
  const exp = fixture.expected;
  if (state.cfAddedItems.length !== exp.cfToAddCount) {
    throw new Error(`${label}: CF added ${state.cfAddedItems.length}, expected ${exp.cfToAddCount}`);
  }
  assertSetEqual(new Set(state.cfAddedItems), exp.cfToAddSet, `${label} CF added set`);
  if (state.cfItems.length !== exp.cfInitialTotal + exp.cfToAddCount) {
    throw new Error(`${label}: CF total ${state.cfItems.length}, expected ${exp.cfInitialTotal + exp.cfToAddCount}`);
  }
  const expectedPuts = exp.cdnflyToAddCount > 0 ? 1 : 0;
  if (state.cdnflyPutCount !== expectedPuts) {
    throw new Error(`${label}: cdnfly PUT count ${state.cdnflyPutCount}, expected ${expectedPuts}`);
  }
  const finalCdnflySet = cdnflyBlackSet(state.cdnflyValue.custom_black);
  if (finalCdnflySet.size !== exp.mirrorSetCount) {
    throw new Error(`${label}: cdnfly custom_black size ${finalCdnflySet.size}, expected ${exp.mirrorSetCount}`);
  }
  if (
    state.cdnflyValue.waf_enable !== true
    || state.cdnflyValue.default_action !== 'block'
    || state.cdnflyValue.white_ip !== fixture.cdnflyInitialValue.white_ip
    || state.cdnflyValue.cc_rule?.rate !== 100
  ) {
    throw new Error(`${label}: cdnfly untouched fields were altered`);
  }
  if (state.goedgeV4Imported.length !== exp.goedgeV4ToAddCount) {
    throw new Error(`${label}: GoEdge v4 imported ${state.goedgeV4Imported.length}, expected ${exp.goedgeV4ToAddCount}`);
  }
  assertSetEqual(new Set(state.goedgeV4Imported), exp.goedgeV4ToAddSet, `${label} GoEdge v4 set`);
  if (state.goedgeV6Imported.length !== exp.goedgeV6ToAddCount) {
    throw new Error(`${label}: GoEdge v6 imported ${state.goedgeV6Imported.length}, expected ${exp.goedgeV6ToAddCount}`);
  }
  assertSetEqual(new Set(state.goedgeV6Imported), exp.goedgeV6ToAddSet, `${label} GoEdge v6 set`);
}

/**
 * Assert functional correctness and read-only wire proof of one probe() run.
 * @param {BenchmarkFixture} fixture
 * @param {ProbeReport} report
 * @param {GuardedFetch} guard
 * @param {RequestRecord[]} wireRequests
 * @param {string[]} allowPost
 * @param {MockServerState} state
 * @param {string[]} errors
 * @param {string} label
 */
function assertProbeCorrect(fixture, report, guard, wireRequests, allowPost, state, errors, label) {
  if (!report.ok) {
    throw new Error(`${label}: probe() returned ok=false; errors: ${errors.join(' | ')}`);
  }
  const exp = fixture.expected;
  if (report.feedEntries !== exp.feedMergedCount || report.privateDropped !== exp.privateDroppedCount) {
    throw new Error(`${label}: probe feed counts mismatch (${report.feedEntries}/${report.privateDropped} vs ${exp.feedMergedCount}/${exp.privateDroppedCount})`);
  }
  if (!report.cloudflare || report.cloudflare.total !== exp.cfInitialTotal || report.cloudflare.toAdd !== exp.cfToAddCount) {
    throw new Error(`${label}: probe cloudflare plan mismatch: ${JSON.stringify(report.cloudflare)}`);
  }
  if (
    report.cdnfly === null
    || report.cdnfly === 'disabled'
    || report.cdnfly.existing !== exp.cdnflyExistingCount
    || report.cdnfly.toAdd !== exp.cdnflyToAddCount
  ) {
    throw new Error(`${label}: probe cdnfly plan mismatch: ${JSON.stringify(report.cdnfly)}`);
  }
  if (!Array.isArray(report.goedge) || report.goedge.length !== 2) {
    throw new Error(`${label}: probe goedge report missing lists`);
  }
  const [g4, g6] = report.goedge;
  if (!g4 || g4.existing !== exp.goedgeV4ExistingCount || g4.toAdd !== exp.goedgeV4ToAddCount) {
    throw new Error(`${label}: probe goedge v4 mismatch: ${JSON.stringify(g4)}`);
  }
  if (!g6 || g6.existing !== exp.goedgeV6ExistingCount || g6.toAdd !== exp.goedgeV6ToAddCount) {
    throw new Error(`${label}: probe goedge v6 mismatch: ${JSON.stringify(g6)}`);
  }
  if (guard.blocked.length > 0) {
    throw new Error(`${label}: readOnlyFetch blocked ${guard.blocked.length} request(s)`);
  }
  const leaked = wireWrites(wireRequests, allowPost);
  if (leaked.length > 0) {
    throw new Error(`${label}: wireWrites detected ${leaked.length} write(s)`);
  }
  if (wireRequests.length !== guard.forwarded.length) {
    throw new Error(`${label}: wire observed ${wireRequests.length} != forwarded ${guard.forwarded.length}`);
  }
  if (state.writeRequestsCount !== 0) {
    throw new Error(`${label}: mock server recorded ${state.writeRequestsCount} write request(s) during probe`);
  }
}

/**
 * Run one e2e scenario (warmup + measured iterations), starting a fresh local
 * mock server on each iteration so TCP connection pooling and mutable target
 * state reflect a cold one-shot CLI run cleanly.
 * @param {{
 *   id: string,
 *   label: string,
 *   kind: 'main' | 'probe',
 *   fixture: BenchmarkFixture,
 *   rttMs: number,
 *   compress: boolean,
 *   warmup: number,
 *   iterations: number,
 *   compressionCache: Map<string, Buffer>,
 *   trackMemory: () => void,
 * }} opts
 * @returns {Promise<E2eScenarioResult>}
 */
async function runE2eScenario(opts) {
  const { id, label, kind, fixture, rttMs, compress, warmup, iterations, compressionCache, trackMemory } = opts;
  /** @type {number[]} */
  const wallSamples = [];
  /** @type {number[]} */
  const cpuSamples = [];
  /** @type {number[]} */
  const sentSamples = [];
  /** @type {number[]} */
  const recvSamples = [];
  /** @type {number[]} */
  const reqSamples = [];
  /** @type {number[]} */
  const connSamples = [];

  let peakHeap = 0;
  let peakRss = 0;
  const sampleMem = () => {
    const m = process.memoryUsage();
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    if (m.rss > peakRss) peakRss = m.rss;
    trackMemory();
  };

  const totalRuns = warmup + iterations;
  for (let i = 0; i < totalRuns; i++) {
    const isMeasured = i >= warmup;
    const server = await startMockServer(fixture, { rttMs, compress, compressionCache });
    try {
      sampleMem();
      const cpuStart = process.cpuUsage();
      const t0 = performance.now();

      if (kind === 'main') {
        const { result: exitCode, errors } = await runSilently(() => main(server.config, server.fetchImpl));
        const wallMs = performance.now() - t0;
        const cpuMs = cpuElapsedMs(cpuStart);
        sampleMem();
        const wireStats = server.getWireStats();
        const state = server.getState();
        assertMainCorrect(fixture, exitCode, state, errors, label);
        if (isMeasured) {
          wallSamples.push(wallMs);
          cpuSamples.push(cpuMs);
          sentSamples.push(wireStats.wireBytesSent);
          recvSamples.push(wireStats.wireBytesReceived);
          reqSamples.push(wireStats.httpRequests);
          connSamples.push(wireStats.tcpConnections);
        }
      } else {
        const allowPost = server.config.goedge ? [`${trimTrailingSlash(server.config.goedge.baseUrl)}/`] : [];
        const wire = watchWire();
        const guard = readOnlyFetch({ allowPost }, server.fetchImpl);
        /** @type {ProbeReport} */
        let report;
        /** @type {string[]} */
        let errors;
        try {
          const out = await runSilently(() => probe(server.config, guard.fetch, fixture.nowMs));
          report = out.result;
          errors = out.errors;
        } finally {
          wire.stop();
        }
        const wallMs = performance.now() - t0;
        const cpuMs = cpuElapsedMs(cpuStart);
        sampleMem();
        const wireStats = server.getWireStats();
        const state = server.getState();
        assertProbeCorrect(fixture, report, guard, wire.requests, allowPost, state, errors, label);
        if (isMeasured) {
          wallSamples.push(wallMs);
          cpuSamples.push(cpuMs);
          sentSamples.push(wireStats.wireBytesSent);
          recvSamples.push(wireStats.wireBytesReceived);
          reqSamples.push(wireStats.httpRequests);
          connSamples.push(wireStats.tcpConnections);
        }
      }
    } finally {
      await server.close();
    }
  }

  const wireBytesSent = Math.round(median(sentSamples));
  const wireBytesReceived = Math.round(median(recvSamples));
  const exp = fixture.expected;
  const summary = kind === 'main'
    ? `exit=0, +${exp.cfToAddCount} CF, +${exp.cdnflyToAddCount} cdnfly, +${exp.goedgeV4ToAddCount}v4/+${exp.goedgeV6ToAddCount}v6 GoEdge`
    : `ok=true, 0 writes, plan: +${exp.cfToAddCount} CF / +${exp.cdnflyToAddCount} cdnfly / +${exp.goedgeV4ToAddCount + exp.goedgeV6ToAddCount} GoEdge`;

  return {
    id,
    label,
    kind,
    profile: fixture.profile,
    rttMs,
    iterations,
    wallMedianMs: round(median(wallSamples)),
    wallP95Ms: round(percentile(wallSamples, 95)),
    wallMinMs: round(Math.min(...wallSamples)),
    wallMaxMs: round(Math.max(...wallSamples)),
    cpuMedianMs: round(median(cpuSamples)),
    cpuP95Ms: round(percentile(cpuSamples, 95)),
    wireBytesSent,
    wireBytesReceived,
    wireSentKB: round(wireBytesSent / 1024, 1),
    wireReceivedKB: round(wireBytesReceived / 1024, 1),
    httpRequests: Math.round(median(reqSamples)),
    tcpConnections: Math.round(median(connSamples)),
    peakHeapUsedMB: round(peakHeap / MB, 1),
    peakRssMB: round(peakRss / MB, 1),
    verified: true,
    summary,
  };
}

/**
 * Run one synchronous CPU/wall microbenchmark with warmup + measured iterations.
 * @param {{
 *   id: string,
 *   label: string,
 *   items: number,
 *   warmup: number,
 *   iterations: number,
 *   fn: () => number,
 *   trackMemory: () => void,
 * }} opts
 * @returns {MicroBenchResult}
 */
function runMicroBench(opts) {
  const { id, label, items, warmup, iterations, fn, trackMemory } = opts;
  /** @type {number[]} */
  const wallSamples = [];
  /** @type {number[]} */
  const cpuSamples = [];
  let peakHeap = 0;

  const sampleMem = () => {
    const m = process.memoryUsage();
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    trackMemory();
  };

  let sink = 0;
  for (let i = 0; i < warmup + iterations; i++) {
    sampleMem();
    const cpuStart = process.cpuUsage();
    const t0 = performance.now();
    const count = fn();
    const wallMs = performance.now() - t0;
    const cpuMs = cpuElapsedMs(cpuStart);
    sampleMem();
    sink += count;
    if (i >= warmup) {
      wallSamples.push(wallMs);
      cpuSamples.push(cpuMs);
    }
  }
  if (sink < 0) throw new Error(`unreachable sink check for ${id}`);

  const wallMedianMs = median(wallSamples);
  const throughputOpsSec = wallMedianMs > 0 ? Math.round((items / wallMedianMs) * 1000) : 0;

  return {
    id,
    label,
    items,
    iterations,
    wallMedianMs: round(wallMedianMs),
    wallP95Ms: round(percentile(wallSamples, 95)),
    cpuMedianMs: round(median(cpuSamples)),
    cpuP95Ms: round(percentile(cpuSamples, 95)),
    throughputOpsSec,
    peakHeapUsedMB: round(peakHeap / MB, 1),
  };
}

/**
 * Run the full benchmark suite and return a structured report.
 * @param {{
 *   seed?: number,
 *   rttMs?: number,
 *   compress?: boolean,
 *   e2eIterations?: number,
 *   microIterations?: number,
 *   warmup?: number,
 * }} [options]
 * @returns {Promise<BenchmarkReport>}
 */
export async function runBenchmarks({
  seed = DEFAULT_SEED,
  rttMs = 15,
  compress = true,
  e2eIterations = 3,
  microIterations = 5,
  warmup = 1,
} = {}) {
  const suiteStart = performance.now();

  let globalPeakHeap = 0;
  let globalPeakRss = 0;
  const trackMemory = () => {
    const m = process.memoryUsage();
    if (m.heapUsed > globalPeakHeap) globalPeakHeap = m.heapUsed;
    if (m.rss > globalPeakRss) globalPeakRss = m.rss;
  };
  trackMemory();

  const { steady: steadyFixture, large: largeFixture } = buildFixturePair({ seed });
  /** @type {Map<string, Buffer>} */
  const compressionCache = new Map();
  trackMemory();

  // --- End-to-End Scenarios ---
  /** @type {E2eScenarioResult[]} */
  const e2e = [];

  if (rttMs > 0) {
    e2e.push(await runE2eScenario({
      id: 'e2e_main_steady_rtt',
      label: `main() steady (~${steadyFixture.expected.cfToAddCount} delta, ${rttMs}ms RTT)`,
      kind: 'main',
      fixture: steadyFixture,
      rttMs,
      compress,
      warmup,
      iterations: e2eIterations,
      compressionCache,
      trackMemory,
    }));
  }

  e2e.push(await runE2eScenario({
    id: 'e2e_main_steady_rtt0',
    label: `main() steady (~${steadyFixture.expected.cfToAddCount} delta, 0ms RTT)`,
    kind: 'main',
    fixture: steadyFixture,
    rttMs: 0,
    compress,
    warmup,
    iterations: e2eIterations,
    compressionCache,
    trackMemory,
  }));

  if (rttMs > 0) {
    e2e.push(await runE2eScenario({
      id: 'e2e_main_large_rtt',
      label: `main() large (~${largeFixture.expected.cfToAddCount} delta, ${rttMs}ms RTT)`,
      kind: 'main',
      fixture: largeFixture,
      rttMs,
      compress,
      warmup,
      iterations: e2eIterations,
      compressionCache,
      trackMemory,
    }));
  }

  e2e.push(await runE2eScenario({
    id: 'e2e_main_large_rtt0',
    label: `main() large (~${largeFixture.expected.cfToAddCount} delta, 0ms RTT)`,
    kind: 'main',
    fixture: largeFixture,
    rttMs: 0,
    compress,
    warmup,
    iterations: e2eIterations,
    compressionCache,
    trackMemory,
  }));

  e2e.push(await runE2eScenario({
    id: rttMs > 0 ? 'e2e_probe_steady_rtt' : 'e2e_probe_steady_rtt0',
    label: `probe() read-only (${rttMs}ms RTT)`,
    kind: 'probe',
    fixture: steadyFixture,
    rttMs,
    compress,
    warmup,
    iterations: e2eIterations,
    compressionCache,
    trackMemory,
  }));

  // --- Microbenchmarks (full realistic large fixture) ---
  const rawFeedLines = largeFixture.rawFeedLines;
  const cfRawStrings = largeFixture.cfRawStrings;
  const parsedFeedSample = largeFixture.parsedFeedSample;

  // Pre-build inputs for diff/set microbenchmark
  const feedResV4 = { entries: largeFixture.feedV4Set, rejected: 150, ok: true };
  const feedResV6 = { entries: largeFixture.feedV6Set, rejected: 100, ok: true };
  /** @type {Set<string>} */
  const cfExistingSet = new Set();
  for (const raw of cfRawStrings) {
    const n = normalizeCfItem(raw);
    if (n !== null) cfExistingSet.add(n);
  }
  const customBlackText = largeFixture.cdnflyInitialValue.custom_black;

  const microWarmup = Math.max(warmup, 1);
  /** @type {MicroBenchResult[]} */
  const micro = [];

  micro.push(runMicroBench({
    id: 'micro_ip_parse',
    label: 'parseEntry (v4 + v6 raw feed lines)',
    items: rawFeedLines.length,
    warmup: microWarmup,
    iterations: microIterations,
    trackMemory,
    fn: () => {
      let valid = 0;
      for (let i = 0; i < rawFeedLines.length; i++) {
        if (parseEntry(rawFeedLines[i]) !== null) valid += 1;
      }
      return valid;
    },
  }));

  micro.push(runMicroBench({
    id: 'micro_ip_normalize',
    label: 'normalizeCfItem (CF stored items)',
    items: cfRawStrings.length,
    warmup: microWarmup,
    iterations: microIterations,
    trackMemory,
    fn: () => {
      let kept = 0;
      for (let i = 0; i < cfRawStrings.length; i++) {
        if (normalizeCfItem(cfRawStrings[i]) !== null) kept += 1;
      }
      return kept;
    },
  }));

  micro.push(runMicroBench({
    id: 'micro_ip_private',
    label: 'isPrivateOrLocal (parsed feed entries)',
    items: parsedFeedSample.length,
    warmup: microWarmup,
    iterations: microIterations,
    trackMemory,
    fn: () => {
      let priv = 0;
      for (let i = 0; i < parsedFeedSample.length; i++) {
        if (isPrivateOrLocal(parsedFeedSample[i])) priv += 1;
      }
      return priv;
    },
  }));

  const ipTotalItems = rawFeedLines.length + cfRawStrings.length + parsedFeedSample.length;
  micro.push(runMicroBench({
    id: 'micro_ip_combined',
    label: 'IP hot path combined (parse + norm + priv)',
    items: ipTotalItems,
    warmup: microWarmup,
    iterations: microIterations,
    trackMemory,
    fn: () => {
      let acc = 0;
      for (let i = 0; i < rawFeedLines.length; i++) {
        if (parseEntry(rawFeedLines[i]) !== null) acc += 1;
      }
      for (let i = 0; i < cfRawStrings.length; i++) {
        if (normalizeCfItem(cfRawStrings[i]) !== null) acc += 1;
      }
      for (let i = 0; i < parsedFeedSample.length; i++) {
        if (isPrivateOrLocal(parsedFeedSample[i])) acc += 1;
      }
      return acc;
    },
  }));

  const diffTotalItems = largeFixture.expected.feedMergedCount
    + largeFixture.expected.refSetCount
    + largeFixture.expected.cdnflyExistingCount;
  micro.push(runMicroBench({
    id: 'micro_diff_sets',
    label: 'Diff & set ops (merge/drop/diff/mirror/cdnfly)',
    items: diffTotalItems,
    warmup: microWarmup,
    iterations: microIterations,
    trackMemory,
    fn: () => {
      const merged = mergeFeeds(feedResV4, feedResV6);
      const dropped = dropPrivateEntries(merged);
      const cfToAdd = computeToAdd(merged, cfExistingSet);
      const refSet = new Set([...cfExistingSet, ...cfToAdd]);
      const mirrorSet = mirrorSetOf(refSet);
      const blackSet = cdnflyBlackSet(customBlackText);
      const cdnToAdd = computeToAdd(mirrorSet, blackSet);
      return dropped + cfToAdd.length + mirrorSet.size + cdnToAdd.length;
    },
  }));

  trackMemory();
  // process.resourceUsage().maxRSS is in kilobytes on all platforms in Node.js.
  const maxRssMB = round(process.resourceUsage().maxRSS / 1024, 1);

  return {
    meta: {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      seed,
      rttMs,
      compress,
      e2eIterations,
      microIterations,
      warmup,
      fixtureStats: {
        ipv4FeedLines: steadyFixture.ipv4FeedLines.length,
        ipv6FeedLines: steadyFixture.ipv6FeedLines.length,
        feedMergedPublic: steadyFixture.expected.feedMergedCount,
        privateDropped: steadyFixture.expected.privateDroppedCount,
        steadyCfDelta: steadyFixture.expected.cfToAddCount,
        largeCfDelta: largeFixture.expected.cfToAddCount,
      },
    },
    e2e,
    micro,
    memory: {
      peakHeapUsedMB: round(globalPeakHeap / MB, 1),
      peakRssMB: round(globalPeakRss / MB, 1),
      maxRssMB,
    },
    totalDurationMs: round(performance.now() - suiteStart),
  };
}

/**
 * Format a BenchmarkReport as clean GitHub-flavored Markdown tables.
 * @param {BenchmarkReport} report
 * @returns {string}
 */
export function formatMarkdown(report) {
  const { meta, e2e, micro, memory, totalDurationMs } = report;
  const fs = meta.fixtureStats;
  const lines = [
    '## cf-blocklist-sync Offline Benchmark',
    '',
    `- **Runtime**: Node ${meta.nodeVersion} (${meta.platform}/${meta.arch})`,
    `- **Config**: seed=${meta.seed}, rtt=${meta.rttMs}ms, compress=${meta.compress}, e2e_iters=${meta.e2eIterations}, micro_iters=${meta.microIterations}, warmup=${meta.warmup}`,
    `- **Fixtures**: ${fs.ipv4FeedLines} IPv4 lines + ${fs.ipv6FeedLines} IPv6 lines -> ${fs.feedMergedPublic} public entries (${fs.privateDropped} private/local dropped); steady delta=${fs.steadyCfDelta}, large delta=${fs.largeCfDelta}`,
    '',
    '### End-to-End Scenarios',
    '',
    '| Scenario | Median Wall (ms) | P95 Wall (ms) | Median CPU (ms) | Wire Sent (KB) | Wire Recv (KB) | HTTP Reqs | TCP Conns | Peak Heap (MB) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const s of e2e) {
    lines.push(
      `| ${s.label} | ${s.wallMedianMs.toFixed(2)} | ${s.wallP95Ms.toFixed(2)} | ${s.cpuMedianMs.toFixed(2)} | ${s.wireSentKB.toFixed(1)} | ${s.wireReceivedKB.toFixed(1)} | ${s.httpRequests} | ${s.tcpConnections} | ${s.peakHeapUsedMB.toFixed(1)} |`,
    );
  }

  lines.push(
    '',
    '### Microbenchmarks',
    '',
    '| Benchmark | Items | Median Wall (ms) | P95 Wall (ms) | Median CPU (ms) | Throughput (ops/s) | Peak Heap (MB) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  );

  for (const m of micro) {
    lines.push(
      `| ${m.label} | ${m.items.toLocaleString('en-US')} | ${m.wallMedianMs.toFixed(2)} | ${m.wallP95Ms.toFixed(2)} | ${m.cpuMedianMs.toFixed(2)} | ${m.throughputOpsSec.toLocaleString('en-US')} | ${m.peakHeapUsedMB.toFixed(1)} |`,
    );
  }

  lines.push(
    '',
    '### Process Memory & Verification',
    '',
    `- **Memory**: peakHeapUsed=${memory.peakHeapUsedMB.toFixed(1)} MB, peakRss=${memory.peakRssMB.toFixed(1)} MB, maxRss=${memory.maxRssMB.toFixed(1)} MB`,
    `- **Suite wall time**: ${(totalDurationMs / 1000).toFixed(2)} s`,
  );

  for (const s of e2e) {
    lines.push(`- **Verified** \`${s.id}\`: ${s.summary}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Format a numeric delta and percentage change.
 * @param {number} before
 * @param {number} after
 * @param {string} unit
 * @param {number} [digits]
 */
function formatDelta(before, after, unit, digits = 2) {
  const diff = after - before;
  const sign = diff > 0 ? '+' : '';
  const pct = before !== 0 ? ((diff / before) * 100) : 0;
  const pctStr = before !== 0 ? ` (${sign}${pct.toFixed(1)}%)` : '';
  return `${sign}${diff.toFixed(digits)}${unit}${pctStr}`;
}

/**
 * Format a Before/After Markdown comparison table between two BenchmarkReports.
 * @param {BenchmarkReport} baseline
 * @param {BenchmarkReport} candidate
 * @returns {string}
 */
export function formatComparisonMarkdown(baseline, candidate) {
  const lines = [
    '## Benchmark Comparison (Before vs After)',
    '',
    `- **Baseline**: Node ${baseline.meta.nodeVersion}, seed=${baseline.meta.seed}, rtt=${baseline.meta.rttMs}ms (${baseline.meta.timestamp})`,
    `- **Candidate**: Node ${candidate.meta.nodeVersion}, seed=${candidate.meta.seed}, rtt=${candidate.meta.rttMs}ms (${candidate.meta.timestamp})`,
    '',
    '### End-to-End Scenarios',
    '',
    '| Scenario | Wall Median (ms) | CPU Median (ms) | Wire Recv (KB) | Wire Sent (KB) | HTTP Reqs | TCP Conns |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  const baseE2e = new Map(baseline.e2e.map((s) => [s.id, s]));
  for (const after of candidate.e2e) {
    const before = baseE2e.get(after.id);
    if (!before) continue;
    lines.push(
      `| ${after.label} | ${before.wallMedianMs.toFixed(2)} -> ${after.wallMedianMs.toFixed(2)} ${formatDelta(before.wallMedianMs, after.wallMedianMs, '')} | ${before.cpuMedianMs.toFixed(2)} -> ${after.cpuMedianMs.toFixed(2)} ${formatDelta(before.cpuMedianMs, after.cpuMedianMs, '')} | ${before.wireReceivedKB.toFixed(1)} -> ${after.wireReceivedKB.toFixed(1)} ${formatDelta(before.wireReceivedKB, after.wireReceivedKB, '', 1)} | ${before.wireSentKB.toFixed(1)} -> ${after.wireSentKB.toFixed(1)} ${formatDelta(before.wireSentKB, after.wireSentKB, '', 1)} | ${before.httpRequests} -> ${after.httpRequests} | ${before.tcpConnections} -> ${after.tcpConnections} |`,
    );
  }

  lines.push(
    '',
    '### Microbenchmarks',
    '',
    '| Benchmark | Wall Median (ms) | CPU Median (ms) | Throughput (ops/s) |',
    '| --- | ---: | ---: | ---: |',
  );

  const baseMicro = new Map(baseline.micro.map((m) => [m.id, m]));
  for (const after of candidate.micro) {
    const before = baseMicro.get(after.id);
    if (!before) continue;
    lines.push(
      `| ${after.label} | ${before.wallMedianMs.toFixed(2)} -> ${after.wallMedianMs.toFixed(2)} ${formatDelta(before.wallMedianMs, after.wallMedianMs, '')} | ${before.cpuMedianMs.toFixed(2)} -> ${after.cpuMedianMs.toFixed(2)} ${formatDelta(before.cpuMedianMs, after.cpuMedianMs, '')} | ${before.throughputOpsSec.toLocaleString('en-US')} -> ${after.throughputOpsSec.toLocaleString('en-US')} ${formatDelta(before.throughputOpsSec, after.throughputOpsSec, '', 0)} |`,
    );
  }

  lines.push(
    '',
    '### Process Memory',
    '',
    '| Metric | Before (MB) | After (MB) | Delta |',
    '| --- | ---: | ---: | ---: |',
    `| Peak Heap Used | ${baseline.memory.peakHeapUsedMB.toFixed(1)} | ${candidate.memory.peakHeapUsedMB.toFixed(1)} | ${formatDelta(baseline.memory.peakHeapUsedMB, candidate.memory.peakHeapUsedMB, ' MB', 1)} |`,
    `| Peak RSS | ${baseline.memory.peakRssMB.toFixed(1)} | ${candidate.memory.peakRssMB.toFixed(1)} | ${formatDelta(baseline.memory.peakRssMB, candidate.memory.peakRssMB, ' MB', 1)} |`,
    `| Max RSS (OS) | ${baseline.memory.maxRssMB.toFixed(1)} | ${candidate.memory.maxRssMB.toFixed(1)} | ${formatDelta(baseline.memory.maxRssMB, candidate.memory.maxRssMB, ' MB', 1)} |`,
  );

  return `${lines.join('\n')}\n`;
}

const HELP_TEXT = `Usage: node bench/sync_bench.js [options]

Options:
  --json                  Output JSON report instead of Markdown
  --out <file>            Write JSON report to <file>
  --compare <file>        Compare against baseline JSON <file> (Markdown table)
  --candidate <file>      Use saved JSON <file> as candidate with --compare (skip running)
  --rtt <ms>              Simulated per-request network RTT in ms (default: 15)
  --iterations <n>        Measured iterations for e2e scenarios (default: 3)
  --micro-iterations <n>  Measured iterations for microbenchmarks (default: 5)
  --warmup <n>            Warmup iterations per scenario (default: 1)
  --seed <n>              Deterministic PRNG seed (default: ${DEFAULT_SEED})
  --no-compress           Disable gzip/br/deflate response compression in mock server
  --help                  Show this help message
`;

/**
 * CLI entry point.
 * @param {string[]} argv
 */
async function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean', default: false },
      out: { type: 'string' },
      compare: { type: 'string' },
      candidate: { type: 'string' },
      rtt: { type: 'string' },
      iterations: { type: 'string' },
      'micro-iterations': { type: 'string' },
      warmup: { type: 'string' },
      seed: { type: 'string' },
      'no-compress': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  /** @param {string | undefined} raw @param {number} fallback @param {string} flag */
  const intFlag = (raw, fallback, flag) => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`invalid ${flag}: ${raw}`);
    return n;
  };

  if (values.compare && values.candidate) {
    const baseline = /** @type {BenchmarkReport} */ (JSON.parse(readFileSync(values.compare, 'utf-8')));
    const candidate = /** @type {BenchmarkReport} */ (JSON.parse(readFileSync(values.candidate, 'utf-8')));
    process.stdout.write(formatComparisonMarkdown(baseline, candidate));
    return;
  }

  const report = await runBenchmarks({
    seed: intFlag(values.seed, DEFAULT_SEED, '--seed'),
    rttMs: intFlag(values.rtt, 15, '--rtt'),
    compress: !values['no-compress'],
    e2eIterations: Math.max(1, intFlag(values.iterations, 3, '--iterations')),
    microIterations: Math.max(1, intFlag(values['micro-iterations'], 5, '--micro-iterations')),
    warmup: intFlag(values.warmup, 1, '--warmup'),
  });

  if (values.out) {
    writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
  }

  if (values.compare) {
    const baseline = /** @type {BenchmarkReport} */ (JSON.parse(readFileSync(values.compare, 'utf-8')));
    process.stdout.write(formatComparisonMarkdown(baseline, report));
  } else if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatMarkdown(report));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runCli(process.argv.slice(2)).catch((e) => {
    console.error(`[BENCH ERROR] ${e.stack ?? e}`);
    process.exit(1);
  });
}
