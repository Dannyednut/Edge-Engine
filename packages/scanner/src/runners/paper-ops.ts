/**
 * paper-ops.ts — Paper-operating service (EM-OPS-003; corrected R1 §1–§5).
 * ─────────────────────────────────────────────────────────────────────
 * Runs the FIRST paper-eligible strategy set through the dedicated
 * paper-only path, in OBSERVATION MODE by default (R1 operating
 * restrictions: fills stay disabled until the corrected criteria are
 * reviewed).
 *
 *   - Reuses the EXISTING strategy implementation (`PerpFundingStrategy`)
 *     and its config from strategy-configs.ts — no strategy is
 *     reimplemented and no separate scanner exists. Market data is the
 *     same read-only Sharpe/VOOI transport all-runner already uses
 *     (no new providers/venues/jobs).
 *   - Reuses paper-trader-accounting.ts (fees, slippage, funding carry,
 *     capital gates, opportunity cooldown) and the engine's scan caps via
 *     the paper-ops-bridge. NO passive-yield crediting exists in this
 *     service (zero-capital unverified HLP/kHYPE sources; PR #19 kHYPE
 *     suppression intact).
 *   - FILL ELIGIBILITY (R1 §1): a simulated fill requires execution
 *     EVIDENCE — a matched current VOOI pair for the asset and ordered
 *     venue pair, valid per-leg quotes, venue-native depth/slippage
 *     inputs, and a server-provided quote timestamp. `vooiExecutable`
 *     (venue-list membership) alone never fills; aggregate open interest
 *     is never treated as order-book depth. The strategy does not emit
 *     such evidence today, so every real signal is observation/unfilled
 *     with the concrete reason.
 *   - FILL POSTURE (R2 §3): fills are HARD-DISABLED by the bridge's
 *     `PAPER_FILLS_AUTHORIZED` constant — a reviewed code change, NOT a
 *     caller-controlled environment variable. No env switch (and no
 *     inherited `PAPER_FILLS_ENABLED=1`) can arm fills; the service runs
 *     observation-only until the Principal explicitly authorizes.
 *   - PROVIDER HEALTH (R1 §5): Sharpe and VOOI call outcomes are observed
 *     separately (bridge observeProviders wrappers), RESET before every
 *     scan (R2 §2 — a stale ok from a previous tick can never mask an
 *     unreached provider), and recorded as separate data-source results —
 *     a successful tick never implies every provider succeeded.
 *   - PERSISTENCE (R1 §3): crash-consistent append-first protocol. Decision
 *     events are APPENDED to the ledger first (durable outbox), then the
 *     accounting snapshot is saved (atomic checkpoint). On start (and
 *     before every tick) the durable ledger is replayed into a stale
 *     checkpoint: funding_open events re-open deterministically (entryRef
 *     params + asset-hash reversal), funding_close events close EXACTLY
 *     their referenced position (R2 §1 — replay never closes unrelated
 *     mature positions, so a close event lost from a torn append stays
 *     regenerable) and are reconciled against the recorded P&L and
 *     metadata (fail-closed mismatch abort); an absent-position close
 *     fails closed unless the durable closedPositionIds registry verifies
 *     it as already-closed (R3 §1); applied events rebuild the
 *     operational totals exactly once so recovered totals match the
 *     uninterrupted run (R3 §2). Events already in the snapshot's
 *     processedEventIds are skipped — no lost events, no double-applied
 *     accounting. Torn trailing lines (crash mid-append)
 *     are skipped and their signals re-ingest naturally.
 *   - ISOLATION (R1 §2): no order-placement, signing, wallet or on-chain
 *     code; the strategy receives a read-only VOOI adapter (bridge) whose
 *     only own property is `scanArbitrage`. The VOOI client is constructed
 *     WITHOUT an order-placement token regardless of `.env` contents (the
 *     public scan endpoint needs none), and `preparePaperRuntime` re-scrubs
 *     the process env AFTER `loadConfig` rehydrates `.env` — signer keys,
 *     order tokens and live-execution flags cannot re-enter the paper
 *     runtime through configuration loading. The general launch paths
 *     (daemonctl/launch-all/supervisor/worker) refuse this service; it
 *     starts ONLY through scripts-explore/launch-paper.sh.
 *   - Ledger paths are repository-stable: `data/paper/decisions-v1.jsonl`
 *     (append-only) + `data/paper/state-v1.json` (atomic snapshot). The
 *     PnlDb (live executed-trade accounting) is NOT used.
 *   - Health: one ops-health work cycle per tick + ACTUAL per-provider
 *     data-source results, so `run/paper-ops.cycles` and
 *     `data/ops-health-events/paper-ops.jsonl` reflect reality.
 *
 * Env knobs (configuration only — NOT authorization):
 *   PAPER_SCAN_INTERVAL_MS  tick interval, default 60000 (min 15000)
 *   PAPER_STATE_PATH        default <repo>/data/paper/state-v1.json
 *   PAPER_LEDGER_PATH       default <repo>/data/paper/decisions-v1.jsonl
 *   PAPER_TICKS             run N ticks then exit (default: run forever;
 *                           PAPER_TICKS=1 is the smoke/single-tick mode)
 *
 *   NOTE: there is deliberately NO fills env knob (R2 §3). Fills are
 *   hard-disabled by the bridge's PAPER_FILLS_AUTHORIZED constant until the
 *   Principal explicitly authorizes; an inherited PAPER_FILLS_ENABLED=1 has
 *   no effect (and is scrubbed from the environment as defense in depth).
 */

