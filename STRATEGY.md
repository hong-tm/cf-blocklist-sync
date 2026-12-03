# cf-blocklist-sync Strategy

## Vision

<!-- vision: author-approved 2026-12-04 -->

`cf-blocklist-sync` exists so that its owner's edge blocks the IPs from two trusted threat feeds without anyone touching a panel.
It serves one operator who runs Cloudflare plus self-hosted GoEdge and cdnfly panels, and it turns the daily feeds into additions on a Cloudflare List and its mirrors.
It owns exactly one thing: carrying new blocklist entries from the feeds to every enforcement point, once a day, add-only.

### Add-only, delta-only

The tool never deletes or prunes an entry, not even near the list's capacity; an IP that leaves the feed stays listed.
Each target is diffed against its own current list, and only missing entries are added.
cdnfly's API takes the whole value, so its write carries every existing entry unchanged plus the additions.
Expiry belongs to the target: GoEdge entries the tool adds expire after one year and are re-added while still in the feed.
Existing entries are never restamped.
Unblocking an IP is a manual act outside the tool.

### Fail closed, fail loud

A write that stays unconfirmed after the target's own bounded recovery (such as GoEdge's re-export and retry) counts as a failure: that target stops, independent targets still sync from the list read at the start, and the run exits non-zero with `[ERROR] sync incomplete`.
Entries are parsed strictly at the boundary, and private or local ranges, or ranges overlapping them, never reach a WAF.
A failed or incomplete run must also reach the owner without anyone opening a log (Direction 1).

### Production is touched on purpose

`npm run sync` writes production lists; an agent runs it only when the task says so.
Tests run offline against fake hosts, and real verification uses `npm run verify`, a probe that never writes to a list.
A check that passes without checking anything, such as a glob that finds zero tests, is treated as a bug.

### One daily job, small stack

One pm2 one-shot run at 12:00 Asia/Kuala_Lumpur, with its retry budget inside `run_sync.js`, and no second scheduler.
Plain JavaScript with JSDoc checked by `tsc --noEmit`, one runtime dependency, no framework and no build step.
Refactors keep exit codes and log wording unless the change is the point.

### Public code, private facts

Secrets and feed URLs come from the gitignored `.env` or the process environment, never from the repo.
No vendor brand names beyond Cloudflare, GoEdge and cdnfly, no hostnames and no customer data enter the repo.

### Scope

It is not a threat-intelligence platform: no new feeds, scoring, dashboards or history store unless the owner names one.
It is not a product for other people's stacks: it supports the panels the owner runs, and a retired panel is dropped, not kept behind an adapter.
It is not a remover or a firewall manager: it only adds to lists that already exist.

A change aligns when it makes a run more certain to land, a failure more visible, an entry more correctly parsed, or the code smaller with the same exit behaviour.
A change should be resisted when it deletes entries, replaces a target's list with the feed's full set, adds a scheduler, framework or datastore, runs a production write from a test, or puts a private fact in the repo.

## Direction

<!-- direction: author-approved 2026-12-04 -->

1. Visibility (2026-12): a failed or incomplete run reaches the owner on Telegram; he asked "没有提醒通知？" on 2026-11-11.
2. Capacity (2027-Q1): the list only grows, so the cap check uses the account's real limit instead of the free-plan 10,000 hard-coded in `src/cloudflare.js`.
   Near that limit the run keeps old entries, stops adding, and tells the owner.
