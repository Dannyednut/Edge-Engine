#!/usr/bin/env bash
# manifest-gate.sh — enforce the safe service manifest at the shell
# launch/control boundary. (EM-OPS-002-R2 §1.)
#
# Source this AFTER lib/daemon-lock.sh (it relies on EDGE_ENGINE_ROOT).
# manifest_check <name> runs the TypeScript policy check and returns:
#   0  — launch authorized (prints "ALLOWED <name> [<class>]")
#   1  — launch refused  (prints "REFUSED <name> [<class>] — <reasons>")
# The caller captures stdout for the REFUSED message and decides whether a
# refused start is a skip (start-all) or an error (explicit daemonctl start).
#
# Testability seam: EDGE_MANIFEST_ENFORCE=0 disables the gate so the
# process-integrity lock tests can exercise locking against stub services
# that are intentionally NOT in the manifest. Default is 1 (enforced), which
# is what the real launcher and supervisor use.
#
# The launcher grants NO execution scopes — restricted-execution services are
# refused at the boundary even when their signer env is present. Env presence
# is probed from the live process environment, so a messaging service that
# needs TELEGRAM creds is refused when the operator has not provided them.

MANIFEST_CHECK_RUNNER="${EDGE_ENGINE_ROOT}/packages/scanner/src/runners/service-manifest-check.ts"
TSX_BIN="${EDGE_ENGINE_ROOT}/node_modules/.bin/tsx"

manifest_check() {
  local name="$1"
  if [ "${EDGE_MANIFEST_ENFORCE:-1}" != "1" ]; then
    echo "ALLOWED ${name} [gate-disabled]"
    return 0
  fi
  if [ ! -x "$TSX_BIN" ]; then
    echo "REFUSED ${name} [gate-error] — tsx not found at ${TSX_BIN}; cannot verify launch authorization (fail-closed)"
    return 1
  fi
  "$TSX_BIN" "$MANIFEST_CHECK_RUNNER" "$name" 2>/dev/null
}
