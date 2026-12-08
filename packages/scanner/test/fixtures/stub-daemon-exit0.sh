#!/usr/bin/env bash
# Test stub: a daemon that exits cleanly (code 0) on its first cycle, so the
# worker records one successful cycle and stops. Used by the operational-health
# cycle-wiring integration test (H13, EM-OPS-002-R2 §3).
exit 0
