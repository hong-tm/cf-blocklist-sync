// Offline end-to-end: the REAL sync (main(), run_sync.js, verify_readonly.js) against local fake
// Cloudflare / cdnfly / GoEdge / feed servers (test/fakes/). No credentials, no real service:
// the loopback-only preload makes any request to another host throw.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readOnlyFetch } from './src/readonly.js';
import { loadConfig } from './src/config.js';
import { main } from './src/main.js';
import { startFakes, SAMPLE, NEVER_SENT } from './test/fakes/index.js';
import './test/fakes/loopback_only.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PRELOAD = fileURLToPath(new URL('./test/fakes/loopback_only.js', import.meta.url));
const BYPASS = fileURLToPath(new URL('./test/fakes/bypass_write.js', import.meta.url));

// Expected add-only diffs for SAMPLE, in computeToAdd order (plain string sort).
const CF_ADDS = ['2606:4700::1111', '2a00:1450::/32', '8.8.8.0/24', '9.9.9.9'];
const CDNFLY_ADDS = ['2606:4700::1111', '2a00:1450::/32', '5.5.5.5', '8.8.8.0/24', '9.9.9.9'];
const GOEDGE_V4_ADDS = ['5.5.5.5', '8.8.8.0/24', '9.9.9.9'];
const GOEDGE_V6_ADDS = ['2606:4700::1111', '2a00:1450::/32'];

const fakesToClose = [];
after(() => Promise.all(fakesToClose.map((f) => f.close())));
async function world() {
  const f = await startFakes();
  fakesToClose.push(f);
  return f;
}

/** Run main() in-process with its logs captured. */
async function runMain(f, fetchImpl = fetch) {
  const log = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => log.push(a.join(' '));
  try {
    return { code: await main(loadConfig(f.envFile, {}), fetchImpl), log };
  } finally {
    Object.assign(console, saved);
  }
}

/** Run a repo CLI in a subprocess with an empty environment (nothing inherited, no real .env). */
function cli(args, { preload = PRELOAD, env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', preload, ...args], { cwd: ROOT, env: { PATH: process.env.PATH, SYNC_RETRY_DELAY_MS: '10', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? /** @type {any} */ (err).code : 0, stdout, stderr });
    });
  });
}

const writeLines = (f) => ({
  cf: f.cloudflare.requests.filter((r) => r.method === 'POST').flatMap((r) => r.json.map((x) => x.ip)),
  cdnfly: f.cdnfly.requests.filter((r) => r.method === 'PUT'),
  goedge: f.goedge.requests.filter((r) => r.path === '/servers/iplists/import'),
});
const snapshot = (f) => JSON.stringify({ cf: f.cloudflare.list, cdnfly: f.cdnfly.current(), ge: [...f.goedge.lists].map(([k, m]) => [k, [...m]]) });

test('first run writes exactly the add-only diff to each target; private/local never reach a fake', async () => {
  const f = await world();
  const before = { cf: [...f.cloudflare.list], white: f.cdnfly.current().custom_white };
  const { code } = await runMain(f);
  assert.equal(code, 0);

  const w = writeLines(f);
  assert.deepEqual(w.cf, CF_ADDS, 'Cloudflare POST carries exactly the missing public entries');
  assert.equal(f.cloudflare.requests.filter((r) => r.method === 'POST').length, 1);
  assert.deepEqual(f.cloudflare.list, [...before.cf, ...CF_ADDS], 'nothing removed or reordered, adds appended');

  assert.equal(w.cdnfly.length, 1);
  const cdnfly = f.cdnfly.current();
  assert.deepEqual(cdnfly.custom_black.split('\n'), ['1.1.1.1', '7.7.7.7', ...CDNFLY_ADDS], 'original lines kept, missing ones appended');
  assert.equal(cdnfly.custom_white, before.white);
  assert.deepEqual(cdnfly.other_setting, { keep: true });

  assert.equal(w.goedge.length, 2, 'one import per family list');
  const nowSec = Date.now() / 1000;
  const v4 = f.goedge.lists.get('4');
  const v6 = f.goedge.lists.get('6');
  assert.deepEqual([...v4.keys()], ['1.1.1.1', ...GOEDGE_V4_ADDS]);
  assert.deepEqual([...v6.keys()], GOEDGE_V6_ADDS);
  for (const e of [...GOEDGE_V4_ADDS, ...GOEDGE_V6_ADDS]) {
    const exp = (v4.get(e) ?? v6.get(e));
    assert.ok(exp > nowSec + 360 * 86400, `${e} expires about a year out`);
  }

  // Private/local ranges and junk: in no write body, and in no panel's stored state.
  const imported = (await Promise.all(w.goedge.map((r) => r.form.get('file').text()))).flatMap((t) => t.split('\n').filter(Boolean).map((l) => l.split(',')[0]));
  assert.deepEqual([...imported].sort(), [...GOEDGE_V4_ADDS, ...GOEDGE_V6_ADDS].sort());
  const sent = new Set([...w.cf, ...imported, ...w.cdnfly.flatMap((r) => JSON.parse(JSON.parse(r.text).value).custom_black.split('\n'))]);
  const stored = new Set([...f.cloudflare.list.slice(before.cf.length), ...cdnfly.custom_black.split('\n'), ...v4.keys(), ...v6.keys()]);
  for (const bad of NEVER_SENT) {
    assert.ok(!sent.has(bad), `${bad} must not be written to any panel`);
    assert.ok(!stored.has(bad), `${bad} must not be stored by any panel`);
  }
});

