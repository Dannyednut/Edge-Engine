/**
 * paper-ops-bridge.test.ts — EM-OPS-003 §6 validation for the paper-operations
 * bridge, as corrected by R1:
 *   §1  fill eligibility requires ACTUAL execution evidence (matched VOOI
 *       pair, valid quotes, venue-native depth/slippage inputs, server quote
 *       timestamp) — venue allowlist membership alone, VOOI API failure, and
 *       absent/incomplete matching quotes can never produce fills;
 *   §4  provider-sourced economics stay labeled as such (never "independently
 *       verified"), unresolved assumptions recorded on events;
 *   §2  live-execution env scrub; R1 §3 crash-consistent recovery primitives.
 * Plus the original §6 set: allowlist gates, reused cost-model accounting,
 * restart recovery + ingestion idempotency, blocked suppressed strategies.
 *
 * Fully offline and deterministic: a fixed clock, no network, no daemons.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type PaperOpsState,
  type PerpFundingSignal,
  type VooiExecutionEvidence,
  createPaperOpsState,
  ingestStrategySignal,
  ingestPerpFundingSignal,
  closeMaturePaperPositions,
  createVooiReadAdapter,
  observeProviders,
  applyPaperEventToState,
  recoverFromLedger,
  scrubLiveExecutionEnv,
  PAPER_ELIGIBLE_STRATEGIES,
  PAPER_STRATEGY_DISPOSITIONS,
  PAPER_FILLS_DEFAULT,
  parseFillsEnabled,
  PAPER_LIVE_EXECUTION_ENV_VARS,
  PERP_MIN_NET_APR,
  MIN_LEG_OI_USD,
  PAPER_MAX_SOURCE_AGE_MS,
  netAprTo1hSpreadPct,
  paperSummary,
  makeDecisionEventId,
} from '../src/lib/paper-ops-bridge.js';
import {
  calcFundingReversal,
  calcFees,
  validateState,
  getTotalCapital,
  DEFAULT_FEE_BPS,
  DEFAULT_ADVERSE_DRIFT,
  DEFAULT_FUNDING_MATURITY_MS,
} from '../src/lib/paper-trader-accounting.js';
import { PerpFundingStrategy } from '../src/strategies/perp-funding.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const NOW = 1_700_000_000_000; // fixed deterministic clock (epoch ms)

/** Complete matched-pair execution evidence (all inputs valid and fresh). */
function validEvidence(over: Partial<VooiExecutionEvidence> = {}): VooiExecutionEvidence {
  return {
    matched: true,
    priceSpreadAtSizePct: 0.1,
    longPrice: 60_000.12,
    shortPrice: 59_998.44,
    longVenueOiUsd: 5_000_000,
    shortVenueOiUsd: 4_000_000,
    longSlippagePct: 0.02,
    shortSlippagePct: 0.03,
    quoteAsOf: NOW - 30_000,
    quoteFreshness: 'server-asof',
    ...over,
  };
}

/** A perp_funding signal passing every economics/freshness gate. */
function eligibleSignal(over: Partial<PerpFundingSignal> = {}): PerpFundingSignal {
  return {
    asset: 'BTC',
    longVenue: 'pacifica',
    shortVenue: 'hyperliquid',
    netApr: 0.12,
    netAprBasis: 'sharpe-net',
    annualizationBasis: 'sharpe-row',
    longOiUsd: 5_000_000,
    shortOiUsd: 4_000_000,
    priceSpreadPct: 0.1,
    confidence: 0.9,
    source: 'sharpe+vooi',
    vooiExecutable: true,
    sharpeAsOf: NOW - 60_000,
    freshness: 'server-asof',
    ...over,
  };
}

function freshState(startingCapital = 100_000): PaperOpsState {
  return createPaperOpsState(startingCapital);
}

