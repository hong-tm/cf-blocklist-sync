#!/usr/bin/env bash
# Read-only live probe with evidence capture. Usage: probe.sh [env-file]
# Exit code is verify_readonly.js's: 0 = PASS, 1 = FAIL.
set -uo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
ENV_FILE=${1:-$ROOT/.env}
EVIDENCE=${CF_VERIFY_EVIDENCE:-$HOME/.cache/cf-blocklist-verify}
mkdir -p "$EVIDENCE" || { echo "probe: cannot create evidence dir $EVIDENCE" >&2; exit 1; }
sha=$(git -C "$ROOT" rev-parse --short HEAD)
dirty=$(git -C "$ROOT" status --porcelain --untracked-files=no | grep -q . && echo "-dirty")
log="$EVIDENCE/$(date -u +%Y%m%dT%H%M%SZ)-$sha$dirty.log"
{
  echo "# verify-cf-blocklist probe  build=$sha$dirty  env=$ENV_FILE  $(date -u +%FT%TZ)"
  node "$ROOT/verify_readonly.js" --env-file "$ENV_FILE" 2>&1
} | tee "$log"
status=("${PIPESTATUS[@]}") # [0] is the brace group (node's status), [1] is tee
if [ "${status[1]}" -ne 0 ] || [ ! -s "$log" ]; then
  echo "probe: FAIL evidence was not written to $log" >&2
  exit 1
fi
echo "evidence: $log (exit ${status[0]})"
exit "${status[0]}"
