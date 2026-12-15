/**
 * paper-ops-bridge.ts — Paper-operations bridge between the WIRED strategy
 * implementations and the reused paper-trader accounting (EM-OPS-003).
 * ─────────────────────────────────────────────────────────────────────
 *
 * Scope (per the EM-OPS-003 work order):
 *   §1  Reuse the existing strategy implementations and their outputs. This
 *       module does NOT re-scan any market data and does NOT reimplement any
 *       strategy: the caller runs the existing strategy classes (e.g.
 *       `PerpFundingStrategy`) and feeds their alerts here. The allowlist
 *       below is the machine-checkable disposition of every wired strategy.
 *   §2  Connect eligible strategy outputs to paper execution through the
 *       REUSED accounting functions (paper-trader-accounting.ts) and the
 *       SAME scan caps/thresholds as paper-trader-engine.ts. Every signal —
 *       filled, unfilled or rejected — is recorded as a decision event with
 *       full provenance (strategy identity, decision timestamp, source
 *       timestamp, freshness label, economics basis) and, when it cannot be
 *       simulated, the concrete reason. The PnlDb (live executed-trade
 *       accounting with risk guards) is deliberately NOT used as the paper
 *       ledger; paper state is a dedicated event-sourced snapshot + JSONL
 *       ledger owned by this module.
 *   §3  Isolation: this module contains no order-placement, signing, wallet
 *       or on-chain code, imports no executor module, and never touches the
 *       passive-yield credit path (unverified HLP/kHYPE yield stays OUT of
 *       paper performance; the PR #19 kHYPE suppression is untouched).
 *       The only VOOI surface it exposes is a read-only adapter that
 *       structurally excludes the live order methods of VooiClient.
 *
 * Cost model (REUSED, unchanged — no new economics invented):
 *   - Fees:            calcFees (10 bps of notional, DEFAULT_FEE_BPS)
 *   - Slippage (arb):  calcSlippage (20% of spread, capped 0.15% of notional)
 *   - Spread erosion:  calcSpreadErosion (30% reduction per repeat capture)
 *   - Funding carry:   tryOpenFundingPosition → calcFundingIncome with
 *                      DEFAULT_ADVERSE_DRIFT (0.80) and the deterministic
 *                      calcFundingReversal hash; fees settled at close
 *                      (funding fees are incurred in feesTotal only at close).
 *   - Capital:         tryRecordArbTrade / tryOpenFundingPosition capital
 *                      gates; validateState capital invariant after every
 *                      mutation (fail-closed).
 */

import { createHash } from 'node:crypto';
import {
  type AccountingState,
  type FundingPosition,
  calcFees,
  calcFundingReversal,
  calcSlippage,
  tryOpenFundingPosition,
  closeFundingPosition,
  closeMatureFundingPositions,
  checkOpportunityCapture,
  recordOpportunityCapture,
  makeOpportunityKey,
  createInitialState,
  validateState,
  getSummary,
  DEFAULT_FUNDING_MATURITY_MS,
  DEFAULT_ADVERSE_DRIFT,
  DEFAULT_FEE_BPS,
} from './paper-trader-accounting.js';
import {
  ARB_NOTIONAL,
  FUNDING_NOTIONAL,
  MAX_ARBS_PER_SCAN,
  MAX_FUNDING_PER_SCAN,
  MIN_SPREAD_PCT,
  MIN_ERODED_SPREAD_PCT,
} from './paper-trader-engine.js';
import type { VooiClient, VooiScanParams, VooiArbitrageScanResponse } from '@edge/vooi-client';
import type { SharpeClient } from '@edge/sharpe-client';

// ─── Strategy allowlist (EM-OPS-003 §1) ───────────────────────────────
/**
 * Machine-checkable disposition of every strategy wired into all-runner.
 * This is the authoritative allowlist behind docs/paper-operations.md;
 * tests assert that non-eligible dispositions can never produce a fill.
 *
 * status:
 *   'paper-eligible'    — MAY produce simulated fills once the fill gates
 *                         pass AND fills are enabled; the signal must carry
 *                         a provider-sourced fee-adjusted net estimate,
 *                         explicit source freshness, and MATCHED-PAIR
 *                         execution evidence (quotes/depth inputs). The
 *                         service currently runs observation-only (R1).
 *   'observation-only'  — keeps generating observations/alerts; cannot
 *                         generate simulated fills (no executable two-leg
 *                         simulation with the reused cost model, or the
 *                         strategy is explicitly monitoring/research-only).
 *   'blocked'           — missing inputs/economics/readiness; not even a
 *                         meaningful paper simulation exists yet.
 *   'suppressed'        — explicitly suppressed or live/restricted; must
 *                         remain blocked (PR #19 kHYPE suppression, live
 *                         executors, disabled stubs).
 */
export type PaperStrategyStatus = 'paper-eligible' | 'observation-only' | 'blocked' | 'suppressed';

export interface PaperStrategyDisposition {
  status: PaperStrategyStatus;
  reason: string;
}

export const PAPER_STRATEGY_DISPOSITIONS: Record<string, PaperStrategyDisposition> = {
  perp_funding: {
    status: 'paper-eligible',
    reason: 'Closest to fill-eligible, but fills additionally require (a) a matched current VOOI pair with per-leg quotes, venue-native depth inputs and execution-at-size spread, and (b) a server-provided quote timestamp — neither exists on PerpFundingAlert today, so real signals stay observation-only/unfilled. The Sharpe netApr is a PROVIDER-SOURCED, FEE-ADJUSTED ESTIMATE (netAprBasis carries the basis) — not independently corroborated venue-native economics. Source freshness (sharpeAsOf + label) is explicit and never inferred locally.',
  },
  cex_hl_funding_arb: {
    status: 'observation-only',
    reason: 'Rates are third-party-sourced (Sharpe only); actionable status requires independently-corroborated provenance (EM-STRAT-005 §2) which is not implemented — no verified net economics to simulate against.',
  },
  cexlike_dex_price_arb: {
    status: 'observation-only',
    reason: 'Monitoring-only price-convergence scanner (monitoringOnly: true); emits reference divergence, not executable legs.',
  },
  cross_dex_arb: {
    status: 'observation-only',
    reason: 'Info-only monitoring per the 2026-10-21 wiring audit: every result is monitoringOnly, executable:false, netProfitUsd:null; reserves do not establish executable depth.',
  },
  equity_perp_cross_venue: {
    status: 'observation-only',
    reason: 'Mark-vs-last spread is unverified (HIP-3 scope fail-closed state) — no executable price pair to simulate.',
  },
  hl_lst_arb: {
    status: 'observation-only',
    reason: 'Gross reference discount only; mint/redeem path economics (kHYPE suppression applies) are not part of paper accounting.',
  },
  pt_khype_yield_arb: {
    status: 'suppressed',
    reason: 'kHYPE research yield-arb; kHYPE suppression (PR #19) is intact and unverified HLP/kHYPE yield credits are excluded from paper performance (EM-OPS-003 §2).',
  },
  pt_yield_arb: {
    status: 'observation-only',
    reason: 'PT vs kHYPE spread comparison is a yield observation; PT fixed-yield execution (mint/exit economics) is not modeled in the reused accounting.',
  },
  euler_lending_arb: {
    status: 'observation-only',
    reason: 'Monitoring-only lending-rate divergence (monitoringOnly: true); live lending execution is restricted-execution.',
  },
  hl_amm_arb: {
    status: 'observation-only',
    reason: 'AMM spread scanner; no two-leg executable simulation (pool depth/routing unmodeled).',
  },
  hl_spot_basis: {
    status: 'observation-only',
    reason: 'Spot-perp basis observation; execution requires spot+perp legs with funding accrual not yet wired to paper accounting.',
  },
  gold_arb: {
    status: 'observation-only',
    reason: 'PAXG/XAUT spread monitor; no executable venue pair wired for simulation.',
  },
  funding_divergence: {
    status: 'observation-only',
    reason: 'Funding divergence monitor; fail-closed degradation state is reported, not simulated.',
  },
  orderbook_imbalance: {
    status: 'observation-only',
    reason: 'Directional imbalance signal; no entry/exit pair, no cost model.',
  },
  liquidation_backrun: {
    status: 'blocked',
    reason: 'Backrun execution depends on mempool/liquidation racing that cannot be simulated honestly with the reused cost model.',
  },
  whale_signal: {
    status: 'observation-only',
    reason: 'Whale-flow signal; directional, no arbitrage pair to simulate.',
  },
  stablecoin_depeg: {
    status: 'observation-only',
    reason: 'Depeg monitor; risk-event alerting, not a paper-executable strategy.',
  },
  lst_yield_comparison: {
    status: 'observation-only',
    reason: 'LST APY comparison (includes kHYPE reference — suppressed credits stay out of paper performance).',
  },
  hlp_yield: {
    status: 'observation-only',
    reason: 'HLP vault yield monitor; HLP yield credits are unverified and excluded from paper performance (EM-OPS-003 §2).',
  },
  defillama_yield: {
    status: 'observation-only',
    reason: 'Yield-pool monitor; passive yield crediting stays out of paper performance.',
  },
  rwa_treasury: {
    status: 'observation-only',
    reason: 'RWA treasury yield monitor; no executable simulation.',
  },
  airdrop_farming: {
    status: 'blocked',
    reason: 'Airdrop value realization is speculative; no honest fill model.',
  },
  leverage_loop: {
    status: 'blocked',
    reason: 'Looped borrowing execution is live-restricted and its liquidation risk is not modeled.',
  },
  cex_dex_bridge: {
    status: 'observation-only',
    reason: 'CEX↔DEX spread monitor; bridge/withdrawal costs and latency are unmodeled.',
  },
  dex_cex_flashloan: {
    status: 'blocked',
    reason: 'Requires flashloan atomicity and bridge execution that cannot be simulated with the reused cost model; netProfit fields are strategy-local estimates, not a two-leg paper fill.',
  },
  solana_memecoin_arb: {
    status: 'blocked',
    reason: 'Memecoin depth/fee/slippage on pump venues is not modeled; fills would be manufactured.',
  },
  prediction_arb: {
    status: 'blocked',
    reason: 'Event-market settlement and position lifecycle are not modeled in the reused accounting.',
  },
  sports_arb: {
    status: 'blocked',
    reason: 'Event-market settlement not modeled; Odds API quota constraints make sustained operation impossible.',
  },
  tokenized_equity: {
    status: 'blocked',
    reason: 'Basis is mark-vs-last (unverified execution price); T+0/T+1 equity settlement and borrow costs are unmodeled.',
  },
  pendle_boros: {
    status: 'observation-only',
    reason: 'Boros spread APR observation; PT/YT fixed-vs-floating execution is not modeled in the reused accounting.',
  },
};

