// Read-only probe: the guard must refuse writes before they are sent, and the
// probe must plan the same deltas a real run would without writing anything.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { brotliCompressSync } from 'node:zlib';
import { readOnlyFetch, watchWire, wireWrites, unobserved, ReadOnlyViolation } from './src/readonly.js';
import { fetchFeed } from './src/feed.js';
import { probe } from './src/probe.js';
import { addItemsToCf } from './src/cloudflare.js';
import { putCdnflyWafConfig } from './src/cdn_cdnfly.js';

const CF_ITEMS = 'https://api.cloudflare.com/client/v4/accounts/a/rules/lists/l/items';
const LOGIN = 'http://edge.example/';

/** Stub fetch that answers every request and records what reached it. */
function recordingFetch(respond = () => new Response('{}')) {
  /** @type {Array<{method: string, url: string}>} */
  const seen = [];
  /** @type {typeof fetch} */
  const impl = async (input, init) => {
    const isRequest = input instanceof Request;
    seen.push({ method: (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase(), url: isRequest ? input.url : String(input) });
    return respond(isRequest ? input.url : String(input), init);
  };
  return { impl, seen };
}

test('guard forwards reads and refuses every write method before sending', async () => {
  const inner = recordingFetch();
  const guard = readOnlyFetch({}, inner.impl);
  await guard.fetch(CF_ITEMS);
  await guard.fetch(CF_ITEMS, { method: 'HEAD' });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
    await assert.rejects(guard.fetch(CF_ITEMS, { method }), ReadOnlyViolation);
  }
  await assert.rejects(guard.fetch(new Request(CF_ITEMS, { method: 'POST', body: '[]' })), ReadOnlyViolation);
  assert.deepEqual(inner.seen.map((r) => r.method), ['GET', 'HEAD']);
  assert.equal(guard.blocked.length, 6);
});

test('guard allows a POST only to the exact allowlisted URL', async () => {
  const inner = recordingFetch();
  const guard = readOnlyFetch({ allowPost: [LOGIN] }, inner.impl);
  await guard.fetch('http://edge.example', { method: 'POST' }); // same URL, normalized
  await assert.rejects(guard.fetch('http://edge.example/servers/iplists/import', { method: 'POST' }), ReadOnlyViolation);
  await assert.rejects(guard.fetch(LOGIN, { method: 'PUT' }), ReadOnlyViolation);
  assert.deepEqual(inner.seen, [{ method: 'POST', url: 'http://edge.example' }]);
});

test('Cloudflare can never be allowlisted for writes', () => {
  for (const url of [CF_ITEMS, 'https://api.cloudflare.com./x', 'https://API.cloudflare.com:8443/x']) {
    assert.throws(() => readOnlyFetch({ allowPost: [url] }), /Cloudflare/, url);
  }
});

test('the real write clients fail closed under the guard and send nothing', async () => {
  const inner = recordingFetch(() => new Response(JSON.stringify({ success: true, code: 0, result: { operation_id: 'op' } })));
  const guard = readOnlyFetch({}, inner.impl);
  const cfg = { cfAuthToken: 't', cfAccountId: 'a', cfListId: 'l', feedUrls: [], cdnfly: null, goedge: null };
  assert.equal(await addItemsToCf(cfg, ['1.2.3.4'], guard.fetch), false);
  const cdnfly = { baseUrl: 'http://cdn.example', apiKey: 'k', apiSecret: 's', wafConfigId: 'w' };
  assert.equal(await putCdnflyWafConfig(cdnfly, { custom_black: '' }, guard.fetch), false);
  assert.equal(inner.seen.length, 0);
  assert.deepEqual(guard.blocked.map((r) => r.method), ['POST', 'PUT']);
});

