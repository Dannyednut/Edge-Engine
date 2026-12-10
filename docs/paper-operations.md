# Paper Operations (EM-OPS-003)

Paper-only operating path for the already-implemented strategies. This
document is the operational reference for the `paper-ops` service: what may
simulate fills, what may not, how decisions are recorded, and how the service
is launched and isolated.

## 1. Strategy allowlist and exclusions

The authoritative, machine-checkable disposition record lives in
`packages/scanner/src/lib/paper-ops-bridge.ts` (`PAPER_STRATEGY_DISPOSITIONS`);
tests assert it. Summary:

| Status | Strategies | Reason (summary) |
| --- | --- | --- |
| **paper-eligible** (may simulate fills now) | `perp_funding` | The only wired strategy with complete simulation inputs: Sharpe-verified `netApr` (never fabricated; `netAprBasis` carries the basis), explicit source freshness (`sharpeAsOf` + `freshness` label), execution-aware `vooiExecutable` flag, both-leg open interest, venue pair and price spread. Maps onto the reused funding-carry accounting. |
| **observation-only** (keep observing; never simulated fills) | `cex_hl_funding_arb`, `cexlike_dex_price_arb`, `cross_dex_arb`, `equity_perp_cross_venue`, `hl_lst_arb`, `pt_yield_arb`, `euler_lending_arb`, `hl_amm_arb`, `hl_spot_basis`, `gold_arb`, `funding_divergence`, `orderbook_imbalance`, `whale_signal`, `stablecoin_depeg`, `lst_yield_comparison`, `hlp_yield`, `defillama_yield`, `rwa_treasury`, `cex_dex_bridge`, `pendle_boros` | Monitoring/research-only outputs; third-party-sourced or unverified economics; no executable two-leg simulation with the reused cost model. |
| **blocked** (missing inputs/economics/readiness) | `liquidation_backrun`, `airdrop_farming`, `leverage_loop`, `dex_cex_flashloan`, `solana_memecoin_arb`, `prediction_arb`, `sports_arb`, `tokenized_equity` | Execution depends on mempool racing, flashloan atomicity, event settlement, or unmodeled depth/fees — fills would be manufactured. |
| **suppressed** (must remain blocked) | `pt_khype_yield_arb` (+ the restricted/disabled service entries: `go-live`, `euler-lending-executor`, `vooi-*-executor`, `executor-evm/cex`, `dexcex-runner`, `prediction-runner`, `paper-trader` scratch) | PR #19 kHYPE suppression intact; live-execution services are refused through every paper path; the legacy scratch trader is not paperOps-marked. |

Rules enforced on every simulated decision:

- The signal must carry **verified net economics** (`netAprBasis: 'sharpe-net'`);
  gross/indicative rows are recorded as unfilled, never simulated.
- The signal must carry a **server-provided source timestamp** (`freshness:
  'server-asof'`, `sharpeAsOf` within 30 minutes, not in the future beyond a
  5-minute clock-skew grace); unknown freshness is never inferred from scan time.
- Both legs must show **open interest ≥ $1,000,000** (the $5,000 notional must
  be covered ≥200×; notional is fixed at the engine's `FUNDING_NOTIONAL`).
- The venue pair must be **executable** (`vooiExecutable=true`).
- Net APR must clear the strategy's own alert-eligibility floor (8%/yr, the
  E-12 threshold reused from all-runner) and stay inside the validated APR
  range (≤200%/yr plausibility cap).
- The **opportunity cooldown** and capture caps of the engine apply
  (1h cooldown, 3 captures per opportunity), plus a tick-level open-position
  exposure cap and the engine's per-scan cap (`MAX_FUNDING_PER_SCAN`).
- Every outcome — simulated fill, unfilled, rejected, duplicate — is recorded
  as a **decision event** with full provenance and, when not simulated, the
  concrete reason. Nothing is silently dropped.

## 2. Architecture (reused components)

```
PerpFundingStrategy (packages/scanner/src/strategies/perp-funding.ts)
   │  reused implementation; reads the SAME read-only Sharpe/VOOI transport
   │  as all-runner; constructor narrowed to Pick<…, 'crossExchangeFunding' |
   │  'scanArbitrage'> so live order methods are structurally unreachable
   ▼
paper-ops-bridge.ts (packages/scanner/src/lib/paper-ops-bridge.ts)
   │  allowlist gate → signal classification gates → deterministic eventId
   │  → REUSED accounting (below) → PaperDecisionEvent
   ▼
paper-trader-accounting.ts (REUSED, unchanged)
   │  calcFees · calcSlippage · calcArbGrossProfit/NetProfit ·
   │  tryOpenFundingPosition → calcFundingIncome (adverse drift 0.80,
   │  deterministic reversal hash) · closeMatureFundingPositions ·
   │  opportunityHistory cooldown · capital gates · validateState
   ▼
paper-ops.ts (packages/scanner/src/runners/paper-ops.ts — the loop service)
      append-only ledger data/paper/decisions-v1.jsonl
      atomic snapshot  data/paper/state-v1.json
      health records   run/paper-ops.cycles + data/ops-health-events/paper-ops.jsonl
```

