#!/usr/bin/env bash
# Launch the managed daemon fleet — idempotent, duplicate-safe.
# (EM-OPS-002-R1 §3, EI-013. Rewritten on lib/daemon-lock.sh.)
#
# Usage: bash scripts-explore/launch-all-daemons.sh
#
# Guarantees:
#   - Repeated or concurrent invocation never creates duplicate instances:
#     each name's inspect-and-spawn window is serialized by flock on
#     run/<name>.lock, and workers self-refuse if a verified worker exists.
#   - Stale PID records (dead or recycled PID) are cleared before start.
#   - Fleet = scripts-explore/daemons.list (single source of truth).
#   - Stop is targeted per service via daemonctl.sh; never pkill patterns.
#
# Testability: EDGE_DAEMON_LIST overrides the fleet path; EDGE_RUN_DIR
# relocates pid/lock/meta (used by packages/scanner/test/daemon-lock.test.ts).

set -u
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)"
# shellcheck source=lib/daemon-lock.sh
source "$_LIB_DIR/daemon-lock.sh"
# shellcheck source=lib/manifest-gate.sh
source "$_LIB_DIR/manifest-gate.sh"

FLEET="${EDGE_DAEMON_LIST:-$EDGE_ENGINE_ROOT/scripts-explore/daemons.list}"

cd "$EDGE_ENGINE_ROOT"
mkdir -p "$EDGE_RUN_DIR" logs

started=0
skipped=0
refused=0
while IFS= read -r entry || [ -n "$entry" ]; do
  case "$entry" in ''|'#'*) continue ;; esac
  name="${entry%%:*}"
  rest="${entry#*:}"
  script="${rest%%:*}"
  arg="${rest#*:}"
  [ "$arg" = "$rest" ] && arg=""

  # Launch-boundary enforcement (EM-OPS-002-R2 §1): refuse to start any
  # service the safe manifest does not authorize. A refused service is
  # skipped (never started), not errored, so one refused entry does not
  # block the rest of the fleet.
  verdict="$(manifest_check "$name" "$script" ${arg:+"$arg"})" || {
    echo "$verdict"
    echo "REFUSED: $name — launch not authorized by the service manifest; skipping"
    refused=$((refused + 1))
    continue
  }

  if daemon_alive "$name"; then
    pid="$(daemon_recorded_pid "$name" 2>/dev/null || echo '?')"
    echo "SKIP: $name already running (pid $pid)"
    skipped=$((skipped + 1))
  elif daemon_acquire_lock "$name"; then
    daemon_clear_stale "$name"
    daemon_release_lock
    if daemon_ensure_running "$name" "$script" ${arg:+"$arg"}; then
      pid="$(daemon_recorded_pid "$name" 2>/dev/null || echo '?')"
      echo "Started daemon: $name (pid $pid)"
      started=$((started + 1))
    else
      echo "ERROR: $name worker did not claim ownership in time"
    fi
  else
    echo "SKIP: $name lock busy (another launcher or the owning worker holds it)"
    skipped=$((skipped + 1))
  fi
done < "$FLEET"

echo ""
echo "Fleet processed from daemons.list: started=$started skipped=$skipped refused=$refused"
echo "Status:      bash scripts-explore/daemonctl.sh status"
echo "Stop one:    bash scripts-explore/daemonctl.sh stop <name>"
echo "Stop all:    bash scripts-explore/daemonctl.sh stop-all"
echo "Supervisor:  bash scripts-explore/daemon-supervisor.sh (start separately; single-instance)"
