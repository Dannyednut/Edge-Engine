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
  PAPER_FILLS_AUTHORIZED,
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

/**
 * Test-only fill authorization: exercises the fill path while the bridge
 * constant PAPER_FILLS_AUTHORIZED is false. The deployed runner never passes
 * `authorizeOverrideForTests` (source-scanned), so the service posture stays
 * observation-only; this keeps the gate LOGIC verified for the day the
 * Principal authorizes fills.
 */
function fillOpts() {
  return { fillsEnabled: true as const, authorizeOverrideForTests: true as const };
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
    const r = ingestPerpFundingSignal(freshState(), eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    expect(r.event.fillStatus).toBe('simulated_fill');
    // And without evidence the same signal never classifies as fillable.
    const r2 = ingestPerpFundingSignal(freshState(), eligibleSignal(), NOW, fillOpts());
    expect(r2.event.fillStatus).toBe('unfilled');
    expect(r2.event.reason).toContain('no_execution_evidence');
  });
});

describe('R2 §3 — fills are HARD-DISABLED (no env switch can arm them)', () => {
  it('PAPER_FILLS_AUTHORIZED is the literal false constant (a reviewed code change, not a runtime switch)', () => {
    expect(PAPER_FILLS_AUTHORIZED).toBe(false);
  });

  it('REGRESSION: fillsEnabled=true WITHOUT the test override (any caller/env-supplied switch) is INERT', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, { fillsEnabled: true });
    expect(r.applied).toBe(false);
    expect(r.event.fillStatus).toBe('unfilled');
    expect(r.event.reason).toContain('fills_disabled');
    expect(r.event.reason).toContain('hard-disabled');
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.totals.fills).toBe(0);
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

  it('with the explicit test-only override AND complete evidence, the signal fills through the reused accounting (gate logic stays verified)', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    expect(r.applied).toBe(true);
    expect(r.event.fillStatus).toBe('simulated_fill');
    expect(r.event.decisionKind).toBe('funding_open');
    expect(state.accounting.openFundingPositions.length).toBe(1);
    expect(state.accounting.capital.reserved).toBe(5000);
  });

  it('the runner source contains NO fills env knob (PAPER_FILLS_ENABLED is never consulted)', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const runner = strip(readFileSync(join(ROOT, 'packages/scanner/src/runners/paper-ops.ts'), 'utf8'));
    expect(runner.includes('PAPER_FILLS_ENABLED')).toBe(false);
    expect(runner.includes('parseFillsEnabled')).toBe(false);
    // The real io posture derives from the constant, not the environment.
    expect(runner.includes('fillsEnabled: PAPER_FILLS_AUTHORIZED')).toBe(true);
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

describe('EM-OPS-003 §6 — fees, slippage, funding, and position accounting (reused cost model; test-authorized fills)', () => {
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
    const first = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    expect(first.applied).toBe(true);
    const second = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW + 1000, fillOpts());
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
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    const later = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence(), sharpeAsOf: NOW + 120_000 }), NOW + 120_000, fillOpts());
    expect(later.applied).toBe(false);
    expect(later.event.reason).toContain('opportunity_cooldown');
    expect(state.accounting.openFundingPositions.length).toBe(1);
  });

  it('restart recovery: JSON round-trip of the snapshot preserves dedup and accounting (no double accounting)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    // Simulate a restart: serialize → deserialize → validate (fail-closed path).
    const roundTripped = JSON.parse(JSON.stringify(state)) as PaperOpsState;
    validateState(roundTripped.accounting);
    expect(roundTripped.accounting.openFundingPositions.length).toBe(1);
    // The same signal seen again after restart is still deduped.
    const again = ingestPerpFundingSignal(roundTripped, eligibleSignal({ vooiExecution: validEvidence() }), NOW + 2000, fillOpts());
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
    const open = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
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
    expect(recovered.totals.fills).toBe(1); // R3 §2: totals ARE rebuilt by replay
    expect(recovered.totals.fundingClosed).toBe(1);
    validateState(recovered.accounting);
    // Replaying the SAME ledger again is a no-op (idempotent).
    const report2 = recoverFromLedger(recovered, events);
    expect(report2.applied).toBe(0);
    expect(report2.skippedDuplicates).toBe(2);
    expect(recovered.accounting.fundingPnl).toBeCloseTo(original.accounting.fundingPnl, 9);
  });

  it('replaying only the open (close event lost scenario) re-opens deterministically; the position can then close normally', () => {
    const original = freshState();
    const openEvent = ingestPerpFundingSignal(original, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts()).event;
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

  /** Two simultaneously open positions (BTC + ETH), both mature at T_CLOSE. */
  function twoPositions() {
    const CLOSE_TS = NOW + DEFAULT_FUNDING_MATURITY_MS;
    const mk = (asset: string, price: number) =>
      ingestPerpFundingSignal(
        freshState(),
        eligibleSignal({ asset, vooiExecution: validEvidence({ longPrice: price, shortPrice: price - 1 }) }),
        NOW,
        fillOpts(),
      ).event;
    // Reference run: open both, close both in one live tick (the real loop).
    const ref = freshState();
    const opens = [mk('BTC', 60_000), mk('ETH', 3_000)];
    recoverFromLedger(ref, opens);
    const liveCloses = closeMaturePaperPositions(ref, CLOSE_TS);
    return { CLOSE_TS, opens, liveCloses: liveCloses.events, ref };
  }

  it('R2 REGRESSION: torn ledger with only the FIRST close event → recovery closes EXACTLY that position; the other stays OPEN so its close event regenerates (no lost events)', () => {
    const { CLOSE_TS, opens, liveCloses, ref } = twoPositions();
    expect(liveCloses.length).toBe(2);
    // Torn append: only the first close line made it to the ledger.
    const tornLedger = [...opens, liveCloses[0]];
    const recovered = freshState();
    const report = recoverFromLedger(recovered, tornLedger);
    expect(report.applied).toBe(3);
    // Exactly ONE position was closed by replay — its own, with reconciliation.
    expect(recovered.accounting.openFundingPositions.length).toBe(1);
    expect(recovered.accounting.openFundingPositions[0].id).toBe(liveCloses[1].positionId);
    const closedPnl = recovered.accounting.fundingPnl;
    expect(closedPnl).toBeCloseTo(liveCloses[0].exitRef?.pnlUsd ?? Number.NaN, 9);
    // The live close loop regenerates the missing close event — P&L matches
    // the reference run exactly (no economics drift from the crash).
    const regenerated = closeMaturePaperPositions(recovered, CLOSE_TS);
    expect(regenerated.events.length).toBe(1);
    expect(regenerated.events[0].positionId).toBe(liveCloses[1].positionId);
    expect(regenerated.events[0].exitRef?.pnlUsd).toBeCloseTo(liveCloses[1].exitRef?.pnlUsd ?? Number.NaN, 9);
    // Final state matches the uninterrupted reference run.
    expect(recovered.accounting.openFundingPositions.length).toBe(0);
    expect(recovered.accounting.fundingPnl).toBeCloseTo(ref.accounting.fundingPnl, 9);
    expect(recovered.accounting.feesTotal).toBeCloseTo(ref.accounting.feesTotal, 9);
    validateState(recovered.accounting);
    // R3 §2: totals parity after the regenerated close — the recovered run's
    // operational totals match the uninterrupted reference exactly.
    expect(recovered.totals).toEqual(ref.totals);
    expect(recovered.totals.fills).toBe(2);
    expect(recovered.totals.fundingClosed).toBe(2);
  });

  it('R2: with the FULL ledger present, EVERY close event is reconciled (no skip-without-check)', () => {
    const { CLOSE_TS, opens, liveCloses, ref } = twoPositions();
    const fullLedger = [...opens, ...liveCloses];
    const recovered = freshState();
    const report = recoverFromLedger(recovered, fullLedger);
    expect(report.applied).toBe(4);
    expect(report.replayedOpens).toBe(2);
    expect(report.replayedCloses).toBe(2);
    // Both positions closed; combined P&L identical to the live run.
    expect(recovered.accounting.openFundingPositions.length).toBe(0);
    const closed1 = liveCloses[0].exitRef?.pnlUsd ?? 0;
    const closed2 = liveCloses[1].exitRef?.pnlUsd ?? 0;
    expect(recovered.accounting.fundingPnl).toBeCloseTo(closed1 + closed2, 9);
    // R3 §2: totals parity with the uninterrupted reference run.
    expect(recovered.totals).toEqual(ref.totals);
    void CLOSE_TS;
  });

  it('R2: a TAMPERED SECOND close event now FAILS CLOSED too (previously it was skipped without checking)', () => {
    const { CLOSE_TS, opens, liveCloses } = twoPositions();
    const secondTampered = {
      ...liveCloses[1],
      exitRef: { ...(liveCloses[1].exitRef as { pnlUsd: number; isMature: boolean; closeReason: string; holdHours: number }), pnlUsd: 999_999 },
    };
    const recovered = freshState();
    recoverFromLedger(recovered, [...opens, liveCloses[0]]);
    expect(() => recoverFromLedger(recovered, [secondTampered])).toThrow(/P&L mismatch/);
    // Fail-closed: the tampered event left the position open.
    expect(recovered.accounting.openFundingPositions.length).toBe(1);
    expect(recovered.accounting.openFundingPositions[0].id).toBe(liveCloses[1].positionId);
    void CLOSE_TS;
  });

  it('a replayed close with a recorded-P&L mismatch FAILS CLOSED (never silently accepts)', () => {
    const state = freshState();
    const [openEvent] = [ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts()).event];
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

  it('R3: a CHECKPOINTED close (both event IDs in processedEventIds) replays as silent duplicates — no mutation, no totals change', () => {
    const state = freshState();
    const events = fillOnce(state);
    // fillOnce applied both mutations in-memory; the close loop now ALSO
    // marks the close event ID (R3 §1), so the pre-tick replay — which is
    // what happens after a checkpoint-authoritative restart — skips BOTH
    // silently and leaves accounting and totals untouched.
    const totalsBefore = { ...state.totals };
    const report = recoverFromLedger(state, events);
    expect(report.applied).toBe(0);
    expect(report.skippedDuplicates).toBe(2);
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.accounting.fundingPnl).not.toBe(0);
    expect(state.totals).toEqual(totalsBefore);
  });

  it('R4 §1: the EXACT canonical close (dedup ID evicted) is idempotent — marked processed, no mutation, no totals change', () => {
    const state = freshState();
    const events = fillOnce(state);
    const closeEvent = events[1];
    // The live close loop durably recorded the CANONICAL close (event ID +
    // ts + full realized exit); simulate dedup-map eviction of its ID while
    // the ledger row and the registry record remain.
    const canonical = state.closedCloses[closeEvent.positionId as string];
    expect(canonical).toBeDefined();
    expect(canonical.eventId).toBe(closeEvent.eventId);
    expect(canonical.pnlUsd).toBeCloseTo(closeEvent.exitRef?.pnlUsd ?? 0, 9);
    delete state.processedEventIds[closeEvent.eventId];
    const totalsBefore = { ...state.totals };
    const report = recoverFromLedger(state, [closeEvent]);
    // Exact canonical duplicate: marked processed, no accounting mutation,
    // no totals change (the original close counted).
    expect(report.applied).toBe(1);
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.accounting.fundingPnl).not.toBe(0);
    expect(state.totals).toEqual(totalsBefore);
  });

  it('R4 §1 REGRESSION: a foreign close for a CLOSED position (different ID / altered ts / altered P&L / altered reason) FAILS CLOSED — never marked processed', () => {
    // A legitimately closed position; its dedup ID evicted, registry retained.
    const state = freshState();
    const events = fillOnce(state);
    const canonicalEvent = events[1];
    const positionId = canonicalEvent.positionId as string;
    delete state.processedEventIds[canonicalEvent.eventId];
    const before = { totals: { ...state.totals }, pnl: state.accounting.fundingPnl };
    const base = {
      strategyId: 'perp_funding',
      asset: 'BTC',
      longVenue: '',
      shortVenue: '',
      fillStatus: 'simulated_fill' as const,
      decisionKind: 'funding_close' as const,
      accountingApplied: true,
      positionId,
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
    };
    const exit = canonicalEvent.exitRef as { pnlUsd: number; isMature: boolean; closeReason: string; holdHours: number };
    // (a) different event ID, otherwise identical → NOT the canonical close.
    const foreignId = { ...base, eventId: 'foreign-close-id', ts: canonicalEvent.ts, reason: exit.closeReason, exitRef: { ...exit } };
    expect(() => recoverFromLedger(state, [foreignId])).toThrow(/does not match the canonical close record/);
    // (b) same event ID but altered timestamp.
    const alteredTs = { ...base, eventId: canonicalEvent.eventId, ts: canonicalEvent.ts + 1, reason: exit.closeReason, exitRef: { ...exit } };
    expect(() => recoverFromLedger(state, [alteredTs])).toThrow(/does not match the canonical close record/);
    // (c) same event ID and ts but forged P&L.
    const alteredPnl = { ...base, eventId: canonicalEvent.eventId, ts: canonicalEvent.ts, reason: exit.closeReason, exitRef: { ...exit, pnlUsd: exit.pnlUsd + 500 } };
    expect(() => recoverFromLedger(state, [alteredPnl])).toThrow(/does not match the canonical close record/);
    // (d) same event ID, ts and P&L but altered close reason.
    const alteredReason = { ...base, eventId: canonicalEvent.eventId, ts: canonicalEvent.ts, reason: 'manually_closed', exitRef: { ...exit, closeReason: 'manually_closed' } };
    expect(() => recoverFromLedger(state, [alteredReason])).toThrow(/does not match the canonical close record/);
    // EVERY variant: unprocessed, no mutation, no totals change.
    expect(state.processedEventIds['foreign-close-id']).toBeUndefined();
    expect(state.processedEventIds[canonicalEvent.eventId]).toBeUndefined();
    expect(state.totals).toEqual(before.totals);
    expect(state.accounting.fundingPnl).toBe(before.pnl);
    expect(state.accounting.openFundingPositions.length).toBe(0);
  });

  it('R4 REGRESSION: an absent-position close with a FORGED P&L (no canonical record at all) FAILS CLOSED — never marked processed', () => {
    const state = freshState(); // nothing open, empty registry
    const forged = {
      eventId: 'forged-absent-close',
      ts: NOW + DEFAULT_FUNDING_MATURITY_MS,
      strategyId: 'perp_funding',
      asset: 'ETH',
      longVenue: '',
      shortVenue: '',
      fillStatus: 'simulated_fill' as const,
      decisionKind: 'funding_close' as const,
      accountingApplied: true,
      positionId: `fund-${NOW}-ETH`,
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
    expect(() => recoverFromLedger(state, [forged])).toThrow(/not open and has no canonical close record/);
    // The forged event was NEVER marked processed and mutated nothing.
    expect(state.processedEventIds['forged-absent-close']).toBeUndefined();
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.totals.fundingClosed).toBe(0);
    expect(state.totals.fills).toBe(0);
    // A duplicate close for a closed position whose registry record was
    // stripped fails closed the same way.
    const state2 = freshState();
    const events2 = fillOnce(state2);
    delete state2.closedCloses[events2[1].positionId as string]; // strip the record
    delete state2.processedEventIds[events2[1].eventId]; // and the dedup ID
    expect(() => recoverFromLedger(state2, [events2[1]])).toThrow(/not open and has no canonical close record/);
  });

  it('R4 §2 REGRESSION: retention boundary — evicted dedup IDs cannot re-apply still-present ledger rows (open/close lifecycle + signal-only row)', () => {
    const ref = freshState();
    // Full lifecycle built through the REAL ingest path: a fill, a
    // signal-only unfilled observation, then the maturity close.
    const fillSig = eligibleSignal({ vooiExecution: validEvidence() });
    const e1 = ingestPerpFundingSignal(ref, fillSig, NOW, fillOpts()).event;
    const e2 = ingestPerpFundingSignal(ref, eligibleSignal({ asset: 'ETH', netApr: 0.05, priceSpreadPct: 0.02, longOiUsd: 900_000, shortOiUsd: 800_000, sharpeAsOf: NOW - 30_000 }), NOW + 1_000).event;
    expect(e2.decisionKind).toBe('signal_only');
    const closes = closeMaturePaperPositions(ref, NOW + DEFAULT_FUNDING_MATURITY_MS).events;
    const ledger = [e1, e2, ...closes];

    // A checkpoint that already reflects EVERY row (cursor = ledger length)
    // but whose dedup IDs have since been evicted by the retention cap —
    // the historical rows are still present in the append-only ledger.
    const ckpt = freshState();
    recoverFromLedger(ckpt, ledger);
    ckpt.ledgerCursor = ledger.length;
    for (const id of Object.keys(ckpt.processedEventIds)) delete ckpt.processedEventIds[id];
    const before = { totals: { ...ckpt.totals }, pnl: ckpt.accounting.fundingPnl, fees: ckpt.accounting.feesTotal, open: ckpt.accounting.openFundingPositions.length };

    // Replay the ENTIRE ledger: the cursor fences it — nothing re-applies.
    const report = recoverFromLedger(ckpt, ledger);
    expect(report.applied).toBe(0);
    expect(ckpt.totals).toEqual(before.totals); // no double-counted signal
    expect(ckpt.accounting.fundingPnl).toBe(before.pnl); // no duplicated P&L
    expect(ckpt.accounting.feesTotal).toBe(before.fees);
    expect(ckpt.accounting.openFundingPositions.length).toBe(before.open); // no phantom reopen
    // ...and the checkpoint still matches the uninterrupted reference run.
    expect(ckpt.totals).toEqual(ref.totals);
    expect(ckpt.accounting.fundingPnl).toBeCloseTo(ref.accounting.fundingPnl, 9);
    void e1;
  });

  it('R4 §2: the crash window replays exactly the rows beyond the cursor — nothing older, parity with the uninterrupted run', () => {
    const ref = freshState();
    const fillSig = eligibleSignal({ vooiExecution: validEvidence() });
    const e1 = ingestPerpFundingSignal(ref, fillSig, NOW, fillOpts()).event;
    const e2 = ingestPerpFundingSignal(ref, eligibleSignal({ asset: 'ETH', netApr: 0.05, priceSpreadPct: 0.02, longOiUsd: 900_000, shortOiUsd: 800_000, sharpeAsOf: NOW - 30_000 }), NOW + 1_000).event;
    const closes = closeMaturePaperPositions(ref, NOW + DEFAULT_FUNDING_MATURITY_MS).events;
    const ledger = [e1, e2, ...closes];

    // Checkpoint reflects only the first row (the open) — the last two rows
    // were appended after the save (crash window), cursor = 1.
    const ckpt = freshState();
    recoverFromLedger(ckpt, [e1]);
    ckpt.ledgerCursor = 1;
    const midTotals = { ...ckpt.totals };
    const report = recoverFromLedger(ckpt, ledger);
    expect(report.applied).toBe(2); // exactly rows 1..2
    expect(ckpt.totals.fills).toBe(midTotals.fills); // the open was NOT re-applied
    expect(ckpt.totals.signals).toBe(midTotals.signals + 1); // only the signal-only row
    expect(ckpt.accounting.openFundingPositions.length).toBe(0); // closed exactly once
    expect(ckpt.totals.fundingClosed).toBe(1);
    // Full parity with the uninterrupted reference run.
    expect(ckpt.totals).toEqual(ref.totals);
    expect(ckpt.accounting.fundingPnl).toBeCloseTo(ref.accounting.fundingPnl, 9);
    expect(ckpt.accounting.feesTotal).toBeCloseTo(ref.accounting.feesTotal, 9);
    // A further replay is a no-op (all rows now checkpointed).
    const report2 = recoverFromLedger(ckpt, ledger);
    expect(report2.applied).toBe(0);
    expect(ckpt.totals).toEqual(ref.totals);
  });

  it('R4 §2: a stale funding_open row can never reopen a position whose canonical close is durably recorded', () => {
    const state = freshState();
    const events = fillOnce(state); // open + close applied; canonical recorded
    const openEvent = events[0];
    expect(state.closedCloses[openEvent.positionId as string]).toBeDefined();
    delete state.processedEventIds[openEvent.eventId]; // evict the open's dedup ID
    const totalsBefore = { ...state.totals };
    const report = recoverFromLedger(state, [openEvent]);
    // Marked processed (lifecycle complete) but NO reopen and NO recount.
    expect(report.applied).toBe(1);
    expect(state.accounting.openFundingPositions.length).toBe(0);
    expect(state.totals).toEqual(totalsBefore);
    expect(state.accounting.fundingPnl).not.toBe(0);
  });

  it('R5 §1a REGRESSION: the canonical close with ONLY the top-level reason altered FAILS CLOSED — the exact match covers ev.reason', () => {
    const state = freshState();
    const events = fillOnce(state);
    const canonicalEvent = events[1];
    delete state.processedEventIds[canonicalEvent.eventId]; // evict the dedup ID
    const before = { totals: { ...state.totals }, pnl: state.accounting.fundingPnl };
    // Canonical ID, ts and exitRef all unchanged — only `reason` differs.
    const reasonOnly = { ...canonicalEvent, reason: 'tampered_reason' };
    expect(() => recoverFromLedger(state, [reasonOnly])).toThrow(/does not match the canonical close record/);
    expect(state.processedEventIds[canonicalEvent.eventId]).toBeUndefined();
    expect(state.totals).toEqual(before.totals);
    expect(state.accounting.fundingPnl).toBe(before.pnl);
    expect(state.accounting.openFundingPositions.length).toBe(0);
  });

  it('R5 §1b REGRESSION: an open-position close replay with missing maturity/reason metadata FAILS CLOSED — the record is created complete or not at all', () => {
    const events = fillOnce(freshState());
    const [openEvent, closeEvent] = events;
    const exit = closeEvent.exitRef as { pnlUsd: number; isMature: boolean; closeReason: string; holdHours: number };
    const build = (over: Record<string, unknown>, reason = closeEvent.reason) => ({
      ...closeEvent,
      reason,
      exitRef: { pnlUsd: exit.pnlUsd, isMature: exit.isMature, closeReason: exit.closeReason, holdHours: exit.holdHours, ...over },
    });
    const replay = (ev: Record<string, unknown>) => {
      // Checkpoint with the position OPEN and the close not yet processed.
      const ckpt = freshState();
      recoverFromLedger(ckpt, [openEvent]);
      const totalsBefore = { ...ckpt.totals };
      expect(() => recoverFromLedger(ckpt, [ev as never])).toThrow();
      // Unprocessed, position still open, accounting/totals untouched.
      expect(ckpt.processedEventIds[closeEvent.eventId]).toBeUndefined();
      expect(ckpt.accounting.openFundingPositions.length).toBe(1);
      expect(ckpt.totals.fundingClosed).toBe(0);
      expect(ckpt.totals).toEqual(totalsBefore);
      expect(ckpt.closedCloses[closeEvent.positionId as string]).toBeUndefined();
    };
    replay(build({ isMature: undefined })); // maturity metadata missing
    replay(build({ closeReason: undefined })); // close-reason metadata missing
    replay(build({ holdHours: undefined })); // hold-time metadata missing
    replay(build({}, 'tampered_reason')); // top-level reason disagrees with exitRef
  });

  it('R5 §1c REGRESSION: a replayed close with FORGED holdHours FAILS CLOSED — hold time is derived from the open position and close ts', () => {
    const events = fillOnce(freshState());
    const [openEvent, closeEvent] = events;
    const exit = closeEvent.exitRef as { pnlUsd: number; isMature: boolean; closeReason: string; holdHours: number };
    const forged = {
      ...closeEvent,
      exitRef: { ...exit, holdHours: exit.holdHours + 5 },
    };
    const ckpt = freshState();
    recoverFromLedger(ckpt, [openEvent]);
    const totalsBefore = { ...ckpt.totals };
    expect(() => recoverFromLedger(ckpt, [forged])).toThrow(/hold-hours mismatch/);
    expect(ckpt.processedEventIds[closeEvent.eventId]).toBeUndefined();
    expect(ckpt.accounting.openFundingPositions.length).toBe(1);
    expect(ckpt.totals).toEqual(totalsBefore);
    expect(ckpt.closedCloses[closeEvent.positionId as string]).toBeUndefined();
    // The derived value the live loop recorded replays cleanly (idempotent
    // canonical path still works with the complete, consistent metadata).
    const ckpt2 = freshState();
    recoverFromLedger(ckpt2, [openEvent]);
    const ok = recoverFromLedger(ckpt2, [closeEvent]);
    expect(ok.applied).toBe(1);
    expect(ckpt2.accounting.openFundingPositions.length).toBe(0);
    expect(ckpt2.closedCloses[closeEvent.positionId as string]?.holdHours).toBeCloseTo(exit.holdHours, 9);
  });

  it('R5 §2 REGRESSION: a duplicate-marker row in the uncheckpointed tail rebuilds signals+duplicates even though its ID is pre-existing', () => {
    const fillSig = eligibleSignal({ vooiExecution: validEvidence() });
    // Checkpoint: reflects ONLY the original fill (row 0), cursor = 1.
    const ckpt = freshState();
    const e1 = ingestPerpFundingSignal(ckpt, fillSig, NOW, fillOpts()).event;
    ckpt.ledgerCursor = 1;
    // Uninterrupted reference: tick 2 observes the SAME signal → the dup
    // ingest increments signals+duplicates in memory and appends a
    // duplicate-marker row (same eventId, later ts) — then the save crashes.
    const ref = freshState();
    ingestPerpFundingSignal(ref, fillSig, NOW, fillOpts());
    const dup = ingestPerpFundingSignal(ref, fillSig, NOW + 1_000, fillOpts()).event;
    expect(dup.eventId).toBe(e1.eventId);
    expect(dup.decisionKind).toBe('signal_only');
    expect(dup.reason).toContain('duplicate_signal');
    const uninterruptedTotals = { ...ref.totals };
    expect(uninterruptedTotals).toEqual({ signals: 2, fills: 1, unfilled: 0, rejected: 0, duplicates: 1, fundingClosed: 0 });
    // Restart: the checkpoint predates the dup observation (signals=1).
    const recovered = freshState();
    recoverFromLedger(recovered, [e1]); // rebuild the checkpointed open
    recovered.ledgerCursor = 1;
    const report = recoverFromLedger(recovered, [e1, dup]);
    // The dup row is beyond the cursor; its ID is pre-existing (the
    // original fill) — the window rule rebuilds its counters anyway.
    expect(report.applied).toBe(0);
    expect(report.skippedDuplicates).toBe(1);
    expect(recovered.totals).toEqual(uninterruptedTotals);
    // Protocol-conformant second pass (the recovery save advanced the
    // cursor): consumed nothing, counters stable — no repeated replay.
    recovered.ledgerCursor = 2;
    const report2 = recoverFromLedger(recovered, [e1, dup]);
    expect(report2.applied).toBe(0);
    expect(report2.skippedDuplicates).toBe(0);
    expect(recovered.totals).toEqual(uninterruptedTotals);
  });

  it('R5 §2: the legacy full rescan (pre-cursor checkpoint, cursor < 0) keeps map-authoritative silence for checkpointed duplicate rows', () => {
    // A pre-R4 checkpoint: the dedup map retains every ID (the duplicate
    // observation shares the original's ID) and its totals ALREADY include
    // the checkpointed duplicate — the map is the skip authority there.
    const legacy = freshState();
    const fillSig = eligibleSignal({ vooiExecution: validEvidence() });
    const e1 = ingestPerpFundingSignal(legacy, fillSig, NOW, fillOpts()).event;
    const dup = ingestPerpFundingSignal(legacy, fillSig, NOW + 1_000, fillOpts()).event;
    const closes = closeMaturePaperPositions(legacy, NOW + DEFAULT_FUNDING_MATURITY_MS).events;
    legacy.ledgerCursor = -1; // legacy sentinel: pre-cursor checkpoint
    const before = { ...legacy.totals };
    const report = recoverFromLedger(legacy, [e1, dup, ...closes]);
    expect(report.applied).toBe(0);
    expect(legacy.totals).toEqual(before); // nothing rebuilt, nothing applied
    expect(legacy.accounting.openFundingPositions.length).toBe(0);
  });

  it('R3 §2: full-ledger recovery rebuilds ALL operational totals to parity with the uninterrupted run; a second replay is a no-op', () => {
    const ref = freshState();
    // 1. a fill (signals++, fills++)
    const fillSig = eligibleSignal({ vooiExecution: validEvidence() });
    const e1 = ingestPerpFundingSignal(ref, fillSig, NOW, fillOpts()).event;
    // 2. an unfilled observation (signals++, unfilled++) — distinct identity
    const e2 = ingestPerpFundingSignal(ref, eligibleSignal({ asset: 'ETH', netApr: 0.05, priceSpreadPct: 0.02, longOiUsd: 900_000, shortOiUsd: 800_000, sharpeAsOf: NOW - 30_000 }), NOW + 1_000).event;
    expect(e2.decisionKind).toBe('signal_only');
    // 3. a rejected suppressed strategy (signals++, rejected++)
    const e3 = ingestStrategySignal(ref, 'pt_khype_yield_arb', eligibleSignal({ asset: 'SOL', netApr: 0.2, priceSpreadPct: 0.3, longOiUsd: 700_000, shortOiUsd: 600_000, sharpeAsOf: NOW - 45_000 }), NOW + 2_000).event;
    expect(e3.fillStatus).toBe('rejected');
    // 4. a duplicate re-ingest of signal 1 (signals++, duplicates++) — same
    //    content → same eventId → a second ledger line with that ID.
    const e4 = ingestPerpFundingSignal(ref, fillSig, NOW + 3_000, fillOpts()).event;
    expect(e4.eventId).toBe(e1.eventId);
    // 5. close the position (fundingClosed++)
    const closes = closeMaturePaperPositions(ref, NOW + DEFAULT_FUNDING_MATURITY_MS).events;
    const ledger = [e1, e2, e3, e4, ...closes];

    const rec = freshState();
    const report = recoverFromLedger(rec, ledger);
    // open + unfilled + rejected + close applied; the duplicate line skipped
    // as an IN-BATCH duplicate (its totals rebuilt via the skip path).
    expect(report.applied).toBe(4);
    expect(report.skippedDuplicates).toBe(1);
    // Full totals parity with the uninterrupted run.
    expect(rec.totals).toEqual(ref.totals);
    expect(ref.totals).toEqual({ signals: 4, fills: 1, unfilled: 1, rejected: 1, duplicates: 1, fundingClosed: 1 });
    // Accounting parity too.
    expect(rec.accounting.fundingPnl).toBeCloseTo(ref.accounting.fundingPnl, 9);
    expect(rec.accounting.feesTotal).toBeCloseTo(ref.accounting.feesTotal, 9);
    expect(rec.accounting.openFundingPositions.length).toBe(0);
    // R3 §2/R5 §2: a SECOND replay is a no-op once the consumed boundary has
    // been persisted — the runner saves the rebuilt totals and the advanced
    // cursor atomically (recovery save, R5 §2), so the next pass consumes
    // nothing. (Re-consuming a window WITHOUT advancing the cursor is a
    // rollback and legitimately rebuilds the duplicate observation again.)
    rec.ledgerCursor = ledger.length;
    const totalsAfterFirst = { ...rec.totals };
    const report2 = recoverFromLedger(rec, ledger);
    expect(report2.applied).toBe(0);
    expect(report2.skippedDuplicates).toBe(0);
    expect(rec.totals).toEqual(totalsAfterFirst);
  });
});