import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, copyFileSync, appendFileSync,
} from 'node:fs';
import { loadConfig, type AppConfig } from '@edge/config';
import { SharpeClient } from '@edge/sharpe-client';
import { VooiClient } from '@edge/vooi-client';
import {
  PerpFundingStrategy,
  type PerpFundingAlert,
} from '../strategies/perp-funding.js';
import { buildStrategyConfigs } from './strategy-configs.js';
import { recordWorkCycle, recordSourceResult } from '../lib/ops-health-cycle.js';
import {
  type PaperOpsState,
  type PaperDecisionEvent,
  type ProviderOutcomes,
  createPaperOpsState,
  ingestStrategySignal,
  closeMaturePaperPositions,
  createVooiReadAdapter,
  observeProviders,
  recoverFromLedger,
  PAPER_FILLS_AUTHORIZED,
  scrubLiveExecutionEnv,
  paperSummary,
} from '../lib/paper-ops-bridge.js';
import { validateState } from '../lib/paper-trader-accounting.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');

// ─── Config (configuration only — NOT authorization) ──────────────────
const SCAN_INTERVAL_MS = Math.max(15_000, Number(process.env.PAPER_SCAN_INTERVAL_MS ?? 60_000) || 60_000);
const STATE_PATH = process.env.PAPER_STATE_PATH ?? resolve(REPO_ROOT, 'data/paper/state-v1.json');
const LEDGER_PATH = process.env.PAPER_LEDGER_PATH ?? resolve(REPO_ROOT, 'data/paper/decisions-v1.jsonl');
// PAPER_TICKS: N-tick run for smoke tests; absent/empty = run forever (0).
// Fail-closed parse: a garbage value aborts rather than silently meaning "1".
// Exported so tests can prove a module import does not start the service.
export const MAX_TICKS = (() => {
  const raw = process.env.PAPER_TICKS;
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    console.error(`FATAL: invalid PAPER_TICKS "${raw}" (expected a positive integer, or unset to run forever)`);
    process.exit(2);
  }
  return n;
})();