/** Strategy IDs currently authorized to produce simulated fills. */
export const PAPER_ELIGIBLE_STRATEGIES: readonly string[] = Object.entries(PAPER_STRATEGY_DISPOSITIONS)
  .filter(([, d]) => d.status === 'paper-eligible')
  .map(([id]) => id);

/** Fail-closed allowlist check (EM-OPS-003 §1/§6). Reads the disposition
 *  record LIVE so an entry re-dispositioned to paper-eligible is gated by the
 *  same record tests assert against. */
export function isPaperEligibleStrategy(strategyId: string): boolean {
  return PAPER_STRATEGY_DISPOSITIONS[strategyId]?.status === 'paper-eligible';
}

/** Disposition lookup for a strategy not present in the record. */
export function paperDispositionFor(strategyId: string): PaperStrategyDisposition {
  return PAPER_STRATEGY_DISPOSITIONS[strategyId] ?? {
    status: 'blocked',
    reason: 'strategy not present in the paper disposition record — fail-closed',
  };
}

// ─── Read-only VOOI adapter (EM-OPS-003 §3) ───────────────────────────
/**
 * Expose ONLY the read-only arbitrage scan of a VooiClient. The returned
 * object is structurally incapable of reaching `placeArbitrageOrder`,
 * `cancelArbitrageOrder` or `createBot` — the only reference to the full
 * client is this closure, and the object handed to strategies/tests carries
 * exactly one own property. Tests assert this shape.
 */
export function createVooiReadAdapter(client: Pick<VooiClient, 'scanArbitrage'>): { scanArbitrage(params?: VooiScanParams): Promise<VooiArbitrageScanResponse> } {
  return {
    scanArbitrage: (params?: VooiScanParams) => client.scanArbitrage(params),
  };
}

// ─── Per-provider outcome observation (R1 §5) ─────────────────────────
/**
 * Actual per-provider call outcomes — recorded SEPARATELY for Sharpe and
 * VOOI so a successful runner tick never implies every provider succeeded
 * (R1 §5). 'skipped' = the provider was never reached this tick.
 */
export interface ProviderOutcomes {
  sharpe: 'ok' | 'error' | 'skipped';
  vooi: 'ok' | 'error' | 'skipped';
}

/**
 * Wrap the (already read-only) provider slices with outcome observation.
 * The strategy consumes the wrapped slices; the runner reads `outcomes`
 * after each scan and records the ACTUAL Sharpe/VOOI results to the health
 * surfaces. Zero strategy-code changes: the wrappers are structurally
 * assignable to the strategy's narrowed constructor slices.
 */
export function observeProviders(
  sharpe: Pick<SharpeClient, 'crossExchangeFunding'>,
  vooi: Pick<VooiClient, 'scanArbitrage'>,
): { outcomes: ProviderOutcomes; sharpe: Pick<SharpeClient, 'crossExchangeFunding'>; vooi: Pick<VooiClient, 'scanArbitrage'> } {
  const outcomes: ProviderOutcomes = { sharpe: 'skipped', vooi: 'skipped' };
  return {
    outcomes,
    sharpe: {
      crossExchangeFunding: async (...args: Parameters<SharpeClient['crossExchangeFunding']>): Promise<Awaited<ReturnType<SharpeClient['crossExchangeFunding']>>> => {
        try {
          const r = await sharpe.crossExchangeFunding(...args);
          outcomes.sharpe = 'ok';
          return r;
        } catch (e) {
          outcomes.sharpe = 'error';
          throw e;
        }
      },
    },
    vooi: {
      scanArbitrage: async (...args: Parameters<VooiClient['scanArbitrage']>): Promise<Awaited<ReturnType<VooiClient['scanArbitrage']>>> => {
        try {
          const r = await vooi.scanArbitrage(...args);
          outcomes.vooi = 'ok';
          return r;
        } catch (e) {
          outcomes.vooi = 'error';
          throw e;
        }
      },
    },
  };
}

// ─── Signal classification gates (EM-OPS-003 §2/§6; corrected R1 §1/§4) ──
/** The exact per-strategy alert-eligibility threshold all-runner applies (E-12). */
export const PERP_MIN_NET_APR = 0.08;
/** Plausibility cap for simulated economics — reuses the APR_MAX bound of the validated APR range (200%/yr). */
export const PAPER_NET_APR_CAP = 2.0;
/**
 * Minimum per-leg open interest for a simulated fill — a NECESSARY pre-filter
 * only. Aggregate open interest (Sharpe-side or venue-side) is NOT executable
 * order-book depth (R1 §1); the evidence gate additionally requires
 * venue-native quotes and slippage inputs before any fill.
 */
export const MIN_LEG_OI_USD = 1_000_000;
/** Maximum age of the strategy-provided source timestamp; older data is stale. */
export const PAPER_MAX_SOURCE_AGE_MS = 30 * 60 * 1000;
/** Clock-skew grace for future source timestamps. */
export const PAPER_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
/**
 * Hours per year used to de-annualize a provider net APR into a 1h funding
 * spread. UNRESOLVED ASSUMPTION (R1 §4): Sharpe's own annualization basis is
 * opaque and the field may include non-funding return components — the 24×365
 * convention is recorded on every event, labeled unresolved, and no fill or
 * profitability claim rests on it while fills are disabled. See
 * docs/paper-operations.md §"Sharpe netApr and fee-model semantics".
 */
export const ANNUALIZATION_HOURS = 24 * 365;

/**
 * Execution evidence a signal must carry before the paper model may simulate
 * a fill (R1 §1). Modeled on what a MATCHED VooiArbitragePair row provides
 * (priceSpreadAtSize is execution-aware at the configured notional; per-leg
 * price/slippage/openInterestUsd are venue-native). The strategy does NOT
 * emit this today — PerpFundingAlert carries only venue-membership
 * (`vooiExecutable`) — so every real signal is observation-only/unfilled
 * until the strategy interface supplies it. No new providers, endpoints or
 * venues may be added to manufacture the missing evidence.
 */
