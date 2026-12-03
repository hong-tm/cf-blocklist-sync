---
name: verify-cf-blocklist
description: Read-only live probe of cf-blocklist-sync (Node CLI that syncs IP blocklist feeds into a Cloudflare List and mirrors them to cdnfly and GoEdge). Runs every read of a real sync against the real feeds, Cloudflare list, cdnfly panel and GoEdge panel, prints what a sync would add, and proves nothing was written. Use before claiming a sync behavior change works against the real services, or to check the production setup is healthy. Never use `npm run sync` for this.
---

# Verify cf-blocklist-sync

Unit tests (`npm test`) use stubbed `fetchImpl`. They cannot tell you whether the real feeds still parse, the Cloudflare list still reads, or the panels still log in. This skill runs the read half of a real sync live, and proves by two independent checks that no write left the process.

`npm run sync` writes the production Cloudflare list and both panels. Never run it to verify. Use this skill instead.

All commands run from the repo root. Scripts live in `.agents/skills/verify-cf-blocklist/scripts/` (`$S` below).

## Launch

Nothing to keep running: the app is a one-shot CLI. There is no server, no port, no data dir.

```bash
S=.agents/skills/verify-cf-blocklist/scripts
npm ci            # fresh worktree only (needs node_modules)
```

Config comes from an env file path. The default is the `.env` at the root of the checkout you run from, not the production one. A fresh worktree has no `.env`, so pass the production checkout's file by absolute path (a relative path resolves against your current directory):

```bash
$S/probe.sh /root/CF_blacklis/.env      # or: node verify_readonly.js --env-file /root/CF_blacklis/.env
```

The probe reads that file itself. The agent never opens, cats or prints it, and never copies it into the worktree. OS env vars override file values, as in a real run.

Which CDNs get probed is decided by the loaded config (the file plus any OS env override): a CDN is on only when its `*_BASE_URL` is set. Disabled CDNs print `disabled`. `doctor.sh` prints which ones are on.

## Doctor

```bash
$S/doctor.sh [env-file]
```

Read-only. Checks: node >= 20, deps installed (`node_modules/ipaddr.js`), env file present with the required key NAMES (values are never printed), which CDNs are enabled, the pm2 app `cf-blocklist-sync` (state, cron, cwd), and whether the checkout pm2 runs is at `origin/main`. Prints `doctor: OK ...` or `doctor: FAIL ...`. Run it first, and whenever anything looks off. A pm2 checkout behind `origin/main` is a finding to report, not something to fix here.

## Drive

```bash
$S/probe.sh [env-file]
```

This runs `node verify_readonly.js --env-file <file>` and tees stdout and stderr into the evidence dir. `npm run verify` runs the same probe against the default `.env`. Exit 0 means every read worked and no write left the process; 1 means a read failed or a write was attempted. It is safe to run any time, and it is idempotent.

It makes live requests: both feed URLs, the Cloudflare list pages, the cdnfly config GET, and for GoEdge a CSRF GET, a login page GET, the login POST, and two list exports. Expect a minute at most.

## Evidence

The log goes to `${CF_VERIFY_EVIDENCE:-$HOME/.cache/cf-blocklist-verify}/<UTC-timestamp>-<short-sha>[-dirty].log` (`-dirty` when tracked files have uncommitted changes). A proof has all three:

1. The `[VERIFY] plan (nothing written)` block with per-target counts: each feed, `feeds merged`, `cloudflare`, `cdnfly`, `goedge list <id>` lines (each with `would add N`).
2. The `[VERIFY] network` block: requests grouped by `METHOD host xN`. Read it. Every line should be `GET`, except exactly one `POST <goedge host> x1`: the login form POST to the panel's root URL (`GOEDGE_BASE_URL` + `/`), the only URL the guard allowlists. A POST to any other URL makes the probe FAIL. The guard does not count logins, so `x2` or more is a finding to report: a code path logged in again.
   The header line `N requests created by undici, M passed the guard` can show N > M: a feed or panel redirect adds undici requests without a second `fetch` call (seen live: the feeds redirect once each). Each of the M guarded requests must match its own wire record (same method and URL); one that does not means the wire log is blind to it, and the probe fails with `wire log missed a forwarded ...`.
3. The final `[VERIFY] PASS every read worked; no write request left the process` line.

For a sync-logic change, run the probe on the base commit and on the branch (once the base has the probe; for an older base, copy `verify_readonly.js`, `src/probe.js`, `src/readonly.js` and `src/main.js`'s `dropPrivateEntries`/`mirrorSetOf` onto it in a scratch worktree, never into the production checkout) against the same env file, and compare the plan counts. A change that should not alter what gets added must leave `would add N` identical (the live lists can move between runs; re-run the base if counts differ by a small amount). A change that should alter it must move exactly the lines it claims to.

How the no-write claim is enforced (two independent layers):

- Guard (`src/readonly.js` `readOnlyFetch`): `globalThis.fetch` and the fetch passed to every client refuse any non-GET/HEAD request before it is sent. Cloudflare can never be allowlisted (the guard throws at setup). The single exception is an exact-URL POST to the GoEdge login URL (`<GOEDGE_BASE_URL>/`), sent with `redirect: 'error'` so a 307/308 cannot replay it elsewhere. That POST creates a panel session and writes no list.
- Wire log (`watchWire`, undici diagnostics channel): records every request Node actually puts on the wire, below any wrapper. `wireWrites` must find no write, otherwise the run fails with `write request reached the wire`.

What the probe skips was verified by observation, not by trusting the name: the unit tests in `test_readonly.js` assert the guard refuses writes and that the wire log catches a request that bypasses the guard. Re-read that file when you change the probe.

Proof standard: the plan block shows the real services answered, and the network block shows no write. A bare `PASS` with no plan block above it is not proof. Do not hand-edit the log.

## Cleanup

Nothing to tear down: no process, port or temp data is created. Never delete the evidence dir in cleanup; the logs are the proof. Do not remove `node_modules` either.

## What this does not cover

The actual write paths. They are covered only by the offline stub tests in `test_*.js`:

- Cloudflare bulk POST of items and the bulk-operation polling.
- cdnfly full-value PUT of the WAF config.
- GoEdge multipart import (and its re-export + re-diff retry).

A live proof of those needs a deliberate, authorized sync (`npm run sync`) and is outside this skill. The probe also does not exercise `run_sync.js` retry or the pm2 cron tick; doctor only reports the pm2 state.

## Feature map

`features/README.md` indexes the four probed features (feeds, Cloudflare list, cdnfly mirror, GoEdge mirror) and what each plan line proves. Keep it current when log lines or probe output change.
