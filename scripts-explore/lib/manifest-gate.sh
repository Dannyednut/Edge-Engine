#!/usr/bin/env bash
# manifest-gate.sh — enforce the safe service manifest at the shell
# launch/control boundary. (EM-OPS-002-R2 §1; EM-OPS-002-R3 §1.)
#
# Source this AFTER lib/daemon-lock.sh (it relies on EDGE_ENGINE_ROOT).
# manifest_check <name> runs the policy checker and returns:
#   0  — launch authorized (prints "ALLOWED <name> [<class>]")
#   1  — launch refused  (prints "REFUSED <name> [<class>] — <reasons>")
# The caller captures stdout for the REFUSED message and decides whether a
# refused start is a skip (start-all) or an error (explicit daemonctl start).
#
# THE GATE IS ALWAYS ON. There is no environment variable that disables it —
# the R2 EDGE_MANIFEST_ENFORCE=0 production bypass was removed (R3 §1). The
# only knob is EDGE_MANIFEST_CHECK_BIN, a test-only injection point that
# REPLACES the checker binary (default: the repo's tsx runner). Substituting
# the checker cannot turn the gate off: the gate still invokes a checker and
# still fails closed when the configured checker is missing or not
# executable. Production deployments must not set EDGE_MANIFEST_CHECK_BIN.
#
# The launcher grants NO execution scopes — restricted-execution services are
# refused at the boundary even when their signer env is present. Env presence
# is probed from the live process environment, so a messaging service that
# needs TELEGRAM creds is refused when the operator has not provided them.

MANIFEST_CHECK_RUNNER="${EDGE_ENGINE_ROOT}/packages/scanner/src/runners/service-manifest-check.ts"
DEFAULT_TSX_BIN="${EDGE_ENGINE_ROOT}/node_modules/.bin/tsx"

manifest_check() {
  local name="$1"
  local checker="${EDGE_MANIFEST_CHECK_BIN:-}"
  if [ -z "$checker" ]; then
    if [ ! -x "$DEFAULT_TSX_BIN" ]; then
      echo "REFUSED ${name} [gate-error] — tsx not found at ${DEFAULT_TSX_BIN}; cannot verify launch authorization (fail-closed)"
      return 1
    fi
    "$DEFAULT_TSX_BIN" "$MANIFEST_CHECK_RUNNER" "$name" 2>/dev/null
    return
  fi
  # Test-only injection: an alternate checker binary with the same contract
  # (exit 0 = allowed, nonzero = refused; verdict line on stdout). Used by the
  # deterministic process tests, which exercise locking against stub services
  # that are intentionally not in the real manifest.
  if [ ! -x "$checker" ]; then
    echo "REFUSED ${name} [gate-error] — injected checker not executable: ${checker} (fail-closed)"
    return 1
  fi
  "$checker" "$name"
}