export interface VooiExecutionEvidence {
  /** A VOOI row matched this asset AND the ordered venue pair (canonical join). */
  matched: boolean;
  /** Execution-aware price spread at the configured notional (percent units). */
  priceSpreadAtSizePct: number;
  /** Per-leg venue-native quote prices (must be finite > 0). */
  longPrice: number;
  shortPrice: number;
  /** Per-leg venue-native open interest in USD — aggregate, necessary pre-filter only, NOT order-book depth. */
  longVenueOiUsd: number;
  shortVenueOiUsd: number;
  /** Per-leg venue-native slippage estimates (percent, finite ≥ 0) — cost inputs the simulation needs. */
  longSlippagePct: number;
  shortSlippagePct: number;
  /** Server-provided quote timestamp. VOOI rows carry none today → the honest
   *  value is null/'unknown', which blocks fills: quote freshness is NEVER
   *  inferred from local scan time (R1 §1). */
  quoteAsOf: number | null;
  quoteFreshness: 'server-asof' | 'unknown';
}

/**
 * The shape the bridge consumes from an eligible strategy alert. Only
 * fields the existing strategies actually emit are read — nothing is
 * synthesized. `vooiExecution` is optional: absent evidence means the
 * signal can never produce a simulated fill (observation-only).
 */
export interface PerpFundingSignal {
  asset: string;
  longVenue: string;
  shortVenue: string;
  netApr: number | null;
  netAprBasis: 'sharpe-net' | 'unavailable';
  annualizationBasis: 'sharpe-row' | '1h-assumed';
  longOiUsd: number;
  shortOiUsd: number;
  priceSpreadPct: number;
  confidence: number;
  source: string;
  /** Venue-list membership only — NEVER treated as execution feasibility (R1 §1). */
  vooiExecutable: boolean;
  sharpeAsOf: number | null;
  freshness: 'server-asof' | 'unknown';
  /** Matched-pair execution evidence; absent on real signals today → observation-only. */
  vooiExecution?: VooiExecutionEvidence;
}

export type PaperFillStatus = 'simulated_fill' | 'unfilled' | 'rejected';

export interface SignalClassification {
  ok: boolean;
  fillStatus: PaperFillStatus;
  /** Present when !ok — the concrete reason the signal cannot be simulated. */
  reason?: string;
}

/**
 * Fail-closed classification of one eligible-strategy signal. Gate order is
 * fixed: malformed → gross-only (provider gross/indicative) → below-alert-floor
 * → implausible → stale/unknown source → EXECUTION EVIDENCE (matched pair,
 * valid quotes, venue-native depth/slippage inputs, quote freshness) →
 * aggregate-OI pre-filter → venue membership. `vooiExecutable` alone NEVER
 * produces a fill (R1 §1); a signal that fails ANY gate is never simulated —
 * it is recorded with its reason.
 */
export function classifyPerpFundingSignal(a: PerpFundingSignal, now: number): SignalClassification {
  // 1. Identity/malformed gate — every consumed field must be present and sane.
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (
    typeof a.asset !== 'string' || a.asset.length === 0 ||
    typeof a.longVenue !== 'string' || a.longVenue.length === 0 ||
    typeof a.shortVenue !== 'string' || a.shortVenue.length === 0 ||
    !finite(a.longOiUsd) || a.longOiUsd < 0 ||
    !finite(a.shortOiUsd) || a.shortOiUsd < 0 ||
    !finite(a.priceSpreadPct) ||
    !finite(a.confidence) || a.confidence < 0 || a.confidence > 1 ||
    (a.netApr !== null && !finite(a.netApr))
  ) {
    return { ok: false, fillStatus: 'rejected', reason: 'malformed_signal: required alert fields missing or non-finite' };
  }
  // 2. Gross-only gate — provider gross/indicative economics never produce fills.
  if (a.netApr === null || a.netAprBasis !== 'sharpe-net') {
    return { ok: false, fillStatus: 'unfilled', reason: 'gross_only: provider net estimate unavailable (netAprBasis=unavailable; gross/indicative rows are never simulated)' };
  }
  // 3. Below the strategy's own alert-eligibility floor (E-12 threshold, reused).
  if (a.netApr < PERP_MIN_NET_APR) {
    return { ok: false, fillStatus: 'unfilled', reason: `net_apr_below_alert_threshold: ${a.netApr.toFixed(4)} < ${PERP_MIN_NET_APR}` };
  }
  // 4. Plausibility cap (reuses the validated-APR range bound).
  if (a.netApr > PAPER_NET_APR_CAP) {
    return { ok: false, fillStatus: 'unfilled', reason: `implausible_net_apr: ${a.netApr.toFixed(4)} > ${PAPER_NET_APR_CAP}` };
  }
  // 5. Provenance/freshness gate — fills require a server-provided source timestamp.
  if (a.freshness !== 'server-asof' || a.sharpeAsOf === null || !finite(a.sharpeAsOf)) {
    return { ok: false, fillStatus: 'unfilled', reason: 'source_freshness_unknown: server provided no asOf timestamp; data is unverified, never inferred from scan time' };
  }
  if (a.sharpeAsOf > now + PAPER_FUTURE_CLOCK_SKEW_MS) {
    return { ok: false, fillStatus: 'unfilled', reason: 'source_ts_in_future: beyond clock-skew grace' };
  }
  if (now - a.sharpeAsOf > PAPER_MAX_SOURCE_AGE_MS) {
    return { ok: false, fillStatus: 'unfilled', reason: `stale_source: source ts ${new Date(a.sharpeAsOf).toISOString()} is older than ${PAPER_MAX_SOURCE_AGE_MS / 60000}min` };
  }
  // 6. EXECUTION-EVIDENCE gate (R1 §1) — venue-list membership is NOT
  //    execution feasibility. A fill requires a matched current VOOI pair for
  //    the same asset and ordered venue pair, valid per-leg quotes, the
  //    venue-native depth/slippage inputs the cost model needs, and a
  //    server-provided quote timestamp. A VOOI scan failure surfaces as a
  //    Sharpe-only signal with no evidence → unfilled here.
  const ev = a.vooiExecution;
  if (!ev || ev.matched !== true) {
    return { ok: false, fillStatus: 'unfilled', reason: 'no_execution_evidence: venue allowlist membership alone is not execution feasibility — no matched VOOI pair/quote for this asset and ordered venue pair' };
  }
  if (
    !finite(ev.priceSpreadAtSizePct) ||
    !finite(ev.longPrice) || ev.longPrice <= 0 ||
    !finite(ev.shortPrice) || ev.shortPrice <= 0 ||
    !finite(ev.longVenueOiUsd) || ev.longVenueOiUsd < 0 ||
    !finite(ev.shortVenueOiUsd) || ev.shortVenueOiUsd < 0 ||
    !finite(ev.longSlippagePct) || ev.longSlippagePct < 0 ||
    !finite(ev.shortSlippagePct) || ev.shortSlippagePct < 0
  ) {
    return { ok: false, fillStatus: 'unfilled', reason: 'incomplete_execution_inputs: matched pair is missing valid quote, depth, or slippage inputs required by the simulation' };
  }
  if (ev.quoteFreshness !== 'server-asof' || ev.quoteAsOf === null || !finite(ev.quoteAsOf)) {
    return { ok: false, fillStatus: 'unfilled', reason: 'quote_freshness_unknown: VOOI provides no server quote timestamp; quote freshness is never inferred from local scan time' };
  }
  if (ev.quoteAsOf > now + PAPER_FUTURE_CLOCK_SKEW_MS) {
    return { ok: false, fillStatus: 'unfilled', reason: 'quote_ts_in_future: beyond clock-skew grace' };
  }
  if (now - ev.quoteAsOf > PAPER_MAX_SOURCE_AGE_MS) {
    return { ok: false, fillStatus: 'unfilled', reason: `stale_quote: quote ts ${new Date(ev.quoteAsOf).toISOString()} is older than ${PAPER_MAX_SOURCE_AGE_MS / 60000}min` };
  }
  // 7. Venue-native depth pre-filter — aggregate OI at the venue, per leg.
  //    NECESSARY but NOT sufficient (not order-book depth — R1 §1).
  const minVenueOi = Math.min(ev.longVenueOiUsd, ev.shortVenueOiUsd);
  if (minVenueOi < MIN_LEG_OI_USD) {
    return { ok: false, fillStatus: 'unfilled', reason: `insufficient_venue_depth: min venue-native leg OI $${minVenueOi.toFixed(0)} < $${MIN_LEG_OI_USD}` };
  }
  // 8. Aggregate cross-venue OI pre-filter (Sharpe rows) — necessary, not
  //    order-book depth (R1 §1).
  const minOi = Math.min(a.longOiUsd, a.shortOiUsd);
  if (minOi < MIN_LEG_OI_USD) {
    return { ok: false, fillStatus: 'unfilled', reason: `insufficient_oi_depth: min leg OI $${minOi.toFixed(0)} < $${MIN_LEG_OI_USD}` };
  }
  // 9. Venue-membership pre-filter — cheap necessary condition; the evidence
  //    gate above is what establishes feasibility.
  if (!a.vooiExecutable) {
    return { ok: false, fillStatus: 'unfilled', reason: 'not_executable_via_configured_venues: vooiExecutable=false' };
  }
  return { ok: true, fillStatus: 'simulated_fill' };
}

