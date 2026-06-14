#!/usr/bin/env bash
# Restart OpenClaw gateway, wait for health, then dispose cached MCP runtimes.
#
# Why: after `openclaw gateway restart` or any change to openclaw.json, the
# agent runtime keeps a stale MCP tool registry. Until `openclaw mcp reload`
# runs, agents see `Tool cc-sessions__* not found` even though `mcp probe`
# shows the tools are reachable. This script chains the three steps so a
# single command yields a fully-consistent restart.
#
# Usage:
#   bash scripts/openclaw-restart.sh            # restart + reload + status
#   bash scripts/openclaw-restart.sh status     # only print status
#   bash scripts/openclaw-restart.sh reload     # only mcp reload (no restart)

set -euo pipefail

ACTION="${1:-restart}"
GATEWAY_PORT="${OPENCLAW_GATEWAY_PORT:-18789}"
HEALTH_URL="http://127.0.0.1:${GATEWAY_PORT}/"
WAIT_TIMEOUT_SEC=30
POLL_INTERVAL_SEC=1

ok()   { printf "\033[32m[ok]\033[0m   %s\n" "$1"; }
info() { printf "\033[36m[info]\033[0m %s\n" "$1"; }
warn() { printf "\033[33m[warn]\033[0m %s\n" "$1" >&2; }
die()  { printf "\033[31m[err]\033[0m  %s\n" "$1" >&2; exit 1; }

wait_for_gateway() {
  local waited=0
  while (( waited < WAIT_TIMEOUT_SEC )); do
    if curl -sf --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
      ok "gateway reachable at $HEALTH_URL (after ${waited}s)"
      return 0
    fi
    sleep "$POLL_INTERVAL_SEC"
    waited=$((waited + POLL_INTERVAL_SEC))
  done
  die "gateway did not become reachable within ${WAIT_TIMEOUT_SEC}s at $HEALTH_URL"
}

do_restart() {
  info "restarting OpenClaw gateway (port $GATEWAY_PORT)…"
  openclaw gateway restart >/dev/null 2>&1 || die "openclaw gateway restart failed"
  ok "gateway restart command accepted"
  wait_for_gateway
}

do_reload() {
  info "disposing cached MCP runtimes…"
  openclaw mcp reload >/dev/null 2>&1 || die "openclaw mcp reload failed"
  ok "MCP runtime cache cleared; agents will see fresh tools on next turn"
}

print_status() {
  info "gateway status:"
  openclaw gateway status 2>&1 | sed 's/^/    /' || true
  echo
  info "MCP probe (re-connects, lists tools):"
  openclaw mcp probe 2>&1 | sed 's/^/    /' || true
  echo
  info "cc-sessions /healthz:"
  if curl -sf --max-time 2 http://127.0.0.1:8787/healthz >/dev/null 2>&1; then
    curl -s http://127.0.0.1:8787/healthz | sed 's/^/    /'
    echo
    ok "cc-sessions healthy"
  else
    warn "cc-sessions not reachable on 8787; run 'bash scripts/setup-launchd.sh restart' first"
  fi
}

case "$ACTION" in
  restart)
    do_restart
    do_reload
    print_status
    ok "all done — agents will pick up new config + tools on the next turn"
    ;;
  reload)
    do_reload
    print_status
    ;;
  status)
    print_status
    ;;
  ""|-h|--help|help)
    cat <<USAGE
Usage: $0 <command>

Commands:
  restart   (default) gateway restart + wait for health + mcp reload + status
  reload    only dispose cached MCP runtimes (use after editing openclaw.json
            without restarting the gateway)
  status    print gateway status + MCP probe + cc-sessions healthz

Env:
  OPENCLAW_GATEWAY_PORT  (default 18789)
USAGE
    ;;
  *)
    die "unknown action: $ACTION (try: restart|reload|status|help)"
    ;;
esac
