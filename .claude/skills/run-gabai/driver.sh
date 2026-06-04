#!/usr/bin/env bash
#
# run-gabai driver — single entry-point to launch, smoke-test, and observe
# the NanoClaw v2 (GabAI fork) host.
#
# Usage:
#   .claude/skills/run-gabai/driver.sh <subcommand>
#
# Subcommands:
#   status         — show service PID, group/session counts, recent errors
#   build          — pnpm install (if needed) + pnpm run build
#   typecheck      — host tsc --noEmit (fast)
#   test           — host vitest suite
#   ping [text]    — send <text> through the CLI channel, print the reply
#                    (default text: "respond with the literal word PONG
#                    and nothing else"). End-to-end: host → router →
#                    container → Claude → back to terminal.
#   smoke          — typecheck → test → status → ping (full sanity pass)
#   logs [N]       — tail last N (default 30) lines of error + info logs
#   restart-host   — restart the host service (launchd on macOS, systemd
#                    on Linux). Containers respawn lazily on next message.
#
# Notes
#   * The host is normally already running as a user service. Don't kill
#     it just to inspect — `status` is read-only.
#   * `ping` requires an agent group wired to cli/local (verify with
#     `bin/ncl wirings list`). The default install has one called
#     "Terminal Agent".

set -euo pipefail

cd "$(git rev-parse --show-toplevel 2>/dev/null || dirname "$(dirname "$(dirname "$(dirname "$(realpath "$0")")")")")"

# ─── helpers ────────────────────────────────────────────────────────────

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
dim()  { printf '\033[2m%s\033[0m\n' "$*"; }

host_pid() {
  # Match the compiled entry (production service) AND the dev entry.
  pgrep -af 'node .*dist/index\.js|tsx .*src/index\.ts' 2>/dev/null \
    | awk '{print $1}' | head -1
}

service_runner() {
  if command -v launchctl >/dev/null 2>&1 && launchctl list 2>/dev/null | grep -q com.nanoclaw; then
    echo launchd
  elif command -v systemctl >/dev/null 2>&1 && systemctl --user is-enabled nanoclaw >/dev/null 2>&1; then
    echo systemd
  else
    echo none
  fi
}

require_host() {
  if [[ -z "$(host_pid)" ]]; then
    echo "ERROR: host service is not running."
    echo "  start it with:   $0 restart-host"
    echo "  or foreground:   pnpm run dev"
    exit 2
  fi
}

# ─── subcommands ────────────────────────────────────────────────────────

cmd_status() {
  local pid runner err_count
  pid=$(host_pid || true)
  runner=$(service_runner)
  if [[ -n "$pid" ]]; then
    bold "host: running (pid $pid, $runner)"
  else
    bold "host: not running ($runner configured)"
  fi
  echo
  bold "groups + sessions:"
  bin/ncl groups list
  echo
  pnpm exec tsx scripts/q.ts data/v2.db \
    "SELECT container_status, COUNT(*) AS n FROM sessions GROUP BY container_status" \
    | sed 's/^/  /'
  echo
  bold "recent errors (last 3 from nanoclaw.error.log):"
  err_count=$(wc -l < logs/nanoclaw.error.log 2>/dev/null || echo 0)
  dim "  total error log lines: $err_count"
  tail -n 3 logs/nanoclaw.error.log 2>/dev/null | sed 's/^/  /' || echo "  (no error log)"
}

cmd_build() {
  if [[ ! -d node_modules ]]; then
    bold "installing host deps (pnpm install --frozen-lockfile)…"
    pnpm install --frozen-lockfile
  fi
  bold "building host (tsc → dist/)…"
  pnpm run build
}

cmd_typecheck() {
  bold "typecheck (host)…"
  pnpm run typecheck
  bold "typecheck OK."
}

cmd_test() {
  bold "vitest (host)…"
  pnpm test
}

cmd_ping() {
  require_host
  local text="${*:-respond with the literal word PONG and nothing else}"
  bold "ping → CLI channel: $text"
  # 120s ceiling — agent cold-start (container spawn + Claude call) can be slow.
  local out
  out=$(timeout 120 pnpm run chat "$text" 2>&1 | tail -n +3)
  echo "$out"
  if [[ -z "$out" ]]; then
    echo "ERROR: empty reply — the agent may not be wired to cli/local."
    echo "  check:  bin/ncl wirings list  (look for messaging_group_id = mg-…-z0u3y7 / channel cli)"
    exit 3
  fi
}

cmd_smoke() {
  cmd_typecheck
  echo
  cmd_test
  echo
  cmd_status
  echo
  cmd_ping
  echo
  bold "smoke OK."
}

cmd_logs() {
  local n="${1:-30}"
  bold "==> logs/nanoclaw.error.log (last $n)"
  tail -n "$n" logs/nanoclaw.error.log 2>/dev/null || echo "(no error log)"
  echo
  bold "==> logs/nanoclaw.log (last $n)"
  tail -n "$n" logs/nanoclaw.log 2>/dev/null || echo "(no log)"
}

cmd_restart_host() {
  case "$(service_runner)" in
    launchd)
      bold "kickstart com.nanoclaw via launchd…"
      launchctl kickstart -k "gui/$(id -u)/com.nanoclaw"
      ;;
    systemd)
      bold "systemctl --user restart nanoclaw…"
      systemctl --user restart nanoclaw
      ;;
    *)
      echo "no service runner installed — run \`pnpm run dev\` in another shell instead." >&2
      exit 2
      ;;
  esac
  sleep 2
  cmd_status
}

# ─── dispatch ───────────────────────────────────────────────────────────

case "${1:-}" in
  status)        shift; cmd_status "$@" ;;
  build)         shift; cmd_build "$@" ;;
  typecheck|tc)  shift; cmd_typecheck "$@" ;;
  test|t)        shift; cmd_test "$@" ;;
  ping|p)        shift; cmd_ping "$@" ;;
  smoke)         shift; cmd_smoke "$@" ;;
  logs)          shift; cmd_logs "$@" ;;
  restart-host)  shift; cmd_restart_host "$@" ;;
  ""|-h|--help|help)
    sed -n '3,33p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    echo "unknown subcommand: $1" >&2
    echo "  run: $0 help" >&2
    exit 64
    ;;
esac
