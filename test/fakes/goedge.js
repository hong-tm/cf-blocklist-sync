// Fake GoEdge EdgeAdmin panel (session + single-use CSRF), as src/cdn_goedge.js drives it:
//   GET  /csrf/token                       -> {code:200, data:{token}}   (each token works once)
//   GET  /                                 -> page shell with window.X_VIEW_DATA = {"token":...};
//   POST / (form: token, username, password=md5, csrfToken) -> {code:200} + Set-Cookie session
//   GET  /servers/iplists/exportData?listId=N&format=txt -> `value,expiredAt,type,eventLevel,reason` lines
//   POST /servers/iplists/import (multipart listId, csrfToken, file `value,expiredAt` lines) -> {code:200, data:{count, countIgnore}}
// The cookie name is deliberately not a common one: the client must capture it from Set-Cookie.

import { createHash } from 'node:crypto';
import { startFake, json } from './server.js';

const COOKIE = 'edgeadm_sid';
const md5 = (/** @type {string} */ s) => createHash('md5').update(s).digest('hex');

/**
 * @param {{username: string, password: string, lists: Record<string, string[]>}} opts - lists: listId -> entries already present
 */
export async function startGoedgeFake({ username, password, lists }) {
  /** @type {Map<string, Map<string, number>>} */
  const stored = new Map(Object.entries(lists).map(([id, entries]) => [id, new Map(entries.map((e) => [e, 0]))]));
  const csrf = new Set();
  const pageTokens = new Set();
  let n = 0;
  const session = `s${Math.random().toString(16).slice(2)}`;
  const authed = (/** @type {import('./server.js').RecordedRequest} */ req) => String(req.headers.cookie ?? '').includes(`${COOKIE}=${session}`);
  const useCsrf = (/** @type {unknown} */ t) => typeof t === 'string' && csrf.delete(t);

  const fake = await startFake(async (req) => {
    if (req.path === '/csrf/token' && req.method === 'GET') {
      const token = `csrf-${(n += 1)}`;
      csrf.add(token);
      return json({ code: 200, data: { token } });
    }
    if (req.path === '/' && req.method === 'GET') {
      const token = `page-${(n += 1)}`;
      pageTokens.add(token);
      return { headers: { 'content-type': 'text/html' }, body: `<html><script>\nwindow.X_VIEW_DATA = {"token":"${token}","version":"1.4.0"};\n</script></html>` };
    }
    if (req.path === '/' && req.method === 'POST') {
      const f = new URLSearchParams(req.text);
      const ok = pageTokens.delete(f.get('token') ?? '') && useCsrf(f.get('csrfToken'))
        && f.get('username') === username && f.get('password') === md5(password);
      if (!ok) return json({ code: 400, message: 'login failed' });
      return { headers: { 'content-type': 'application/json', 'set-cookie': `${COOKIE}=${session}; Path=/; HttpOnly` }, body: JSON.stringify({ code: 200, data: {} }) };
    }
    if (!authed(req)) return { headers: { 'content-type': 'text/html' }, body: '<html>please log in</html>' };
    if (req.path === '/servers/iplists/exportData' && req.method === 'GET') {
      const list = stored.get(req.query.get('listId') ?? '');
      if (!list) return { status: 404, body: 'no such list' };
      return { headers: { 'content-type': 'text/plain' }, body: [...list].map(([v, exp]) => `${v},${exp},${v.includes(':') ? 'ipv6' : 'ipv4'},critical,`).join('\n') };
    }
    if (req.path === '/servers/iplists/import' && req.method === 'POST') {
      const list = stored.get(String(req.form?.get('listId')));
      if (!list || !useCsrf(req.form?.get('csrfToken'))) return json({ code: 400, message: 'bad list or csrf token' });
      const file = /** @type {Blob} */ (req.form?.get('file'));
      const lines = (await file.text()).split('\n').filter(Boolean);
      let countIgnore = 0;
      for (const line of lines) {
        const [value, exp] = line.split(',');
        if (list.has(value)) countIgnore += 1;
        else list.set(value, Number(exp));
      }
      return json({ code: 200, data: { count: lines.length, countIgnore } });
    }
    return json({ code: 404, message: `no route for ${req.method} ${req.path}` }, 404);
  });
  return { ...fake, lists: stored };
}
