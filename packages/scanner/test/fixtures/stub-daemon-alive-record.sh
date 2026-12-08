#!/usr/bin/env bash
# Test stub: stays alive as `sleep 300` after recording its own pid, so the
# fd-inheritance regression test (C11, EM-OPS-002-R2 §2) can find and clean
# up the orphaned child that survives an unexpected wrapper termination.
# `$$` is captured before exec; exec preserves the pid, so the recorded pid
# is the surviving sleep process.
echo $$ > "${EDGE_RUN_DIR}/stub-recorded.pid"
exec sleep 300