// ─── Paper-ops state (dedicated ledger — NOT PnlDb) ───────────────────
/** Bounded dedup window for processed decision event IDs. */
export const PROCESSED_EVENT_CAP = 50_000;

export interface PaperOpsTotals {
  signals: number;
  fills: number;
  unfilled: number;
  rejected: number;
  duplicates: number;
  fundingClosed: number;
}

/** R4 §1: the durable, independently verifiable record of one canonical close. */
export interface ClosedCloseRecord {
  /** The canonical close event's deterministic ID — a replayed event with a
   *  different ID is NOT this close, whatever its positionId. */
  eventId: string;
  /** Close decision ts — a replayed event must carry the same ts. */
  ts: number;
  /** The realized exit recorded at close time (reconciles a replayed event). */
  pnlUsd: number;
  isMature: boolean;
  closeReason: string;
  holdHours: number;
}

export interface PaperOpsState {
  /** Reused paper-trader accounting (fees/slippage/funding/P&L/capital). */
  accounting: AccountingState;
  /** eventId → decision ts; restart-surviving dedup (no double accounting). */
  processedEventIds: Record<string, number>;
  /**
   * positionId → canonical close record (R4 §1): identifies and reconciles
   * the SPECIFIC close that was durably applied to the position — written by
   * the live close loop and by replay, checkpointed atomically with the
   * accounting. A replayed close event for an absent position is accepted as
   * the already-applied close ONLY on an exact match of eventId, ts and the
   * full exit realization; anything else is forged/inconsistent and fails
   * closed. Grows only per closed position (far slower than
   * processedEventIds, which is capped), so its recall horizon always
   * exceeds the dedup-map pruning horizon.
   */
  closedCloses: Record<string, ClosedCloseRecord>;
  /**
   * R4 §2: the number of parsed ledger rows this checkpoint already reflects
   * (accounting, totals, processedEventIds and closedCloses). Recovery
   * replays ONLY rows beyond the cursor, so pruning old dedup IDs can never
   * resurrect an old ledger row. Advanced atomically with the checkpoint
   * save; a crash before the save leaves the cursor behind the ledger and
   * the appended rows replay exactly once.
   */
  ledgerCursor: number;
  totals: PaperOpsTotals;
  lastTickTs?: number;
}

/**
 * Fresh paper-ops state. Yields are ZERO-CAPITAL and unverified — the
 * passive-yield path is mathematically impossible (calcPassiveYield credits
 * 0 for capitalUsd=0), keeping unverified HLP/kHYPE yield out of paper
 * performance by construction (EM-OPS-003 §2).
 */
export function createPaperOpsState(startingCapital = 100_000): PaperOpsState {
  const zeroYield = { apr: 0, capitalUsd: 0, verified: false, verifiedAt: null, freshnessMs: 24 * 60 * 60 * 1000 };
  const accounting = createInitialState(
    startingCapital,
    { hlp: { source: 'hlp', ...zeroYield }, khype: { source: 'khype', ...zeroYield } },
  );
  validateState(accounting);
  return { accounting, processedEventIds: {}, closedCloses: {}, ledgerCursor: 0, totals: emptyTotals() };
}

function emptyTotals(): PaperOpsTotals {
  return { signals: 0, fills: 0, unfilled: 0, rejected: 0, duplicates: 0, fundingClosed: 0 };
}

// ─── Decision events ──────────────────────────────────────────────────
export interface PaperDecisionEvent {
  /** Deterministic id — same signal (same source ts + economics) → same id → deduped. */
  eventId: string;
  /** Decision timestamp (epoch ms). */
  ts: number;
  strategyId: string;
  asset: string;
  longVenue: string;
  shortVenue: string;
  fillStatus: PaperFillStatus;
  decisionKind: 'funding_open' | 'funding_close' | 'signal_only';
  /** Concrete reason when the signal was not simulated. */
  reason?: string;
  /** Provenance: strategy-provided source observation timestamp. */
  sourceTs: number | null;
  freshness: 'server-asof' | 'unknown' | 'not-applicable';
  netAprBasis: 'sharpe-net' | 'unavailable' | 'not-applicable';
  annualizationBasis: 'sharpe-row' | '1h-assumed' | 'not-applicable';
  /** R1 §4: provider-reported estimates stay distinguishable from independently
   *  corroborated economics — 'sharpe-net' means a PROVIDER-SOURCED,
   *  FEE-ADJUSTED ESTIMATE (Sharpe's own field), never independently verified
   *  venue-native economics. */
  economicsLabel: 'provider-sourced-fee-adjusted' | 'provider-sourced-gross-indicative' | 'not-applicable';
  source: string;
  netApr: number | null;
  priceSpreadPct: number | null;
  longOiUsd: number | null;
  shortOiUsd: number | null;
  confidence: number | null;
  /** Whether this event mutated the paper accounting state. */
  accountingApplied: boolean;
  positionId?: string;
  /** Entry references the decision was priced from (spread-based — the strategy emits spreads, not absolute venue prices). */
  entryRef?: {
    notionalUsd: number;
    fundingSpread1hPct: number;
    annualizationNote: string;
    feesUsd: number;
    adverseDriftFactor: number;
    maturityMs: number;
  };
  /** Exit realization for funding_close events. */
  exitRef?: {
    pnlUsd: number;
    isMature: boolean;
    closeReason: string;
    holdHours: number;
  };
}

/** Deterministic event id over the signal identity + source observation. */
export function makeDecisionEventId(strategyId: string, a: PerpFundingSignal): string {
  const canon = [
    strategyId,
    a.asset, a.longVenue, a.shortVenue,
    a.sharpeAsOf === null ? 'no-asof' : String(a.sharpeAsOf),
    a.netApr === null ? 'no-net' : a.netApr.toFixed(8),
    a.netAprBasis,
    a.priceSpreadPct.toFixed(8),
    String(a.longOiUsd), String(a.shortOiUsd),
  ].join('|');
  return createHash('sha256').update(canon).digest('hex').slice(0, 24);
}

function pruneProcessed(state: PaperOpsState): void {
  const ids = Object.keys(state.processedEventIds);
  if (ids.length <= PROCESSED_EVENT_CAP) return;
  // Keep the newest PROCESSED_EVENT_CAP entries by decision ts.
  const sorted = ids
    .map((id) => ({ id, ts: state.processedEventIds[id] }))
    .sort((x, y) => y.ts - x.ts)
    .slice(0, PROCESSED_EVENT_CAP);
  state.processedEventIds = Object.fromEntries(sorted.map((e) => [e.id, e.ts]));
}

/**
 * Funding-carry conversion: provider net APR → 1h funding spread (percent).
 * R1 §4: `netApr` is a PROVIDER-SOURCED, FEE-ADJUSTED ESTIMATE (Sharpe's own
 * field) — not independently corroborated venue-native economics — and the
 * ÷8760 (24×365) de-annualization is a documented UNRESOLVED assumption (the
 * provider's annualization basis is opaque and the field may include
 * non-funding return components). Recorded verbatim on every event; no fill
 * or profitability claim rests on it while fills are disabled.
 */
export function netAprTo1hSpreadPct(netApr: number): number {
  // netApr is a decimal fraction per year; percent per hour = ×100 / (24×365).
  return (netApr * 100) / ANNUALIZATION_HOURS;
}

