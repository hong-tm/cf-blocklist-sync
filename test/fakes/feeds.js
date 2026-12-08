// Fake blocklist feed host: /v4.txt and /v6.txt, plain text, one entry per line.

import { startFake } from './server.js';

/** @param {{v4: string, v6: string}} feeds */
export async function startFeedFake({ v4, v6 }) {
  return startFake((req) => {
    if (req.method !== 'GET') return { status: 405 };
    if (req.path === '/v4.txt') return { headers: { 'content-type': 'text/plain' }, body: v4 };
    if (req.path === '/v6.txt') return { headers: { 'content-type': 'text/plain' }, body: v6 };
    return { status: 404, body: 'not found' };
  });
}