test('wire log sees real requests below the guard; a refused write never reaches the server', async () => {
  /** @type {string[]} */
  const received = [];
  const server = createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    if (req.url === '/login') res.writeHead(307, { Location: '/elsewhere' });
    res.end('ok');
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${port}/`;
  const wire = watchWire();
  const guard = readOnlyFetch({ allowPost: [`${base}login`] }, fetch);
  try {
    assert.equal(await (await guard.fetch(base)).text(), 'ok');
    await assert.rejects(guard.fetch(base, { method: 'POST', body: 'x' }), ReadOnlyViolation);
    // The allowlisted POST must not follow a 307 that would replay it elsewhere.
    await assert.rejects(guard.fetch(`${base}login`, { method: 'POST', body: 'x' }));
    // An unguarded write is what the wire check exists to catch.
    await (await fetch(base, { method: 'DELETE' })).text();
  } finally {
    wire.stop();
    server.close();
  }
  const mine = wire.requests.filter((r) => r.url.startsWith(`http://127.0.0.1:${port}`));
  assert.deepEqual(mine.map((r) => r.method), ['GET', 'POST', 'DELETE']);
  assert.deepEqual(received, ['GET /', 'POST /login', 'DELETE /']);
  assert.deepEqual(wireWrites(mine, [`${base}login`]).map((r) => r.method), ['DELETE']);
  assert.deepEqual(wireWrites([{ method: 'POST', url: LOGIN }], [LOGIN]), []);
  // Each guarded request (GET /, the redirected POST /login) has its own wire record.
  assert.deepEqual(unobserved(guard.forwarded, mine), []);
});

test('a redirect hop cannot stand in for a forwarded request the wire log missed', () => {
  const forwarded = [{ method: 'GET', url: 'https://feed.example/a' }, { method: 'POST', url: LOGIN }];
  // Same count as forwarded, but the login is missing and a redirect hop fills the gap.
  const wire = [{ method: 'GET', url: 'https://feed.example/a' }, { method: 'GET', url: 'https://feed.example/b' }];
  assert.deepEqual(unobserved(forwarded, wire), [{ method: 'POST', url: LOGIN }]);
  assert.deepEqual(unobserved(forwarded, [...wire, { method: 'POST', url: 'http://edge.example' }]), []);
});

test('a URL fragment never reaches the wire, so it does not break matching', async () => {
  const guard = readOnlyFetch({ allowPost: [`${LOGIN}#login`] }, recordingFetch().impl);
  await guard.fetch('https://feed.example/a?type=v4#ipv4');
  await guard.fetch(LOGIN, { method: 'POST' });
  // undici records origin + path (with query), never the fragment.
  const wire = [{ method: 'GET', url: 'https://feed.example/a?type=v4' }, { method: 'POST', url: LOGIN }];
  assert.deepEqual(unobserved(guard.forwarded, wire), []);
  assert.deepEqual(wireWrites(wire, [`${LOGIN}#login`]), []);
});

/** Live-shaped stubs for every service a sync touches. */
function services() {
  return recordingFetch((url) => {
    const u = new URL(url);
    if (u.host === 'feed.example') {
      return new Response(u.searchParams.get('type') === 'v4' ? '1.1.1.1\n2.2.2.2\n10.0.0.1\n3.3.3.3\n' : '2001:db8::1\n');
    }
    if (u.host === 'api.cloudflare.com') {
      return Response.json({ success: true, result: [{ ip: '1.1.1.1' }], result_info: { cursors: {} } });
    }
    if (u.host === 'cdn.example') {
      return Response.json({ code: 0, data: { value: JSON.stringify({ custom_black: '1.1.1.1\n2.2.2.2' }) } });
    }
    if (u.pathname === '/csrf/token') return Response.json({ code: 200, data: { token: 'c' } });
    if (u.pathname === '/servers/iplists/exportData') {
      return new Response(u.searchParams.get('listId') === '4' ? '3.3.3.3,0\n' : '');
    }
    if (u.pathname === '/') {
      return new Response('{"code":200}', { headers: { 'set-cookie': 'sid=x; Path=/' } });
    }
    return new Response('not found', { status: 404 });
  });
}

const CFG = {
  cfAuthToken: 't',
  cfAccountId: 'a',
  cfListId: 'l',
  feedUrls: ['https://feed.example/?type=v4', 'https://feed.example/?type=v6'],
  cdnfly: { baseUrl: 'http://cdn.example', apiKey: 'k', apiSecret: 's', wafConfigId: 'w' },
  goedge: { baseUrl: 'http://edge.example', username: 'u', password: 'p', v4ListId: '4', v6ListId: '6' },
};