// ─── Fill authorization (R2 §3: hard-disabled; NO env switch) ─────────
/**
 * Paper fills are HARD-DISABLED: the deployed paper service runs in
 * observation mode until the Principal explicitly authorizes fills. This
 * constant is a reviewed CODE change — deliberately NOT a caller-controlled
 * environment variable (R2 §3): an inherited PAPER_FILLS_ENABLED=1 (or any
 * env var) cannot arm fills. The ingest gate requires BOTH this constant
 * AND the per-call `fillsEnabled` flag.
 *
 * `authorizeOverrideForTests` exists so tests can exercise the fill path
 * (proving the gate logic is CORRECT for the day fills are authorized)
 * without any runtime switch: it is an explicit, greppable parameter the
 * deployed runner never passes (source-scanned). Do not enable fills here
 * as part of a correction — that requires Principal authorization.
 */
export const PAPER_FILLS_AUTHORIZED: false = false;

export interface IngestResult {
  state: PaperOpsState;
  event: PaperDecisionEvent;
  /** Whether the event mutated accounting (false for dedup/unfilled/rejected). */
  applied: boolean;
}

/**
 * Ingest one eligible-strategy signal: dedup → classify → fills-gate →
 * (fill) apply the REUSED funding-carry accounting. Every outcome produces a
 * decision event. Fills require the hard-coded `PAPER_FILLS_AUTHORIZED`
 * constant AND `opts.fillsEnabled` — neither alone suffices, so observation
 * mode is not caller-overridable (R2 §3). Fail-closed: after any accounting
 * mutation the capital invariant is re-validated; an invalid state aborts
 * before any write.
 */
export function ingestPerpFundingSignal(
  stateIn: PaperOpsState,
  a: PerpFundingSignal,
  now: number,
  opts: { maxFundingPerTick?: number; tickTs?: number; fillsEnabled?: boolean; authorizeOverrideForTests?: boolean } = {},
): IngestResult {
  const state = stateIn;
  state.totals.signals++;
  const eventId = makeDecisionEventId('perp_funding', a);
  const economicsLabel = a.netAprBasis === 'sharpe-net'
    ? 'provider-sourced-fee-adjusted' as const
    : 'provider-sourced-gross-indicative' as const;

  const base: Omit<PaperDecisionEvent, 'fillStatus' | 'decisionKind' | 'accountingApplied'> = {
    eventId,
    ts: now,
    strategyId: 'perp_funding',
    asset: typeof a.asset === 'string' ? a.asset : '',
    longVenue: typeof a.longVenue === 'string' ? a.longVenue : '',
    shortVenue: typeof a.shortVenue === 'string' ? a.shortVenue : '',
    sourceTs: typeof a.sharpeAsOf === 'number' && Number.isFinite(a.sharpeAsOf) ? a.sharpeAsOf : null,
    freshness: a.freshness,
    netAprBasis: a.netAprBasis,
    annualizationBasis: a.annualizationBasis,
    economicsLabel,
    source: String(a.source ?? ''),
    netApr: a.netApr,
    priceSpreadPct: a.priceSpreadPct ?? null,
    longOiUsd: a.longOiUsd ?? null,
    shortOiUsd: a.shortOiUsd ?? null,
    confidence: a.confidence ?? null,
  };

  // Duplicate-signal protection (EM-OPS-003 §3): the same signal observed
  // again (same source observation) is recorded as a duplicate and NEVER
  // re-applied to accounting.
  if (state.processedEventIds[eventId] !== undefined) {
    state.totals.duplicates++;
    return {
      state,
      applied: false,
      event: { ...base, fillStatus: 'unfilled', decisionKind: 'signal_only', reason: 'duplicate_signal: already processed (idempotent ingest)', accountingApplied: false },
    };
  }

  const cls = classifyPerpFundingSignal(a, now);
  if (!cls.ok) {
    state.totals[cls.fillStatus === 'rejected' ? 'rejected' : 'unfilled']++;
    state.processedEventIds[eventId] = now;
    pruneProcessed(state);
    return {
      state,
      applied: false,
      event: { ...base, fillStatus: cls.fillStatus, decisionKind: 'signal_only', reason: cls.reason, accountingApplied: false },
    };
  }

  // Fill-authorization gate (R2 §3): fills are HARD-DISABLED — they require
  // BOTH the hard-coded PAPER_FILLS_AUTHORIZED constant (a reviewed code
  // change, never an env var) AND the per-call fillsEnabled flag. An
  // inherited PAPER_FILLS_ENABLED=1 or any caller-controlled switch cannot
  // arm fills; the explicit test-only override is never set by the runner
  // (source-scanned). The service stays observation-only until the Principal
  // authorizes otherwise.
  const fillsActive = opts.fillsEnabled === true &&
    (PAPER_FILLS_AUTHORIZED || opts.authorizeOverrideForTests === true);
  if (!fillsActive) {
    state.totals.unfilled++;
    state.processedEventIds[eventId] = now;
    pruneProcessed(state);
    return {
      state,
      applied: false,
      event: { ...base, fillStatus: 'unfilled', decisionKind: 'signal_only', reason: 'fills_disabled: paper service runs observation-only — fills are hard-disabled until the Principal explicitly authorizes; no environment variable can arm them (R2 §3)', accountingApplied: false },
    };
  }

  // Simulated funding-carry fill through the REUSED accounting. The engine's
  // opportunity-cooldown machinery gates repeated captures of the same
  // opportunity (asset|longVenue|shortVenue) — duplicate-signal protection
  // beyond the exact-eventId dedup above.
  const maxOpen = opts.maxFundingPerTick ?? MAX_FUNDING_PER_SCAN;
  if (state.accounting.openFundingPositions.length >= maxOpen * 10) {
    // Defensive tick-level exposure cap: 10 ticks' worth of open positions.
    state.totals.unfilled++;
    state.processedEventIds[eventId] = now;
    pruneProcessed(state);
    return {
      state,
      applied: false,
      event: { ...base, fillStatus: 'unfilled', decisionKind: 'signal_only', reason: 'open_position_cap_reached', accountingApplied: false },
    };
  }

  const oppKey = makeOpportunityKey(a.asset, a.longVenue, a.shortVenue);
  const capture = checkOpportunityCapture(state.accounting, oppKey, now);
  if (!capture.allowed) {
    state.totals.unfilled++;
    state.processedEventIds[eventId] = now;
    pruneProcessed(state);
    return {
      state,
      applied: false,
      event: { ...base, fillStatus: 'unfilled', decisionKind: 'signal_only', reason: `opportunity_cooldown: ${capture.reason}`, accountingApplied: false },
    };
  }

  const entryFundingSpread1hPct = netAprTo1hSpreadPct(a.netApr as number);
  const notional = FUNDING_NOTIONAL;
  const feesUsd = calcFees(notional, DEFAULT_FEE_BPS);
  const reversed = calcFundingReversal(a.asset);

  const result = tryOpenFundingPosition(
    state.accounting,
    {
      asset: a.asset,
      notionalUsd: notional,
      entryFundingSpread1hPct,
      maturityMs: DEFAULT_FUNDING_MATURITY_MS,
      adverseDriftFactor: DEFAULT_ADVERSE_DRIFT,
      reversed,
      feesUsd,
    },
    now,
  );
  if (!result.ok) {
    // Capital gate refused (e.g. insufficient available capital) — record,
    // never manufacture the fill (EM-OPS-003 §2).
    state.totals.unfilled++;
    state.processedEventIds[eventId] = now;
    pruneProcessed(state);
    return {
      state,
      applied: false,
      event: { ...base, fillStatus: 'unfilled', decisionKind: 'signal_only', reason: `capital_gate: ${result.reason}`, accountingApplied: false },
    };
  }

  // Validate the capital invariant after the mutation — fail-closed.
  validateState(result.state);
  // Record the opportunity capture on the post-open state (cooldown persists
  // across restarts via opportunityHistory, same as the engine).
  state.accounting = recordOpportunityCapture(result.state, oppKey, now);
  state.totals.fills++;
  state.processedEventIds[eventId] = now;
  pruneProcessed(state);
  return {
    state,
    applied: true,
    event: {
      ...base,
      fillStatus: 'simulated_fill',
      decisionKind: 'funding_open',
      accountingApplied: true,
      positionId: result.positionId,
      entryRef: {
        notionalUsd: notional,
        fundingSpread1hPct: entryFundingSpread1hPct,
        annualizationNote: `provider-sourced fee-adjusted netApr estimate ${((a.netApr as number) * 100).toFixed(2)}%/yr (NOT independently corroborated) → 1h spread via ÷${ANNUALIZATION_HOURS} (24×365, UNRESOLVED assumption — provider basis opaque, field may include non-funding components); basis=${a.annualizationBasis}; 10bps fee is the engine's own taker-cost estimate, may partially double-count costs already inside the provider estimate (UNRESOLVED — see docs/paper-operations.md)`,
        feesUsd,
        adverseDriftFactor: DEFAULT_ADVERSE_DRIFT,
        maturityMs: DEFAULT_FUNDING_MATURITY_MS,
      },
    },
  };
}

