# GoEdge mirror

## Sub-features

- CSRF token, login page token, and login (session cookie captured from `Set-Cookie`).
- Export the IPv4 list and the IPv6 list (`/servers/iplists/exportData?listId=N&format=txt`).
- Route the mirror set by family (entries containing `:` go to v6) and diff against each export.
- Expired entries (expiry in the past) count as absent, so a real sync would re-add them with a fresh expiry.

## How to get to it (user POV)

The user is the daily pm2 run. After cdnfly, `syncGoedge` logs in, exports both lists and imports the missing entries in batches of 500, stamped with a one-year expiry. Enabled only when `GOEDGE_BASE_URL` is set.

## Driving it with verify_readonly.js

Plan lines:

```
  goedge list <v4 id>: <existing> entries, would add <N>
  goedge list <v6 id>: <existing> entries, would add <N>
  goedge: disabled
```

PASS: two list lines with counts. In the network block expect one `POST <goedge host> x1` (the login) and the rest `GET`. That POST is the single allowlisted exception: it creates a panel session and writes no list. The guard matches the exact URL `<GOEDGE_BASE_URL>/`.

Failure lines:

- `  goedge: LOGIN FAILED`, with `[ERROR] goedge /csrf/token HTTP <status>: ...`, `[ERROR] goedge login page HTTP <status>`, `[ERROR] goedge login HTTP <status>: ...` or `[ERROR] goedge login: timeout`.
- `  goedge list: EXPORT FAILED`, with `[ERROR] goedge GET <path> HTTP <status>: ...` or `[ERROR] goedge export of list <id>: response is not a list export`.
- Any other POST to the GoEdge host (for example `/servers/iplists/import`) is refused: `[VERIFY] FAIL guard refused POST <host>/servers/iplists/import`.

## Gotchas

- The session cookie name is build-specific. Capture it from `Set-Cookie`; never hardcode it.
- Authenticated requests need a browser-like User-Agent, else a bare 403.
- The login password is sent as an MD5 hex hash; plaintext is rejected. The login also needs a single-use CSRF token from `/csrf/token`.
- An expired session can answer 200 with a login page or a JSON error. The export check rejects a body starting with `<` or `{`; reading it as an empty list would re-import everything.
- The export parameter is camelCase `listId`, unlike the upstream `list_id`.
- Export lines are `value,expiredAt,type,eventLevel,reason`; `expiredAt` is unix seconds and 0 means never.
- Logging in creates a panel session on the real panel. It is the only side effect of the probe, and it is expected.
