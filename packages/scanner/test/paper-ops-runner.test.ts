/**
 * paper-ops-runner.test.ts — EM-OPS-003-R1 §3/§5 validation at the tick level:
 * actual per-provider health recording (Sharpe vs VOOI recorded separately,
 * never inferred from tick success), the crash-consistent append-first
 * persistence protocol (crash injection at every persistence boundary), and
 * the observation-mode default.
 *
 * Fully offline: in-memory I/O stubs; provider stubs via the bridge's
 * observeProviders wrappers (including the REAL strategy for the health
 * paths). No network, no daemons, no filesystem.
 */
import { describe, it, expect } from 'vitest';
import {
  type PaperOpsState,
  type PaperDecisionEvent,
  type ProviderOutcomes,
  type VooiExecutionEvidence,
  createPaperOpsState,
  observeProviders,
  recoverFromLedger,
  PAPER_FILLS_AUTHORIZED,
} from '../src/lib/paper-ops-bridge.js';
import type { PerpFundingSignal } from '../src/lib/paper-ops-bridge.js';
import { PerpFundingStrategy } from '../src/strategies/perp-funding.js';
import { tickOnce, type PaperStrategyHandle, type TickIo } from '../src/runners/paper-ops.js';

const NOW = 1_700_000_000_000;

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

// ─── In-memory I/O harness with fault injection ────────────────────────
interface MemIo extends TickIo {
  state: PaperOpsState | null;
  ledger: PaperDecisionEvent[];
  savedSnapshots: number;
  sourceResults: Array<{ sourceId: string; ok: boolean; error?: string }>;
  workCycles: Array<{ ok: boolean; error?: string }>;
  ops: string[]; // ordered operation log: 'append' / 'save'
  failAppend: boolean;
  failSave: boolean;
}

function memIo(opts: { fillsEnabled?: boolean; fillsAuthorizedOverrideForTests?: boolean } = {}): MemIo {
  const io: MemIo = {
    state: null,
    ledger: [],
    savedSnapshots: 0,
    sourceResults: [],
    workCycles: [],
    ops: [],
    failAppend: false,
    failSave: false,
    loadState() { return io.state ? (JSON.parse(JSON.stringify(io.state)) as PaperOpsState) : null; },
    saveState(s) {
      if (io.failSave) throw new Error('injected crash: saveState (after outbox append)');
      io.state = JSON.parse(JSON.stringify(s));
      io.savedSnapshots++;
      io.ops.push('save');
    },
    appendEvents(events) {
      if (io.failAppend) throw new Error('injected crash: appendEvents (before outbox write)');
      if (events.length > 0) io.ledger.push(...JSON.parse(JSON.stringify(events)));
      io.ops.push('append');
    },
    readLedger() { return JSON.parse(JSON.stringify(io.ledger)); },
    recordWorkCycle(r) { io.workCycles.push(r); },
    recordSourceResult(sourceId, r) { io.sourceResults.push({ sourceId, ok: r.ok, error: r.error }); },
    log() { /* quiet */ },
    fillsEnabled: opts.fillsEnabled ?? false,
    fillsAuthorizedOverrideForTests: opts.fillsAuthorizedOverrideForTests,
  };
  return io;
}

/** Test-only fill authorization for crash/protocol exercises (deployed io never sets this). */
function memIoWithTestFills(): MemIo {
  return memIo({ fillsEnabled: true, fillsAuthorizedOverrideForTests: true });
}

function memHandle(
  scanImpl: () => Promise<PerpFundingSignal[]>,
  outcomes: Partial<ProviderOutcomes> = {},
): PaperStrategyHandle {
  return {
    scan: scanImpl as () => Promise<ReturnType<PaperStrategyHandle['scan']>>,
    outcomes: { sharpe: 'ok', vooi: 'ok', ...outcomes },
  };
}

const fillableHandle = () => memHandle(async () => [eligibleSignal({ vooiExecution: validEvidence() })], { sharpe: 'ok', vooi: 'ok' });