describe('EM-OPS-003 §1 — strategy allowlist and exclusions', () => {
  it('only perp_funding is paper-eligible; every other disposition is recorded with a reason', () => {
    expect(PAPER_ELIGIBLE_STRATEGIES).toEqual(['perp_funding']);
    // Every wired strategy has an explicit disposition — none left "unknown".
    expect(Object.keys(PAPER_STRATEGY_DISPOSITIONS).length).toBeGreaterThanOrEqual(29);
    for (const [id, d] of Object.entries(PAPER_STRATEGY_DISPOSITIONS)) {
      expect(d.reason.length, `disposition reason for ${id}`).toBeGreaterThan(30);
      expect(['paper-eligible', 'observation-only', 'blocked', 'suppressed']).toContain(d.status);
    }
  });

  it('suppressed and non-actionable strategies are REJECTED at the bridge boundary (never reach accounting)', () => {
    const suppressed = ['pt_khype_yield_arb'];
    const observationOnly = ['cross_dex_arb', 'cexlike_dex_price_arb', 'euler_lending_arb', 'hlp_yield'];
    const blocked = ['dex_cex_flashloan', 'solana_memecoin_arb', 'prediction_arb', 'sports_arb', 'tokenized_equity'];
    for (const id of [...suppressed, ...observationOnly, ...blocked]) {
      const state = freshState();
      const before = state.accounting.capital.available;
      const r = ingestStrategySignal(state, id, eligibleSignal(), NOW);
      expect(r.applied, id).toBe(false);
      expect(r.event.fillStatus, id).toBe('rejected');
      expect(r.event.reason, id).toContain('strategy_not_paper_eligible');
      expect(r.event.reason, id).toContain(PAPER_STRATEGY_DISPOSITIONS[id].status);
      expect(r.event.accountingApplied, id).toBe(false);
      expect(state.accounting.capital.available, id).toBe(before);
      expect(state.accounting.openFundingPositions.length, id).toBe(0);
    }
    // kHYPE suppression stays intact: the suppressed disposition is explicit.
    expect(PAPER_STRATEGY_DISPOSITIONS['pt_khype_yield_arb'].status).toBe('suppressed');
    expect(PAPER_STRATEGY_DISPOSITIONS['pt_khype_yield_arb'].reason).toContain('kHYPE suppression');
  });

  it('an allowlisted-but-unwired strategy is refused fail-closed (no invented ingest path)', () => {
    const state = freshState();
    // Fabricate a hypothetical allowlisted disposition — the live record
    // gate admits it, but no ingest path is wired for it → fail-closed
    // unfilled, never a fill.
    (PAPER_STRATEGY_DISPOSITIONS as Record<string, { status: string; reason: string }>)['hypothetical_future'] = { status: 'paper-eligible', reason: 'test-only placeholder disposition' };
    try {
      const r = ingestStrategySignal(state, 'hypothetical_future', eligibleSignal(), NOW);
      expect(r.applied).toBe(false);
      expect(r.event.fillStatus).toBe('unfilled');
      expect(r.event.reason).toContain('no paper ingest path wired');
      expect(state.accounting.openFundingPositions.length).toBe(0);
    } finally {
      delete (PAPER_STRATEGY_DISPOSITIONS as Record<string, unknown>)['hypothetical_future'];
    }
  });

  it('the perp_funding disposition no longer claims independently verified economics (R1 §4)', () => {
    const reason = PAPER_STRATEGY_DISPOSITIONS['perp_funding'].reason;
    expect(reason).toContain('PROVIDER-SOURCED');
    expect(reason).toContain('not independently corroborated');
    expect(reason.toLowerCase()).not.toContain('sharpe-verified');
    // And the disposition requires matched-pair evidence beyond membership.
    expect(reason).toContain('matched current VOOI pair');
  });
});

