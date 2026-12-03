# cf-blocklist-sync verification map

Maintained recipes for what the read-only probe proves per feature. Read this index, then the feature file.

## Baseline preconditions

- `scripts/doctor.sh [env-file]` prints `doctor: OK`.
- An env file the probe can read: the repo `.env`, or `/root/CF_blacklis/.env` passed by path. Never open or print it.
- Feature order matters: the plan is computed in this order, and each stage feeds the next. Feeds, then Cloudflare, then the mirrors (the mirrors diff against the Cloudflare list as it would stand after the run).

## Driving conventions

- One command drives every feature: `scripts/probe.sh [env-file]` (`node verify_readonly.js --env-file <file>`). Read the matching line of the `[VERIFY] plan` block.
- Success is the final `[VERIFY] PASS` line. Any `[VERIFY] FAIL` line is a failure; the `[ERROR]` lines above it say which read failed.
- Nothing is written, so there is no read-back step. The network block is the side-effect check.

## Features

| ID | File | Plan line | Enabled by |
|---|---|---|---|
| feeds | [feeds.md](feeds.md) | `feed <host>`, `feeds merged` | always |
| cloudflare-list | [cloudflare-list.md](cloudflare-list.md) | `cloudflare:` | always |
| cdnfly-mirror | [cdnfly-mirror.md](cdnfly-mirror.md) | `cdnfly:` | `CDNFLY_BASE_URL` set |
| goedge-mirror | [goedge-mirror.md](goedge-mirror.md) | `goedge list <id>:` | `GOEDGE_BASE_URL` set |
