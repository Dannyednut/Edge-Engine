# Baseline test debt — expired-maturity assertions in `limusd-monitor.test.ts`

**Status:** visible / unresolved — pending the Principal's decision on a
narrowly scoped test-only correction. **Do not silently change EI-006 / EI-010
research criteria.**

**Context.** The exact-head CI run for EM-OPS-002-R2 completes with
**1,215 passed and 2 failed**. The 2 failures are in
`packages/scanner/test/limusd-monitor.test.ts` and assert that the limUSD
PT maturity (`ptMaturityDate: 2026-11-26`) is a *future* date. That maturity
has now passed (today is 2026-12-08), so the future-date assertion is false.

**Provenance.** These failures are **pre-existing and unrelated to this PR**:
they reproduce on the audited baseline HEAD `d5e24b114276216e673c1f5fec7dec9bd6a5a58a`
(PR #19, before any EM-OPS-002 work) and touch no file changed by this PR.
They belong to the EI-006 / EI-010 (limUSD monitor) research domain, which is
outside the EM-OPS-002 scope and under separate Principal instruction.

**Decision required.** Per the Supervisor's R2 review (PR #20 comment
`7507370792`, finding 5), before merge the Principal must either:
1. authorize a narrowly scoped **test-only** correction (update the
   future-date assertion to reflect the now-passed maturity — a test fixture
   change, NOT a change to EI-006/EI-010 research criteria or the monitor's
   runtime behavior); or
2. agree an explicit, documented exception with the failing check left
   clearly visible in CI.

**What this PR does NOT do.** It does not modify `limusd-monitor.test.ts`,
does not skip or `.todo` the failing cases, and does not alter EI-006 / EI-010
research criteria, thresholds, or the monitor's runtime logic. The 2 failures
remain visible in CI exactly as on the baseline so the debt cannot be missed.

**Audited HEAD:** `d5e24b114276216e673c1f5fec7dec9bd6a5a58a` (PR #19 merge).
