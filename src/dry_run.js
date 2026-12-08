// `run_sync.js --dry-run`: compute the diff a real sync would write, per target,
// and print it. Same code-level guard and wire log as verify_readonly.js
// (guardedProbe): a write request makes the run fail instead of leaving the process.

import { guardedProbe } from './probe.js';

/** @typedef {import('./config.js').Config} Config */

/**
 * @param {string} target
 * @param {string[] | null} entries - null when a real run would abort before this step
 * @param {(line: string) => void} out
 */
function printDiff(target, entries, out) {
  if (entries === null) {
    out(`[DRY-RUN] ${target}: no plan (a real run aborts before this step)`);
    return;
  }
  out(`[DRY-RUN] ${target}: would add ${entries.length}`);
  for (const e of entries) out(`[DRY-RUN]   + ${e}`);
}

/**
 * @param {Config} cfg
 * @param {{out?: (line: string) => void, err?: (line: string) => void, nowMs?: number}} [io]
 * @returns {Promise<number>} exit code: 0 when every read worked and nothing was written
 */
export async function dryRun(cfg, { out = console.log, err = console.error, nowMs = Date.now() } = {}) {
  const { report, wire, failures } = await guardedProbe(cfg, nowMs);
  out(`[DRY-RUN] feeds merged: ${report.feedEntries} entries (${report.privateDropped} private/local dropped)`);
  printDiff('cloudflare', report.planned.cloudflare, out);
  if (report.cdnfly !== 'disabled') printDiff('cdnfly', report.planned.cdnfly, out);
  if (report.goedge !== 'disabled') {
    for (const l of report.planned.goedge) printDiff(`goedge list ${l.listId}`, l.entries, out);
  }
  const writes = wire.filter((r) => r.method !== 'GET' && r.method !== 'HEAD').length;
  out(`[DRY-RUN] network: ${wire.length} requests, ${writes} non-read (only the GoEdge login form is allowed)`);
  for (const f of failures) err(`[DRY-RUN] FAIL ${f}`);
  out(failures.length === 0 ? '[DRY-RUN] done: nothing was written' : `[DRY-RUN] FAIL ${failures.length} problem(s)`);
  return failures.length === 0 ? 0 : 1;
}
