#!/usr/bin/env bash
# daemon-lock.sh — worker identity, ownership and single-instance locking
# for the Edge-Engine daemon fleet. (EM-OPS-002-R1 §3, EI-013.)
#
# Design goals, in order:
#   1. At most ONE live worker per service name, under concurrent launch,
#      repeated launch, crash/restart intervals and stale PID records.
#   2. Identity is verified, not assumed: a PID file alone is never trusted.
#      A PID is "our worker" only if the process is alive AND its command
#      line contains the exact per-name marker "daemon-worker.sh <NAME>".
#      A recycled PID running something else is treated as stale.
#   3. Check-then-act is atomic: every inspect-and-spawn critical section
#      is serialized with flock(1) on run/<name>.lock, so two concurrent
#      launchers cannot both pass the liveness check and double-spawn.
#   4. Stopping is targeted: only the verified worker process group is
#      signaled. No pkill/pgrep pattern kills.
#
# Consumers: daemon-worker.sh, daemonctl.sh, launch-all-daemons.sh,
# daemon-supervisor.sh. Source this file; do not execute it.
#
# Testability seams (used by packages/scanner/test/daemon-lock.test.ts):
#   EDGE_RUN_DIR      — pid/lock/meta directory (default: $ROOT/run)
#   EDGE_LOG_DIR      — log directory (default: $ROOT/logs)
#   EDGE_DAEMON_LIST  — fleet list path (default: $ROOT/scripts-explore/daemons.list)
#
# EDGE_ENGINE_ROOT is NOT a testability seam and NOT overridable. It is
# derived UNCONDITIONALLY from this file's deployed location
# (<root>/scripts-explore/lib/daemon-lock.sh → <root>), so the caller's
# process environment cannot repoint the policy evaluator (manifest-gate.sh
# composes the evaluator path from EDGE_ENGINE_ROOT) or the worker/runtime
# paths. The deterministic process tests isolate via a sandbox COPY of
# scripts-explore whose daemon-lock.sh derives its OWN root from the copy's
# location — no production override is needed and none exists.
# (EM-OPS-002-R4 §1.)

# Resolve repo root: lib lives in <root>/scripts-explore/lib/.
_DAEMON_LOCK_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EDGE_ENGINE_ROOT="$(cd "$_DAEMON_LOCK_LIB_DIR/../.." && pwd)"
EDGE_RUN_DIR="${EDGE_RUN_DIR:-$EDGE_ENGINE_ROOT/run}"
mkdir -p "$EDGE_RUN_DIR" 2>/dev/null || true

WORKER_SCRIPT="$EDGE_ENGINE_ROOT/scripts-explore/daemon-worker.sh"

# Identity marker for a worker of NAME. A process is our worker for NAME
# iff it is alive and its cmdline contains this exact marker.
daemon_identity_marker() {
  printf 'daemon-worker.sh %s' "$1"
}

# Read the recorded PID; echoes it, returns 1 if missing/invalid.
daemon_recorded_pid() {
  local name="$1" pid_file="$EDGE_RUN_DIR/$1.pid" pid
  [ -f "$pid_file" ] || return 1
  pid="$(tr -dc '0-9' < "$pid_file" 2>/dev/null)"
  [ -n "$pid" ] || return 1
  printf '%s' "$pid"
}

# True iff PID is alive AND its cmdline carries our identity marker.
# /proc/<pid>/cmdline is NUL-separated; markers are space-joined args, so
# matching on the raw text with the marker's internal space intact is safe.
daemon_pid_is_ours() {
  local pid="$1" name="$2" cmdline=""
  [ -n "$pid" ] && [ -d "/proc/$pid" ] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)"
  case "$cmdline" in
    *"$(daemon_identity_marker "$name")"*) return 0 ;;
    *) return 1 ;;
  esac
}

# True iff a live, identity-verified worker exists for NAME.
daemon_alive() {
  local name="$1" pid
  pid="$(daemon_recorded_pid "$name")" || return 1
  daemon_pid_is_ours "$pid" "$name"
}

# Remove pid/meta records for NAME if the recorded worker is dead or
# foreign (recycled PID). Never signals any process.
daemon_clear_stale() {
  local name="$1" pid
  [ -f "$EDGE_RUN_DIR/$name.pid" ] || return 0
  pid="$(daemon_recorded_pid "$name")" || { rm -f "$EDGE_RUN_DIR/$name.pid" "$EDGE_RUN_DIR/$name.meta"; return 0; }
  daemon_pid_is_ours "$pid" "$name" || rm -f "$EDGE_RUN_DIR/$name.pid" "$EDGE_RUN_DIR/$name.meta"
  return 0
}

