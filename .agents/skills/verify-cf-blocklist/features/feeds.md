# Feeds

## Sub-features

- Fetch the IPv4 feed (`URL_IPV4`) and the IPv6 feed (`URL_IPV6`) in parallel.
- Parse each line to a canonical IP or CIDR (`parseEntry`); malformed lines are discarded and counted, `#` comment lines are skipped silently.
- Merge both feeds into one set (`mergeFeeds`).
- Drop private and local entries (`dropPrivateEntries`), including CIDRs that overlap a private range.

## How to get to it (user POV)

The user is the daily pm2 run (and the operator who reads `/var/log/cf_sync.log`). `run_sync.js` calls `main()`, which fetches both feeds first. If both feeds yield nothing, the run aborts and leaves every list untouched.

## Driving it with verify_readonly.js

Plan lines:

```
  feed <host>: <N> entries
  feeds merged: <N> entries (<M> private/local dropped)
```

PASS: every feed line shows a count, and `feeds merged` is above 0. A feed host is printed without its path or query (the query carries a secret).

Failure lines:

- `  feed <host>: FAILED` in the plan, plus above it `[ERROR] feed fetch failed (<host>): HTTP <status>` or `[ERROR] feed fetch failed (<host>): timeout`, or `[ERROR] feed <host> returned no valid entries (<N> unparseable lines)`.
- Final: `[VERIFY] FAIL at least one read failed (see [ERROR] lines above)`.

A sync-logic change to `parseEntry` or the private filter shows up here: compare `feeds merged` and the dropped count on the base commit and the branch.

## Gotchas

- Feed URLs contain secret query parameters. The probe logs only the host. Do not print the URL.
- A feed that answers 200 with zero valid lines counts as failed (`ok: false`), not as an empty feed.
- IPv4 shorthand (`404`, hex, octal, leading zeros) and IPv6 zone IDs are rejected on purpose.
- Prefix limits follow Cloudflare: IPv4 /8-/32, IPv6 /12-/128. Wider ranges are discarded.
- Documentation ranges (`2001:db8::/32`, `240.0.0.0/4`) are not treated as private.