describe('R1 §1 — fill eligibility requires actual execution evidence', () => {
  it('REGRESSION (a): a VOOI scan failure (Sharpe-only signal) can never produce a fill', () => {
    const state = freshState();
    // The strategy emits Sharpe-only alerts when the VOOI scan fails: source
    // 'sharpe', vooiExecutable may be true (venue membership), and no VOOI
    // evidence exists.
    const r = ingestPerpFundingSignal(state, eligibleSignal({ source: 'sharpe', priceSpreadPct: 0 }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.fillStatus).toBe('unfilled');
    expect(r.event.reason).toContain('no_execution_evidence');
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.totals.fills).toBe(0);
  });

  it('REGRESSION (b): both venues supported (vooiExecutable=true) but NO matching pair → unfilled', () => {
    const state = freshState();
    // Venue-list membership alone is NOT execution feasibility (R1 §1).
    const r = ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('no_execution_evidence');
    expect(r.event.reason).toContain('not execution feasibility');
    expect(state.accounting.openFundingPositions.length).toBe(0);
  });

  it('REGRESSION (c): a matched pair with missing depth/price inputs → unfilled', () => {
    for (const badEvidence of [
      validEvidence({ longPrice: Number.NaN }),
      validEvidence({ shortPrice: 0 }),
      validEvidence({ shortVenueOiUsd: Number.NaN }),
      validEvidence({ longSlippagePct: -1 }),
      validEvidence({ priceSpreadAtSizePct: Number.NaN }),
    ]) {
      const state = freshState();
      const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: badEvidence }), NOW);
      expect(r.applied).toBe(false);
      expect(r.event.reason).toContain('incomplete_execution_inputs');
      expect(state.accounting.openFundingPositions.length).toBe(0);
    }
  });

  it('quote freshness is never inferred from local scan time: unknown/absent/stale/future quote ts → unfilled', () => {
    for (const [over, needle] of [
      [validEvidence({ quoteAsOf: null, quoteFreshness: 'unknown' }), 'quote_freshness_unknown'],
      [validEvidence({ quoteAsOf: null }), 'quote_freshness_unknown'],
      [validEvidence({ quoteAsOf: NOW - PAPER_MAX_SOURCE_AGE_MS - 1 }), 'stale_quote'],
      [validEvidence({ quoteAsOf: NOW + 10 * 60_000 }), 'quote_ts_in_future'],
    ] as const) {
      const state = freshState();
      const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: over }), NOW);
      expect(r.applied).toBe(false);
      expect(r.event.reason).toContain(needle);
    }
  });

  it('venue-native per-leg depth below the floor → unfilled (aggregate OI is not order-book depth, but both pre-filters apply)', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(
      state,
      eligibleSignal({ vooiExecution: validEvidence({ shortVenueOiUsd: MIN_LEG_OI_USD - 1 }) }),
      NOW,
    );
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('insufficient_venue_depth');
  });

  it('the aggregate Sharpe OI pre-filter still applies AFTER evidence (necessary, not sufficient)', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(
      state,
      eligibleSignal({ shortOiUsd: MIN_LEG_OI_USD - 1, vooiExecution: validEvidence() }),
      NOW,
    );
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('insufficient_oi_depth');
  });

  it('membership gate still refuses non-member venues even with complete evidence', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(
      state,
      eligibleSignal({ vooiExecutable: false, vooiExecution: validEvidence() }),
      NOW,
    );
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('not_executable_via_configured_venues');
  });

  it('only a matched pair with VALID quotes, depth, slippage and server quote ts classifies as fillable', () => {
    // Positive control for the evidence gate: classification passes ONLY
    // when every execution input is present (fills still require the
    // service-level flag — see the fill-mode section).
    const r = ingestPerpFundingSignal(freshState(), eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    expect(r.event.fillStatus).toBe('simulated_fill');
    // And without evidence the same signal never classifies as fillable.
    const r2 = ingestPerpFundingSignal(freshState(), eligibleSignal(), NOW, { fillsEnabled: true });
    expect(r2.event.fillStatus).toBe('unfilled');
    expect(r2.event.reason).toContain('no_execution_evidence');
  });
});

describe('R1 fill mode — observation-only by default (PAPER_FILLS_ENABLED absent)', () => {
  it('PAPER_FILLS_DEFAULT is false and the parse is fail-closed (only literal "1" enables)', () => {
    expect(PAPER_FILLS_DEFAULT).toBe(false);
    expect(parseFillsEnabled(undefined)).toBe(false);
    expect(parseFillsEnabled('')).toBe(false);
    expect(parseFillsEnabled('0')).toBe(false);
    expect(parseFillsEnabled('true')).toBe(false);
    expect(parseFillsEnabled('yes')).toBe(false);
    expect(parseFillsEnabled('1')).toBe(true);
  });

  it('even a fully-evidenced signal is unfilled while fills are disabled — recorded with reason + provenance', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.fillStatus).toBe('unfilled');
    expect(r.event.reason).toContain('fills_disabled');
    expect(r.event.reason).toContain('observation-only');
    // Full provenance is still recorded on the observation event.
    expect(r.event.sourceTs).toBe(NOW - 60_000);
    expect(r.event.freshness).toBe('server-asof');
    expect(r.event.netAprBasis).toBe('sharpe-net');
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.totals.fills).toBe(0);
  });

  it('the allowlist wrapper defaults to observation mode too', () => {
    const state = freshState();
    const r = ingestStrategySignal(state, 'perp_funding', eligibleSignal({ vooiExecution: validEvidence() }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('fills_disabled');
  });

  it('with fills explicitly enabled AND complete evidence, the signal fills through the reused accounting', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    expect(r.applied).toBe(true);
    expect(r.event.fillStatus).toBe('simulated_fill');
    expect(r.event.decisionKind).toBe('funding_open');
    expect(state.accounting.openFundingPositions.length).toBe(1);
    expect(state.accounting.capital.reserved).toBe(5000);
  });
});