describe('R1 §5 — provider health reflects ACTUAL Sharpe/VOOI outcomes, separately', () => {
  /** Sharpe rows the real strategy consumes; VOOI empty → Sharpe-only alerts. */
  const sharpeResp = {
    data: [{ coin: 'BTC', longExchange: 'pacifica', shortExchange: 'hyperliquid', netApr: 0.12, grossApr: 0.15, longOiUsd: 5_000_000, shortOiUsd: 4_000_000 }],
    meta: { asOf: NOW - 60_000 },
  };

  it('REAL strategy, both providers succeed → both recorded ok:true (still no fill in observation mode)', async () => {
    const observed = observeProviders(
      { crossExchangeFunding: async () => sharpeResp },
      { scanArbitrage: async () => ({ items: [], total: 0 }) },
    );
    const strategy = new PerpFundingStrategy(observed.sharpe, observed.vooi, { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] });
    const io = memIo();
    const r = await tickOnce({ scan: () => strategy.scan(), outcomes: observed.outcomes }, io, NOW);
    expect(r.ok).toBe(true);
    const sharpeRec = io.sourceResults.find((s) => s.sourceId === 'sharpe');
    const vooiRec = io.sourceResults.find((s) => s.sourceId === 'vooi');
    expect(sharpeRec?.ok).toBe(true);
    expect(vooiRec?.ok).toBe(true);
    // Observation mode: even a good tick fills nothing.
    expect(io.ledger.length).toBe(1);
    expect(io.ledger[0].fillStatus).toBe('unfilled');
    expect(io.workCycles[0]?.ok).toBe(true);
  });

  it('REAL strategy, VOOI call fails but Sharpe succeeds → vooi ok:false + sharpe ok:true (a successful tick never implies healthy VOOI)', async () => {
    const observed = observeProviders(
      { crossExchangeFunding: async () => sharpeResp },
      { scanArbitrage: async () => { throw new Error('vooi 500'); } },
    );
    const strategy = new PerpFundingStrategy(observed.sharpe, observed.vooi, { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] });
    const io = memIo();
    // The strategy CATCHES the VOOI failure internally and continues → the
    // tick succeeds, but the health record must show the actual outcomes.
    const r = await tickOnce({ scan: () => strategy.scan(), outcomes: observed.outcomes }, io, NOW);
    expect(r.ok).toBe(true);
    expect(io.sourceResults.find((s) => s.sourceId === 'sharpe')?.ok).toBe(true);
    const vooiRec = io.sourceResults.find((s) => s.sourceId === 'vooi');
    expect(vooiRec?.ok).toBe(false);
    expect(vooiRec?.error).toContain('vooi call failed');
    // The Sharpe-only alert from the failed-VOOI tick cannot fill (R1 §1).
    expect(io.ledger.every((e) => e.fillStatus === 'unfilled')).toBe(true);
  });

  it('scan throws (Sharpe down) → tick fails, sharpe ok:false, VOOI recorded as not reached, work cycle fails', async () => {
    const observed = observeProviders(
      { crossExchangeFunding: async () => { throw new Error('sharpe 500'); } },
      { scanArbitrage: async () => ({ items: [], total: 0 }) },
    );
    const strategy = new PerpFundingStrategy(observed.sharpe, observed.vooi, { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] });
    const io = memIo();
    const r = await tickOnce({ scan: () => strategy.scan(), outcomes: observed.outcomes }, io, NOW);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('scan failed');
    expect(io.sourceResults.find((s) => s.sourceId === 'sharpe')?.ok).toBe(false);
    const vooiRec = io.sourceResults.find((s) => s.sourceId === 'vooi');
    expect(vooiRec?.ok).toBe(false);
    expect(vooiRec?.error).toContain('not reached');
    expect(io.workCycles[0]?.ok).toBe(false);
    expect(io.ledger.length).toBe(0); // no events for a failed scan
  });

  it('unreached providers are recorded as not-ok even on a stubbed success path', async () => {
    const io = memIo();
    await tickOnce(memHandle(async () => [], { sharpe: 'ok', vooi: 'skipped' }), io, NOW);
    expect(io.sourceResults.find((s) => s.sourceId === 'vooi')?.ok).toBe(false);
    expect(io.sourceResults.find((s) => s.sourceId === 'vooi')?.error).toContain('not reached');
  });
});

