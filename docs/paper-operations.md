# Paper Operations (EM-OPS-003, corrected by R1)

Paper-only operating path for the already-implemented strategies. This
document is the operational reference for the `paper-ops` service: what may
simulate fills, what may not, how decisions are recorded, how the service is
launched and isolated, and the exact economic semantics of the inputs
(including the assumptions that remain UNRESOLVED).

> **Status (R2): the service runs in OBSERVATION MODE — no simulated fills.**
> Fills are HARD-DISABLED by the bridge's `PAPER_FILLS_AUTHORIZED` constant
> (a reviewed code change — deliberately NOT an environment variable; an
> inherited `PAPER_FILLS_ENABLED=1` cannot arm fills and is scrubbed from the
> environment as defense in depth). Fills stay disabled until the Principal
> explicitly authorizes them. Every signal is still recorded as a decision
> event with its reason.

## 1. Strategy allowlist and exclusions

The authoritative, machine-checkable disposition record lives in
`packages/scanner/src/lib/paper-ops-bridge.ts` (`PAPER_STRATEGY_DISPOSITIONS`);
tests assert it. Summary:

| Status | Strategies | Reason (summary) |
| --- | --- | --- |
| **paper-eligible** (fill-gated; service currently observation-only) | `perp_funding` | Closest to fill-eligible, but fills require matched-pair execution evidence AND a server quote timestamp (see §2) — neither exists on the alert payload today, so real signals stay unfilled. The Sharpe netApr is a PROVIDER-SOURCED, FEE-ADJUSTED ESTIMATE — not independently corroborated venue-native economics. |
| **observation-only** (keep observing; never simulated fills) | `cex_hl_funding_arb`, `cexlike_dex_price_arb`, `cross_dex_arb`, `equity_perp_cross_venue`, `hl_lst_arb`, `pt_yield_arb`, `euler_lending_arb`, `hl_amm_arb`, `hl_spot_basis`, `gold_arb`, `funding_divergence`, `orderbook_imbalance`, `whale_signal`, `stablecoin_depeg`, `lst_yield_comparison`, `hlp_yield`, `defillama_yield`, `rwa_treasury`, `cex_dex_bridge`, `pendle_boros` | Monitoring/research-only outputs; third-party-sourced or unverified economics; no executable two-leg simulation with the reused cost model. |
| **blocked** (missing inputs/economics/readiness) | `liquidation_backrun`, `airdrop_farming`, `leverage_loop`, `dex_cex_flashloan`, `solana_memecoin_arb`, `prediction_arb`, `sports_arb`, `tokenized_equity` | Execution depends on mempool racing, flashloan atomicity, event settlement, or unmodeled depth/fees — fills would be manufactured. |
| **suppressed** (must remain blocked) | `pt_khype_yield_arb` (+ the restricted/disabled service entries: `go-live`, `euler-lending-executor`, `vooi-*-executor`, `executor-evm/cex`, `dexcex-runner`, `prediction-runner`, `paper-trader` scratch) | PR #19 kHYPE suppression intact; live-execution services are refused through every paper path; the legacy scratch trader is not paperOps-marked. |

## 2. Fill-eligibility conditions (R1 §1 — corrected)

`classifyPerpFundingSignal` applies fixed, fail-closed gates IN ORDER. A
signal that fails any gate is never simulated; it is recorded with the
concrete reason:

1. **Malformed identity** — required fields present, finite, sane.
2. **Gross-only** — `netApr === null` or `netAprBasis !== 'sharpe-net'`:
   provider gross/indicative rows are never simulated.
3. **Below the strategy alert floor** — net APR < 8%/yr (E-12 threshold
   reused from all-runner; a reused threshold, not a new one).
4. **Plausibility cap** — net APR > 200%/yr (validated-APR range bound).
5. **Source freshness** — `freshness: 'server-asof'` with a finite
   `sharpeAsOf`, within 30 min, not in the future beyond a 5-min clock-skew
   grace. Freshness is NEVER inferred from local scan time.
