# cdnfly mirror

## Sub-features

- GET the WAF openresty config value from the cdnfly panel.
- Decode the value (a JSON string) and read the `custom_black` field: one IP or CIDR per line, IPv4 and IPv6 mixed.
- Diff the mirror set against it (add-only).

## How to get to it (user POV)

The user is the daily pm2 run. After Cloudflare, `syncCdnMirrors` calls `syncCdnfly`, which reads the config, appends the missing lines and does a full-value PUT. Enabled only when `CDNFLY_BASE_URL` is set; auth is the `api-key` / `api-secret` headers.

## Driving it with verify_readonly.js

Plan line:

```
  cdnfly: <existing> entries, would add <N>
  cdnfly: disabled
```

PASS: counts are printed. `would add` is computed from the Cloudflare list as it would stand after the run, filtered by `mirrorSetOf` (valid, non-private entries only).

Failure lines:

- `  cdnfly: READ FAILED`, with `[ERROR] cdnfly config read HTTP <status>: <body>`, `[ERROR] cdnfly config value has no custom_black field`, or `[ERROR] cdnfly config read: timeout`.
- Network block: one `GET <cdnfly host> x1`. A `PUT` here would be refused by the guard.

## Gotchas

- The config `value` is a JSON string inside the JSON response. It is decoded in two steps.
- A real update is a FULL-value PUT: even a no-op PUT pushes config to the nodes, so the real run skips the PUT when nothing is missing. The probe never PUTs.
- `wafConfigId` defaults to `global-0-openresty_config-openresty-config` when `CDNFLY_WAF_CONFIG_ID` is unset.
- With cdnfly enabled, the env file must hold `CDNFLY_API_KEY` and `CDNFLY_API_SECRET`, otherwise config load throws before any request.