describe('R1 §3 — crash-consistent persistence protocol (crash injection at every boundary)', () => {
  it('the outbox append is written BEFORE the snapshot checkpoint (protocol order)', async () => {
    const io = memIoWithTestFills();
    await tickOnce(fillableHandle(), io, NOW);
    expect(io.ops).toEqual(['append', 'save']);
  });

  it('CRASH after event creation but before persistence → nothing durable; restart re-ingests with no dup and no loss', async () => {
    // Tick 1 crashes at the outbox append.
    const io1 = memIoWithTestFills();
    io1.failAppend = true;
    const r1 = await tickOnce(fillableHandle(), io1, NOW);
    expect(r1.ok).toBe(false);
    expect(io1.ledger.length).toBe(0);
    expect(io1.state).toBeNull();
    // "Restart": fresh io, empty ledger — the signal re-ingests naturally.
    const io2 = memIoWithTestFills();
    const r2 = await tickOnce(fillableHandle(), io2, NOW);
    expect(r2.ok).toBe(true);
    expect(io2.ledger.length).toBe(1);
    expect(io2.ledger[0].decisionKind).toBe('funding_open');
    expect(io2.state?.accounting.openFundingPositions.length).toBe(1);
    expect(io2.state?.totals.duplicates).toBe(0); // never double-applied
  });

  it('CRASH after outbox append but before snapshot → recovery replays the durable events (no loss, no double accounting)', async () => {
    // Tick 1 crashes at the snapshot save (events already durable).
    const io1 = memIoWithTestFills();
    io1.failSave = true;
    const r1 = await tickOnce(fillableHandle(), io1, NOW);
    expect(r1.ok).toBe(false);
    expect(io1.ledger.length).toBe(1); // durable outbox survived
    expect(io1.state).toBeNull(); // checkpoint never written
    // "Restart": the next tick loads the stale checkpoint (none) and replays.
    const io2 = memIoWithTestFills();
    io2.ledger = io1.ledger; // durable ledger persisted across the crash
    await tickOnce(fillableHandle(), io2, NOW + 1000);
    // Recovery replayed the open exactly once; the same signal is then deduped.
    expect(io2.state?.accounting.openFundingPositions.length).toBe(1);
    expect(io2.state?.accounting.capital.reserved).toBe(5000);
    // The second tick saw the same signal → duplicate, no second position.
    expect(io2.state?.totals.duplicates).toBe(1);
    expect(io2.state?.accounting.openFundingPositions.length).toBe(1);
  });

  it('CRASH after snapshot update → restart replays nothing (checkpoint authoritative); same signal deduped', async () => {
    const io1 = memIoWithTestFills();
    await tickOnce(fillableHandle(), io1, NOW);
    expect(io1.state?.accounting.openFundingPositions.length).toBe(1);
    // "Restart": checkpoint + durable ledger are both intact.
    const io2 = memIoWithTestFills();
    io2.state = io1.state;
    io2.ledger = io1.ledger;
    await tickOnce(fillableHandle(), io2, NOW + 2000);
    // Recovery replay found every event already checkpointed → nothing re-applied.
    expect(io2.state?.accounting.openFundingPositions.length).toBe(1);
    expect(io2.state?.totals.duplicates).toBe(1);
    expect(io2.state?.totals.fills).toBe(1); // no second fill
  });

  it('CRASH during position closure (close events appended, snapshot lost) → recovery reconciles the close with identical P&L', async () => {
    // Tick 1: fill at NOW (both writes succeed).
    const io1 = memIoWithTestFills();
    await tickOnce(fillableHandle(), io1, NOW);
    // Tick 2 (at maturity): close events appended, then the save crashes.
    const io2 = memIoWithTestFills();
    io2.state = io1.state;
    io2.ledger = io1.ledger;
    io2.failSave = true;
    const r2 = await tickOnce(fillableHandle(), io2, NOW + 24 * 3_600_000);
    expect(r2.ok).toBe(false);
    const closeEvents = io2.ledger.filter((e) => e.decisionKind === 'funding_close');
    expect(closeEvents.length).toBe(1); // durable outbox survived
    expect(io2.state!.accounting.openFundingPositions.length).toBe(1); // checkpoint still has it open
    // "Restart" tick 3: recovery replays the close; recorded P&L reconciles.
    const io3 = memIoWithTestFills();
    io3.ledger = io2.ledger;
    await tickOnce(fillableHandle(), io3, NOW + 24 * 3_600_000 + 1000);
    expect(io3.state?.accounting.openFundingPositions.length).toBe(0);
    expect(io3.state?.accounting.fundingPnl).not.toBe(0);
    // The close P&L equals the recorded exitRef (deterministic reused model).
    expect(io3.state?.accounting.fundingPnl).toBeCloseTo(closeEvents[0].exitRef?.pnlUsd ?? Number.NaN, 9);
    // No second close event for the same position (idempotent).
    const closesAfter = io3.ledger.filter((e) => e.decisionKind === 'funding_close');
    expect(closesAfter.length).toBe(1);
  });

  it('recovery runs before scanning on EVERY tick (stale checkpoint + durable ledger tail is replayed first)', async () => {
    const io = memIoWithTestFills();
    // Pre-seed a durable open event that the checkpoint does NOT know about.
    const seeded = createPaperOpsState();
    void seeded;
    const io0 = memIoWithTestFills();
    await tickOnce(fillableHandle(), io0, NOW);
    const durableLedger = io0.ledger;
    // New io with an EMPTY checkpoint but the durable ledger present.
    const ioRecovery = memIoWithTestFills();
    ioRecovery.ledger = durableLedger;
    const probeHandle = memHandle(async () => {
      // By the time the scan runs, recovery has already applied the ledger.
      return [eligibleSignal({ asset: 'ETH', vooiExecution: validEvidence({ longPrice: 3_000, shortPrice: 2_999 }) })];
    });
    await tickOnce(probeHandle, ioRecovery, NOW + 1000);
    // The seeded position was recovered BEFORE the new signal was processed:
    expect(ioRecovery.state?.accounting.openFundingPositions.length).toBe(2); // BTC replayed + ETH new
    expect(ioRecovery.state?.accounting.capital.reserved).toBe(10_000);
  });

  it('R4 §2 — the ledger cursor advances with each save and fences replay after dedup-ID eviction', async () => {
    // Tick 1: a fill → the saved cursor equals the ledger's parsed length.
    const io1 = memIoWithTestFills();
    await tickOnce(fillableHandle(), io1, NOW);
    expect(io1.state?.ledgerCursor).toBe(io1.ledger.length);
    // Tick 2 (maturity): duplicate ingest + close → cursor covers all rows.
    const io2 = memIoWithTestFills();
    io2.state = io1.state;
    io2.ledger = io1.ledger;
    await tickOnce(fillableHandle(), io2, NOW + 24 * 3_600_000);
    expect(io2.state?.ledgerCursor).toBe(io2.ledger.length);
    expect(io2.state?.accounting.openFundingPositions.length).toBe(0);
    // Evict EVERY dedup ID (simulating retention-cap eviction); the full
    // ledger row set remains. A further tick with an EMPTY scan replays
    // nothing: the cursor fences the historical rows — no phantom reopen,
    // no double-counted signal, no duplicated P&L.
    io2.state!.processedEventIds = {};
    const totalsBefore = { ...io2.state!.totals };
    const pnlBefore = io2.state!.accounting.fundingPnl;
    const io3 = memIoWithTestFills();
    io3.state = io2.state;
    io3.ledger = io2.ledger;
    await tickOnce(memHandle(async () => []), io3, NOW + 24 * 3_600_000 + 1000);
    expect(io3.state?.accounting.openFundingPositions.length).toBe(0);
    expect(io3.state?.totals).toEqual(totalsBefore);
    expect(io3.state?.accounting.fundingPnl).toBe(pnlBefore);
    expect(io3.state?.ledgerCursor).toBe(io3.ledger.length);
  });

  it('R5 §2 — a duplicate-only tail lost to a failed save is rebuilt exactly once on restart; a failed scan cannot re-replay it', async () => {
    // Tick 1: the fill — open event appended and checkpointed (cursor=1).
    const io1 = memIoWithTestFills();
    await tickOnce(fillableHandle(), io1, NOW);
    expect(io1.state?.totals).toMatchObject({ signals: 1, fills: 1, duplicates: 0 });
    // Tick 2: the SAME signal → duplicate-marker row appended (same eventId,
    // later ts); the checkpoint save CRASHES — the observation is durable in
    // the ledger but lost from the checkpoint.
    const io2 = memIoWithTestFills();
    io2.state = io1.state;
    io2.ledger = io1.ledger;
    io2.failSave = true;
    const r2 = await tickOnce(fillableHandle(), io2, NOW + 1000);
    expect(r2.ok).toBe(false);
    expect(io2.ledger.length).toBe(2);
    expect(io2.ledger[1].reason).toContain('duplicate_signal');
    expect(io2.state!.totals).toMatchObject({ signals: 1, fills: 1, duplicates: 0 });
    // Restart tick 3: recovery rebuilds the duplicate counters and advances
    // the cursor BEFORE the scan — make the scan FAIL to prove the
    // persistence point (the recovered state survives the failed tick).
    const io3 = memIoWithTestFills();
    io3.state = io2.state;
    io3.ledger = io2.ledger;
    const r3 = await tickOnce(memHandle(async () => { throw new Error('injected scan failure'); }), io3, NOW + 2000);
    expect(r3.ok).toBe(false);
    expect(io3.state!.totals).toEqual({ signals: 2, fills: 1, unfilled: 0, rejected: 0, duplicates: 1, fundingClosed: 0 });
    expect(io3.state!.ledgerCursor).toBe(2);
    expect(io3.savedSnapshots).toBe(1); // exactly the recovery save
    // Restart tick 4 (healthy, empty scan): the tail is consumed — nothing
    // re-replays; totals equal the uninterrupted run and stay there.
    const io4 = memIoWithTestFills();
    io4.state = io3.state;
    io4.ledger = io3.ledger;
    const r4 = await tickOnce(memHandle(async () => []), io4, NOW + 3000);
    expect(r4.ok).toBe(true);
    expect(io4.state!.totals).toEqual({ signals: 2, fills: 1, unfilled: 0, rejected: 0, duplicates: 1, fundingClosed: 0 });
    expect(io4.state!.ledgerCursor).toBe(2);
  });
});