describe('R1 §2 / R2 §3+§4 — live-execution env scrub (config rehydration cannot re-arm the paper runtime)', () => {
  it('scrubLiveExecutionEnv removes order tokens, signer keys, wallet keys and execution flags, with a pattern sweep', () => {
    const env: Record<string, string | undefined> = {
      VOOI_API_TOKEN: 'order-token',
      AGENT_HYPE_PRIVKEY: 'signer',
      AGENT_EVM_PRIVATE_KEY: 'signer2',
      PUMPAPI_PRIVATE_KEY: 'signer3',
      SOLANA_PRIVATE_KEY: 'signer4',
      POLYMARKET_WALLET_PK: 'polymarket-wallet',
      AUTO_EXECUTE: 'true',
      DRY_RUN: 'true',
      EDGE_EXECUTION_AUTH: 'scope',
      PAPER_FILLS_ENABLED: '1',
      NEW_WALLET_PRIVATE_KEY: 'leak-attempt',
      MY_MNEMONIC: 'leak-attempt-2',
      PAPER_SCAN_INTERVAL_MS: '60000',
      PATH: '/usr/bin',
    };
    const removed = scrubLiveExecutionEnv(env);
    for (const k of ['VOOI_API_TOKEN', 'AGENT_HYPE_PRIVKEY', 'AGENT_EVM_PRIVATE_KEY', 'PUMPAPI_PRIVATE_KEY', 'SOLANA_PRIVATE_KEY', 'POLYMARKET_WALLET_PK', 'AUTO_EXECUTE', 'DRY_RUN', 'EDGE_EXECUTION_AUTH', 'PAPER_FILLS_ENABLED', 'NEW_WALLET_PRIVATE_KEY', 'MY_MNEMONIC']) {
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
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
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
    ingestPerpFundingSignal(state, eligibleSignal({ vooiExecution: validEvidence() }), NOW, fillOpts());
    const s = paperSummary(state);
    expect(s.totals.fills).toBe(1);
    expect(s.accounting.openFundingPositions).toBe(1);
    expect(s.accounting.pnl.passiveYield).toBe(0);
  });
});
