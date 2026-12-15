#!/usr/bin/env bash
# daemon-worker.sh — the ONE long-lived wrapper per managed service.
# (EM-OPS-002-R1 §3, EI-013.)
#
# Usage: daemon-worker.sh NAME SCRIPT [ARGS...]
#
# Ownership model:
#   - The worker claims run/NAME.pid (its own PID) and run/NAME.meta
#     (name, script, pid, start time, restart count) under the per-service
#     flock, and holds that lock for its entire lifetime. A worker that is
#     inside its 5-second restart sleep is still alive and still holds the
#     lock, so a supervisor recovery pass cannot start a second worker
#     during a temporary restart interval.
#   - Identity: the worker's argv contains "daemon-worker.sh NAME", which
#     is what lib/daemon-lock.sh verifies before trusting a PID file.
#   - Restart bookkeeping: every loop iteration appends to run/NAME.restarts
#     (one ISO timestamp per restart) so ops-health can compute restart
#     frequency and crash-loop status without scraping logs.
#
# Exit: SIGTERM/SIGINT kill the current child and exit 0 after cleanup.

set -u
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)"
# shellcheck source=lib/daemon-lock.sh
source "$_LIB_DIR/daemon-lock.sh"
# shellcheck source=lib/manifest-gate.sh
source "$_LIB_DIR/manifest-gate.sh"

NAME="${1:?usage: daemon-worker.sh NAME SCRIPT [ARGS...]}"
SCRIPT="${2:?usage: daemon-worker.sh NAME SCRIPT [ARGS...]}"
shift 2
ARGS=("$@")

# ── Manifest enforcement at the worker boundary (EM-OPS-002-R3 §1) ─────
# The general launchers (launch-all-daemons.sh, daemonctl start) and the
# supervisor already consult the manifest before spawning. This second gate
# closes the DIRECT-invocation path: `bash daemon-worker.sh <name> <script>`
# must not become an alternate launch route around the service policy. The
# check runs before any lock is taken or pid/meta written; a refused worker
# leaves no state behind.
#
# Paper-profile revalidation (EM-OPS-003-R1 §2): the GENERAL verdict is
# authoritative for every worker launch. The ONLY exception is the dedicated
# paper path: when launch-paper.sh wrote a FRESH paper-launch-auth artifact
# for this exact service moments ago, the worker re-runs the paper-profile
# verdict (manifest_check_paper). An inherited EDGE_PAPER_LAUNCH=1 (or any
# environment variable) can NOT select the paper profile here — the gate
# ignores that variable everywhere.
worker_refused() {
  echo "REFUSED: $NAME — launch not authorized by the service manifest; worker exiting" >&2
  echo "$1" >&2
  exit 1
}
if ! verdict="$(manifest_check "$NAME" "$SCRIPT" ${ARGS[@]+"${ARGS[@]}"})"; then
  if paper_launch_auth_valid "$NAME"; then
    # Fresh dedicated-launcher artifact for THIS service → paper-profile recheck.
    if ! verdict="$(manifest_check_paper "$NAME" "$SCRIPT" ${ARGS[@]+"${ARGS[@]}"})"; then
      echo "REFUSED: $NAME — a fresh paper-launch-auth artifact exists but the paper-profile verdict refused" >&2
      worker_refused "$verdict"
    fi
    printf '[%s] [paper-worker] %s revalidated under the paper profile via fresh paper-launch-auth artifact\n' "$(date -Iseconds)" "$NAME"
  else
    worker_refused "$verdict"
  fi
fi

LOG_DIR="${EDGE_LOG_DIR:-$EDGE_ENGINE_ROOT/logs}"
mkdir -p "$LOG_DIR" "$EDGE_RUN_DIR"
LOG="$LOG_DIR/${NAME}.log"

log() { printf '[%s] %s\n' "$(date -Iseconds)" "$*" >> "$LOG"; }

# ── Claim ownership under the per-service lock ────────────────────────
if ! daemon_acquire_lock "$NAME"; then
  # Another live worker holds the lock → we are a duplicate. Exit 0 so a
  # racing launcher treats the service as started (it is).
  exit 0
fi

# Double-check identity AFTER taking the lock (belt and braces): if a
# verified worker appeared between the launcher's check and our lock, do
# not become a second one.
if daemon_alive "$NAME"; then
  daemon_release_lock
  exit 0
fi

cleanup() {
  rm -f "$EDGE_RUN_DIR/$NAME.pid" "$EDGE_RUN_DIR/$NAME.meta"
  daemon_release_lock
  trap - TERM INT
  exit 0
}
trap cleanup TERM INT

write_meta() {
  local restarts="$1"
  printf 'name=%s\nscript=%s\npid=%s\nstarted=%s\nrestarts=%s\n' \
    "$NAME" "$SCRIPT" "$$" "$(date -Iseconds)" "$restarts" \
    > "$EDGE_RUN_DIR/$NAME.meta"
}

printf '%s\n' "$$" > "$EDGE_RUN_DIR/$NAME.pid"
RESTARTS=0
write_meta "$RESTARTS"
log "daemon $NAME worker started, pid=$$, script=$SCRIPT ${ARGS[*]:-}"

CHILD_PID=0
# Background the external command directly (NOT a bash function): a
# function fork would keep the worker's own argv, creating a second
# process that collides with the worker identity marker.
# 9>&- closes the worker's per-service lock fd for the child so an orphaned
# child (wrapper killed while the child survives) cannot retain the
# per-service lock and block supervisor recovery (EM-OPS-002-R2 §2).
launch_child() {
  case "$SCRIPT" in
    *.ts|*.tsx|*.mts|*.cts)
      "$EDGE_ENGINE_ROOT/node_modules/.bin/tsx" "$SCRIPT" ${ARGS[@]+"${ARGS[@]}"} 9>&- &
      ;;
    *)
      bash "$SCRIPT" ${ARGS[@]+"${ARGS[@]}"} 9>&- &
      ;;
  esac
  CHILD_PID=$!
}

while true; do
  launch_child
  wait "$CHILD_PID"
  EXIT=$?
  CHILD_PID=0
  # Operational health wiring (EM-OPS-002-R2 §3): append one JSON record per
  # cycle to run/<NAME>.cycles at the real loop boundary. ops-health-report
  # folds this into last-success/last-error and failure counts via
  # OpsHealthStore.ingestCyclesFile, so health is driven by RUNNING services,
  # not an empty state file.
  printf '{"ts":"%s","ok":%s,"exit":%s}\n' \
    "$(date -Iseconds)" \
    "$([ "$EXIT" -eq 0 ] && echo true || echo false)" \
    "$EXIT" >> "$EDGE_RUN_DIR/$NAME.cycles"
  if [ "$EXIT" -eq 0 ]; then
    # Clean exit → the service intended to stop. Do not restart.
    log "$NAME exited cleanly (code 0) — worker stopping"
    cleanup
  fi
  RESTARTS=$((RESTARTS + 1))
  write_meta "$RESTARTS"
  printf '%s\n' "$(date -Iseconds)" >> "$EDGE_RUN_DIR/$NAME.restarts"
  log "$NAME exited with $EXIT — restarting in 5s (restart #$RESTARTS)"
  sleep 5 &
  WAITER=$!
  wait "$WAITER"
done