// ─── Runtime preparation (R1 §2 / R2 §4: no secret rehydration) ───────
/**
 * loadConfig rehydrates MISSING variables from `<repoRoot>/.env` — including
 * the VOOI order-placement token and signer keys the launcher stripped.
 * Immediately after loading, the live-execution variables are scrubbed from
 * `process.env`, and the returned config object is stripped of the unused
 * wallet private key (R2 §4: `cfg.apis.polymarket.walletPrivateKey` is
 * rehydrated by the loader but the paper runtime needs no Polymarket
 * wallet), so no signer capability survives in the env OR the config object.
 * The Sharpe API key (a read-only market-data credential consumed by the
 * GET-only, census-audited SharpeClient transport) remains; the VOOI client
 * is constructed WITHOUT any token (see main()).
 */
export function preparePaperRuntime(repoRoot: string): AppConfig {
  const cfg = loadConfig(repoRoot);
  const removed = scrubLiveExecutionEnv(process.env as Record<string, string | undefined>);
  // R2 §4: the loader rehydrates the Polymarket wallet key into the returned
  // config object; the paper runtime needs no Polymarket wallet — strip it
  // so no signer capability survives in the env OR the config object.
  if (cfg.apis.polymarket && cfg.apis.polymarket.walletPrivateKey !== undefined) {
    cfg.apis.polymarket.walletPrivateKey = undefined;
    removed.push('POLYMARKET_WALLET_PK(config)');
  }
  console.log(`[paper-ops] runtime env scrubbed after config load: ${removed.length} live-execution item(s) removed${removed.length > 0 ? ` (${removed.join(', ')})` : ''}`);
  return cfg;
}

// ─── Fail-closed state I/O (repo-stable paths) ────────────────────────
function loadPaperOpsState(): PaperOpsState | null {
  if (!existsSync(STATE_PATH)) return null; // fresh baseline on first start
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch {
    const diag = `${STATE_PATH}.corrupt-${Date.now()}`;
    try { copyFileSync(STATE_PATH, diag); } catch { /* best-effort diagnostic */ }
    console.error(`FATAL: paper state is corrupted JSON; original preserved at ${diag}. Aborting (fail-closed).`);
    process.exit(1);
  }
  const state = parsed as PaperOpsState;
  try {
    // Validates the reused accounting (capital invariant etc.) AND the
    // ledger dedup map shape — invalid state aborts, never replaced.
    validateState(state.accounting);
    if (!state.processedEventIds || typeof state.processedEventIds !== 'object' || Array.isArray(state.processedEventIds)) {
      throw new Error('missing or invalid processedEventIds (paper ledger dedup map)');
    }
    if (!state.totals || typeof state.totals !== 'object') {
      throw new Error('missing or invalid paper totals');
    }
    // R3 §1: the closed-position registry was introduced after the first
    // persisted baseline — normalize older checkpoints instead of rejecting
    // them (empty registry = no closed positions recorded yet, which matches
    // every pre-R3 state: the service has never filled).
    if (!state.closedPositionIds || typeof state.closedPositionIds !== 'object' || Array.isArray(state.closedPositionIds)) {
      state.closedPositionIds = {};
    }
  } catch (e) {
    const diag = `${STATE_PATH}.invalid-${Date.now()}`;
    try { copyFileSync(STATE_PATH, diag); } catch { /* best-effort diagnostic */ }
    console.error(`FATAL: paper state validation failed: ${e instanceof Error ? e.message : String(e)}`);
    console.error(`Original preserved at ${diag}. Aborting — not overwriting paper accounting state.`);
    process.exit(1);
  }
  return state;
}

