// Local node:http mock server on 127.0.0.1:0 implementing the exact HTTP
// contracts of the feeds, Cloudflare Lists API, cdnfly WAF panel, and GoEdge
// EdgeAdmin panel, with simulated per-request RTT, optional br/gzip/deflate
// compression, and real TCP socket wire-byte accounting.

import { createServer } from 'node:http';
import { constants as zlibConstants, brotliCompressSync, gzipSync, deflateSync } from 'node:zlib';
import { md5hex } from '../src/cdn_goedge.js';
import { normalizeCfItem } from '../src/ip.js';

/** @typedef {import('../src/config.js').Config} Config */
/** @typedef {import('./fixtures.js').BenchmarkFixture} BenchmarkFixture */

const BENCH_CF_TOKEN = 'bench-cf-token';
const BENCH_CF_ACCOUNT = 'bench-acct-001';
const BENCH_CF_LIST = 'bench-list-001';
const BENCH_CDNFLY_KEY = 'bench-cdnfly-key';
const BENCH_CDNFLY_SECRET = 'bench-cdnfly-secret';
const BENCH_CDNFLY_WAF_ID = 'global-0-openresty_config-openresty-config';
const BENCH_GOEDGE_USER = 'benchadmin';
const BENCH_GOEDGE_PASS = 'bench-secret-pass';
const BENCH_GOEDGE_V4_ID = '4';
const BENCH_GOEDGE_V6_ID = '5';
const GOEDGE_SESSION_COOKIE_NAME = 'EdgeBenchSid';

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Pick the best supported response encoding from an Accept-Encoding header.
 * Respects explicit `q=0` exclusions.
 * @param {string | undefined} header
 * @returns {'br' | 'gzip' | 'deflate' | null}
 */
export function negotiateEncoding(header) {
  if (!header) return null;
  /** @type {Map<string, number>} */
  const weights = new Map();
  for (const part of header.split(',')) {
    const segments = part.trim().split(';');
    const enc = segments[0].trim().toLowerCase();
    if (!enc) continue;
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const m = segments[i].trim().match(/^q=([0-9.]+)$/i);
      if (m) q = Number(m[1]);
    }
    weights.set(enc, Number.isFinite(q) ? q : 0);
  }
  /** @type {Array<'br' | 'gzip' | 'deflate'>} */
  const preference = ['br', 'gzip', 'deflate'];
  /** @type {'br' | 'gzip' | 'deflate' | null} */
  let best = null;
  let bestQ = 0;
  for (const enc of preference) {
    const q = weights.get(enc) ?? 0;
    if (q > bestQ) {
      bestQ = q;
      best = enc;
    }
  }
  return best;
}

/**
 * Compress a UTF-8 string body with optional caching so repeated static GET
 * payloads do not burn mock-server CPU while still putting genuine compressed
 * bytes on the wire for undici to decompress.
 * @param {string} body
 * @param {'br' | 'gzip' | 'deflate'} encoding
 * @param {Map<string, Buffer> | undefined} cache
 * @param {string | undefined} cacheKey
 * @returns {Buffer}
 */
function compressBody(body, encoding, cache, cacheKey) {
  const fullKey = cache && cacheKey ? `${encoding}:${cacheKey}` : null;
  if (fullKey && cache) {
    const hit = cache.get(fullKey);
    if (hit) return hit;
  }
  const raw = Buffer.from(body, 'utf-8');
  /** @type {Buffer} */
  let out;
  if (encoding === 'br') {
    out = brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
  } else if (encoding === 'gzip') {
    out = gzipSync(raw, { level: 6 });
  } else {
    out = deflateSync(raw, { level: 6 });
  }
  if (fullKey && cache) cache.set(fullKey, out);
  return out;
}

/**
 * Read the full request body as a UTF-8 string.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

/**
 * Parse a UTF-8 multipart/form-data body into a name -> string map.
 * @param {string} contentType
 * @param {string} body
 * @returns {Map<string, string> | null}
 */
function parseMultipart(contentType, body) {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) return null;
  const boundary = m[1] ?? m[2];
  const delimiter = `--${boundary}`;
  const parts = body.split(delimiter);
  /** @type {Map<string, string>} */
  const fields = new Map();
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part.startsWith('--')) break;
    const sepIdx = part.indexOf('\r\n\r\n');
    if (sepIdx === -1) continue;
    const headerBlock = part.slice(0, sepIdx);
    let content = part.slice(sepIdx + 4);
    if (content.endsWith('\r\n')) content = content.slice(0, -2);
    const nameMatch = headerBlock.match(/Content-Disposition:[^\r\n]*\bname="([^"]+)"/i);
    if (nameMatch) fields.set(nameMatch[1], content);
  }
  return fields;
}

