# Cloudflare list

## Sub-features

- Cursor-paginated read of the Cloudflare List (500 items per page, up to 200 pages).
- Normalize stored items; unparseable items are kept raw so the diff leaves them alone.
- Add-only diff: feed entries minus what the list already holds (`computeToAdd`). Nothing is ever deleted.
- Capacity check against 10,000 items (`MAX_ITEMS`).

## How to get to it (user POV)

The user is the daily pm2 run. After the feeds, `main()` reads the list and POSTs the missing entries in batches of 500. This is the write half that the probe never executes.

## Driving it with verify_readonly.js

Plan line:

```
  cloudflare: <total> items, would add <N> (capacity 10000)
```

PASS: a total and a `would add` count are printed. On a healthy, recently synced list `would add` is small (the day's delta). A large number right after a real sync means something is off: the read is truncated, or normalization changed.

Failure lines:

- `  cloudflare: READ FAILED`, with `[ERROR] Cloudflare list read HTTP <status>: <errors>`, `[ERROR] Cloudflare list read: timeout`, or `[ERROR] Cloudflare list read: still paginating after 200 pages; aborting`.
- Network block shows the GET requests as `GET api.cloudflare.com xN`, where N is the page count. Any other method on that host is a failure.
- If this read fails, the mirror lines are still computed (against the feeds alone) so their reads are exercised, but the report fails.

## Gotchas

- Cloudflare can never be allowlisted for writes in the guard; a POST to `api.cloudflare.com` throws `ReadOnlyViolation` and prints `[VERIFY] FAIL guard refused POST ...`.
- Items route is `/accounts/{id}/rules/lists/{list_id}/items`. The old `/lists/{id}/items` is no longer routed.
- Real writes are async bulk operations, with one pending operation per account. A real sync during a probe is safe for the probe (reads only), but its counts may shift mid-run.
- Exceeding 10,000 items only logs a `[WARN]` in a real run and continues; the probe prints the capacity so you can see the headroom.
- A failed or truncated read must abort. If it did not, the diff would re-add every entry.
