# PnlDb Semantics Audit — EM-OPS-002-R1 §7

Audited at: main `d5e24b114276216e673c1f5fec7dec9bd6a5a58a` (branch `em-ops-002-r1-controlled-ops-foundation`).
Method: read-only inspection of `packages/pnl/src/index.ts`, all writer call sites across `packages/`, and a read-only open (`mode=ro`) of `data/edge-engine.sqlite`. No API/RPC calls, no writes to any database.

## 1. What PnlDb is

`@edge/pnl` (`packages/pnl/src/index.ts`) is a SQLite-backed ledger with three tables:

| Table | Columns | Purpose per code |
|---|---|---|
| `pnl_entries` | id, ts, strategy_id, opportunity_id, legs_json, realized_usd, gas_usd, fees_usd, status, tx_hashes_json, notes | "every fill / revert / close" |
| `open_positions` | opportunity_id, strategy_id, opened_ts, legs_json, cost_basis_usd, current_value_usd, unrealized_usd, last_update_ts | current open positions |
| `risk_state` | single row: daily_loss_usd, daily_loss_reset_ts, cooldown_until_ts, kill_switch_active, kill_switch_reason | daily-loss cap, cooldown, kill-switch |

Constructor enables `PRAGMA journal_mode = WAL` (good; relevant to the EM-OPS-001 B5 multi-writer concern).

## 2. Writer paths (exhaustive)

`pnpm -r` grep across `packages/`: `pnl.record(` has exactly **two** call sites, both in `packages/risk/src/index.ts`:

1. `RiskGuard.onRevert()` → `status: 'reverted'`, `realizedUsd: -gasLostUsd`, fires on "any reverted arb".
2. `RiskGuard.onFill()` → `status: 'filled'`, fires on "a successful fill".

`PnlEntry.status` type union: `'open' | 'filled' | 'reverted' | 'closed' | 'failed'` — but only `'filled'` and `'reverted'` are ever written by code on main. The scanner runners (`all-runner`, `funding-runner`, `funding-combined-runner`) construct `PnlDb` solely to pass it into `RiskGuard` for risk-state checks (cooldown / kill-switch) and close it on shutdown; they never write `pnl_entries`.

## 3. What rows represent

Rows represent **executed-trade outcomes only**: a successful fill with realized P&L, or a reverted arb with gas loss. They do **not** represent paper fills, scan observations, opportunity scores, or any simulator state. No writer on main emits `status: 'open' | 'closed' | 'failed'`.

## 4. Fee / slippage / rejected-fill representation

- Fees: `fees_usd` and `gas_usd` columns exist and are populated by the two writers.
- Slippage: **not represented**. There is no slippage column; any slippage effect can only be embedded implicitly inside `realized_usd`, which is undocumented and unverifiable from the row itself.
- Rejected fills: **not represented**. No writer emits a rejected/failed-fill row; a rejected attempt leaves no trace, so fill-attempt accounting cannot be reconstructed.
- Incomplete cycles: not represented (no cycle lifecycle table).

## 5. Actual ledger content (read-only inspection, 2026-12-07)

`data/edge-engine.sqlite`: `pnl_entries: 0 rows`, `open_positions: 0 rows`, `risk_state: 1 row` (schema-default). **The ledger has never recorded a fill or a revert.** This is consistent with the operating posture: executed fills require the restricted execution paths, which are fail-closed/dry-run/suppressed on main (and the kHYPE carry path is suppressed in source since PR #19 merged at `d5e24b1`).

## 6. Reporting decision

1. **PnlDb cannot support any profitability claim today** — zero rows, and by construction it would only ever record executed trades, which cannot occur under the fail-closed posture. Nothing may be wired to PnlDb as a "paper-trading" source: its semantics are executed-fill accounting, which is a different thing entirely.
2. **Unsupported paper ROI/win-rate claims are removed from operational health surfaces** (done in this work order): `command-handler` `/paper` and `/report` sections, and `enterprise-dashboard` section 1 now report operational facts only (simulated trade counts, fees, recency) with an explicit "ROI/win-rate WITHDRAWN — accounting not independently supportable; no profitability claim" note. They were **not** replaced with PnlDb figures (which would trade one unsupported number for another).
3. `telegram-summary` aggregates were already withdrawn by PR #19 (`Capital needed: WITHDRAWN`, expected-value lines removed); this work order reconciles the remaining surfaces.
4. The scripts-explore paper-trader blob (`paper-trading-state.json`, 6.4MB, claims a 99.2% win rate over ~18k trades) remains quarantined from health surfaces. It is research scratch; its accounting cannot be reproduced from any persisted fill record (see §4: no rejected-fill representation, no cycle lifecycle).
5. The `ops-health` state schema (`edge.ops-health.v1`) contains no profitability fields by construction — enforced by test (`H8` in `packages/scanner/test/ops-health.test.ts`).
6. If, under a future separately-authorized work order, live execution is ever enabled, PnlDb would then record real fills (with fees/gas but no slippage or rejected-fill accounting). Any such expansion must extend the schema (slippage + rejected fills) before any performance claim is made from it.

## 7. Residual notes for follow-up work orders

- `risk_state` is the one actively meaningful table today (daily-loss cap, cooldown, kill-switch) and is the correct thing for operational surfaces to report as *safety state*.
- Multi-writer SQLite contention (EM-OPS-001 B5) is mitigated by WAL but remains real if more than one scanner daemon runs concurrently; the fleet (`scripts-explore/daemons.list`) should keep exactly one PnlDb-writing scanner.
