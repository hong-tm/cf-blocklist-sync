// Unit and self-check tests for the offline performance benchmark harness.
// Verifies deterministic fixtures, local mock server wire-byte accounting &
// compression, end-to-end sync/probe correctness, and Markdown/JSON/compare outputs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFixture, DEFAULT_SEED } from './bench/fixtures.js';
import { startMockServer, negotiateEncoding } from './bench/mock_server.js';
import {
  runBenchmarks,
  formatMarkdown,
  formatComparisonMarkdown,
  median,
  percentile,
} from './bench/sync_bench.js';
import { parseEntry, isPrivateOrLocal } from './src/ip.js';

test('fixtures: deterministic for same seed and covers realistic IPv4/IPv6 edge cases', () => {
  const a = buildFixture({ seed: DEFAULT_SEED, profile: 'large' });
  const b = buildFixture({ seed: DEFAULT_SEED, profile: 'large' });

  assert.equal(a.ipv4FeedText, b.ipv4FeedText);
  assert.equal(a.ipv6FeedText, b.ipv6FeedText);
  assert.deepEqual(a.cfInitialItems, b.cfInitialItems);
  assert.equal(a.cdnflyInitialValue.custom_black, b.cdnflyInitialValue.custom_black);
  assert.equal(a.goedgeInitialV4Text, b.goedgeInitialV4Text);
  assert.equal(a.goedgeInitialV6Text, b.goedgeInitialV6Text);

  // Realistic scale: ~5,000 IPv4 + ~3,000 IPv6 lines
  assert.ok(a.ipv4FeedLines.length >= 4900 && a.ipv4FeedLines.length <= 5100);
  assert.ok(a.ipv6FeedLines.length >= 2900 && a.ipv6FeedLines.length <= 3100);

  // Edge cases present in feeds: comments, blanks, IPv4-mapped IPv6, non-canonical host bits,
  // private/local/overlapping CIDRs, invalid/garbage lines
  assert.ok(a.ipv4FeedLines.some((l) => l.startsWith('#')));
  assert.ok(a.ipv4FeedLines.some((l) => l.trim() === ''));
  assert.ok(a.ipv6FeedLines.some((l) => /::ffff:/i.test(l)));
  assert.ok(a.ipv4FeedLines.some((l) => parseEntry(l) === null && l.trim() !== '' && !l.trim().startsWith('#')));
  assert.ok(a.ipv6FeedLines.some((l) => parseEntry(l) === null && l.trim() !== '' && !l.trim().startsWith('#')));
  assert.ok(a.expected.privateDroppedCount >= 30);

  // CF raw/unparseable & private items preserved in CF initial items but excluded from mirrorSet
  assert.ok(a.cfInitialItems.some((x) => parseEntry(x.ip) === null));
  assert.ok(a.cfInitialItems.some((x) => {
    const p = parseEntry(x.ip);
    return p !== null && isPrivateOrLocal(p);
  }));
  assert.ok(a.expected.refSetCount > a.expected.mirrorSetCount);

  // Large vs steady deltas
  const steady = buildFixture({ seed: DEFAULT_SEED, profile: 'steady' });
  assert.equal(steady.expected.cfToAddCount, 200);
  assert.equal(a.expected.cfToAddCount, 2000);
  assert.ok(steady.goedgeV4ExpiredCount > 0 && steady.goedgeV6ExpiredCount > 0);
});