/**
 * Close mature funding positions through the REUSED accounting and emit a
 * funding_close decision event per closed position (fees settled at close).
 */
export function closeMaturePaperPositions(state: PaperOpsState, now: number): { state: PaperOpsState; events: PaperDecisionEvent[] } {
  // Snapshot the positions about to close so the exit events can carry the
  // realized hold time (the accounting removes them on close).
  const before = new Map(state.accounting.openFundingPositions.map((p) => [p.id, p] as const));
  const result = closeMatureFundingPositions(state.accounting, now);
  validateState(result.state);
  state.accounting = result.state;
  const events: PaperDecisionEvent[] = result.closed.map((c) => {
    const pos = before.get(c.positionId);
    const holdHours = pos ? (now - pos.openedAt) / 3_600_000 : 0;
    state.totals.fundingClosed++;
    // R4 §1: the durable CANONICAL close record (event ID + ts + the full
    // realized exit) + event-ID dedup, written in-memory here and
    // checkpointed atomically with the accounting at the end of the tick —
    // so the pre-tick ledger replay skips this close as a checkpointed
    // duplicate, and any replayed close for this position that does not
    // match this record exactly fails closed instead of being authorized by
    // a bare position key.
    const eventId = createHash('sha256').update(`close|${c.positionId}|${now}`).digest('hex').slice(0, 24);
    state.closedCloses[c.positionId] = { eventId, ts: now, pnlUsd: c.pnl, isMature: c.isMature, closeReason: c.closeReason, holdHours };
    state.processedEventIds[eventId] = now;
    return {
      eventId,
      ts: now,
      strategyId: 'perp_funding',
      asset: assetOfPositionId(c.positionId),
      longVenue: '',
      shortVenue: '',
      fillStatus: 'simulated_fill' as const,
      decisionKind: 'funding_close' as const,
      accountingApplied: true,
      positionId: c.positionId,
      sourceTs: null,
      freshness: 'not-applicable' as const,
      netAprBasis: 'not-applicable' as const,
      annualizationBasis: 'not-applicable' as const,
      economicsLabel: 'not-applicable' as const,
      source: 'paper-accounting',
      netApr: null,
      priceSpreadPct: null,
      longOiUsd: null,
      shortOiUsd: null,
      confidence: null,
      reason: c.closeReason,
      exitRef: {
        pnlUsd: c.pnl,
        isMature: c.isMature,
        closeReason: c.closeReason,
        holdHours,
      },
    };
  });
  return { state, events };
}

function assetOfPositionId(positionId: string): string {
  // Position ids are `fund-<openedAt>-<asset>` (accounting module format).
  const m = /^fund-\d+-(.+)$/.exec(positionId);
  return m ? m[1] : '';
}

/** Summary over the reused accounting (single source of truth). */
export function paperSummary(state: PaperOpsState) {
  return { accounting: getSummary(state.accounting), totals: { ...state.totals } };
}

/**
 * Allowlist gate for ANY strategy signal (EM-OPS-003 §1/§6): only
 * PAPER_ELIGIBLE_STRATEGIES may reach the ingest path. Suppressed,
 * observation-only and blocked strategies produce a REJECTED decision event
 * with the disposition reason and NEVER touch accounting. The runner wires
 * only eligible strategy classes, so in practice this is defense in depth —
 * but it makes "suppressed and non-actionable strategies remain blocked"
 * machine-checkable at the bridge boundary itself.
 */
export function ingestStrategySignal(
  state: PaperOpsState,
  strategyId: string,
  signal: PerpFundingSignal,
  now: number,
  opts: { maxFundingPerTick?: number; fillsEnabled?: boolean; authorizeOverrideForTests?: boolean } = {},
): IngestResult {
  if (!isPaperEligibleStrategy(strategyId)) {
    state.totals.signals++;
    state.totals.rejected++;
    const d = paperDispositionFor(strategyId);
    const eventId = createHash('sha256')
      .update(`blocked|${strategyId}|${signal.asset ?? ''}|${signal.longVenue ?? ''}|${signal.shortVenue ?? ''}|${signal.sharpeAsOf ?? 'no-asof'}|${now}`)
      .digest('hex')
      .slice(0, 24);
    return {
      state,
      applied: false,
      event: {
        eventId,
        ts: now,
        strategyId,
        asset: typeof signal.asset === 'string' ? signal.asset : '',
        longVenue: typeof signal.longVenue === 'string' ? signal.longVenue : '',
        shortVenue: typeof signal.shortVenue === 'string' ? signal.shortVenue : '',
        fillStatus: 'rejected',
        decisionKind: 'signal_only',
        reason: `strategy_not_paper_eligible (${d.status}): ${d.reason}`,
        sourceTs: typeof signal.sharpeAsOf === 'number' && Number.isFinite(signal.sharpeAsOf) ? signal.sharpeAsOf : null,
        freshness: 'not-applicable',
        netAprBasis: 'not-applicable',
        annualizationBasis: 'not-applicable',
        economicsLabel: 'not-applicable',
        source: String(signal.source ?? ''),
        netApr: null,
        priceSpreadPct: null,
        longOiUsd: null,
        shortOiUsd: null,
        confidence: null,
        accountingApplied: false,
      },
    };
  }
  if (strategyId !== 'perp_funding') {
    // Allowlisted in the disposition record but not yet wired into the
    // bridge's ingest paths — fail closed until a strategy-specific ingest
    // function exists for it.
    state.totals.signals++;
    state.totals.unfilled++;
    return {
      state,
      applied: false,
      event: {
        eventId: createHash('sha256').update(`unwired|${strategyId}|${now}`).digest('hex').slice(0, 24),
        ts: now,
        strategyId,
        asset: '',
        longVenue: '',
        shortVenue: '',
        fillStatus: 'unfilled',
        decisionKind: 'signal_only',
        reason: 'strategy allowlisted but no paper ingest path wired for it yet (fail-closed)',
        sourceTs: null,
        freshness: 'not-applicable',
        netAprBasis: 'not-applicable',
        annualizationBasis: 'not-applicable',
        economicsLabel: 'not-applicable',
        source: '',
        netApr: null,
        priceSpreadPct: null,
        longOiUsd: null,
        shortOiUsd: null,
        confidence: null,
        accountingApplied: false,
      },
    };
  }
  return ingestPerpFundingSignal(state, signal, now, opts);
}

// Re-exported for the runner/tests — the ONLY arb cost helpers the bridge
// supports today (arb fills are wired for future strategy sets; perp_funding
// signals currently take the funding-carry path).
export { calcSlippage, calcFees, MIN_SPREAD_PCT, MIN_ERODED_SPREAD_PCT, ARB_NOTIONAL, MAX_ARBS_PER_SCAN };
export type { FundingPosition, AccountingState };

// ─── Runtime env scrub (R1 §2: no secret rehydration into the paper runtime) ──
/**
 * Live-execution variables the paper runtime must NEVER carry: signer keys,
 * the VOOI order-placement token, auto-execute flags, and execution
 * authorization material. `loadConfig` rehydrates missing variables from the
 * repository `.env` AFTER the launcher stripped them, so the runner calls
 * this scrub on `process.env` right after config loading — order-placement
 * tokens and signer capability cannot re-enter the paper runtime through
 * configuration loading. The dedicated launcher's bash sanitizer carries the
 * same canonical list (scripts-explore/launch-paper.sh); a test asserts the
 * two lists cover the identical variable set.
 */
