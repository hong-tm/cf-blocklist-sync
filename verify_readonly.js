#!/usr/bin/env node

/**
 * Read-only verification probe: runs every read of a real sync against the
 * live feeds, Cloudflare list and CDN panels, prints what a sync WOULD add,
 * and writes nothing. Safe to run any time; `npm run sync` is the one that writes.
 *
 * Usage: node verify_readonly.js [--env-file <path>]   (default: ./.env)
 * Exit 0 = every read worked and no write left the process; 1 otherwise.
 *
 * Write protection is enforced in code, not by convention:
 * - globalThis.fetch and the fetch handed to every client are a read-only
 *   guard (src/readonly.js, wired up by guardedProbe in src/probe.js) that
 *   refuses non-GET requests before sending.
 *   The single exception is the GoEdge login form POST, matched by exact URL.
 * - An independent wire log (undici diagnostics channel) must show no write
 *   request; if it does, the run fails.
 */
import { parseArgs } from 'node:util';
import { loadConfig, ENV_FILE } from './src/config.js';
import { guardedProbe } from './src/probe.js';

// Print only e.stack, never the error object: an ERR_INVALID_URL carries its
// input (a feed URL with a secret query string) as a property.
process.on('uncaughtException', (e) => {
  console.error(`[FATAL] ${e.stack ?? e}`);
  process.exit(1);
});

const { values } = parseArgs({ options: { 'env-file': { type: 'string' } } });
const cfg = loadConfig(values['env-file'] ?? ENV_FILE);

const { report, wire, guard, failures } = await guardedProbe(cfg);

/** @param {number | null} toAdd */
const would = (toAdd) => (toAdd === null ? 'no plan (a real run aborts before this step)' : `would add ${toAdd}`);
console.log('\n[VERIFY] plan (nothing written)');
for (const f of report.feeds) console.log(`  feed ${f.host}: ${f.ok ? `${f.entries} entries` : 'FAILED'}`);
console.log(`  feeds merged: ${report.feedEntries} entries (${report.privateDropped} private/local dropped)`);
console.log(report.cloudflare
  ? `  cloudflare: ${report.cloudflare.total} items, ${would(report.cloudflare.toAdd)} (capacity ${report.cloudflare.capacity})`
  : '  cloudflare: READ FAILED');
console.log(report.cdnfly === 'disabled' ? '  cdnfly: disabled'
  : report.cdnfly ? `  cdnfly: ${report.cdnfly.existing} entries, ${would(report.cdnfly.toAdd)}` : '  cdnfly: READ FAILED');
if (report.goedge === 'disabled') console.log('  goedge: disabled');
else if (report.goedge === null) console.log('  goedge: LOGIN FAILED');
else for (const l of report.goedge) console.log(l ? `  goedge list ${l.listId}: ${l.existing} entries, ${would(l.toAdd)}` : '  goedge list: EXPORT FAILED');

/** @type {Map<string, number>} */
const byHost = new Map();
for (const r of wire) {
  const key = `${r.method} ${new URL(r.url).host}`;
  byHost.set(key, (byHost.get(key) ?? 0) + 1);
}
console.log(`\n[VERIFY] network: ${wire.length} requests created by undici, ${guard.forwarded.length} passed the guard`);
for (const [key, n] of [...byHost].sort()) console.log(`  ${key} x${n}`);

for (const f of failures) console.error(`[VERIFY] FAIL ${f}`);
console.log(failures.length === 0
  ? '[VERIFY] PASS every read worked; no write request left the process'
  : `[VERIFY] FAIL ${failures.length} problem(s)`);
process.exit(failures.length === 0 ? 0 : 1);