describe('EM-OPS-003 §6 (R1-revised) — stale, incomplete, malformed, gross-only signals cannot produce unsupported fills', () => {
  it('gross-only signals (provider net estimate unavailable) are unfilled, never simulated', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ netApr: null, netAprBasis: 'unavailable', vooiExecution: validEvidence() }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.fillStatus).toBe('unfilled');
    expect(r.event.reason).toContain('gross_only');
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(r.event.economicsLabel).toBe('provider-sourced-gross-indicative');
  });

  it('unknown source freshness (no server asOf) is unfilled — data is unverified, never inferred from scan time', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ sharpeAsOf: null, freshness: 'unknown' }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('source_freshness_unknown');
    expect(state.accounting.openFundingPositions.length).toBe(0);
  });

  it('stale source timestamps are unfilled', () => {
    const state = freshState();
    const stale = NOW - PAPER_MAX_SOURCE_AGE_MS - 1;
    const r = ingestPerpFundingSignal(state, eligibleSignal({ sharpeAsOf: stale }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('stale_source');
  });

  it('future source timestamps beyond the clock-skew grace are unfilled', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ sharpeAsOf: NOW + 10 * 60_000 }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('source_ts_in_future');
  });

  it('malformed signals (missing/non-finite fields) are rejected', () => {
    for (const bad of [
      eligibleSignal({ asset: '' }),
      eligibleSignal({ longVenue: '' }),
      eligibleSignal({ longOiUsd: Number.NaN }),
      eligibleSignal({ priceSpreadPct: Number.NaN }),
      eligibleSignal({ confidence: 1.5 }),
      eligibleSignal({ netApr: Number.NaN }),
    ]) {
      const state = freshState();
      const r = ingestPerpFundingSignal(state, bad, NOW);
      expect(r.applied).toBe(false);
      expect(r.event.fillStatus).toBe('rejected');
      expect(r.event.reason).toContain('malformed_signal');
      expect(state.accounting.openFundingPositions.length).toBe(0);
    }
  });

  it('net APR below the strategy alert-eligibility floor (E-12, reused) is unfilled; implausible APR is unfilled', () => {
    const below = freshState();
    const rb = ingestPerpFundingSignal(below, eligibleSignal({ netApr: PERP_MIN_NET_APR - 0.001 }), NOW);
    expect(rb.applied).toBe(false);
    expect(rb.event.reason).toContain('net_apr_below_alert_threshold');

    const implausible = freshState();
    const ri = ingestPerpFundingSignal(implausible, eligibleSignal({ netApr: 2.5 }), NOW);
    expect(ri.applied).toBe(false);
    expect(ri.event.reason).toContain('implausible_net_apr');
  });

  it('every gate outcome carries provenance (source ts, freshness label, economics basis + label) on the decision event', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ netApr: null, netAprBasis: 'unavailable' }), NOW);
    expect(r.event.sourceTs).toBe(NOW - 60_000);
    expect(r.event.freshness).toBe('server-asof');
    expect(r.event.netAprBasis).toBe('unavailable');
    expect(r.event.strategyId).toBe('perp_funding');
    expect(r.event.ts).toBe(NOW);
    // R1 §4: provider-reported vs corroborated stays machine-readable.
    expect(r.event.economicsLabel).toBe('provider-sourced-gross-indicative');
    const r2 = ingestPerpFundingSignal(freshState(), eligibleSignal(), NOW);
    expect(r2.event.economicsLabel).toBe('provider-sourced-fee-adjusted');
  });
});

