// Fake Cloudflare Lists API, shaped like the responses src/cloudflare.js parses:
//   GET  {base}/accounts/:a/rules/lists/:l/items?per_page&cursor -> {success, result:[{id, ip}], result_info:{cursors:{after}}}
//   POST {base}/accounts/:a/rules/lists/:l/items  (bare JSON array [{ip}]) -> {success, result:{operation_id}}
//   GET  {base}/accounts/:a/rules/lists/bulk_operations/:id      -> {success, result:{id, status}}
// A POST is idempotent (an existing ip is kept once), nothing is ever deleted, and the
// operation reports `completed` on the first status read.

import { startFake, json } from './server.js';

const AUTH_ERROR = { success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [], result: null };

/**
 * @param {{token: string, accountId: string, listId: string, items?: string[], pageSize?: number}} opts
 *   pageSize caps `per_page` so a short list still exercises cursor pagination.
 */
export async function startCloudflareFake({ token, accountId, listId, items = [], pageSize = 2 }) {
  /** @type {string[]} */
  const list = [...items];
  const root = `/client/v4/accounts/${accountId}/rules/lists`;
  let ops = 0;
  const fake = await startFake((req) => {
    if (req.headers.authorization !== `Bearer ${token}`) return json(AUTH_ERROR, 401);
    if (req.path === `${root}/${listId}/items` && req.method === 'GET') {
      const size = Math.min(Number(req.query.get('per_page')) || 500, pageSize);
      const start = Number(req.query.get('cursor') ?? 0);
      const page = list.slice(start, start + size);
      const next = start + size < list.length ? String(start + size) : undefined;
      return json({
        success: true, errors: [], messages: [],
        result: page.map((ip, i) => ({ id: `item-${start + i}`, ip, created_on: '2026-01-01T00:00:00Z' })),
        result_info: { cursors: next ? { after: next } : {} },
      });
    }
    if (req.path === `${root}/${listId}/items` && req.method === 'POST') {
      if (!Array.isArray(req.json) || req.json.some((x) => typeof x?.ip !== 'string')) {
        return json({ success: false, errors: [{ code: 10001, message: 'body must be a bare array of {ip}' }], result: null }, 400);
      }
      for (const { ip } of req.json) if (!list.includes(ip)) list.push(ip);
      ops += 1;
      return json({ success: true, errors: [], messages: [], result: { operation_id: `op-${ops}` } });
    }
    const op = req.path.match(new RegExp(`^${root}/bulk_operations/(op-\\d+)$`));
    if (op && req.method === 'GET') {
      return json({ success: true, errors: [], messages: [], result: { id: op[1], status: 'completed' } });
    }
    return json({ success: false, errors: [{ code: 7003, message: `no route for ${req.method} ${req.path}` }], result: null }, 404);
  });
  return { ...fake, base: `${fake.url}/client/v4`, list };
}