# Acquire the per-service lock (fd 9) WITHOUT blocking. Returns 0 if held.
# The caller owns fd 9 and must close it (or exit) to release.
# LOCK_TIMEOUT_S>0 switches to a blocking-with-timeout acquire, used where
# a short wait is preferable to a skip (supervisor restart path).
daemon_acquire_lock() {
  local name="$1" timeout="${LOCK_TIMEOUT_S:-0}"
  : > "$EDGE_RUN_DIR/$name.lock" 2>/dev/null || return 1
  exec 9>> "$EDGE_RUN_DIR/$name.lock" || return 1
  if [ "$timeout" -gt 0 ] 2>/dev/null; then
    flock -w "$timeout" 9
  else
    flock -n 9
  fi
}

daemon_release_lock() {
  exec 9>&- 2>/dev/null || true
}

# Single-instance guard for the supervisor itself. Runs the caller's named
# fd (default 8) under flock on run/supervisor.lock; returns 1 if another
# supervisor already holds it.
supervisor_try_lock() {
  local fd="${1:-8}"
  : > "$EDGE_RUN_DIR/supervisor.lock" 2>/dev/null || return 1
  eval "exec $fd>> \"\$EDGE_RUN_DIR/supervisor.lock\"" || return 1
  flock -n "$fd"
}

# Targeted stop: TERM the verified worker's process group (setsid makes the
# worker its own group leader, so children die with it), wait up to 5s for
# exit, then KILL only if still alive. Refuses to act on an unverified PID.
daemon_stop() {
  local name="$1" pid pgid waited=0
  pid="$(daemon_recorded_pid "$name")" || { daemon_clear_stale "$name"; return 0; }
  daemon_pid_is_ours "$pid" "$name" || { daemon_clear_stale "$name"; return 0; }
  # Worker runs under setsid → its PGID equals its PID.
  pgid="$pid"
  kill -TERM -- "-$pgid" 2>/dev/null || true
  while [ "$waited" -lt 50 ]; do
    daemon_pid_is_ours "$pid" "$name" || break
    sleep 0.1
    waited=$((waited + 1))
  done
  if daemon_pid_is_ours "$pid" "$name"; then
    kill -KILL -- "-$pgid" 2>/dev/null || true
  fi
  rm -f "$EDGE_RUN_DIR/$name.pid" "$EDGE_RUN_DIR/$name.meta"
  return 0
}

# Spawn a worker for NAME/SCRIPT/ARG if none is verified alive, then wait
# briefly for it to claim ownership (pid file).
#
# Concurrency model: the caller has ALREADY done a locked liveness check
# and released the lock (see launch-all-daemons.sh / daemon-supervisor.sh /
# daemonctl.sh). The spawned worker claims ownership atomically by taking
# the per-name flock for its whole lifetime and writing the pid file; a
# racing duplicate worker loses the flock and exits immediately, so there
# is always exactly ONE owner. Transient non-owner processes are
# self-resolving within milliseconds and never record a pid file.
daemon_ensure_running() {
  local name="$1" script="$2"; shift 2
  local args="$*"
  if daemon_alive "$name"; then
    return 0
  fi
  daemon_clear_stale "$name"
  # Close fd 9 (any caller-held per-service lock) AND fd 8 (the supervisor
  # single-instance lock) for the spawned worker so neither flock is inherited
  # by the worker or its tsx/bash children. Without 8>&-, a worker spawned by
  # a `--once` supervisor would inherit the supervisor lock and keep it held
  # after the supervisor exits, blocking a later supervisor start. Without
  # 9>&-, a worker's child would inherit the per-service lock and keep it held
  # after the worker dies, blocking supervisor recovery (EM-OPS-002-R2 §2).
  setsid bash "$WORKER_SCRIPT" "$name" "$script" $args </dev/null >/dev/null 2>&1 9>&- 8>&- &
  # Wait for the winning worker to claim its pid file.
  local i=0
  while [ "$i" -lt 20 ]; do
    daemon_alive "$name" && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

# List currently managed service names (those with a live verified worker).
daemon_list_running() {
  local f name pid
  for f in "$EDGE_RUN_DIR"/*.pid; do
    [ -e "$f" ] || continue
    name="$(basename "$f" .pid)"
    [ "$name" = "supervisor" ] && continue
    if daemon_alive "$name"; then
      printf '%s\n' "$name"
    fi
  done
}
