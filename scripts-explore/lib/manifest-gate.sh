#!/usr/bin/env bash
# manifest-gate.sh — enforce the safe service manifest at the shell
# launch/control boundary. (EM-OPS-002-R2 §1; R3 §1; R3-R2 §2/§3; R4 §1/§2.)
#
# Source this AFTER lib/daemon-lock.sh (it relies on EDGE_ENGINE_ROOT).
# manifest_check <name> <script> [child-args...] runs the policy evaluator
# and returns:
#   0  — launch authorized (prints "ALLOWED <name> [<class>]")
#   1  — launch refused  (prints "REFUSED <name> [<class>] — <reasons>")
# The caller captures stdout for the REFUSED message and decides whether a
# refused start is a skip (start-all) or an error (explicit daemonctl start).
#
# THE POLICY EVALUATOR IS FIXED AND NOT SELECTABLE BY ANY RUNTIME
# ENVIRONMENT (R3-R2 §2; R4 §1). EDGE_ENGINE_ROOT is derived UNCONDITIONALLY
# from the deployed script location (daemon-lock.sh), so the caller's
# environment cannot repoint the evaluator (repo tsx +
# service-manifest-check.ts) or the worker/runtime paths. There is no
# environment variable that replaces, disables or repoints the evaluator;
# the R2 EDGE_MANIFEST_ENFORCE and R3 EDGE_MANIFEST_CHECK_BIN seams no longer
# exist. The gate fails closed when the evaluator is missing or not
# executable.
#
# SCRIPT BINDING (R3-R2 §3): the gate passes the caller-supplied script to
# the evaluator, which refuses an allowed service ID paired with any script
# other than the entry's canonical one — closing the alternate-script launch
# path through every entry point.
#
# ARGUMENT BINDING (R4 §2): the gate forwards the caller-supplied child
# argument vector after a `--` separator. The evaluator binds it to the
# entry's allowedArgs (default []) by exact equality, so a capability
# requiring separate authorization (e.g. ops-health-report --notify, which
# enables outbound messaging on an offline-only service) cannot become
# available merely by adding a command-line argument.
#
# Test isolation: the deterministic process tests materialize a sandbox COPY
# of scripts-explore and substitute the MANIFEST_CHECK_EVAL assignment below
# inside the copy. The deployed gate has no override of any kind.
#
# The launcher grants NO execution scopes — restricted-execution services are
# refused at the boundary even when their signer env is present. Env presence
# is probed from the live process environment, so a messaging service that
# needs TELEGRAM creds is refused when the operator has not provided them.

MANIFEST_CHECK_EVAL=( "$EDGE_ENGINE_ROOT/node_modules/.bin/tsx" "$EDGE_ENGINE_ROOT/packages/scanner/src/runners/service-manifest-check.ts" )

manifest_check() {
  local name="$1"
  local script="${2:-}"
  shift 2 || true
  # "$@" is now the child argument vector (possibly empty).
  #
  # DEDICATED PAPER LAUNCH PROFILE (EM-OPS-003 §3): when EDGE_PAPER_LAUNCH=1
  # is set (only by the dedicated launch-paper.sh), the checker runs with
  # `--profile paper` — evaluatePaperLaunch authorizes ONLY entries
  # explicitly marked paperOps in the manifest and refuses every other
  # class. The general boundary (no EDGE_PAPER_LAUNCH) keeps refusing
  # paper-only services, so paper operations cannot enter the general fleet
  # and live services cannot enter the paper fleet — the two paths are
  # disjoint by construction.
  local profile_flags=()
  if [ "${EDGE_PAPER_LAUNCH:-}" = "1" ]; then
    profile_flags=(--profile paper)
  fi
  if [ ! -x "${MANIFEST_CHECK_EVAL[0]}" ]; then
    echo "REFUSED ${name} [gate-error] — policy evaluator not found at ${MANIFEST_CHECK_EVAL[0]}; cannot verify launch authorization (fail-closed)"
    return 1
  fi
  "${MANIFEST_CHECK_EVAL[@]}" "$name" "$script" ${profile_flags[@]+"${profile_flags[@]}"} -- "$@"
}
