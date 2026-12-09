#!/usr/bin/env bash
# Daemon Supervisor — keeps the managed fleet alive, duplicate-safe.
# (EM-OPS-002-R1 §3, EI-013. Rewritten on lib/daemon-lock.sh.)
#
# Usage: bash scripts-explore/daemon-supervisor.sh [--once]
#   --once : run a single recovery pass and exit (deterministic tests).
#
# Guarantees:
#   - Single supervisor: a second invocation fails flock on
#     run/supervisor.lock and exits immediately instead of doubling the
#     recovery machinery.
#   - No duplicate worker during a temporary restart interval: the worker
#     holds its per-service lock for its whole life (including the 5s
#     restart sleep), and liveness is identity-verified, so a recovery
#     pass cannot mistake a restarting worker for a dead one.
#   - Recovery spawn is serialized per service by the same lock, so the
#     supervisor and a concurrent launcher cannot double-spawn.
#   - Fleet = scripts-explore/daemons.list (single source of truth).

set -u
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)"
# shellcheck source=lib/daemon-lock.sh
source "$_LIB_DIR/daemon-lock.sh"
# shellcheck source=lib/manifest-gate.sh
source "$_LIB_DIR/manifest-gate.sh"

FLEET="${EDGE_DAEMON_LIST:-$EDGE_ENGINE_ROOT/scripts-explore/daemons.list}"
ONCE=0
[ "${1:-}" = "--once" ] && ONCE=1

cd "$EDGE_ENGINE_ROOT"
mkdir -p "$EDGE_RUN_DIR" logs

if ! supervisor_try_lock 8; then
  echo "[$(date -Iseconds)] Supervisor already running — exiting (single-instance guard)"
  exit 0
fi

echo "[$(date -Iseconds)] Daemon supervisor started (pid $$)"
echo "[$(date -Iseconds)] Monitoring fleet from daemons.list with identity-verified locking"

recovery_pass() {
  local restarts=0
  while IFS= read -r entry || [ -n "$entry" ]; do
    case "$entry" in ''|'#'*) continue ;; esac
    name="${entry%%:*}"
    rest="${entry#*:}"
    script="${rest%%:*}"
    arg="${rest#*:}"
    [ "$arg" = "$rest" ] && arg=""

    # Launch-boundary enforcement (EM-OPS-002-R2 §1): never restart a
    # service the manifest refuses, even if it is listed in the fleet.
    if ! manifest_check "$name" "$script" ${arg:+"$arg"} >/dev/null 2>&1; then
      echo "[$(date -Iseconds)] REFUSED: $name — launch not authorized by the service manifest; not restarted"
      continue
    fi

    if daemon_alive "$name"; then
      continue
    fi

    # Dead or stale: take the per-service lock briefly to clear the stale
    # record atomically, release, then spawn (the worker claims ownership
    # via its own lifetime flock).
    if daemon_acquire_lock "$name"; then
      daemon_clear_stale "$name"
      daemon_release_lock
      echo "[$(date -Iseconds)] RESTARTING: $name (script: $script ${arg:-})"
      if daemon_ensure_running "$name" "$script" ${arg:+"$arg"}; then
        echo "[$(date -Iseconds)] STARTED: $name (pid $(daemon_recorded_pid "$name" 2>/dev/null || echo '?'))"
        restarts=$((restarts + 1))
      else
        echo "[$(date -Iseconds)] ERROR: $name worker did not claim ownership"
      fi
    else
      # Lock held → the owning worker or a mid-claim spawner has it.
      echo "[$(date -Iseconds)] SKIP: $name lock busy (start in progress)"
    fi
  done < "$FLEET"
  return "$restarts"
}

if [ "$ONCE" -eq 1 ]; then
  recovery_pass
  exit 0
fi

while true; do
  recovery_pass
  sleep 60
done