test('mock server: negotiates br/gzip/deflate, measures real TCP wire bytes, and simulates RTT', async () => {
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
  assert.equal(negotiateEncoding('gzip, deflate'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0.8, deflate;q=0.5'), 'gzip');
  assert.equal(negotiateEncoding('identity'), null);

  const fixture = buildFixture({ seed: DEFAULT_SEED, profile: 'steady' });

  // Compressed vs uncompressed wire-byte comparison over real loopback TCP sockets
  const compressedSrv = await startMockServer(fixture, { rttMs: 0, compress: true });
  const plainSrv = await startMockServer(fixture, { rttMs: 0, compress: false });
  try {
    const r1 = await compressedSrv.fetchImpl(compressedSrv.config.feedUrls[0]);
    const t1 = await r1.text();
    const r2 = await compressedSrv.fetchImpl(compressedSrv.config.feedUrls[1]);
    const t2 = await r2.text();
    assert.equal(t1, fixture.ipv4FeedText);
    assert.equal(t2, fixture.ipv6FeedText);

    const p1 = await plainSrv.fetchImpl(plainSrv.config.feedUrls[0]);
    await p1.text();
    const p2 = await plainSrv.fetchImpl(plainSrv.config.feedUrls[1]);
    await p2.text();

    const compStats = compressedSrv.getWireStats();
    const plainStats = plainSrv.getWireStats();
    assert.equal(compStats.httpRequests, 2);
    assert.ok(compStats.tcpConnections >= 1 && compStats.tcpConnections <= 2);
    assert.ok(compStats.wireBytesSent > 0);
    assert.ok(compStats.wireBytesReceived > 0);
    assert.ok(
      compStats.wireBytesReceived < plainStats.wireBytesReceived * 0.6,
      `expected gzip compression to shrink wire bytes (${compStats.wireBytesReceived} vs ${plainStats.wireBytesReceived})`,
    );

    // Explicit Accept-Encoding: br serves brotli and decompresses cleanly
    const brRes = await compressedSrv.fetchImpl(compressedSrv.config.feedUrls[0], {
      headers: { 'Accept-Encoding': 'br' },
    });
    assert.equal(await brRes.text(), fixture.ipv4FeedText);
    assert.ok((compressedSrv.getState().encodingsServed.br ?? 0) >= 1);

    // URL-rewriting fetchImpl routes api.cloudflare.com to local mock server
    const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${compressedSrv.config.cfAccountId}/rules/lists/${compressedSrv.config.cfListId}/items?per_page=10`;
    const cfRes = await compressedSrv.fetchImpl(cfUrl, {
      headers: { Authorization: `Bearer ${compressedSrv.config.cfAuthToken}` },
    });
    const cfJson = await cfRes.json();
    assert.equal(cfJson.success, true);
    assert.equal(cfJson.result.length, 10);
  } finally {
    await compressedSrv.close();
    await plainSrv.close();
  }

  // Simulated RTT adds measurable latency
  const rttSrv = await startMockServer(fixture, { rttMs: 25, compress: true });
  try {
    const t0 = performance.now();
    const res = await rttSrv.fetchImpl(rttSrv.config.feedUrls[0]);
    await res.text();
    const elapsed = performance.now() - t0;
    assert.ok(elapsed >= 20, `expected >= 20ms with 25ms simulated RTT, got ${elapsed.toFixed(1)}ms`);
  } finally {
    await rttSrv.close();
  }
});

test('benchmark runner: executes all scenarios, asserts sync/probe correctness, and formats outputs', async () => {
  assert.equal(median([10, 2, 6]), 6);
  assert.equal(median([10, 2, 6, 8]), 7);
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);

  const report = await runBenchmarks({
    seed: DEFAULT_SEED,
    rttMs: 0,
    compress: true,
    e2eIterations: 1,
    microIterations: 1,
    warmup: 0,
  });

  assert.equal(report.e2e.length, 3);
  assert.equal(new Set(report.e2e.map((s) => s.id)).size, 3);
  assert.equal(report.micro.length, 5);
  assert.equal(new Set(report.micro.map((m) => m.id)).size, 5);

  for (const s of report.e2e) {
    assert.equal(s.verified, true, `scenario ${s.id} should pass correctness checks`);
    assert.ok(s.wallMedianMs > 0);
    assert.ok(s.wireBytesSent > 0);
    assert.ok(s.wireBytesReceived > 0);
    assert.ok(s.httpRequests > 0);
    assert.ok(s.tcpConnections >= 1);
  }

  for (const m of report.micro) {
    assert.ok(m.items > 0);
    assert.ok(m.wallMedianMs >= 0);
    assert.ok(m.throughputOpsSec > 0);
  }

  assert.ok(report.memory.peakHeapUsedMB > 0);
  assert.ok(report.memory.peakRssMB > 0);
  assert.ok(report.memory.maxRssMB > 0);

  // JSON round-trip & Markdown formatting
  const roundTripped = JSON.parse(JSON.stringify(report));
  const md = formatMarkdown(roundTripped);
  assert.ok(md.includes('### End-to-End Scenarios'));
  assert.ok(md.includes('### Microbenchmarks'));
  assert.ok(md.includes('### Process Memory & Verification'));

  const cmp = formatComparisonMarkdown(roundTripped, roundTripped);
  assert.ok(cmp.includes('## Benchmark Comparison (Before vs After)'));
  assert.ok(cmp.includes('0.0%'));
});