/**
 * Create a fetch wrapper around globalThis.fetch that rewrites
 * https://api.cloudflare.com/... to the local mock server while leaving all
 * headers, bodies, keep-alive, and undici behavior intact.
 * @param {string} localOrigin - e.g. http://127.0.0.1:12345
 * @returns {typeof fetch}
 */
export function createRewritingFetch(localOrigin) {
  /** @type {typeof fetch} */
  return (input, init) => {
    if (typeof input === 'string' || input instanceof URL) {
      const u = new URL(String(input));
      if (u.hostname.toLowerCase() === 'api.cloudflare.com') {
        const rewritten = `${localOrigin}/cf${u.pathname}${u.search}`;
        return globalThis.fetch(rewritten, init);
      }
      return globalThis.fetch(input, init);
    }
    const u = new URL(input.url);
    if (u.hostname.toLowerCase() === 'api.cloudflare.com') {
      const rewritten = `${localOrigin}/cf${u.pathname}${u.search}`;
      return globalThis.fetch(new Request(rewritten, input), init);
    }
    return globalThis.fetch(input, init);
  };
}

/**
 * @typedef {{
 *   wireBytesSent: number,
 *   wireBytesReceived: number,
 *   tcpConnections: number,
 *   httpRequests: number,
 * }} WireStats
 *
 * @typedef {{
 *   cfAddedItems: string[],
 *   cfWriteBatches: number,
 *   cfItems: Array<{ip: string}>,
 *   cdnflyPutCount: number,
 *   cdnflyValue: Record<string, any>,
 *   goedgeV4Imported: string[],
 *   goedgeV6Imported: string[],
 *   goedgeImportBatches: number,
 *   writeRequestsCount: number,
 *   encodingsServed: Record<string, number>,
 * }} MockServerState
 *
 * @typedef {{
 *   port: number,
 *   baseUrl: string,
 *   config: Config,
 *   fetchImpl: typeof fetch,
 *   getWireStats: () => WireStats,
 *   getState: () => MockServerState,
 *   close: () => Promise<void>,
 * }} MockServerHandle
 */

/**
 * Start a local mock server serving the given fixture on 127.0.0.1:0.
 * @param {BenchmarkFixture} fixture
 * @param {{rttMs?: number, compress?: boolean, cfPollCount?: number, compressionCache?: Map<string, Buffer>}} [options]
 * @returns {Promise<MockServerHandle>}
 */
