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

// ─── Strategy allowlist (EM-OPS-003 §1) ───────────────────────────────
/**
 * Machine-checkable disposition of every strategy wired into all-runner.
 * This is the authoritative allowlist behind docs/paper-operations.md;
 * tests assert that non-eligible dispositions can never produce a fill.
 *
 * status:
 *   'paper-eligible'    — may produce simulated fills NOW (complete inputs:
 *                         verified net economics, explicit source freshness,
 *                         execution-aware venue flag, OI depth).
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
    reason: 'Complete simulation inputs: Sharpe-verified netApr (never fabricated; netAprBasis carries the basis), explicit source freshness (sharpeAsOf + freshness label), execution-aware vooiExecutable flag, both-leg OI depth, venue pair and price spread. Maps onto the reused funding-carry accounting (entry 1h spread, adverse drift, fees settled at close).',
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

// ─── Signal classification gates (EM-OPS-003 §2/§6) ───────────────────
/** The exact per-strategy alert-eligibility threshold all-runner applies (E-12). */
export const PERP_MIN_NET_APR = 0.08;
/** Plausibility cap for simulated economics — reuses the APR_MAX bound of the validated APR range (200%/yr). */
export const PAPER_NET_APR_CAP = 2.0;
/** Minimum per-leg open interest for a simulated fill (leg OI must cover the $5k notional ≥200×). */
export const MIN_LEG_OI_USD = 1_000_000;
/** Maximum age of the strategy-provided source timestamp; older data is stale. */
export const PAPER_MAX_SOURCE_AGE_MS = 30 * 60 * 1000;
/** Clock-skew grace for future source timestamps. */
export const PAPER_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Hours per year used to de-annualize a verified net APR into a 1h funding spread. */
export const ANNUALIZATION_HOURS = 24 * 365;

/**
 * The shape the bridge consumes from an eligible strategy alert. Only
 * fields the existing strategies actually emit are read — nothing is
 * synthesized.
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
  vooiExecutable: boolean;
  sharpeAsOf: number | null;
  freshness: 'server-asof' | 'unknown';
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
 * fixed: allowlist → malformed → gross-only → below-alert-floor →
 * implausible → stale/unknown source → depth → execution venue. A signal
 * that fails ANY gate is never simulated; it is recorded with its reason.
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
  // 2. Gross-only gate — gross/indicative economics never produce fills.
  if (a.netApr === null || a.netAprBasis !== 'sharpe-net') {
    return { ok: false, fillStatus: 'unfilled', reason: 'gross_only: no verified net economics (netAprBasis=unavailable)' };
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
  // 6. Depth gate — both legs must have sufficient observed open interest.
  const minOi = Math.min(a.longOiUsd, a.shortOiUsd);
  if (minOi < MIN_LEG_OI_USD) {
    return { ok: false, fillStatus: 'unfilled', reason: `insufficient_oi_depth: min leg OI $${minOi.toFixed(0)} < $${MIN_LEG_OI_USD}` };
  }
  // 7. Execution-venue gate — simulate only venues the strategy marks executable.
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

export interface PaperOpsState {
  /** Reused paper-trader accounting (fees/slippage/funding/P&L/capital). */
  accounting: AccountingState;
  /** eventId → decision ts; restart-surviving dedup (no double accounting). */
  processedEventIds: Record<string, number>;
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
  return { accounting, processedEventIds: {}, totals: emptyTotals() };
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

/** Funding-carry conversion: verified net APR → 1h funding spread (percent). */
export function netAprTo1hSpreadPct(netApr: number): number {
  // netApr is a decimal fraction per year; percent per hour = ×100 / (24×365).
  return (netApr * 100) / ANNUALIZATION_HOURS;
}

export interface IngestResult {
  state: PaperOpsState;
  event: PaperDecisionEvent;
  /** Whether the event mutated accounting (false for dedup/unfilled/rejected). */
  applied: boolean;
}

/**
 * Ingest one eligible-strategy signal: dedup → classify → (fill) apply the
 * REUSED funding-carry accounting. Every outcome produces a decision event.
 * Fail-closed: after any accounting mutation the capital invariant is
 * re-validated; an invalid state aborts before any write.
 */
export function ingestPerpFundingSignal(
  stateIn: PaperOpsState,
  a: PerpFundingSignal,
  now: number,
  opts: { maxFundingPerTick?: number; tickTs?: number } = {},
): IngestResult {
  const state = stateIn;
  state.totals.signals++;
  const eventId = makeDecisionEventId('perp_funding', a);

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
        annualizationNote: `verified netApr ${((a.netApr as number) * 100).toFixed(2)}%/yr → 1h spread via ÷${ANNUALIZATION_HOURS} (24×365); basis=${a.annualizationBasis}`,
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
    return {
      eventId: createHash('sha256').update(`close|${c.positionId}|${now}`).digest('hex').slice(0, 24),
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
  return ingestPerpFundingSignal(state, signal, now);
}

// Re-exported for the runner/tests — the ONLY arb cost helpers the bridge
// supports today (arb fills are wired for future strategy sets; perp_funding
// signals currently take the funding-carry path).
export { calcSlippage, calcFees, MIN_SPREAD_PCT, MIN_ERODED_SPREAD_PCT, ARB_NOTIONAL, MAX_ARBS_PER_SCAN };
export type { FundingPosition, AccountingState };
