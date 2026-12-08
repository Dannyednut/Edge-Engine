#!/usr/bin/env bash
# manifest-gate.sh — enforce the safe service manifest at the shell
# launch/control boundary. (EM-OPS-002-R2 §1; R3 §1; R3-R2 §2/§3.)
#
# Source this AFTER lib/daemon-lock.sh (it relies on EDGE_ENGINE_ROOT).
# manifest_check <name> <script> runs the policy evaluator and returns:
#   0  — launch authorized (prints "ALLOWED <name> [<class>]")
#   1  — launch refused  (prints "REFUSED <name> [<class>] — <reasons>")
# The caller captures stdout for the REFUSED message and decides whether a
# refused start is a skip (start-all) or an error (explicit daemonctl start).
#
# THE POLICY EVALUATOR IS FIXED AND NOT SELECTABLE BY ANY RUNTIME
# ENVIRONMENT (R3-R2 §2). The deployed gate always runs the repo's own tsx
# policy runner (service-manifest-check.ts); there is no environment variable
# that replaces it, disables it, or points it elsewhere — the R2
# EDGE_MANIFEST_ENFORCE bypass and the R3 EDGE_MANIFEST_CHECK_BIN injection
# were both removed. The gate fails closed when the evaluator is missing or
# not executable.
#
# SCRIPT BINDING (R3-R2 §3): the gate passes the caller-supplied script to
# the evaluator, which refuses an allowed service ID paired with any script
# other than the entry's canonical one — closing the alternate-script launch
# path through every entry point.
#
# Test isolation: the deterministic process tests materialize a sandbox COPY
# of scripts-explore and substitute the MANIFEST_CHECK_EVAL assignment below
# inside the copy. The deployed gate has no override: no environment
# variable, no search path, no configuration can replace the deployed policy
# evaluator in production.
#
# The launcher grants NO execution scopes — restricted-execution services are
# refused at the boundary even when their signer env is present. Env presence
# is probed from the live process environment, so a messaging service that
# needs TELEGRAM creds is refused when the operator has not provided them.

MANIFEST_CHECK_EVAL=( "$EDGE_ENGINE_ROOT/node_modules/.bin/tsx" "$EDGE_ENGINE_ROOT/packages/scanner/src/runners/service-manifest-check.ts" )

manifest_check() {
  local name="$1"
  local script="${2:-}"
  if [ ! -x "${MANIFEST_CHECK_EVAL[0]}" ]; then
    echo "REFUSED ${name} [gate-error] — policy evaluator not found at ${MANIFEST_CHECK_EVAL[0]}; cannot verify launch authorization (fail-closed)"
    return 1
  fi
  "${MANIFEST_CHECK_EVAL[@]}" "$name" "$script" 2>/dev/null
}