export const PAPER_LIVE_EXECUTION_ENV_VARS: readonly string[] = [
  'AGENT_HYPE_PRIVKEY',     // HyperCore signer key (executor-evm, euler-lending-executor)
  'AGENT_EVM_PRIVATE_KEY',  // HyperEVM signer key
  'PUMPAPI_PRIVATE_KEY',    // Solana signer key
  'SOLANA_PRIVATE_KEY',     // Solana signer key (alt name)
  'POLYMARKET_WALLET_PK',   // Polymarket wallet signing key (R2 §4 — unused by paper, never carried)
  'VOOI_API_TOKEN',         // authorizes placeArbitrageOrder / cancelArbitrageOrder / createBot
  'AUTO_EXECUTE',           // funding-combined-runner live-execution flag
  'DRY_RUN',                // execution-mode flag: must be absent, not merely true
  'EDGE_EXECUTION_AUTH',    // execution authorization scope material
  'PAPER_FILLS_ENABLED',    // fills-arming switch (R2 §3): inert in current code (hard-disabled), scrubbed as defense in depth
];
/** Defensive pattern sweep — any wallet/signer-shaped variable is stripped too. */
export const PAPER_LIVE_EXECUTION_ENV_PATTERN = /PRIVATE_KEY|PRIVKEY|MNEMONIC/i;

export function scrubLiveExecutionEnv(env: Record<string, string | undefined>): string[] {
  const removed: string[] = [];
  for (const k of PAPER_LIVE_EXECUTION_ENV_VARS) {
    if (env[k] !== undefined) {
      delete env[k];
      removed.push(k);
    }
  }
  for (const k of Object.keys(env)) {
    if (PAPER_LIVE_EXECUTION_ENV_PATTERN.test(k) && !removed.includes(k)) {
      delete env[k];
      removed.push(k);
    }
  }
  return removed;
}

// ─── Crash-consistent recovery (R1 §3) ────────────────────────────────
// Persistence protocol (EM-OPS-003-R1 §3): decision events are APPENDED to
// the ledger FIRST (durable outbox), then the accounting snapshot is saved
// (atomic checkpoint). A crash anywhere between the two writes leaves the
// events durable and the checkpoint stale; recovery replays ledger events
// whose IDs are absent from the snapshot's processedEventIds map, re-applying
// the SAME reused accounting deterministically (entryRef carries every
// parameter; reversal is recomputed from the asset hash; closes are
// reconciled against the recorded P&L, fail-closed). No event is lost and no
// accounting mutation is double-applied.

export interface RecoveryReport {
  applied: number;
  skippedDuplicates: number;
  replayedOpens: number;
  replayedCloses: number;
  tornLines: number;
}

/**
 * Apply one recorded decision event to the state, idempotently. Events
 * already in processedEventIds are skipped by the caller; a funding_open is
 * marked processed without re-opening when its position exists, and NEVER
 * reopens a position whose canonical close is durably recorded (R4 §2 — no
 * resurrected history, no double-counted totals); a funding_close that
 * references no open position is accepted ONLY as the exact canonical close
 * from the closedCloses record (R4 §1 — same eventId, ts and realized exit)
 * and otherwise FAILS CLOSED, never marked processed. Reconciles replayed
 * close P&L against the recorded value — a mismatch ABORTS (fail-closed),
 * never silently accepts. Applied events rebuild their operational totals
 * exactly once (R3 §2).
 */
export function applyPaperEventToState(state: PaperOpsState, ev: PaperDecisionEvent): { applied: boolean } {
  if (state.processedEventIds[ev.eventId] !== undefined) return { applied: false };
  if (ev.decisionKind === 'funding_open') {
    const ref = ev.entryRef;
    if (!ref || typeof ref.notionalUsd !== 'number' || typeof ref.fundingSpread1hPct !== 'number' ||
        typeof ref.feesUsd !== 'number' || typeof ref.adverseDriftFactor !== 'number' || typeof ref.maturityMs !== 'number') {
      throw new Error(`recovery: funding_open event ${ev.eventId} is missing its entryRef parameters (fail-closed)`);
    }
    const exists = state.accounting.openFundingPositions.some((p) => p.id === ev.positionId);
    if (!exists) {
      // R4 §2 (defense in depth): if this position's canonical close is
      // durably recorded, its lifecycle is COMPLETE — a stale open row (e.g.
      // an event ID evicted from the capped dedup map) must never resurrect
      // it: mark processed with NO accounting mutation and NO totals change
      // (the original run already counted this open before it closed).
      if (state.closedCloses[String(ev.positionId)]) {
        state.processedEventIds[ev.eventId] = ev.ts;
        return { applied: true };
      }
      // R4 §2: increments moved INTO the applied branch — the exists-path
      // means this state already reflects the open (its counts were
      // checkpointed with it), so re-incrementing there would double-count.
      // In the uninterrupted run this event was one ingested signal that
      // filled (signals++ + fills++); rebuild exactly once per applied open.
      state.totals.signals++;
      state.totals.fills++;
      const r = tryOpenFundingPosition(
        state.accounting,
        {
          asset: ev.asset,
          notionalUsd: ref.notionalUsd,
          entryFundingSpread1hPct: ref.fundingSpread1hPct,
          maturityMs: ref.maturityMs,
          adverseDriftFactor: ref.adverseDriftFactor,
          // Deterministic asset hash — identical to the original decision.
          reversed: calcFundingReversal(ev.asset),
          feesUsd: ref.feesUsd,
        },
        ev.ts,
      );
      if (!r.ok) {
        throw new Error(`recovery: replay of ${ev.eventId} failed the capital gate (${r.reason}) — fail-closed`);
      }
      validateState(r.state);
      // Restore the opportunity capture so cooldown history survives the crash.
      state.accounting = recordOpportunityCapture(r.state, makeOpportunityKey(ev.asset, ev.longVenue, ev.shortVenue), ev.ts);
    }
    state.processedEventIds[ev.eventId] = ev.ts;
    return { applied: true };
  }
  if (ev.decisionKind === 'funding_close') {
    const positionId = typeof ev.positionId === 'string' && ev.positionId.length > 0 ? ev.positionId : null;
    if (positionId === null) {
      throw new Error(`recovery: funding_close event ${ev.eventId} has no positionId (fail-closed)`);
    }
    const open = state.accounting.openFundingPositions.find((p) => p.id === positionId);
    if (!open) {
      const canonical = state.closedCloses[positionId];
      if (canonical) {
        // R4 §1: a registry hit authorizes ONLY the exact canonical close —
        // never an arbitrary event that happens to carry the same positionId.
        // The record (written by the live close loop or by a reconciled
        // replay, checkpointed atomically with the accounting) independently
        // identifies the close: its deterministic event ID, its decision ts
        // and its full realized exit. Only the EXACT canonical event (e.g.
        // its dedup ID later evicted by the cap) is an idempotent duplicate:
        // marked processed, no accounting mutation, no totals change. Any
        // other event ID, timestamp or realization for a closed position is
        // forged/inconsistent → fail closed, unprocessed, no mutation.
        const exit = ev.exitRef;
        const exact =
          ev.eventId === canonical.eventId &&
          ev.ts === canonical.ts &&
          typeof exit?.pnlUsd === 'number' && Number.isFinite(exit.pnlUsd) &&
          Math.abs(exit.pnlUsd - canonical.pnlUsd) <= 1e-9 &&
          exit.isMature === canonical.isMature &&
          exit.closeReason === canonical.closeReason &&
          typeof exit.holdHours === 'number' && Number.isFinite(exit.holdHours) &&
          Math.abs(exit.holdHours - canonical.holdHours) <= 1e-9 &&
          // R5 §1: the close record is COMPLETE — the event's top-level
          // reason must agree with the canonical close reason too, so a row
          // that keeps the canonical ID/ts/exitRef but carries a different
          // top-level reason is not the canonical close.
          ev.reason === canonical.closeReason;
        if (exact) {
          state.processedEventIds[ev.eventId] = ev.ts;
          return { applied: true };
        }
        throw new Error(`recovery: close event ${ev.eventId} for closed position ${positionId} does not match the canonical close record (id ${canonical.eventId}, ts ${canonical.ts}, pnl ${canonical.pnlUsd}, reason ${canonical.closeReason}) — refusing to authorize a foreign close (fail-closed)`);
      }
      // R4 §1: fail closed — a not-yet-processed close event that references
      // no open position AND has no canonical close record cannot be
      // reconciled (there is nothing to recompute the recorded
      // P&L/maturity/reason against). The only legitimate absent-position
      // cases are the processedEventIds duplicate-skip (checkpointed
      // atomically with the accounting) and the exact canonical-close match
      // above; reaching here means a malformed/forged event, a duplicate
      // close under a different event ID, or an inconsistent
      // checkpoint/ledger pairing — never silently accept it: abort WITHOUT
      // marking the event processed.
      throw new Error(`recovery: close event ${ev.eventId} references position ${positionId} which is not open and has no canonical close record — unreconcilable, refusing to mark processed (fail-closed)`);
    }
    // R2 §1: close EXACTLY the event's referenced position — never other
    // mature positions as a side effect. closeMatureFundingPositions (the
    // LIVE loop) closes every mature position; replaying a single event
    // through it could silently close positions whose close events were
    // lost from a torn append, so those events could never be regenerated.
    // The single-position close keeps every such position OPEN — the live
    // close loop then emits a durable close event for it.
    const r = closeFundingPosition(state.accounting, positionId, ev.ts);
    // Reconcile THIS event's own P&L and metadata — fail-closed. R5 §1: the
    // COMPLETE close record is enforced at the point it is first created:
    // maturity and close reason must be PRESENT and match the recomputed
    // values, the top-level reason must agree with the exit metadata, and
    // hold hours are DERIVED from the open position and the close timestamp
    // and validated against the supplied value (a numeric-but-wrong hold
    // time can no longer be copied into the new canonical record).
    const exit = ev.exitRef;
    if (!exit || typeof exit.pnlUsd !== 'number' || !Number.isFinite(exit.pnlUsd) || Math.abs(r.pnl - exit.pnlUsd) > 1e-9) {
      throw new Error(`recovery: replayed close P&L mismatch for ${positionId}: recomputed ${r.pnl} vs recorded ${exit?.pnlUsd} (fail-closed)`);
    }
    if (typeof exit.isMature !== 'boolean' || exit.isMature !== r.isMature) {
      throw new Error(`recovery: replayed close maturity mismatch for ${positionId}: recomputed ${r.isMature} vs recorded ${exit.isMature} (fail-closed)`);
    }
    if (typeof exit.closeReason !== 'string' || exit.closeReason !== r.closeReason) {
      throw new Error(`recovery: replayed close-reason mismatch for ${positionId}: recomputed ${r.closeReason} vs recorded ${exit.closeReason} (fail-closed)`);
    }
    if (ev.reason !== exit.closeReason) {
      throw new Error(`recovery: replayed close reason disagreement for ${positionId}: top-level reason ${String(ev.reason)} vs exitRef closeReason ${exit.closeReason} (fail-closed)`);
    }
    const derivedHoldHours = (ev.ts - open.openedAt) / 3_600_000;
    if (typeof exit.holdHours !== 'number' || !Number.isFinite(exit.holdHours) || Math.abs(exit.holdHours - derivedHoldHours) > 1e-9) {
      throw new Error(`recovery: replayed close hold-hours mismatch for ${positionId}: derived ${derivedHoldHours} vs recorded ${exit.holdHours} (fail-closed)`);
    }
    validateState(r.state);
    state.accounting = r.state;
    // R4 §1/R5 §1: durably record THIS close as the position's canonical one
    // (event ID + ts + the full realized exit actually computed and
    // validated here — hold hours derived, not copied) and rebuild the
    // fundingClosed total — exactly once, atomically with the accounting
    // this close just mutated.
    state.closedCloses[positionId] = {
      eventId: ev.eventId,
      ts: ev.ts,
      pnlUsd: r.pnl,
      isMature: r.isMature,
      closeReason: r.closeReason,
      holdHours: derivedHoldHours,
    };
    state.totals.fundingClosed++;
    state.processedEventIds[ev.eventId] = ev.ts;
    return { applied: true };
  }
  // signal_only / duplicates / other non-accounting events: just mark processed.
  // R3 §2: totals parity — every decision event corresponds to exactly one
  // signal ingest in the uninterrupted run (signals++ at ingest entry), and
  // its outcome bucket is derivable from the event itself. A duplicate-marker
  // event applied here (its original line absent from the ledger — torn
  // append) maps to the duplicates bucket exactly as the original run did.
  state.totals.signals++;
  if (ev.fillStatus === 'rejected') {
    state.totals.rejected++;
  } else if (typeof ev.reason === 'string' && ev.reason.includes('duplicate_signal')) {
    state.totals.duplicates++;
  } else {
    state.totals.unfilled++;
  }
  state.processedEventIds[ev.eventId] = ev.ts;
  return { applied: true };
}

