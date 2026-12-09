# Baseline test debt — expired-maturity assertions in `limusd-monitor.test.ts`

**Status:** RESOLVED (EM-OPS-002-R5) — the narrowly scoped test-only
correction authorized in the R5 work order ("Supervisor has accepted R4
implementation review. This assignment concerns only the two remaining
date-sensitive test failures") has been applied. **No EI-006 / EI-010
research criteria, thresholds, maturity or venue behavior were changed**, and
no production clock abstraction was introduced; the correction is confined to
the two failing tests.

**Original failure cause.** Both tests hardcode the real EI-S006-verified
LIMUSD PT maturity (`2026-11-26T00:00:00Z`, epoch `1795651200`) and compare it
against the **live wall clock** (`Date.now()`), asserting the maturity is a
future date. That comparison was written on 2026-10-14 (EI-010 commits
`7087f43`/`bc55dba`), when the maturity was still ~6 weeks out. Once
wall-clock time passed the maturity date the scenario guard silently expired:
on the 2026-12-09 exact-head run the assertions failed with
`expected 1795651200000 to be greater than 1796829032865`. The failures were
pre-existing on the audited baseline HEAD
`d5e24b114276216e673c1f5fec7dec9bd6a5a58a` and unrelated to the EM-OPS-002
changes.

**Test-only correction (EM-OPS-002-R5).** Each test now pins a **test-local
fixed clock** to the EI-S006 on-chain observation date
(`vi.useFakeTimers({ toFake: ['Date'] })` + `vi.setSystemTime(new
Date('2026-10-14T00:00:00Z'))`, restored with `vi.useRealTimers()` in a
`finally`). This preserves the original intended scenario deterministically:
*as observed on 2026-10-14, the EI-S006-verified maturity was a future date*
— the pre-maturity WATCHLIST regime the tests document. Both fixture
constants (`2026-11-26` / `1795651200`) and both assertions
(`toBeGreaterThan`) are unchanged; nothing was deleted, skipped or weakened,
and the observation-vs-forecast distinction stays explicit. No production
file was touched.

**Validation (exact head of the R5 commit).** Affected file **28/28**; full
suite **1,248 passed / 0 failed (67 files)**; build OK; typecheck clean. The
debt is closed: CI is fully green for the first time in this PR's history.

**Historical context (as documented while the debt was open).** The failures
reproduced on the audited baseline HEAD `d5e24b114276216e673c1f5fec7dec9bd6a5a58a`
(PR #19, before any EM-OPS-002 work) and belonged to the EI-006 / EI-010
(limUSD monitor) research domain. Per the Supervisor's R2 review (PR #20
comment `7507370792`, finding 5) the debt stayed clearly visible in CI —
1,215/2 at R2, 1,242/2 at R3-R2, 1,246/2 at R4 — until the R5 authorization
arrived. Audited HEAD: `d5e24b114276216e673c1f5fec7dec9bd6a5a58a` (PR #19
merge).