describe('R2 fill posture at the tick level', () => {
  it('observation mode (default): a fillable signal is recorded as unfilled with the explicit reason', async () => {
    const io = memIo(); // fillsEnabled defaults to false
    await tickOnce(fillableHandle(), io, NOW);
    expect(io.ledger.length).toBe(1);
    expect(io.ledger[0].fillStatus).toBe('unfilled');
    expect(io.ledger[0].reason).toContain('fills_disabled');
    expect(io.state?.accounting.openFundingPositions.length).toBe(0);
  });

  it('R2 REGRESSION: an ARMED io (fillsEnabled=true, as an inherited env switch would produce) CANNOT fill — the bridge constant blocks it', async () => {
    const io = memIo({ fillsEnabled: true }); // no test override — like any caller-controlled switch
    await tickOnce(fillableHandle(), io, NOW);
    expect(io.ledger.length).toBe(1);
    expect(io.ledger[0].fillStatus).toBe('unfilled');
    expect(io.ledger[0].reason).toContain('fills_disabled');
    expect(io.state?.accounting.openFundingPositions.length).toBe(0);
    expect(io.state?.totals.fills).toBe(0);
  });

  it('the deployed posture is the hard-coded constant (no env knob exists)', () => {
    expect(PAPER_FILLS_AUTHORIZED).toBe(false);
  });

  it('duplicate ingestion after restart in fills-enabled mode stays idempotent (no double accounting)', async () => {
    const io1 = memIoWithTestFills();
    await tickOnce(fillableHandle(), io1, NOW);
    const io2 = memIoWithTestFills();
    io2.state = io1.state;
    io2.ledger = io1.ledger;
    await tickOnce(fillableHandle(), io2, NOW + 1000);
    expect(io2.state?.accounting.openFundingPositions.length).toBe(1);
    expect(io2.state?.totals.duplicates).toBe(1);
    // And the durable ledger contains exactly one open event.
    expect(io2.ledger.filter((e) => e.decisionKind === 'funding_open').length).toBe(1);
    void recoverFromLedger; // (imported for the type-level linkage; covered above)
  });
});