function savePaperOpsState(state: PaperOpsState): void {
  mkdirSync(resolve(STATE_PATH, '..'), { recursive: true });
  // Atomic unique-tmp + rename (same pattern as the ops-health state saves):
  // a crash mid-write can never leave a torn state file behind.
  const tmp = `${STATE_PATH}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

function appendDecisionEvents(events: PaperDecisionEvent[]): void {
  if (events.length === 0) return;
  mkdirSync(resolve(LEDGER_PATH, '..'), { recursive: true });
  // Append-only durable outbox: written BEFORE the snapshot checkpoint.
  const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  appendFileSync(LEDGER_PATH, lines);
}

/** Read the durable ledger (valid events only; a torn trailing line from a
 *  crash mid-append is skipped — its signal re-ingests naturally). */
function readDecisionLedger(): PaperDecisionEvent[] {
  if (!existsSync(LEDGER_PATH)) return [];
  const raw = readFileSync(LEDGER_PATH, 'utf8');
  const events: PaperDecisionEvent[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const ev = JSON.parse(line) as PaperDecisionEvent;
      if (ev && typeof ev === 'object' && typeof ev.eventId === 'string') events.push(ev);
    } catch {
      console.error(`[paper-ops] ledger: skipping torn line (crash mid-append residue): ${line.slice(0, 80)}…`);
    }
  }
  return events;
}

// ─── Tick (injectable I/O — unit-testable; real io built in main) ─────
/** The strategy handle the tick consumes: the scan plus the ACTUAL per-provider outcomes. */
export interface PaperStrategyHandle {
  scan(): Promise<PerpFundingAlert[]>;
  outcomes: ProviderOutcomes;
}

export interface TickIo {
  loadState(): PaperOpsState | null;
  saveState(state: PaperOpsState): void;
  appendEvents(events: PaperDecisionEvent[]): void;
  readLedger(): PaperDecisionEvent[];
  recordWorkCycle(result: { ok: boolean; error?: string; ts?: string }): void;
  recordSourceResult(sourceId: 'sharpe' | 'vooi', result: { ok: boolean; error?: string; ts?: string }): void;
  log(line: string): void;
  /**
   * Fill-posture flag the io layer carries (R2 §3): the REAL io derives it
   * from the bridge's PAPER_FILLS_AUTHORIZED constant — never from the
   * environment. Even a true value cannot arm fills while the bridge
   * constant is false (defense in depth: the ingest gate requires BOTH).
   */
  fillsEnabled: boolean;
  /**
   * TEST-ONLY fill authorization for tick-level crash/recovery exercises —
   * the deployed io NEVER sets it (source-scanned), so the service posture
   * stays observation-only while the protocol tests can still drive fills.
   */
  fillsAuthorizedOverrideForTests?: boolean;
}

/** Record the ACTUAL per-provider outcomes — never inferred from tick success (R1 §5). */
function recordProviderOutcomes(io: TickIo, outcomes: ProviderOutcomes, ts: string): void {
  for (const [sourceId, outcome] of [['sharpe', outcomes.sharpe], ['vooi', outcomes.vooi]] as const) {
    if (outcome === 'ok') {
      io.recordSourceResult(sourceId, { ok: true, ts });
    } else {
      const error = outcome === 'error' ? `${sourceId} call failed during this tick` : `${sourceId} was not reached this tick`;
      io.recordSourceResult(sourceId, { ok: false, error, ts });
    }
  }
}

/**
 * One service tick. Persistence protocol (R1 §3, append-first):
 *   1. load checkpoint → replay durable ledger into it (idempotent; save if
 *      anything was replayed — closing the crash gap immediately);
 *   2. reset provider outcomes → scan (per-provider outcomes observed);
 *   3. ingest signals (fills hard-disabled — bridge PAPER_FILLS_AUTHORIZED,
 *      R2 §3);
 *   4. close mature positions;
 *   5. APPEND decision events to the ledger (durable outbox — FIRST write);
 *   6. SAVE the snapshot checkpoint (SECOND write).
 * A crash between 5 and 6 leaves the events durable and the checkpoint
 * stale; step 1 of the next tick replays them with no loss and no double
 * accounting. A crash before 5 persists nothing; the signal re-ingests
 * naturally (its event ID was never checkpointed).
 */
export async function tickOnce(handle: PaperStrategyHandle, io: TickIo, now: number = Date.now()): Promise<{ ok: boolean; error?: string }> {
  // 1. Recovery: checkpoint + durable-ledger replay (append-first protocol).
  const state = io.loadState() ?? createPaperOpsState();
  const rec = recoverFromLedger(state, io.readLedger());
  if (rec.applied > 0) {
    io.log(`[paper-ops] recovery: replayed ${rec.applied} durable event(s) into the checkpoint (${rec.replayedOpens} open, ${rec.replayedCloses} close); skipped ${rec.skippedDuplicates} already-checkpointed`);
    io.saveState(state); // close the persistence gap before any new work
  }

  const ts = new Date(now).toISOString();

  // 2. Scan the eligible strategy (read-only market data, existing providers).
  // R2 §2: reset BOTH outcome fields before every scan — a previous tick's
  // ok can never mask an unreached provider on this tick.
  handle.outcomes.sharpe = 'skipped';
  handle.outcomes.vooi = 'skipped';
  let alerts: PerpFundingAlert[];
  try {
    alerts = await handle.scan();
  } catch (e) {
    const error = `perp_funding scan failed: ${e instanceof Error ? e.message : String(e)}`;
    // Actual per-provider outcomes — a failed tick does NOT mark providers
    // healthy, and unreached providers are recorded as such (R1 §5).
    recordProviderOutcomes(io, handle.outcomes, ts);
    io.recordWorkCycle({ ok: false, error, ts });
    io.log(`[paper-ops] ${error}`);
    return { ok: false, error };
  }

  // 3. Per-provider health reflects ACTUAL outcomes (R1 §5).
  recordProviderOutcomes(io, handle.outcomes, ts);

  // 4. Ingest every signal — fills, unfilled and rejected all produce
  //    decision events with provenance and reasons (idempotent per signal).
  //    The fill path requires the bridge's PAPER_FILLS_AUTHORIZED constant
  //    AND io.fillsEnabled; the test-only override exists so the crash/
  //    recovery protocol tests can drive fills — the deployed io never sets
  //    it (R2 §3).
  const events: PaperDecisionEvent[] = [];
  const ingestOpts = {
    fillsEnabled: io.fillsEnabled,
    ...(io.fillsAuthorizedOverrideForTests === true ? { authorizeOverrideForTests: true as const } : {}),
  };
  for (const a of alerts) {
    const r = ingestStrategySignal(state, 'perp_funding', a, now, ingestOpts);
    events.push(r.event);
    state.accounting = r.state.accounting;
    state.processedEventIds = r.state.processedEventIds;
    state.totals = r.state.totals;
  }

  // 5. Close mature funding positions (fees settled at close — reused model).
  const closes = closeMaturePaperPositions(state, now);
  events.push(...closes.events);

  // 6. Persist: durable outbox FIRST, checkpoint SECOND (R1 §3). A failure
  //    here (disk, crash) leaves the protocol recoverable: appended events
  //    are durable, unappended ones are re-created on the next tick — so the
  //    tick records the failure and exits; the NEXT tick's step-1 recovery
  //    heals any gap. (A fail-closed RECOVERY error above deliberately
  //    propagates: state integrity takes precedence.)
  try {
    io.appendEvents(events);
    state.lastTickTs = now;
    io.saveState(state);
  } catch (e) {
    const error = `paper persistence failed: ${e instanceof Error ? e.message : String(e)}`;
    io.recordWorkCycle({ ok: false, error, ts });
    io.log(`[paper-ops] ${error}`);
    return { ok: false, error };
  }

  // 7. Health records.
  io.recordWorkCycle({ ok: true, ts });

  // 8. Per-tick summary line (operationally visible, like all-runner's).
  const s = paperSummary(state);
  const fills = events.filter((e) => e.decisionKind === 'funding_open').length;
  const unfilled = events.filter((e) => e.fillStatus === 'unfilled' && e.decisionKind === 'signal_only').length;
  const rejected = events.filter((e) => e.fillStatus === 'rejected').length;
  io.log(
    `[paper-ops tick] signals=${alerts.length} fills=${fills} unfilled=${unfilled} rejected=${rejected} ` +
    `dup=${s.totals.duplicates} open=${s.accounting.openFundingPositions} ` +
    `pnl.arb=$${s.accounting.pnl.arb.toFixed(2)} pnl.funding=$${s.accounting.pnl.funding.toFixed(2)} ` +
    `fees=$${s.accounting.fees.toFixed(2)} totalPnl=$${s.accounting.pnl.total.toFixed(2)} ` +
    `mode=${io.fillsEnabled && PAPER_FILLS_AUTHORIZED ? 'fills-enabled' : 'observation-only'} | ledger events=${events.length}`,
  );
  return { ok: true };
}

// ─── Main ─────────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════════');
  console.log('  Paper Operations service (EM-OPS-003) — PAPER ONLY');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  Strategy set:    perp_funding (reused implementation; observation-only unless fills authorized)`);
  console.log(`  Fill mode:       ${PAPER_FILLS_AUTHORIZED ? 'FILLS ENABLED' : 'observation-only (hard-disabled until Principal authorization; no env switch can arm fills)'}`);
  console.log(`  Tick interval:   ${SCAN_INTERVAL_MS}ms${MAX_TICKS > 0 ? ` (max ${MAX_TICKS} ticks)` : ''}`);
  console.log(`  State:           ${STATE_PATH}`);
  console.log(`  Ledger:          ${LEDGER_PATH}`);
  console.log(`  Isolation:       read-only VOOI adapter, token-free VOOI client, env scrubbed post-config; no order/signing path`);

  // R1 §2: config load + immediate live-execution env scrub (order tokens
  // and signer keys rehydrated from .env by loadConfig are removed again).
  const cfg = preparePaperRuntime(REPO_ROOT);
  // Sharpe key: READ-ONLY market-data credential (GET-only transport,
  // census-audited) — not an order token.
  const sharpe = new SharpeClient({ apiKey: cfg.apis.sharpe?.apiKey });
  // R1 §2: the paper VOOI client is constructed WITHOUT an order-placement
  // token, regardless of .env contents — the public scan endpoint needs none,
  // and cfg.apis.vooi is deliberately never read here.
  const vooiTokenFree = new VooiClient({});
  const vooiRead = createVooiReadAdapter(vooiTokenFree);
  // Observed providers: the strategy sees only read-only slices; the runner
  // records ACTUAL Sharpe/VOOI outcomes separately (R1 §5).
  const observed = observeProviders(sharpe, vooiRead);
  const sc = buildStrategyConfigs(cfg);
  const perpFunding = new PerpFundingStrategy(observed.sharpe, observed.vooi, sc.perpFunding);
  const handle: PaperStrategyHandle = { scan: () => perpFunding.scan(), outcomes: observed.outcomes };

  const io: TickIo = {
    loadState: loadPaperOpsState,
    saveState: savePaperOpsState,
    appendEvents: appendDecisionEvents,
    readLedger: readDecisionLedger,
    recordWorkCycle: (r) => recordWorkCycle('paper-ops', r),
    recordSourceResult: (sourceId, r) => recordSourceResult('paper-ops', sourceId, r),
    log: (line) => console.log(line),
    // R2 §3: derived from the hard-coded bridge constant — NEVER from the
    // environment. (Even a true value stays inert while the constant is
    // false: the ingest gate requires both.)
    fillsEnabled: PAPER_FILLS_AUTHORIZED,
  };

  for (let i = 0; MAX_TICKS === 0 || i < MAX_TICKS; i++) {
    await tickOnce(handle, io);
    if (MAX_TICKS === 0 || i + 1 < MAX_TICKS) {
      await new Promise((r) => setTimeout(r, SCAN_INTERVAL_MS));
    }
  }
  console.log('[paper-ops] done');
}

// Run only when executed directly (tsx paper-ops.ts); a test import must
// not start the service.
const isDirectRun = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error('paper-ops fatal error:', err);
    process.exit(1);
  });
}