6. **EXECUTION EVIDENCE (new in R1)** — `vooiExecution` must be present and
   contain ALL of:
   - `matched: true` — an actual VOOI row for the same asset AND the ordered
     venue pair;
   - valid per-leg venue-native **quote prices** (> 0);
   - valid per-leg venue-native **open interest** and **slippage** inputs
     (the cost inputs the simulation needs);
   - a server-provided **quote timestamp** (`quoteFreshness: 'server-asof'`,
     within 30 min) — VOOI rows carry no timestamp today, so the honest value
     is `'unknown'`, which blocks fills.
   `vooiExecutable` (venue-list membership) alone is NEVER execution
   feasibility. A VOOI scan failure surfaces as a Sharpe-only signal with no
   evidence → unfilled. Aggregate open interest (Sharpe-side or venue-side)
   is a NECESSARY pre-filter (≥ $1M per leg, ≥200× the $5k notional), never
   order-book depth.
7. **Venue membership** — cheap necessary pre-filter.
8. **Fill authorization (R2 §3)** — even a fully-evidenced signal is unfilled
   (`fills_disabled: … observation-only …`) unless BOTH the hard-coded
   `PAPER_FILLS_AUTHORIZED` constant AND the per-call `fillsEnabled` flag are
   true. The constant is `false`; no caller-controlled environment variable
   can arm fills.

Because the existing `PerpFundingAlert` payload carries none of the §6
evidence fields, **every real signal is observation/unfilled today** — per
the R1 rule that the strategy stays observation-only until the interfaces
supply sufficient execution evidence. No new providers, endpoints, or venues
may be added to manufacture the missing evidence. The evidence model matches
what a matched `VooiArbitragePair` row already provides (`priceSpreadAtSize`
is execution-aware at the configured notional; per-leg `price`, `slippage`,
`openInterestUsd` are venue-native), so the gate is ready if the strategy
later emits it — a reviewable strategy change, not a silent one.

## 3. Architecture (reused components)

