#!/usr/bin/env bash
# daemonctl.sh — targeted control for single managed services.
# (EM-OPS-002-R1 §3. Replaces pkill-pattern stop paths.)
#
# Usage:
#   daemonctl.sh start  NAME SCRIPT [ARGS...]   # idempotent start
#   daemonctl.sh stop   NAME                    # targeted stop (verified PID only)
#   daemonctl.sh status NAME                    # running? pid? restart count?
#   daemonctl.sh status                         # list running services
#   daemonctl.sh stop-all                       # targeted stop of every running service
#
# Daemon list resolution: EDGE_DAEMON_LIST (path to a "name:script:arg"
# list file) overrides the built-in fleet — used by the deterministic
# tests to exercise the same code paths against a stub worker script.

set -u
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)"
# shellcheck source=lib/daemon-lock.sh
source "$_LIB_DIR/daemon-lock.sh"
# shellcheck source=lib/manifest-gate.sh
source "$_LIB_DIR/manifest-gate.sh"

FLEET="${EDGE_DAEMON_LIST:-$EDGE_ENGINE_ROOT/scripts-explore/daemons.list}"

fleet_entries() {
  # name:script:arg lines; empty arg allowed; comments (#) skipped.
  grep -v '^\s*#' "$FLEET" 2>/dev/null | grep -v '^\s*$'
}

cmd="${1:-}"
shift || true

case "$cmd" in
  start)
    name="${1:?start NAME SCRIPT [ARGS...]}"; script="${2:?}"; shift 2 || true
    # Launch-boundary enforcement (EM-OPS-002-R2 §1): refuse to start any
    # service the safe manifest does not authorize. An explicit start of a
    # refused service is an error, not a silent skip.
    verdict="$(manifest_check "$name" "$script" "$@")" || {
      echo "$verdict"
      echo "REFUSED: $name — launch not authorized by the service manifest"
      exit 1
    }
    if daemon_alive "$name"; then
      echo "SKIP: $name already running (pid $(daemon_recorded_pid "$name" 2>/dev/null || echo '?'))"
      exit 0
    fi
    if ! daemon_acquire_lock "$name"; then
      echo "SKIP: $name lock busy (start in progress)"; exit 0
    fi
    daemon_clear_stale "$name"
    daemon_release_lock
    if daemon_ensure_running "$name" "$script" "$@"; then
      echo "RUNNING: $name (pid $(daemon_recorded_pid "$name" 2>/dev/null || echo '?'))"
    else
      echo "ERROR: $name worker did not claim ownership in time"; exit 1
    fi
    ;;
  stop)
    name="${1:?stop NAME}"
    daemon_stop "$name"
    echo "STOPPED: $name"
    ;;
  status)
    if [ "${1:-}" != "" ]; then
      name="$1"
      if daemon_alive "$name"; then
        pid="$(daemon_recorded_pid "$name")"
        restarts=0
        [ -f "$EDGE_RUN_DIR/$name.meta" ] && restarts="$(grep -E '^restarts=' "$EDGE_RUN_DIR/$name.meta" | cut -d= -f2)"
        echo "RUNNING: $name (pid $pid, restarts ${restarts:-0})"
      else
        echo "NOT-RUNNING: $name"
      fi
    else
      running="$(daemon_list_running)"
      if [ -n "$running" ]; then printf '%s\n' "$running"; else echo "(none running)"; fi
    fi
    ;;
  stop-all)
    for name in $(daemon_list_running); do
      daemon_stop "$name"
      echo "STOPPED: $name"
    done
    ;;
  *)
    echo "usage: daemonctl.sh {start NAME SCRIPT [ARGS] | stop NAME | status [NAME] | stop-all}" >&2
    exit 2
    ;;
esac