describe('EM-OPS-003 §6 — fees, slippage, funding, and position accounting (reused cost model; fills enabled)', () => {
  function fillOpts() {
    return { fillsEnabled: true as const };
  }

  it('a fully-evidenced, fills-enabled signal produces one simulated funding fill through the REUSED accounting', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    expect(r.applied).toBe(true);
    expect(r.event.fillStatus).toBe('simulated_fill');
    expect(r.event.decisionKind).toBe('funding_open');
    expect(r.event.accountingApplied).toBe(true);
    expect(r.event.positionId).toBe(`fund-${NOW}-BTC`);
    // Entry references record exactly what the decision was priced from —
    // labeled as a provider-sourced estimate with the UNRESOLVED assumption.
    const expectedSpread1h = netAprTo1hSpreadPct(0.12); // 0.12 × 100 / 8760
    expect(r.event.entryRef?.fundingSpread1hPct).toBeCloseTo(expectedSpread1h, 12);
    expect(r.event.entryRef?.notionalUsd).toBe(5000);
    expect(r.event.entryRef?.feesUsd).toBeCloseTo(calcFees(5000, DEFAULT_FEE_BPS), 12);
    expect(r.event.entryRef?.annualizationNote).toContain('8760');
    expect(r.event.entryRef?.annualizationNote).toContain('UNRESOLVED');
    expect(r.event.entryRef?.annualizationNote).toContain('NOT independently corroborated');
    // Capital: notional reserved, available reduced.
    expect(state.accounting.capital.reserved).toBe(5000);
    expect(state.accounting.capital.available).toBe(95_000);
    expect(state.accounting.openFundingPositions.length).toBe(1);
    expect(state.totals.fills).toBe(1);
    // The position carries the deterministic reversal flag of the reused hash.
    expect(state.accounting.openFundingPositions[0].reversed).toBe(calcFundingReversal('BTC'));
    expect(state.accounting.openFundingPositions[0].adverseDriftFactor).toBe(DEFAULT_ADVERSE_DRIFT);
    expect(state.accounting.openFundingPositions[0].maturityMs).toBe(DEFAULT_FUNDING_MATURITY_MS);
  });

  it('fees are settled at close (not at open) — funding P&L realizes net of fees', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    expect(state.accounting.feesTotal).toBe(0); // nothing settled at open
    const closeAt = NOW + DEFAULT_FUNDING_MATURITY_MS;
    const c = closeMaturePaperPositions(state, closeAt);
    expect(c.events.length).toBe(1);
    const ev = c.events[0];
    expect(ev.decisionKind).toBe('funding_close');
    expect(ev.fillStatus).toBe('simulated_fill');
    expect(ev.exitRef?.isMature).toBe(true);
    expect(ev.exitRef?.closeReason).toBe('maturity_reached');
    expect(ev.exitRef?.holdHours).toBeCloseTo(24, 6);
    // Independent recomputation of the reused model:
    const spread1h = (0.12 * 100) / (24 * 365);
    const effective = spread1h * DEFAULT_ADVERSE_DRIFT * (calcFundingReversal('BTC') ? -1 : 1);
    const expectedGross = 5000 * effective / 100 * 24;
    const expectedNet = expectedGross - calcFees(5000, DEFAULT_FEE_BPS);
    expect(ev.exitRef?.pnlUsd).toBeCloseTo(expectedNet, 9);
    expect(state.accounting.fundingPnl).toBeCloseTo(expectedNet, 9);
    expect(state.accounting.feesTotal).toBeCloseTo(calcFees(5000, DEFAULT_FEE_BPS), 9); // settled at close
    expect(state.accounting.capital.reserved).toBe(0);
    expect(state.accounting.openFundingPositions.length).toBe(0);
    // Capital invariant holds after close.
    validateState(state.accounting);
    expect(getTotalCapital(state.accounting)).toBeCloseTo(100_000 + state.accounting.fundingPnl, 6);
  });

  it('the mature-close loop leaves immature positions open (lifecycle: close only at maturity)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    const c = closeMaturePaperPositions(state, NOW + 6 * 3_600_000); // 6h hold, 24h maturity
    expect(c.events.length).toBe(0);
    expect(state.accounting.openFundingPositions.length).toBe(1);
    expect(state.accounting.fundingPnl).toBe(0);
    expect(state.accounting.feesTotal).toBe(0);
  });

  it('insufficient capital is recorded as unfilled — never manufactured (capital gate)', () => {
    const state = freshState(1000);
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('capital_gate');
    expect(state.accounting.openFundingPositions.length).toBe(0);
  });
});

