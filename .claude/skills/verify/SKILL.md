---
name: verify
description: "Verify the CF blocklist sync without changing remote state. Use before shipping changes to feed parsing, diffs, Cloudflare or CDN integrations."
user-invocable: true
---

# Verify CF blocklist sync

Run commands from the repository root at `/root/CF_blacklis`.

## Doctor

Confirm the checkout and dependencies are usable before driving the probe.

```bash
test -f package.json && test -d node_modules
node --version
npm --version
```

Do not run `npm run sync` during verification. It writes the production Cloudflare blocklist and can update enabled CDN mirrors.

## Build and tests

Run the checks that do not contact production services.

```bash
npm test
npm run typecheck
```

## Read-only live probe

Use the repository's guarded probe. It reads the configured feeds and remote lists, computes the planned add-only changes, and refuses write requests.

```bash
npm run verify
```

The command must exit with code 0 or report the concrete read-only failure. Inspect the wire log in the output if the probe reports a write. The expected write set is empty.

## Evidence

Report the exact commands, exit codes, test summary, typecheck result, and verify probe result. Include the planned diff counts from the probe when available. A successful run proves the probe remained read-only and the local checks passed. It does not prove that a production sync was performed.

## Cleanup

The checks above are one-shot and should not leave a process running. If a failed command starts a process, stop only the process started by this verification run and preserve its output.