/**
 * Replay ledger events into a (stale) checkpoint state. R4 §2: ONLY rows
 * beyond the state's `ledgerCursor` are considered — the cursor is the
 * durable boundary of what the checkpoint already reflects, so rows whose
 * dedup IDs were since evicted by PROCESSED_EVENT_CAP can never be
 * re-applied (no double-counted signals, no resurrected positions). Within
 * the replayed window, events already in processedEventIds are skipped —
 * silently when the ID was checkpointed before this pass (the checkpoint's
 * totals already include it), and with a totals rebuild when the ID was
 * created by an earlier line of the SAME window (an in-batch duplicate: in
 * the uninterrupted run that line was one duplicate ingest, so
 * signals/duplicates are rebuilt for it). Torn lines (partial writes from a
 * crash mid-append) are skipped and will be re-created naturally when the
 * underlying signal is re-ingested (its event ID was never checkpointed).
 * Order matters: events are applied in ledger order. Every applied event
 * rebuilds its operational totals exactly once (R3 §2), so a fully
 * recovered state's totals match the uninterrupted run and a second replay
 * is a no-op.
 */
export function recoverFromLedger(state: PaperOpsState, events: PaperDecisionEvent[]): RecoveryReport {
  const report: RecoveryReport = { applied: 0, skippedDuplicates: 0, replayedOpens: 0, replayedCloses: 0, tornLines: 0 };
  // R4 §2: the durable retention boundary — replay starts at the cursor
  // (clamped into range for robustness against a stale value). A NEGATIVE
  // cursor marks a pre-cursor (legacy) checkpoint: full rescan, and the
  // dedup map remains the authority for skip semantics (see below).
  const legacyScan = (state.ledgerCursor ?? 0) < 0;
  const start = Math.min(Math.max(state.ledgerCursor ?? 0, 0), events.length);
  // R3 §2: IDs present BEFORE this pass are already reflected in the
  // checkpoint's totals; IDs first seen during this pass that skip later
  // lines are in-batch duplicates the original run counted.
  const preExisting = new Set(Object.keys(state.processedEventIds));
  for (const ev of events.slice(start)) {
    if (!ev || typeof ev !== 'object' || typeof ev.eventId !== 'string' || typeof ev.ts !== 'number') {
      report.tornLines++;
      continue;
    }
    if (state.processedEventIds[ev.eventId] !== undefined) {
      report.skippedDuplicates++;
      // R5 §2: within a cursor-bounded window EVERY row is beyond the
      // checkpoint's ledgerCursor — the checkpoint does not reflect it — so
      // a duplicate-marker row is a distinct observation the original run
      // counted (signals + duplicates) EVEN when its deterministic ID
      // refers to a signal processed before this pass; the pre-pass ID
      // snapshot must not suppress its counters. (The duplicate ingest path
      // never touches the dedup map, so the map cannot distinguish the
      // checkpointed original from a newly appended duplicate observation —
      // the cursor does.) Only the legacy full rescan (pre-cursor
      // checkpoint, cursor < 0) still trusts the map: there, pre-existing
      // IDs ARE reflected rows and stay silent — their counts are already
      // in the checkpoint's totals.
      const isDuplicateMarker = typeof ev.reason === 'string' && ev.reason.includes('duplicate_signal');
      if (legacyScan ? !preExisting.has(ev.eventId) : (isDuplicateMarker || !preExisting.has(ev.eventId))) {
        state.totals.signals++;
        state.totals.duplicates++;
      }
      continue;
    }
    const r = applyPaperEventToState(state, ev);
    if (r.applied) {
      report.applied++;
      if (ev.decisionKind === 'funding_open') report.replayedOpens++;
      if (ev.decisionKind === 'funding_close') report.replayedCloses++;
    }
  }
  return report;
}