describe('EM-OPS-003 §6 — duplicate processing and restart recovery are idempotent', () => {
  it('the exact same signal (same source observation) is deduped by eventId — one fill only', () => {
    const state = freshState();
    const first = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    expect(first.applied).toBe(true);
    const second = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW + 1000, { fillsEnabled: true });
    expect(second.applied).toBe(false);
    expect(second.event.reason).toContain('duplicate_signal');
    expect(state.totals.duplicates).toBe(1);
    expect(state.accounting.openFundingPositions.length).toBe(1);
    expect(state.accounting.capital.reserved).toBe(5000);
    // Deterministic event id: same identity → same id.
    expect(makeDecisionEventId('perp_funding', eligibleSignal())).toBe(makeDecisionEventId('perp_funding', eligibleSignal()));
  });

  it('a distinct source observation of the same opportunity is cooldown-gated (no double capture)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    const later = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence(), sharpeAsOf: NOW + 120_000 }), NOW + 120_000, { fillsEnabled: true });
    expect(later.applied).toBe(false);
    expect(later.event.reason).toContain('opportunity_cooldown');
    expect(state.accounting.openFundingPositions.length).toBe(1);
  });

  it('restart recovery: JSON round-trip of the snapshot preserves dedup and accounting (no double accounting)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    // Simulate a restart: serialize → deserialize → validate (fail-closed path).
    const roundTripped = JSON.parse(JSON.stringify(state)) as PaperOpsState;
    validateState(roundTripped.accounting);
    expect(roundTripped.accounting.openFundingPositions.length).toBe(1);
    // The same signal seen again after restart is still deduped.
    const again = ingestPerpFundingSignal(roundTripped, eligibleSignal({ vooiExecution: validEvidence() }), NOW + 2000, { fillsEnabled: true });
    expect(again.applied).toBe(false);
    expect(again.event.reason).toContain('duplicate_signal');
    expect(roundTripped.accounting.openFundingPositions.length).toBe(1);
    // And the position closes exactly once across the restart boundary.
    const c1 = closeMaturePaperPositions(roundTripped, NOW + DEFAULT_FUNDING_MATURITY_MS);
    expect(c1.events.length).toBe(1);
    const c2 = closeMaturePaperPositions(roundTripped, NOW + DEFAULT_FUNDING_MATURITY_MS + 1000);
    expect(c2.events.length).toBe(0);
    expect(roundTripped.accounting.openFundingPositions.length).toBe(0);
  });
});

describe('R1 §3 — crash-consistent recovery primitives (ledger replay)', () => {
  function fillOnce(state: PaperOpsState): PaperDecisionEvent[] {
    const open = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    const close = closeMaturePaperPositions(state, NOW + DEFAULT_FUNDING_MATURITY_MS);
    return [open.event, ...close.events];
  }

  it('recoverFromLedger replays durable events into a stale checkpoint — no loss, no double accounting', () => {
    // Original run: fill at NOW, close at NOW+24h, both appended but the
    // checkpoint never saved (crash between outbox append and snapshot).
    const original = freshState();
    const events = fillOnce(original);
    expect(events.length).toBe(2);
    // Restart: fresh checkpoint (nothing was saved) + durable ledger.
    const recovered = freshState();
    const report = recoverFromLedger(recovered, events);
    expect(report.applied).toBe(2);
    expect(report.replayedOpens).toBe(1);
    expect(report.replayedCloses).toBe(1);
    // Accounting is identical to the original run's final state.
    expect(recovered.accounting.fundingPnl).toBeCloseTo(original.accounting.fundingPnl, 9);
    expect(recovered.accounting.feesTotal).toBeCloseTo(original.accounting.feesTotal, 9);
    expect(recovered.accounting.openFundingPositions.length).toBe(0);
    expect(recovered.totals.fills).toBe(0); // totals are runner counters, not replayed
    validateState(recovered.accounting);
    // Replaying the SAME ledger again is a no-op (idempotent).
    const report2 = recoverFromLedger(recovered, events);
    expect(report2.applied).toBe(0);
    expect(report2.skippedDuplicates).toBe(2);
    expect(recovered.accounting.fundingPnl).toBeCloseTo(original.accounting.fundingPnl, 9);
  });

  it('replaying only the open (close event lost scenario) re-opens deterministically; the position can then close normally', () => {
    const original = freshState();
    const openEvent = ingestPerpFundingSignal(original, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true }).event;
    // Reference: the original lifecycle, closed normally.
    closeMaturePaperPositions(original, NOW + DEFAULT_FUNDING_MATURITY_MS);
    const recovered = freshState();
    recoverFromLedger(recovered, [openEvent]);
    expect(recovered.accounting.openFundingPositions.length).toBe(1);
    expect(recovered.accounting.openFundingPositions[0].id).toBe(`fund-${NOW}-BTC`);
    expect(recovered.accounting.capital.reserved).toBe(5000);
    // Normal lifecycle continues on the recovered state — identical P&L.
    const c = closeMaturePaperPositions(recovered, NOW + DEFAULT_FUNDING_MATURITY_MS);
    expect(c.events.length).toBe(1);
    expect(c.events[0].exitRef?.pnlUsd).toBeCloseTo(original.accounting.fundingPnl, 9);
  });

  it('a replayed close with a recorded-P&L mismatch FAILS CLOSED (never silently accepts)', () => {
    const state = freshState();
    const [openEvent] = [ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true }).event];
    recoverFromLedger(state, [openEvent]);
    const tampered = {
      eventId: 'tampered-close-event',
      ts: NOW + DEFAULT_FUNDING_MATURITY_MS,
      strategyId: 'perp_funding',
      asset: 'BTC',
      longVenue: '',
      shortVenue: '',
      fillStatus: 'simulated_fill' as const,
      decisionKind: 'funding_close' as const,
      accountingApplied: true,
      positionId: `fund-${NOW}-BTC`,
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
      reason: 'maturity_reached',
      exitRef: { pnlUsd: 999_999, isMature: true, closeReason: 'maturity_reached', holdHours: 24 },
    };
    expect(() => recoverFromLedger(state, [tampered])).toThrow(/P&L mismatch/);
    // Fail-closed: the position is still open, nothing was mutated.
    expect(state.accounting.openFundingPositions.length).toBe(1);
  });

  it('a funding_open event missing its entryRef fails closed; torn/non-event lines are skipped and counted', () => {
    const state = freshState();
    const broken = { eventId: 'broken-open', ts: NOW, decisionKind: 'funding_open', positionId: 'fund-1-X' } as unknown as Parameters<typeof recoverFromLedger>[1][number];
    expect(() => recoverFromLedger(state, [broken])).toThrow(/entryRef/);
    const torn = [null, { foo: 1 }, 'string'] as unknown as Parameters<typeof recoverFromLedger>[1];
    const report = recoverFromLedger(freshState(), torn);
    expect(report.tornLines).toBe(3);
    expect(report.applied).toBe(0);
  });

  it('a close event for an already-closed position is idempotent (marked processed, no mutation)', () => {
    const state = freshState();
    const events = fillOnce(state);
    // The state already applied both mutations in-memory; the open's ID is
    // checkpointed by ingest, the close's ID is not (close idempotency comes
    // from the position being gone) — so replay skips the open and applies
    // (marks) the close exactly once, with no accounting change.
    const report = recoverFromLedger(state, events);
    expect(report.applied).toBe(1);
    expect(report.skippedDuplicates).toBe(1);
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.accounting.fundingPnl).not.toBe(0);
  });
});

