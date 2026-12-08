// Fake cdnfly panel. The WAF blocklist is the `custom_black` field of a JSON-string value:
//   GET /v1/configs/:id -> {code:0, data:{id, value:"<json string>"}}
//   PUT /v1/configs/:id  body {value:"<json string>"} -> {code:0}
// Auth is the api-key / api-secret header pair.

import { startFake, json } from './server.js';

/**
 * @param {{apiKey: string, apiSecret: string, configId: string, value: Record<string, any>}} opts
 */
export async function startCdnflyFake({ apiKey, apiSecret, configId, value }) {
  const state = { value: JSON.stringify(value) };
  const fake = await startFake((req) => {
    if (req.headers['api-key'] !== apiKey || req.headers['api-secret'] !== apiSecret) {
      return json({ code: 401, msg: 'invalid api key' }, 401);
    }
    if (req.path !== `/v1/configs/${configId}`) return json({ code: 404, msg: 'not found' }, 404);
    if (req.method === 'GET') return json({ code: 0, msg: 'ok', data: { id: configId, value: state.value } });
    if (req.method === 'PUT') {
      if (typeof req.json?.value !== 'string') return json({ code: 400, msg: 'value must be a string' }, 400);
      state.value = req.json.value;
      return json({ code: 0, msg: 'ok' });
    }
    return json({ code: 405, msg: 'method not allowed' }, 405);
  });
  return { ...fake, current: () => JSON.parse(state.value) };
}