```
PerpFundingStrategy (packages/scanner/src/strategies/perp-funding.ts)
   │  reused implementation; reads the SAME read-only Sharpe/VOOI transport
   │  as all-runner; constructor narrowed to Pick<…, 'crossExchangeFunding' |
   │  'scanArbitrage'> so live order methods are structurally unreachable
   ▼  (R1 §5: observeProviders wraps the slices — ACTUAL per-provider outcomes)
paper-ops-bridge.ts (packages/scanner/src/lib/paper-ops-bridge.ts)
   │  allowlist gate → classification gates (§2) → deterministic eventId
   │  → REUSED accounting (below) → PaperDecisionEvent
   ▼
paper-trader-accounting.ts (REUSED, unchanged)
   │  calcFees · calcSlippage · calcArbGrossProfit/NetProfit ·
   │  tryOpenFundingPosition → calcFundingIncome (adverse drift 0.80,
   │  deterministic reversal hash) · closeMatureFundingPositions ·
   │  opportunityHistory cooldown · capital gates · validateState
   ▼
paper-ops.ts (packages/scanner/src/runners/paper-ops.ts — the loop service)
      append-only ledger data/paper/decisions-v1.jsonl   (durable outbox)
      atomic snapshot  data/paper/state-v1.json          (checkpoint)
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
- **Provider health (R1 §5):** Sharpe and VOOI call outcomes are observed
  separately (bridge `observeProviders` wrappers — no strategy-code change)
  and recorded as separate `data-source` results. A failed VOOI call with a
  successful Sharpe call records `vooi ok:false` AND `sharpe ok:true`; an
  unreached provider is recorded as `ok:false / not reached`. A successful
  runner tick never implies every provider succeeded.

## 4. Sharpe netApr and fee-model semantics (R1 §4 — evidence-based conclusions)

Established from existing code, schemas, and in-repo evidence only — no new
research collection:

- **What Sharpe's `netApr` is:** a PROVIDER-SOURCED, FEE-ADJUSTED ESTIMATE
  carried by Sharpe's `/arbitrage/cross-exchange` rows. The strategy treats
  it as a provider claim — the E-12 comments in `perp-funding.ts` state it is
  "a provider claim — NOT independently verified", and EM-STRAT-005 §2
  classifies same-provider economics as `third-party-sourced` until venue
  corroboration is implemented. It is **not** independently verified
  venue-native funding economics.
- **Does it already include trading fees?** The field is labeled
  fee-adjusted by the provider, but the provider's exact fee schedule
  (taker/maker, which legs, spread-crossing costs, rebates) is **not
  documented in this repository**. UNRESOLVED: which specific costs are
  inside the estimate cannot be established from existing evidence.
- **Is de-annualization into a constant 1h funding spread valid?**
  PARTIALLY UNRESOLVED. The ÷8760 (24×365) arithmetic is the standard
  hours-per-year convention and is the exact inverse of the strategy's own
  annualization for `annualizationBasis: '1h-assumed'` rows. But for
  `'sharpe-row'` rows the provider's own annualization basis is opaque, and
  an aggregate cross-venue net APR may include non-funding return components
  — so treating the de-annualized value as a per-hour FUNDING income rate is
  an assumption, recorded verbatim as UNRESOLVED in every event's
  `entryRef.annualizationNote`.
- **What does the extra 10-bps paper fee represent?** `calcFees(notional,
  DEFAULT_FEE_BPS)` is the reused engine's own taker-cost estimate for
  executing the position legs — it is part of the paper cost model, not
  provider data. If Sharpe's `netApr` already nets trading fees, the 10 bps
  partially DOUBLE-COUNTS costs (conservative direction: it overstates costs
  and understates paper P&L). UNRESOLVED: the overlap cannot be quantified
  from existing evidence.
- **Consequence:** until these definitions are independently supported, the
  economics stay labeled `provider-sourced-fee-adjusted` /
  `provider-sourced-gross-indicative` (machine-readable on every event via
  `economicsLabel`), fills are disabled, and **no paper profitability claim
  is made**. Nothing here asserts net profitability from assumptions.

## 5. Accounting and cost-model parameters (all REUSED, none invented)

- **Notional:** $5,000 per funding position (`FUNDING_NOTIONAL`).
- **Fees:** 10 bps of notional (`DEFAULT_FEE_BPS`), **settled at close** —
  estimated at open in the event, incurred in `feesTotal` and P&L only when
  the position closes (engine semantics). See §4 for the double-counting
  caveat.
- **Entry funding spread:** provider net APR de-annualized via ÷8760 —
  UNRESOLVED assumption, recorded on every event (§4).
- **Adverse drift:** 0.80 of the entry rate sustained over the hold
  (`DEFAULT_ADVERSE_DRIFT`); **reversal** by the deterministic asset-hash
  (`calcFundingReversal`, ~15% of assets) — both reused unchanged.
- **Maturity:** 24h (`DEFAULT_FUNDING_MATURITY_MS`); P&L realized
  pro-rata on hold time at close.
- **Slippage/spread-erosion (arb path):** reused constants, wired for future
  strategy sets; perp funding signals currently take the funding-carry path.
- **Not modeled (and therefore not claimed):** market-depth price impact
  beyond the OI pre-filters, venue-specific fee tiers, absolute venue prices
  (the strategy emits spreads — recorded as `entryRef`), and any HLP/kHYPE
  passive yield.

## 6. Isolation and launch path (R1 §2 — bypass closed)

- The service starts ONLY through `scripts-explore/launch-paper.sh`, which
  gates every entry through `manifest_check_paper` (the checker's
  `--profile paper` verdict): `evaluatePaperLaunch` authorizes ONLY manifest
  entries marked `paperOps: true` and refuses every other class.
- **`manifest_check` — the function every general path (daemonctl, launch-all,
  supervisor, direct worker) uses — ALWAYS runs the general profile and
  never reads a paper-mode environment variable.** A caller-supplied
  `EDGE_PAPER_LAUNCH=1` is ignored everywhere; nothing selects the paper
  profile through env.
- The worker's revalidation accepts the paper profile ONLY when
  `launch-paper.sh` wrote a FRESH `run/paper-launch-auth.<name>.json`
  artifact moments earlier (2-minute TTL); the artifact is written by the
  dedicated launcher as part of its own invocation and cannot be supplied
  through the environment. Supervisor recovery refuses paper-ops outright
  (its own general-profile gate).
- The launcher sanitizes its environment (signer keys, the Polymarket wallet
  key, the VOOI order-placement token, `AUTO_EXECUTE`, `DRY_RUN`,
  `EDGE_EXECUTION_AUTH`, the inert `PAPER_FILLS_ENABLED` switch, plus a
  `*PRIVATE_KEY*|*PRIVKEY*|*MNEMONIC*` sweep).
- **Secret rehydration closed (R1 §2 / R2 §4):** `loadConfig` rehydrates
  missing variables from the repository `.env` — including the order token
  and the Polymarket wallet key the launcher stripped. `preparePaperRuntime`
  re-scrubs the live-execution variables from `process.env` immediately after
  config loading AND strips the unused `cfg.apis.polymarket.walletPrivateKey`
  from the returned config object, and the runner constructs its VOOI client
  WITHOUT any token
  (`new VooiClient({})` — the public scan endpoint needs one none;
  `cfg.apis.vooi` is never read). The Sharpe API key is a read-only
  market-data credential on a GET-only, census-audited transport and is
  retained. The read-only strategy adapter remains as defense in depth.
- `paper-ops` is `excludedFromFreshStart` — never in the general fresh-start
  profile. `launch-all-daemons.sh` and the supervisor never see it.
- Duplicate protection: worker lifetime flock (one worker per service),
  deterministic event-ID dedup (restart-surviving), opportunity cooldown,
  and the exposure cap. State loads are fail-closed (corrupt/invalid state
  aborts with a diagnostic copy, never silently replaced); saves are atomic
  (unique tmp + rename); the ledger is append-only.

## 7. Crash-consistent persistence protocol (R1 §3)

Write order: **decision events are APPENDED to the ledger first** (durable
outbox), **then** the accounting snapshot is saved (atomic checkpoint).
Crash behavior:

| Crash point | Result on restart |
| --- | --- |
| after event creation, before persistence | nothing durable; the signal re-ingests (its event ID was never checkpointed) — no loss, no duplicate accounting |
| after outbox append, before snapshot | events are durable; the next tick (or restart) replays them into the stale checkpoint via `recoverFromLedger` — no lost events, no double-applied mutations |
| after snapshot update | checkpoint authoritative; replay skips every checkpointed event (the close loop marks its close-event IDs too, R3 §1) |
| during position closure | close events appended first; recovery replays each close for EXACTLY its referenced position (R2 §1 — never other mature positions as a side effect) and reconciles it against its own recorded P&L, maturity and close reason — a mismatch FAILS CLOSED (abort, never silently accepted) |

Replay re-applies the SAME reused accounting deterministically: `entryRef`
carries every open parameter, the reversal flag is recomputed from the asset
hash, opportunity-capture history is restored, and each replayed close's P&L
must equal the recorded `exitRef.pnlUsd` (within 1e-9) or the process aborts
fail-closed. Because a close replay closes exactly its own position, a close
event lost from a torn append leaves its position OPEN — the live close loop
regenerates a durable close event for it (regression-tested with two
simultaneously mature positions and only the first close line in the
ledger). A torn trailing ledger line (crash mid-append) is skipped; its
signal re-ingests naturally and re-appends a complete event.

Recovery-integrity rules (R3, hardened in R4 and R5):

- **Absent-position closes fail closed (R3 §1, R4 §1, R5 §1).** A
  not-yet-processed close event whose position is not open is rejected
  unless it is independently verifiable as already-closed: the state carries
  a durable `closedCloses` registry (positionId → canonical close record),
  written by the live close loop and by replay and checkpointed atomically
  with the accounting. The record identifies the SPECIFIC close that was
  durably applied — its deterministic event ID, its decision ts and its
  full realized exit (P&L, maturity flag, close reason, hold hours). A
  registry hit authorizes ONLY the exact canonical event (e.g. its dedup ID
  later evicted by the retention cap) → idempotent skip (marked processed,
  no mutation, no totals change); a different event ID, an altered
  timestamp, an altered P&L/exit metadata or an altered top-level `reason`
  (which must equal the canonical close reason) for the same positionId
  FAILS CLOSED, unprocessed and mutation-free; no record at all → forged,
  malformed, or inconsistent data → abort WITHOUT marking the event
  processed (regressions cover the forged-P&L absent position, the
  reason-only alteration, and all four foreign-close variants).
- **The close record is created complete (R5 §1).** An open-position close
  replay reconciles the COMPLETE exit metadata before the canonical record
  is written: maturity and close reason must be present and match the
  recomputed values, the top-level `reason` must agree with
  `exitRef.closeReason`, and hold hours are derived from the open position
  and the close timestamp (`(ts − openedAt)/3.6e6`) and validated against
  the supplied value — a missing field or a numeric-but-wrong hold time
  fails closed with the position still open and the record unwritten.
- **Replay is retention-safe via a durable ledger cursor (R4 §2).** The
  dedup map is capped (`PROCESSED_EVENT_CAP`), while the ledger is
  append-only — replaying the whole file against a bounded map would
  re-apply evicted rows. The checkpoint therefore carries `ledgerCursor`
  (the number of parsed ledger rows it already reflects) and recovery
  replays ONLY rows beyond it; the cursor advances atomically with each
  checkpoint save, and a crash before the save leaves it behind the ledger
  so the appended rows replay exactly once (the append-before-checkpoint
  window is preserved). The append path terminates a dangling torn line
  before writing so appended rows always stay individually parseable. A
  stale `funding_open` row can never reopen a position whose canonical
  close is recorded, and the open totals increments apply only when the
  open is actually applied (regressions: evicted IDs + the full historical
  row set — open/close lifecycle plus a signal-only row — change nothing;
  the crash window replays exactly the rows beyond the cursor; parity with
  the uninterrupted run holds). The one-time legacy fallback (pre-R4
  checkpoint without a cursor) normalizes the cursor to the -1 sentinel — a
  full rescan in which the dedup map remains the skip authority: exact
  because every pre-R4 checkpoint's dedup map still retains all of its
  ledger's IDs (the ledger is far below the cap and map/ledger are
  checkpointed atomically), so checkpointed duplicate rows stay silent too.
- **Duplicate observations in the uncheckpointed tail are rebuilt (R5 §2).**
  Inside a cursor-bounded window every row is unreflected by definition, so
  a duplicate-marker row (same deterministic ID as an earlier signal, later
  ts, `duplicate_signal` reason) rebuilds `signals` + `duplicates` EVEN when
  its ID already existed before the replay pass — the duplicate ingest path
  never touches the dedup map, so the pre-pass ID snapshot cannot
  distinguish the checkpointed original from a newly appended duplicate
  observation; only the cursor can, and the cursor says the row is new.
  `tickOnce()` persists the rebuilt totals and the advanced cursor for ALL
  consumed tail rows (including duplicate-only/no-accounting-mutation
  recovery) BEFORE proceeding to a scan that may fail, so a failed scan can
  never cause a second rebuild (regressions: bridge-level tail rebuild with
  a pre-existing ID and legacy-silence parity; runner-level crash chain —
  duplicate tail appended, save crashes, restart rebuilds exactly once and
  survives a following failed scan, totals equal the uninterrupted run).
- **Operational totals are rebuilt by replay (R3 §2, refined R5 §2).** Each
  applied event increments exactly the totals the uninterrupted run
  incremented: `funding_open` → `signals` + `fills`; `funding_close` →
  `fundingClosed`; `signal_only` → `signals` + its outcome bucket
  (`rejected`, or `duplicates` for duplicate-marker reasons, else
  `unfilled`). Within the replayed window, duplicate-marker rows rebuild
  `signals` + `duplicates` via the skip path regardless of whether their ID
  pre-existed the pass; a second replay after the consumed boundary has
  been persisted is a no-op (the runner saves rebuilt totals + cursor
  atomically), and the legacy full rescan keeps pre-existing IDs silent
  (their counts are in the checkpoint's totals). A fully recovered state's
  totals are equal to the uninterrupted run's (parity-tested across every
  total).

## 8. Runbook

```bash
# Preview the gate verdicts (no spawn — CI/launch-plan mode):
PAPER_LAUNCH_GATE_ONLY=1 bash scripts-explore/launch-paper.sh

# Start paper operations (observation mode; fills disabled by default):
bash scripts-explore/launch-paper.sh

# Stop:
bash scripts-explore/launch-paper.sh --stop

# Health (per-provider outcomes visible in the ops-health stream):
tsx packages/scanner/src/runners/ops-health-report.ts
tail -f data/paper/decisions-v1.jsonl
cat data/paper/state-v1.json | head -40
```

Env knobs (configuration only, never authorization): `PAPER_SCAN_INTERVAL_MS`
(default 60000, min 15000), `PAPER_STATE_PATH`, `PAPER_LEDGER_PATH`,
`PAPER_TICKS` (N-tick run; `PAPER_TICKS=1` = smoke). There is deliberately NO
fills knob (R2 §3): fills are hard-disabled by the bridge's
`PAPER_FILLS_AUTHORIZED` constant until the Principal explicitly authorizes;
`PAPER_FILLS_ENABLED` in the environment has no effect and is scrubbed.