test('probe plans every target delta and sends only reads plus the login', async () => {
  const svc = services();
  // The login page shell and the login POST share the "/" path.
  const impl = /** @type {typeof fetch} */ (async (input, init) => {
    if (String(input) === LOGIN && !init?.method) {
      await svc.impl(input, init);
      return new Response('<script>window.X_VIEW_DATA = {"token":"p"};</script>');
    }
    return svc.impl(input, init);
  });
  const guard = readOnlyFetch({ allowPost: [LOGIN] }, impl);
  const report = await probe(CFG, guard.fetch, Date.UTC(2026, 0, 1));
  assert.equal(report.ok, true);
  assert.equal(report.feedEntries, 4);
  assert.equal(report.privateDropped, 1);
  // Cloudflare has 1.1.1.1: a real run adds 2.2.2.2, 3.3.3.3 and 2001:db8::1.
  assert.deepEqual(report.cloudflare, { total: 1, toAdd: 3, capacity: 10_000 });
  assert.deepEqual(report.cdnfly, { existing: 2, toAdd: 2 });
  assert.deepEqual(report.goedge, [{ listId: '4', existing: 1, toAdd: 2 }, { listId: '6', existing: 0, toAdd: 1 }]);
  assert.equal(guard.blocked.length, 0);
  assert.deepEqual(svc.seen.filter((r) => r.method !== 'GET'), [{ method: 'POST', url: LOGIN }]);
});

test('probe reports a failed read instead of passing', async () => {
  const guard = readOnlyFetch({}, async () => new Response('down', { status: 503 }));
  const report = await probe({ ...CFG, cdnfly: null, goedge: null }, guard.fetch);
  assert.equal(report.ok, false);
  assert.equal(report.cloudflare, null);
  assert.equal(report.cdnfly, 'disabled');
});

test('without a Cloudflare read the mirrors are read but get no plan (main() would abort)', async () => {
  const svc = services();
  const impl = /** @type {typeof fetch} */ (async (input, init) => (
    new URL(String(input)).host === 'api.cloudflare.com' ? new Response('down', { status: 503 }) : svc.impl(input, init)));
  const report = await probe({ ...CFG, goedge: null }, readOnlyFetch({}, impl).fetch);
  assert.equal(report.ok, false);
  assert.deepEqual(report.cdnfly, { existing: 2, toAdd: null });
});

test('probe runs feeds, Cloudflare, cdnfly, and GoEdge reads concurrently (including parallel GoEdge exports)', { timeout: 5000 }, async () => {
  const svc = services();
  const groups = new Set();
  let releaseGroups;
  const allGroupsStarted = new Promise((resolve) => { releaseGroups = resolve; });
  const exportsSeen = new Set();
  let releaseExports;
  const bothExportsStarted = new Promise((resolve) => { releaseExports = resolve; });

  const impl = /** @type {typeof fetch} */ (async (input, init) => {
    const u = new URL(String(input));
    if (u.host === 'feed.example') groups.add('feed');
    else if (u.host === 'api.cloudflare.com') groups.add('cf');
    else if (u.host === 'cdn.example') groups.add('cdnfly');
    else if (u.host === 'edge.example' && u.pathname === '/csrf/token') groups.add('goedge');
    if (groups.size === 4) releaseGroups();

    if (u.host !== 'edge.example' || u.pathname === '/csrf/token') {
      await allGroupsStarted;
    }
    if (u.pathname === '/servers/iplists/exportData') {
      exportsSeen.add(u.searchParams.get('listId'));
      if (exportsSeen.size === 2) releaseExports();
      await bothExportsStarted;
    }
    if (String(input) === LOGIN && !init?.method) {
      await svc.impl(input, init);
      return new Response('<script>window.X_VIEW_DATA = {"token":"p"};</script>');
    }
    return svc.impl(input, init);
  });

  const guard = readOnlyFetch({ allowPost: [LOGIN] }, impl);
  const report = await probe(CFG, guard.fetch, Date.UTC(2026, 0, 1));
  assert.equal(report.ok, true);
  assert.equal(groups.size, 4);
  assert.equal(exportsSeen.size, 2);
  assert.deepEqual(report.cloudflare, { total: 1, toAdd: 3, capacity: 10_000 });
  assert.deepEqual(report.cdnfly, { existing: 2, toAdd: 2 });
  assert.deepEqual(report.goedge, [{ listId: '4', existing: 1, toAdd: 2 }, { listId: '6', existing: 0, toAdd: 1 }]);
  assert.equal(guard.blocked.length, 0);
});

