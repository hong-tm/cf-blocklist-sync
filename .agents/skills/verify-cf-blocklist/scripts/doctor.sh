#!/usr/bin/env bash
# Read-only: is this checkout and the production setup worth probing?
# Prints config key NAMES only, never values. Usage: doctor.sh [env-file]
set -uo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
ENV_FILE=$(realpath -m -- "${1:-$ROOT/.env}") # resolve against the caller's cwd, before any cd
fail() { echo "doctor: FAIL $*" >&2; exit 1; }

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail "node $(node --version) < 20"
[ -d "$ROOT/node_modules/ipaddr.js" ] || fail "deps missing: run npm ci in $ROOT"
# Same loader as the probe (OS env overrides, enabled-CDN key checks). Its
# error names the file and missing keys only; values are never printed.
cdns=$(cd "$ROOT" && node --input-type=module -e '
  import { loadConfig } from "./src/config.js";
  try {
    const c = loadConfig(process.argv[1]);
    console.log(["cdnfly", "goedge"].filter((k) => c[k]).join(" ") || "none");
  } catch (e) { console.error(e.message); process.exit(1); }' "$ENV_FILE") || fail "config not loadable from $ENV_FILE"

pm2_line=$(pm2 jlist 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const p = JSON.parse(s || "[]").find((x) => x.name === "cf-blocklist-sync");
    if (p) console.log([p.pm2_env.status, p.pm2_env.cron_restart, p.pm2_env.pm_cwd].join("|"));
  });')
[ -n "$pm2_line" ] || fail "pm2 app cf-blocklist-sync not found"
IFS="|" read -r pm2_status pm2_cron pm2_cwd <<<"$pm2_line"
prod_head=$(git -C "$pm2_cwd" rev-parse --short HEAD) || fail "pm2 cwd $pm2_cwd is not a git checkout"
main_head=$(git -C "$pm2_cwd" rev-parse --short origin/main) || fail "no origin/main in $pm2_cwd"
prod_note="prod=$prod_head"
[ "$(git -C "$pm2_cwd" rev-parse "HEAD^{tree}")" = "$(git -C "$pm2_cwd" rev-parse "origin/main^{tree}")" ] \
  && prod_note+=" (same tree as origin/main $main_head)" \
  || prod_note+=" (DIFFERS from origin/main $main_head: production runs other code)"

echo "doctor: OK  build=$(git -C "$ROOT" rev-parse --short HEAD)  env=$ENV_FILE  cdns=$cdns"
echo "        pm2 cf-blocklist-sync: $pm2_status cron='$pm2_cron' cwd=$pm2_cwd $prod_note"