- **The PnlDb is NOT the paper ledger.** Its semantics are executed-trade
  accounting with live risk guards (`docs/pnl-db-semantics-audit.md`); paper
  operations own the dedicated ledger above and never touch it.
- **No separate paper scanner exists.** The bridge consumes the outputs of
  the existing strategy classes; it scans no market data itself.
- **No passive-yield crediting exists in the paper path.** The state's
  HLP/kHYPE yield sources are zero-capital and unverified, so
  `calcPassiveYield` is mathematically 0 forever; estimated passive yields
  stay out of paper performance and the PR #19 kHYPE suppression is intact.

## 3. Accounting and cost-model assumptions (all REUSED, none invented)

- **Notional:** $5,000 per funding position (`FUNDING_NOTIONAL`).
- **Fees:** 10 bps of notional (`DEFAULT_FEE_BPS`), **settled at close** —
  estimated at open in the event, incurred in `feesTotal` and P&L only when
  the position closes (engine semantics).
- **Entry funding spread:** the verified net APR de-annualized to a 1h spread
  via ÷8760 (24×365). For `annualizationBasis: '1h-assumed'` rows this is the
  exact inverse of the strategy's own annualization; for `'sharpe-row'` rows
  (provider's own APR) the 24×365 de-annualization is the documented funding
  convention. The basis is recorded verbatim on every event.
- **Adverse drift:** 0.80 of the entry rate sustained over the hold
  (`DEFAULT_ADVERSE_DRIFT`); **reversal** by the deterministic asset-hash
  (`calcFundingReversal`, ~15% of assets) — both reused unchanged.
- **Maturity:** 24h (`DEFAULT_FUNDING_MATURITY_MS`); P&L realized
  pro-rata on hold time at close.
- **Slippage/spread-erosion (arb path):** reused constants, wired for future
  strategy sets; perp funding signals currently take the funding-carry path.
- **Not modeled (and therefore not claimed):** market-depth price impact
  beyond the OI floor gate, venue-specific fee tiers, absolute venue prices
  (the strategy emits spreads, not prices — recorded as `entryRef`), and any
  HLP/kHYPE passive yield.

## 4. Isolation and launch path

- The service starts ONLY through `scripts-explore/launch-paper.sh`
  (`EDGE_PAPER_LAUNCH=1`), which reads the paper fleet list next to itself
  (never the general `daemons.list`, never from the caller env) and gates
  every entry through the checker's `--profile paper` verdict:
  `evaluatePaperLaunch` authorizes ONLY manifest entries marked
  `paperOps: true` and refuses every other class.
- The GENERAL boundary still refuses paper-only services — the two profiles
  are disjoint (tests assert opposite verdicts for the same id).
- The launcher **sanitizes the child environment**: signer keys
  (`AGENT_HYPE_PRIVKEY`, `AGENT_EVM_PRIVATE_KEY`, `PUMPAPI_PRIVATE_KEY`,
  `SOLANA_PRIVATE_KEY`), the order-placement token (`VOOI_API_TOKEN`),
  `AUTO_EXECUTE`/`DRY_RUN`, and any `*PRIVATE_KEY*`/`*PRIVKEY*`/`*MNEMONIC*`
  variable are unset before spawning. No live execution capability is
  obtainable through the paper path.
- `paper-ops` is `excludedFromFreshStart` — never in the general fresh-start
  profile. `launch-all-daemons.sh` and the supervisor never see it.
- Duplicate protection: worker lifetime flock (one worker per service),
  deterministic event-ID dedup (restart-surviving), opportunity cooldown,
  and the exposure cap. State loads are fail-closed (corrupt/invalid state
  aborts with a diagnostic copy, never silently replaced); saves are atomic
  (unique tmp + rename); the ledger is append-only.

## 5. Runbook

```bash
# Preview the gate verdicts (no spawn — CI/launch-plan mode):
PAPER_LAUNCH_GATE_ONLY=1 bash scripts-explore/launch-paper.sh

# Start paper operations:
bash scripts-explore/launch-paper.sh

# Stop:
bash scripts-explore/launch-paper.sh --stop

# Health:
tsx packages/scanner/src/runners/ops-health-report.ts   # offline digest; includes paper-ops events
tail -f data/paper/decisions-v1.jsonl
cat data/paper/state-v1.json | head -40
```

Env knobs (configuration only, never authorization): `PAPER_SCAN_INTERVAL_MS`
(default 60000, min 15000), `PAPER_STATE_PATH`, `PAPER_LEDGER_PATH`,
`PAPER_TICKS` (N-tick run; `PAPER_TICKS=1` = smoke).