export async function startMockServer(
  fixture,
  { rttMs = 15, compress = true, cfPollCount = 1, compressionCache } = {},
) {
  // Mutable per-server state initialized from fixture snapshot
  const cfItems = fixture.cfInitialItems.map((x) => ({ ip: x.ip }));
  /** @type {string[]} */
  const cfAddedItems = [];
  let cfWriteBatches = 0;
  let opSeq = 0;
  /** @type {Map<string, number>} */
  const cfOpsRemainingPolls = new Map();

  let cdnflyValue = { ...fixture.cdnflyInitialValue };
  let cdnflyPutCount = 0;

  let csrfSeq = 0;
  let pageTokenSeq = 0;
  let sessionSeq = 0;
  /** @type {Set<string>} */
  const validCsrfTokens = new Set();
  /** @type {Set<string>} */
  const validPageTokens = new Set();
  /** @type {Set<string>} */
  const validSessions = new Set();

  let goedgeV4Text = fixture.goedgeInitialV4Text;
  let goedgeV6Text = fixture.goedgeInitialV6Text;
  /** @type {string[]} */
  const goedgeV4Imported = [];
  /** @type {string[]} */
  const goedgeV6Imported = [];
  let goedgeImportBatches = 0;
  let writeRequestsCount = 0;
  /** @type {Record<string, number>} */
  const encodingsServed = {};

  // Real TCP socket wire-byte accounting
  /** @type {Set<import('node:net').Socket>} */
  const activeSockets = new Set();
  let closedBytesRead = 0;
  let closedBytesWritten = 0;
  let tcpConnections = 0;
  let httpRequests = 0;

  /**
   * Send a response with optional simulated RTT and Accept-Encoding compression.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {string} contentType
   * @param {string} body
   * @param {{extraHeaders?: Record<string, string>, cacheKey?: string}} [opts]
   */
  const send = async (req, res, status, contentType, body, opts = {}) => {
    if (rttMs > 0) await sleep(rttMs);
    /** @type {Record<string, string | number>} */
    const headers = {
      'Content-Type': contentType,
      ...(opts.extraHeaders ?? {}),
    };
    const enc = compress ? negotiateEncoding(req.headers['accept-encoding']) : null;
    /** @type {Buffer} */
    let payload;
    if (enc) {
      payload = compressBody(body, enc, compressionCache, opts.cacheKey);
      headers['Content-Encoding'] = enc;
      headers['Vary'] = 'Accept-Encoding';
      encodingsServed[enc] = (encodingsServed[enc] ?? 0) + 1;
    } else {
      payload = Buffer.from(body, 'utf-8');
      encodingsServed.identity = (encodingsServed.identity ?? 0) + 1;
    }
    headers['Content-Length'] = payload.length;
    res.writeHead(status, headers);
    res.end(payload);
  };

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {unknown} obj
   * @param {{extraHeaders?: Record<string, string>, cacheKey?: string}} [opts]
   */
  const sendJson = (req, res, status, obj, opts) => (
    send(req, res, status, 'application/json; charset=utf-8', JSON.stringify(obj), opts)
  );

  const expectedPassHash = md5hex(BENCH_GOEDGE_PASS);
  const cfPrefix = `/cf/client/v4/accounts/${BENCH_CF_ACCOUNT}/rules/lists`;
  const cfItemsPath = `${cfPrefix}/${BENCH_CF_LIST}/items`;
  const cfBulkPrefix = `${cfPrefix}/bulk_operations/`;
  const cdnflyConfigPath = `/cdnfly/v1/configs/${BENCH_CDNFLY_WAF_ID}`;

  const server = createServer(async (req, res) => {
    httpRequests += 1;
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;

      // --- 1. Feeds ---
      if (method === 'GET' && path === '/feeds/ipv4.txt') {
        await send(req, res, 200, 'text/plain; charset=utf-8', fixture.ipv4FeedText, {
          cacheKey: `feed-v4-${fixture.seed}-${fixture.profile}`,
        });
        return;
      }
      if (method === 'GET' && path === '/feeds/ipv6.txt') {
        await send(req, res, 200, 'text/plain; charset=utf-8', fixture.ipv6FeedText, {
          cacheKey: `feed-v6-${fixture.seed}-${fixture.profile}`,
        });
        return;
      }

      // --- 2. Cloudflare Lists API ---
      if (path.startsWith('/cf/')) {
        if (req.headers.authorization !== `Bearer ${BENCH_CF_TOKEN}`) {
          await sendJson(req, res, 401, { success: false, errors: [{ code: 10000, message: 'unauthorized' }] });
          return;
        }
        if (method === 'GET' && path === cfItemsPath) {
          const perPage = Math.max(1, Math.min(500, Number(url.searchParams.get('per_page') ?? 500)));
          const cursorParam = url.searchParams.get('cursor');
          const offset = cursorParam ? Number(cursorParam) : 0;
          const slice = cfItems.slice(offset, offset + perPage);
          const nextOffset = offset + slice.length;
          const hasMore = nextOffset < cfItems.length;
          const bodyObj = {
            success: true,
            result: slice,
            result_info: hasMore ? { cursors: { after: String(nextOffset) } } : { cursors: {} },
          };
          const cacheKey = cfWriteBatches === 0
            ? `cf-page-${fixture.seed}-${fixture.profile}-${offset}-${perPage}`
            : undefined;
          await sendJson(req, res, 200, bodyObj, { cacheKey });
          return;
        }
        if (method === 'POST' && path === cfItemsPath) {
          writeRequestsCount += 1;
          const raw = await readBody(req);
          const body = JSON.parse(raw);
          if (!Array.isArray(body)) {
            await sendJson(req, res, 400, { success: false, errors: [{ code: 10001, message: 'expected bare array' }] });
            return;
          }
          cfWriteBatches += 1;
          for (const item of body) {
            if (item && typeof item.ip === 'string') {
              cfAddedItems.push(item.ip);
              cfItems.push({ ip: item.ip });
            }
          }
          const opId = `op-${++opSeq}`;
          cfOpsRemainingPolls.set(opId, Math.max(1, cfPollCount));
          await sendJson(req, res, 200, { success: true, result: { operation_id: opId } });
          return;
        }
        if (method === 'GET' && path.startsWith(cfBulkPrefix)) {
          const opId = path.slice(cfBulkPrefix.length);
          const rem = cfOpsRemainingPolls.get(opId);
          if (rem === undefined) {
            await sendJson(req, res, 404, { success: false, errors: [{ code: 10002, message: 'unknown op' }] });
            return;
          }
          if (rem > 1) {
            cfOpsRemainingPolls.set(opId, rem - 1);
            await sendJson(req, res, 200, { success: true, result: { status: 'running' } });
          } else {
            cfOpsRemainingPolls.set(opId, 0);
            await sendJson(req, res, 200, { success: true, result: { status: 'completed' } });
          }
          return;
        }
      }

      // --- 3. cdnfly Panel ---
      if (path === cdnflyConfigPath) {
        if (req.headers['api-key'] !== BENCH_CDNFLY_KEY || req.headers['api-secret'] !== BENCH_CDNFLY_SECRET) {
          await sendJson(req, res, 403, { code: 1, msg: 'forbidden' });
          return;
        }
        if (method === 'GET') {
          const cacheKey = cdnflyPutCount === 0
            ? `cdnfly-get-${fixture.seed}-${fixture.profile}`
            : undefined;
          await sendJson(req, res, 200, { code: 0, data: { value: JSON.stringify(cdnflyValue) } }, { cacheKey });
          return;
        }
        if (method === 'PUT') {
          writeRequestsCount += 1;
          const raw = await readBody(req);
          const parsed = JSON.parse(raw);
          const nextValue = typeof parsed.value === 'string' ? JSON.parse(parsed.value) : parsed.value;
          if (!nextValue || typeof nextValue.custom_black !== 'string') {
            await sendJson(req, res, 400, { code: 1, msg: 'invalid custom_black' });
            return;
          }
          cdnflyValue = nextValue;
          cdnflyPutCount += 1;
          await sendJson(req, res, 200, { code: 0 });
          return;
        }
      }

      // --- 4. GoEdge Panel ---
      if (path.startsWith('/goedge')) {
        const sub = path.slice('/goedge'.length) || '/';
        const ua = String(req.headers['user-agent'] ?? '');
        if (!ua.includes('Mozilla/5.0')) {
          await send(req, res, 403, 'text/plain; charset=utf-8', 'forbidden');
          return;
        }

        if (method === 'GET' && sub === '/csrf/token') {
          const token = `csrf-${++csrfSeq}`;
          validCsrfTokens.add(token);
          await sendJson(req, res, 200, { code: 200, data: { token } });
          return;
        }

        if (method === 'GET' && sub === '/') {
          const pageToken = `page-${++pageTokenSeq}`;
          validPageTokens.add(pageToken);
          const html = `<!doctype html><html><head><script>window.X_VIEW_DATA = {"token":"${pageToken}"};</script></head><body>login</body></html>`;
          await send(req, res, 200, 'text/html; charset=utf-8', html);
          return;
        }

        if (method === 'POST' && sub === '/') {
          const raw = await readBody(req);
          const params = new URLSearchParams(raw);
          const pageToken = params.get('token') ?? '';
          const csrfToken = params.get('csrfToken') ?? '';
          const username = params.get('username') ?? '';
          const password = params.get('password') ?? '';
          if (
            !validPageTokens.delete(pageToken)
            || !validCsrfTokens.delete(csrfToken)
            || username !== BENCH_GOEDGE_USER
            || password !== expectedPassHash
          ) {
            await sendJson(req, res, 200, { code: 400, message: 'login failed' });
            return;
          }
          const sid = `${GOEDGE_SESSION_COOKIE_NAME}=sess-${++sessionSeq}`;
          validSessions.add(sid);
          await sendJson(req, res, 200, { code: 200 }, {
            extraHeaders: { 'Set-Cookie': `${sid}; Path=/; HttpOnly` },
          });
          return;
        }

        // Authenticated GoEdge routes
        const cookie = String(req.headers.cookie ?? '').trim();
        if (!validSessions.has(cookie)) {
          await send(req, res, 200, 'text/html; charset=utf-8', '<html>login required</html>');
          return;
        }

        if (method === 'GET' && sub === '/servers/iplists/exportData') {
          const listId = url.searchParams.get('listId');
          if (listId === BENCH_GOEDGE_V4_ID) {
            const cacheKey = goedgeV4Imported.length === 0
              ? `goedge-v4-${fixture.seed}-${fixture.profile}`
              : undefined;
            await send(req, res, 200, 'text/plain; charset=utf-8', goedgeV4Text, { cacheKey });
            return;
          }
          if (listId === BENCH_GOEDGE_V6_ID) {
            const cacheKey = goedgeV6Imported.length === 0
              ? `goedge-v6-${fixture.seed}-${fixture.profile}`
              : undefined;
            await send(req, res, 200, 'text/plain; charset=utf-8', goedgeV6Text, { cacheKey });
            return;
          }
          await send(req, res, 404, 'text/plain; charset=utf-8', 'unknown listId');
          return;
        }

        if (method === 'POST' && sub === '/servers/iplists/import') {
          writeRequestsCount += 1;
          const raw = await readBody(req);
          const fields = parseMultipart(String(req.headers['content-type'] ?? ''), raw);
          const listId = fields?.get('listId') ?? '';
          const csrfToken = fields?.get('csrfToken') ?? '';
          const fileContent = fields?.get('file') ?? '';
          if (!fields || !validCsrfTokens.delete(csrfToken)) {
            await sendJson(req, res, 400, { code: 400, message: 'invalid multipart or csrf' });
            return;
          }
          if (listId !== BENCH_GOEDGE_V4_ID && listId !== BENCH_GOEDGE_V6_ID) {
            await sendJson(req, res, 404, { code: 404, message: 'unknown listId' });
            return;
          }
          const lines = fileContent.split(/\r?\n/).filter((l) => l.trim().length > 0);
          goedgeImportBatches += 1;
          /** @type {string[]} */
          const appended = [];
          for (const line of lines) {
            const [val, exp] = line.split(',');
            const norm = normalizeCfItem(val);
            if (!norm) continue;
            if (listId === BENCH_GOEDGE_V4_ID) goedgeV4Imported.push(norm);
            else goedgeV6Imported.push(norm);
            appended.push(`${norm},${exp ?? '0'},black,high,blocklist-sync`);
          }
          if (appended.length > 0) {
            if (listId === BENCH_GOEDGE_V4_ID) goedgeV4Text += `${appended.join('\n')}\n`;
            else goedgeV6Text += `${appended.join('\n')}\n`;
          }
          await sendJson(req, res, 200, { code: 200, data: { count: lines.length, countIgnore: 0 } });
          return;
        }
      }

      await send(req, res, 404, 'text/plain; charset=utf-8', `not found: ${method} ${path}`);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`mock error: ${e.message}`);
    }
  });

  server.on('connection', (socket) => {
    tcpConnections += 1;
    activeSockets.add(socket);
    socket.on('close', () => {
      closedBytesRead += socket.bytesRead;
      closedBytesWritten += socket.bytesWritten;
      activeSockets.delete(socket);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(undefined);
    });
  });

  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  /** @type {Config} */
  const config = {
    cfAuthToken: BENCH_CF_TOKEN,
    cfAccountId: BENCH_CF_ACCOUNT,
    cfListId: BENCH_CF_LIST,
    feedUrls: [`${baseUrl}/feeds/ipv4.txt`, `${baseUrl}/feeds/ipv6.txt`],
    cdnfly: {
      baseUrl: `${baseUrl}/cdnfly`,
      apiKey: BENCH_CDNFLY_KEY,
      apiSecret: BENCH_CDNFLY_SECRET,
      wafConfigId: BENCH_CDNFLY_WAF_ID,
    },
    goedge: {
      baseUrl: `${baseUrl}/goedge`,
      username: BENCH_GOEDGE_USER,
      password: BENCH_GOEDGE_PASS,
      v4ListId: BENCH_GOEDGE_V4_ID,
      v6ListId: BENCH_GOEDGE_V6_ID,
    },
  };

  return {
    port: addr.port,
    baseUrl,
    config,
    fetchImpl: createRewritingFetch(baseUrl),
    getWireStats: () => {
      let wireBytesSent = closedBytesRead;
      let wireBytesReceived = closedBytesWritten;
      for (const s of activeSockets) {
        wireBytesSent += s.bytesRead;
        wireBytesReceived += s.bytesWritten;
      }
      return { wireBytesSent, wireBytesReceived, tcpConnections, httpRequests };
    },
    getState: () => ({
      cfAddedItems: [...cfAddedItems],
      cfWriteBatches,
      cfItems: [...cfItems],
      cdnflyPutCount,
      cdnflyValue,
      goedgeV4Imported: [...goedgeV4Imported],
      goedgeV6Imported: [...goedgeV6Imported],
      goedgeImportBatches,
      writeRequestsCount,
      encodingsServed: { ...encodingsServed },
    }),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