test('second run is idempotent: reads only, no duplicate adds', async () => {
  const f = await world();
  assert.equal((await runMain(f)).code, 0);
  const state = snapshot(f);
  f.resetLogs();
  const { code, log } = await runMain(f);
  assert.equal(code, 0);
  assert.deepEqual(f.writes(), ['goedge POST /'], 'only the GoEdge login form is sent');
  assert.equal(snapshot(f), state);
  assert.equal(new Set(f.cloudflare.list).size, f.cloudflare.list.length, 'no duplicate in the Cloudflare list');
  assert.ok(log.some((l) => l.includes('nothing to add')));
});

test('a failed Cloudflare read aborts the whole run with no write anywhere', async () => {
  const f = await world();
  const cfg = loadConfig(f.envFile, { CF_AUTH_TOKEN: 'wrong-token' });
  const saved = console.error;
  console.error = () => {};
  try {
    assert.equal(await main(cfg, fetch), 1);
  } finally {
    console.error = saved;
  }
  assert.deepEqual(f.writes(), []);
});

test('the read-only guard refuses the real write path; the fakes see no write', async () => {
  const f = await world();
  const guard = readOnlyFetch({}, fetch);
  const state = snapshot(f);
  const { code } = await runMain(f, guard.fetch);
  assert.equal(code, 1);
  assert.ok(guard.blocked.some((r) => r.method === 'POST'), 'the Cloudflare POST was refused in code');
  assert.deepEqual(f.writes(), []);
  assert.equal(snapshot(f), state);
});

test('--dry-run prints the per-target diff and sends no write; the plan equals what a real run then writes', async () => {
  const f = await world();
  const state = snapshot(f);
  const dry = await cli(['run_sync.js', '--dry-run', '--env-file', f.envFile]);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.deepEqual(f.writes(), ['goedge POST /'], 'only the GoEdge login form is sent');
  assert.equal(snapshot(f), state, 'no list changed');

  const planned = (title) => {
    const lines = dry.stdout.split('\n');
    const i = lines.findIndex((l) => l.startsWith(`[DRY-RUN] ${title}: would add`));
    assert.ok(i >= 0, `missing plan for ${title}`);
    const entries = [];
    for (let j = i + 1; lines[j]?.startsWith('[DRY-RUN]   + '); j++) entries.push(lines[j].slice('[DRY-RUN]   + '.length));
    return entries;
  };
  assert.deepEqual(planned('cloudflare'), CF_ADDS);
  assert.deepEqual(planned('cdnfly'), CDNFLY_ADDS);
  assert.deepEqual(planned('goedge list 4'), GOEDGE_V4_ADDS);
  assert.deepEqual(planned('goedge list 6'), GOEDGE_V6_ADDS);
  assert.match(dry.stdout, /\[DRY-RUN\] done: nothing was written/);

  // Dry-run and real run agree.
  assert.equal((await runMain(f)).code, 0);
  const w = writeLines(f);
  assert.deepEqual(w.cf, planned('cloudflare'));
  assert.deepEqual(f.cdnfly.current().custom_black.split('\n').slice(2), planned('cdnfly'));
  assert.deepEqual([...f.goedge.lists.get('4').keys()].slice(1), planned('goedge list 4'));
  assert.deepEqual([...f.goedge.lists.get('6').keys()], planned('goedge list 6'));
});

test('DRY_RUN=1 behaves like --dry-run', async () => {
  const f = await world();
  const state = snapshot(f);
  const dry = await cli(['run_sync.js', '--env-file', f.envFile], { env: { DRY_RUN: '1' } });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /\[DRY-RUN\] cloudflare: would add 4/);
  assert.deepEqual(f.writes(), ['goedge POST /']);
  assert.equal(snapshot(f), state);
});

test('run_sync.js (the real entry point) syncs the fakes and exits 0, then 0 again with nothing to add', async () => {
  const f = await world();
  const first = await cli(['run_sync.js', '--env-file', f.envFile]);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.deepEqual(writeLines(f).cf, CF_ADDS);
  f.resetLogs();
  const second = await cli(['run_sync.js', '--env-file', f.envFile]);
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.deepEqual(f.writes(), ['goedge POST /']);
});

test('verify_readonly.js against the fakes: PASS, GET-only except the GoEdge login, state untouched', async () => {
  const f = await world();
  const state = snapshot(f);
  const v = await cli(['verify_readonly.js', '--env-file', f.envFile]);
  assert.equal(v.code, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /cloudflare: 4 items, would add 4/);
  assert.match(v.stdout, /cdnfly: 2 entries, would add 5/);
  assert.match(v.stdout, /\[VERIFY\] PASS/);
  const host = new URL(f.goedge.url).host;
  assert.match(v.stdout, new RegExp(`POST ${host.replace('.', '\\.')} x1`));
  assert.deepEqual(f.writes(), ['goedge POST /']);
  assert.equal(snapshot(f), state);
});

test('verify_readonly.js fails when a write escapes the guard: the wire log catches it', async () => {
  const f = await world();
  const v = await cli(['verify_readonly.js', '--env-file', f.envFile], { preload: BYPASS });
  assert.equal(v.code, 1);
  assert.match(v.stderr, /\[VERIFY\] FAIL write request reached the wire: PUT .*\/v1\/configs\/cfg1/);
  assert.ok(f.writes().includes('cdnfly PUT /v1/configs/cfg1'), 'the bypassing PUT really arrived');
});

test('sample world sanity: feeds really contain the private entries the run must drop', () => {
  for (const bad of NEVER_SENT.filter((e) => e !== 'bogus' && e !== '10.9.9.9' && e !== 'not-an-ip')) {
    assert.ok((SAMPLE.v4Feed + SAMPLE.v6Feed).split('\n').includes(bad), `${bad} is in a feed`);
  }
});