describe('R2 §2 — provider outcomes reset before every scan', () => {
  /** Sharpe rows the real strategy consumes. */
  const sharpeResp = {
    data: [{ coin: 'BTC', longExchange: 'pacifica', shortExchange: 'hyperliquid', netApr: 0.12, grossApr: 0.15, longOiUsd: 5_000_000, shortOiUsd: 4_000_000 }],
    meta: { asOf: NOW - 60_000 },
  };

  it('REGRESSION: tick 1 ok/ok, tick 2 Sharpe fails BEFORE VOOI → tick 2 records sharpe failed AND vooi not reached (no stale ok)', async () => {
    let sharpeCalls = 0;
    const observed = observeProviders(
      { crossExchangeFunding: async () => {
        sharpeCalls++;
        if (sharpeCalls >= 2) throw new Error('sharpe down on tick 2');
        return sharpeResp;
      } },
      { scanArbitrage: async () => ({ items: [], total: 0 }) },
    );
    const strategy = new PerpFundingStrategy(observed.sharpe, observed.vooi, { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] });
    const handle: PaperStrategyHandle = { scan: () => strategy.scan(), outcomes: observed.outcomes };
    const io = memIo();

    // Tick 1: both providers succeed → both recorded ok:true.
    const r1 = await tickOnce(handle, io, NOW);
    expect(r1.ok).toBe(true);
    expect(io.sourceResults.filter((s) => s.sourceId === 'sharpe').at(-1)?.ok).toBe(true);
    expect(io.sourceResults.filter((s) => s.sourceId === 'vooi').at(-1)?.ok).toBe(true);

    // Tick 2: Sharpe fails before VOOI is reached. Without the per-tick
    // reset, VOOI would keep tick 1's ok and be recorded healthy.
    const r2 = await tickOnce(handle, io, NOW + 60_000);
    expect(r2.ok).toBe(false);
    const sharpe2 = io.sourceResults.filter((s) => s.sourceId === 'sharpe').at(-1);
    const vooi2 = io.sourceResults.filter((s) => s.sourceId === 'vooi').at(-1);
    expect(sharpe2?.ok).toBe(false);
    expect(sharpe2?.error).toContain('sharpe call failed');
    expect(vooi2?.ok).toBe(false);
    expect(vooi2?.error).toContain('not reached');
    expect(io.workCycles.at(-1)?.ok).toBe(false);
  });

  it('a succeeding tick after a failing tick records fresh ok outcomes (reset works in both directions)', async () => {
    let sharpeCalls = 0;
    const observed = observeProviders(
      { crossExchangeFunding: async () => {
        sharpeCalls++;
        if (sharpeCalls === 1) throw new Error('sharpe down on tick 1');
        return sharpeResp;
      } },
      { scanArbitrage: async () => ({ items: [], total: 0 }) },
    );
    const strategy = new PerpFundingStrategy(observed.sharpe, observed.vooi, { minSpreadApr: 0.08, longVenues: [], shortVenues: [], useVooiExecutor: false, vooiVenueSet: [] });
    const handle: PaperStrategyHandle = { scan: () => strategy.scan(), outcomes: observed.outcomes };
    const io = memIo();
    await tickOnce(handle, io, NOW); // tick 1 fails at Sharpe
    const r2 = await tickOnce(handle, io, NOW + 60_000); // tick 2 succeeds
    expect(r2.ok).toBe(true);
    expect(io.sourceResults.filter((s) => s.sourceId === 'sharpe').at(-1)?.ok).toBe(true);
    expect(io.sourceResults.filter((s) => s.sourceId === 'vooi').at(-1)?.ok).toBe(true);
  });
});
