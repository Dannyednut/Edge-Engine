/**
 * paper-ops-bridge.test.ts — EM-OPS-003 §6 validation for the paper-operations
 * bridge: allowlist gates, unsupported-fill prevention (stale/incomplete/
 * malformed/gross-only), reused cost-model accounting correctness, restart
 * recovery + event-ingestion idempotency, and blocked suppressed/
 * non-actionable strategies.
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
  createPaperOpsState,
  ingestStrategySignal,
  ingestPerpFundingSignal,
  closeMaturePaperPositions,
  createVooiReadAdapter,
  PAPER_ELIGIBLE_STRATEGIES,
  PAPER_STRATEGY_DISPOSITIONS,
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

/** A fully-eligible perp_funding signal (verified net APR, fresh server-asof, deep, executable). */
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
});

describe('EM-OPS-003 §6 — stale, incomplete, malformed, gross-only signals cannot produce unsupported fills', () => {
  it('gross-only signals (no verified net economics) are unfilled, never simulated', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ netApr: null, netAprBasis: 'unavailable' }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.fillStatus).toBe('unfilled');
    expect(r.event.reason).toContain('gross_only');
    expect(state.accounting.openFundingPositions.length).toBe(0);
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

  it('insufficient leg-OI depth is unfilled (no manufactured fills)', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ shortOiUsd: MIN_LEG_OI_USD - 1 }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('insufficient_oi_depth');
  });

  it('signals not executable via the configured venues are unfilled', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ vooiExecutable: false }), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('not_executable_via_configured_venues');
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

  it('every gate outcome carries provenance (source ts, freshness label, economics basis) on the decision event', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal({ netApr: null, netAprBasis: 'unavailable' }), NOW);
    expect(r.event.sourceTs).toBe(NOW - 60_000);
    expect(r.event.freshness).toBe('server-asof');
    expect(r.event.netAprBasis).toBe('unavailable');
    expect(r.event.strategyId).toBe('perp_funding');
    expect(r.event.ts).toBe(NOW);
  });
});

describe('EM-OPS-003 §6 — fees, slippage, funding, and position accounting (reused cost model)', () => {
  it('a fully-eligible signal produces one simulated funding fill through the REUSED accounting', () => {
    const state = freshState();
    const r = ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    expect(r.applied).toBe(true);
    expect(r.event.fillStatus).toBe('simulated_fill');
    expect(r.event.decisionKind).toBe('funding_open');
    expect(r.event.accountingApplied).toBe(true);
    expect(r.event.positionId).toBe(`fund-${NOW}-BTC`);
    // Entry references record exactly what the decision was priced from.
    const expectedSpread1h = netAprTo1hSpreadPct(0.12); // 0.12 × 100 / 8760
    expect(r.event.entryRef?.fundingSpread1hPct).toBeCloseTo(expectedSpread1h, 12);
    expect(r.event.entryRef?.notionalUsd).toBe(5000);
    expect(r.event.entryRef?.feesUsd).toBeCloseTo(calcFees(5000, DEFAULT_FEE_BPS), 12);
    expect(r.event.entryRef?.annualizationNote).toContain('8760');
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
    ingestPerpFundingSignal(state, eligibleSignal(), NOW);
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
    ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    const c = closeMaturePaperPositions(state, NOW + 6 * 3_600_000); // 6h hold, 24h maturity
    expect(c.events.length).toBe(0);
    expect(state.accounting.openFundingPositions.length).toBe(1);
    expect(state.accounting.fundingPnl).toBe(0);
    expect(state.accounting.feesTotal).toBe(0);
  });

  it('insufficient capital is recorded as unfilled — never manufactured (capital gate)', () => {
    const state = freshState(1000);
    const r = ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    expect(r.applied).toBe(false);
    expect(r.event.reason).toContain('capital_gate');
    expect(state.accounting.openFundingPositions.length).toBe(0);
  });
});

describe('EM-OPS-003 §6 — duplicate processing and restart recovery are idempotent', () => {
  it('the exact same signal (same source observation) is deduped by eventId — one fill only', () => {
    const state = freshState();
    const first = ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    expect(first.applied).toBe(true);
    const second = ingestPerpFundingSignal(state, eligibleSignal(), NOW + 1000);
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
    ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    const later = ingestPerpFundingSignal(state, eligibleSignal({ sharpeAsOf: NOW + 120_000 }), NOW + 120_000);
    expect(later.applied).toBe(false);
    expect(later.event.reason).toContain('opportunity_cooldown');
    expect(state.accounting.openFundingPositions.length).toBe(1);
  });

  it('restart recovery: JSON round-trip of the snapshot preserves dedup and accounting (no double accounting)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    // Simulate a restart: serialize → deserialize → validate (fail-closed path).
    const roundTripped = JSON.parse(JSON.stringify(state)) as PaperOpsState;
    validateState(roundTripped.accounting);
    expect(roundTripped.accounting.openFundingPositions.length).toBe(1);
    // The same signal seen again after restart is still deduped.
    const again = ingestPerpFundingSignal(roundTripped, eligibleSignal(), NOW + 2000);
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

describe('EM-OPS-003 §2/§3 — no unverified yield credits; isolation invariants', () => {
  it('the paper accounting state can never credit passive yield (zero-capital, unverified sources)', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal(), NOW);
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

  it('the read-only VOOI adapter exposes exactly one own property: scanArbitrage', () => {
    const adapter = createVooiReadAdapter({ scanArbitrage: async () => ({ items: [] }) });
    expect(Object.keys(adapter)).toEqual(['scanArbitrage']);
    // And the strategy accepts the narrowed slice — the full client (with
    // order methods) is structurally unnecessary.
    const strategy = new PerpFundingStrategy(
      { crossExchangeFunding: async () => ({}) as never },
      adapter,
      { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] },
    );
    expect(strategy.id).toBe('perp_funding');
  });

  it('the paper summary is a pure projection of the reused accounting', () => {
    const state = freshState();
    ingestPerpFundingSignal(state, eligibleSignal(), NOW);
    const s = paperSummary(state);
    expect(s.totals.fills).toBe(1);
    expect(s.accounting.openFundingPositions).toBe(1);
    expect(s.accounting.pnl.passiveYield).toBe(0);
  });
});