test('probe preserves null plans on empty feeds and partial GoEdge export failures', async () => {
  const svc = services();
  const emptyFeedImpl = /** @type {typeof fetch} */ (async (input, init) => {
    const u = new URL(String(input));
    if (u.host === 'feed.example') return new Response('');
    if (String(input) === LOGIN && !init?.method) {
      await svc.impl(input, init);
      return new Response('<script>window.X_VIEW_DATA = {"token":"p"};</script>');
    }
    return svc.impl(input, init);
  });
  const emptyReport = await probe(CFG, readOnlyFetch({ allowPost: [LOGIN] }, emptyFeedImpl).fetch, Date.UTC(2026, 0, 1));
  assert.equal(emptyReport.ok, false);
  assert.equal(emptyReport.feedEntries, 0);
  assert.deepEqual(emptyReport.cloudflare, { total: 1, toAdd: null, capacity: 10_000 });
  assert.deepEqual(emptyReport.cdnfly, { existing: 2, toAdd: null });
  assert.deepEqual(emptyReport.goedge, [{ listId: '4', existing: 1, toAdd: null }, { listId: '6', existing: 0, toAdd: null }]);

  const partialGoedgeImpl = /** @type {typeof fetch} */ (async (input, init) => {
    const u = new URL(String(input));
    if (u.pathname === '/servers/iplists/exportData' && u.searchParams.get('listId') === '4') {
      return new Response('err', { status: 500 });
    }
    if (String(input) === LOGIN && !init?.method) {
      await svc.impl(input, init);
      return new Response('<script>window.X_VIEW_DATA = {"token":"p"};</script>');
    }
    return svc.impl(input, init);
  });
  const partialReport = await probe(CFG, readOnlyFetch({ allowPost: [LOGIN] }, partialGoedgeImpl).fetch, Date.UTC(2026, 0, 1));
  assert.equal(partialReport.ok, false);
  assert.deepEqual(partialReport.goedge, [null, { listId: '6', existing: 0, toAdd: 1 }]);
});

test('fetchFeed transparently decompresses real Brotli responses and watchWire observes them cleanly', async () => {
  const seenAcceptEncoding = [];
  const rawBody = '1.1.1.1\n2001:0db8:0000:0000:0000:0000:0000:0001\n# comment\n';
  const compressed = brotliCompressSync(Buffer.from(rawBody, 'utf-8'));

  const server = createServer((req, res) => {
    seenAcceptEncoding.push(req.headers['accept-encoding']);
    if (req.url === '/err') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('service unavailable '.repeat(2048));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Encoding': 'br',
    });
    res.end(compressed);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const okUrl = `http://127.0.0.1:${port}/feed.txt`;
  const errUrl = `http://127.0.0.1:${port}/err`;
  const wire = watchWire();
  const guard = readOnlyFetch({}, fetch);
  const origError = console.error;
  const origLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    const res = await fetchFeed(okUrl, guard.fetch);
    assert.equal(res.ok, true);
    assert.equal(res.rejected, 0);
    assert.deepEqual(res.entries, new Set(['1.1.1.1', '2001:db8::1']));

    const errRes = await fetchFeed(errUrl, guard.fetch);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.entries.size, 0);
  } finally {
    console.error = origError;
    console.log = origLog;
    wire.stop();
    await new Promise((resolve) => { server.close(() => resolve(undefined)); });
  }

  assert.deepEqual(seenAcceptEncoding, ['br, gzip, deflate', 'br, gzip, deflate']);
  const mine = wire.requests.filter((r) => r.url.startsWith(`http://127.0.0.1:${port}`));
  assert.deepEqual(mine, [
    { method: 'GET', url: okUrl },
    { method: 'GET', url: errUrl },
  ]);
  assert.deepEqual(wireWrites(mine, []), []);
  assert.deepEqual(unobserved(guard.forwarded, mine), []);
});
