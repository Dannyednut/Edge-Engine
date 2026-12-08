#!/usr/bin/env bash
# Test-injected manifest checker (EM-OPS-002-R3 §1).
# Injected via EDGE_MANIFEST_CHECK_BIN by the deterministic process tests,
# which exercise LOCKING against stub services (t-conc, t-rep, t-cycle, ...)
# that are intentionally NOT in the real safe manifest. This substitutes the
# checker binary — it does NOT turn the gate off: manifest-gate.sh still
# invokes a checker and still fails closed when the configured checker is
# missing or not executable. Contract matches the real checker:
# exit 0 = allowed (verdict line on stdout), nonzero = refused.
echo "ALLOWED $1 [test-stub]"
exit 0
