// Shared plumbing for the fake servers: start on a free loopback port, record
// every request (method, path, query, headers, body) so tests can assert on
// exactly what the code put on the wire.

import { createServer } from 'node:http';

/**
 * @typedef {{
 *   method: string, path: string, query: URLSearchParams, headers: Record<string, string | string[] | undefined>,
 *   body: Buffer, text: string, json: any, form: FormData | null,
 * }} RecordedRequest
 * @typedef {{status?: number, headers?: Record<string, string>, body?: string | Buffer}} FakeReply
 */

/** @param {unknown} v @returns {FakeReply} */
export const json = (v, status = 200) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(v) });

/**
 * @param {(req: RecordedRequest) => FakeReply | Promise<FakeReply>} handler
 * @returns {Promise<{url: string, requests: RecordedRequest[], close: () => Promise<void>}>}
 */
export async function startFake(handler) {
  /** @type {RecordedRequest[]} */
  const requests = [];
  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const u = new URL(req.url ?? '/', 'http://fake.local');
      const body = Buffer.concat(chunks);
      const text = body.toString('utf-8');
      const type = String(req.headers['content-type'] ?? '');
      let parsed = null;
      if (type.includes('json')) {
        try { parsed = JSON.parse(text); } catch { /* leave null */ }
      }
      let form = null;
      if (type.startsWith('multipart/form-data')) {
        form = await new Response(body, { headers: { 'content-type': type } }).formData().catch(() => null);
      }
      /** @type {RecordedRequest} */
      const rec = { method: String(req.method), path: u.pathname, query: u.searchParams, headers: req.headers, body, text, json: parsed, form };
      requests.push(rec);
      let reply;
      try {
        reply = await handler(rec);
      } catch (e) {
        reply = { status: 500, body: `fake server error: ${e.stack}` };
      }
      res.writeHead(reply.status ?? 200, reply.headers ?? {});
      res.end(reply.body ?? '');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => { server.close(() => resolve(undefined)); server.closeAllConnections(); }),
  };
}