describe('R1 §2 — live-execution env scrub (config rehydration cannot re-arm the paper runtime)', () => {
  it('scrubLiveExecutionEnv removes order tokens, signer keys and execution flags, with a pattern sweep', () => {
    const env: Record<string, string | undefined> = {
      VOOI_API_TOKEN: 'order-token',
      AGENT_HYPE_PRIVKEY: 'signer',
      AGENT_EVM_PRIVATE_KEY: 'signer2',
      PUMPAPI_PRIVATE_KEY: 'signer3',
      SOLANA_PRIVATE_KEY: 'signer4',
      AUTO_EXECUTE: 'true',
      DRY_RUN: 'true',
      EDGE_EXECUTION_AUTH: 'scope',
      NEW_WALLET_PRIVATE_KEY: 'leak-attempt',
      MY_MNEMONIC: 'leak-attempt-2',
      PAPER_SCAN_INTERVAL_MS: '60000',
      PATH: '/usr/bin',
    };
    const removed = scrubLiveExecutionEnv(env);
    for (const k of ['VOOI_API_TOKEN', 'AGENT_HYPE_PRIVKEY', 'AGENT_EVM_PRIVATE_KEY', 'PUMPAPI_PRIVATE_KEY', 'SOLANA_PRIVATE_KEY', 'AUTO_EXECUTE', 'DRY_RUN', 'EDGE_EXECUTION_AUTH', 'NEW_WALLET_PRIVATE_KEY', 'MY_MNEMONIC']) {
      expect(env[k], k).toBeUndefined();
      expect(removed).toContain(k);
    }
    // Non-execution configuration survives.
    expect(env.PAPER_SCAN_INTERVAL_MS).toBe('60000');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('the TS scrub list and the launcher bash sanitizer cover the SAME canonical variables', () => {
    const launcher = readFileSync(join(ROOT, 'scripts-explore/launch-paper.sh'), 'utf8');
    const m = launcher.match(/PAPER_LIVE_ENV_VARS=\(([\s\S]*?)\n\)/);
    expect(m).toBeTruthy();
    const bashVars = [...m![1].matchAll(/^\s*([A-Z_][A-Z0-9_]*)/gm)].map((x) => x[1]).sort();
    const tsVars = [...PAPER_LIVE_EXECUTION_ENV_VARS].sort();
    expect(bashVars).toEqual(tsVars);
  });
});

describe('R1 §5 — per-provider outcome observation', () => {
  it('observeProviders records actual ok/error outcomes per provider, separately', async () => {
    const okSharpe = { crossExchangeFunding: async () => ({ data: [], meta: { asOf: null } }) };
    const failVooi = { scanArbitrage: async () => { throw new Error('vooi down'); } };
    const { outcomes, sharpe, vooi } = observeProviders(okSharpe, failVooi);
    expect(outcomes.sharpe).toBe('skipped');
    expect(outcomes.vooi).toBe('skipped');
    await sharpe.crossExchangeFunding({});
    await vooi.scanArbitrage().catch(() => undefined);
    expect(outcomes.sharpe).toBe('ok');
    expect(outcomes.vooi).toBe('error');
  });

  it('an unreached provider stays "skipped" (recorded as not-ok, never as healthy)', async () => {
    const failSharpe = { crossExchangeFunding: async () => { throw new Error('sharpe down'); } };
    const okVooi = { scanArbitrage: async () => ({ items: [], total: 0 }) };
    const { outcomes, sharpe } = observeProviders(failSharpe, okVooi);
    await sharpe.crossExchangeFunding({}).catch(() => undefined);
    expect(outcomes.sharpe).toBe('error');
    expect(outcomes.vooi).toBe('skipped');
  });

  it('the read-only VOOI adapter still exposes exactly one own property (safeguard preserved)', () => {
    const adapter = createVooiReadAdapter({ scanArbitrage: async () => ({ items: [], total: 0 }) });
    expect(Object.keys(adapter)).toEqual(['scanArbitrage']);
    const strategy = new PerpFundingStrategy(
      { crossExchangeFunding: async () => ({ data: [], meta: { asOf: null } }) },
      adapter,
      { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] },
    );
    expect(strategy.id).toBe('perp_funding');
  });
});

describe('EM-OPS-003 §2/§3 — no unverified yield credits; isolation invariants', () => {
  it('the paper accounting state can never credit passive yield (zero-capital, unverified sources)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    closeMaturePaperPositions(state, NOW + DEFAULT_FUNDING_MATURITY_MS);
    expect(state.accounting.passiveYieldPnl).toBe(0);
    expect(state.accounting.yields.hlp.capitalUsd).toBe(0);
    expect(state.accounting.yields.khype.capitalUsd).toBe(0);
    expect(state.accounting.yields.hlp.verified).toBe(false);
    expect(state.accounting.yields.khype.verified).toBe(false);
  });

  it('the bridge and runner sources contain no order-placement, signing, or yield-credit symbols', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const sources = [
      join(ROOT, 'packages/scanner/src/lib/paper-ops-bridge.ts'),
      join(ROOT, 'packages/scanner/src/runners/paper-ops.ts'),
    ];
    const forbidden = [
      'placeArbitrageOrder', 'cancelArbitrageOrder', 'createBot',
      'EvmExecutor', 'CexExecutor', 'signTransaction', 'sendTransaction',
      '@edge/pnl', 'PnlDb', 'creditPassiveYield',
    ];
    for (const f of sources) {
      const code = strip(readFileSync(f, 'utf8'));
      for (const tok of forbidden) {
        expect(code.includes(tok), `${f} must not reference ${tok}`).toBe(false);
      }
    }
  });

  it('the runner constructs its VOOI client WITHOUT an order token and never reads cfg.apis.vooi (R1 §2)', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const code = strip(readFileSync(join(ROOT, 'packages/scanner/src/runners/paper-ops.ts'), 'utf8'));
    expect(code.includes('apiToken')).toBe(false);
    expect(code.includes('cfg.apis.vooi')).toBe(false);
    expect(code.includes('new VooiClient({})')).toBe(true);
    // And the runtime preparation scrubs the env AFTER loadConfig.
    expect(code.includes('preparePaperRuntime')).toBe(true);
    expect(code.includes('scrubLiveExecutionEnv')).toBe(true);
  });

  it('the paper summary is a pure projection of the reused accounting', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    const s = paperSummary(state);
    expect(s.totals.fills).toBe(1);
    expect(s.accounting.openFundingPositions).toBe(1);
    expect(s.accounting.pnl.passiveYield).toBe(0);
  });
});
