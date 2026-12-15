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
 *     checkpoint: replay considers ONLY rows beyond the checkpoint's
 *     durable `ledgerCursor` (R4 §2), so evicted dedup IDs can never
 *     resurrect an old row; the cursor advances atomically with each save
 *     and a crash before the save leaves it behind the ledger so the
 *     appended rows replay exactly once — and the recovery result (cursor +
 *     rebuilt totals, incl. duplicate-observation counters) is persisted
 *     BEFORE the scan runs, so a failed scan can never re-replay a consumed
 *     tail (R5 §2). funding_open events re-open deterministically (entryRef
 *     params + asset-hash reversal) but never reopen a position whose
 *     canonical close is durably recorded; funding_close events close
 *     EXACTLY their referenced position (R2 §1 — replay never closes
 *     unrelated mature positions, so a close event lost from a torn append
 *     stays regenerable) and are reconciled against the COMPLETE recorded
 *     metadata (fail-closed abort on P&L, maturity, close-reason,
 *     top-level-reason or derived hold-hours mismatch — the canonical
 *     record is created complete or not at all, R5 §1); an absent-position
 *     close fails closed unless the durable closedCloses record matches it
 *     EXACTLY (canonical eventId + ts + full realized exit + agreeing
 *     top-level reason, R4 §1/R5 §1); applied events rebuild the
 *     operational totals exactly once so recovered totals match the
 *     uninterrupted run (R3 §2, refined R5 §2 — duplicate-marker rows in
 *     the uncheckpointed tail rebuild their counters even when their ID
 *     pre-existed the pass). Events already in the snapshot's
 *     processedEventIds are skipped — no lost events, no double-applied
 *     accounting. Torn trailing lines (crash mid-append)
 *     are skipped, their signals re-ingest naturally, and the append path
 *     terminates any dangling torn line so later appends stay parseable
 *     (R4 §2).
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
  openSync, fstatSync, readSync, closeSync,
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
    // R4 §1: the canonical-close registry was introduced after the first
    // persisted baseline — normalize older checkpoints instead of rejecting
    // them (empty registry = no closed positions recorded yet, which matches
    // every pre-R4 state: the service has never filled).
    if (!state.closedCloses || typeof state.closedCloses !== 'object' || Array.isArray(state.closedCloses)) {
      state.closedCloses = {};
    }
    // R4 §2/R5 §2: the ledger cursor is likewise newer than the baseline. A
    // missing cursor normalizes to -1 — the LEGACY sentinel: full rescan
    // with the dedup map as the skip authority (pre-cursor semantics). That
    // one-time legacy rescan is exact: every pre-R4 checkpoint's dedup map
    // still retains all of its ledger's event IDs (the ledger is far below
    // PROCESSED_EVENT_CAP and map/ledger are checkpointed atomically), so
    // every historical row — including checkpointed duplicate-marker rows —
    // stays silent. Post-R4 checkpoints always carry a cursor >= 0 (fresh
    // states start at 0 with an empty map; every save advances it), and
    // replay inside their cursor-bounded window treats each row as
    // unreflected (R5 §2). The sentinel is transient: the first recovery or
    // tick-end save persists the consumed boundary and it never reaches
    // disk as -1.
    if (typeof state.ledgerCursor !== 'number' || !Number.isFinite(state.ledgerCursor)) {
      state.ledgerCursor = -1;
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
  // R4 §2 newline repair: a crash mid-append can leave the file WITHOUT a
  // trailing newline; appending after that residue would glue the new event's
  // JSON onto the torn line and make BOTH unparseable forever. Terminating
  // the dangling line keeps every appended event its own parseable row —
  // which is what the ledgerCursor arithmetic (parsed rows per append)
  // relies on.
  let newlineRepair = '';
  try {
    const fd = openSync(LEDGER_PATH, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size > 0) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) newlineRepair = '\n';
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // File does not exist yet — nothing to repair.
  }
  const lines = newlineRepair + events.map((e) => JSON.stringify(e)).join('\n') + '\n';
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
  // R4 §2: recoverFromLedger replays only rows beyond state.ledgerCursor;
  // every parsed row the checkpoint did not yet reflect is replayed here.
  // R5 §2: persist whenever the recovery CONSUMED uncheckpointed rows —
  // including duplicate-only/no-accounting-mutation tails whose counters
  // were rebuilt — BEFORE proceeding to a scan that may fail, so consumed
  // rows (cursor + rebuilt totals) can never be replayed a second time.
  const state = io.loadState() ?? createPaperOpsState();
  const ledger = io.readLedger();
  const cursorAtLoad = typeof state.ledgerCursor === 'number' && Number.isFinite(state.ledgerCursor) ? Math.max(state.ledgerCursor, 0) : 0;
  const rec = recoverFromLedger(state, ledger);
  if (rec.applied > 0 || ledger.length !== cursorAtLoad) {
    io.log(`[paper-ops] recovery: consumed ${ledger.length - cursorAtLoad} uncheckpointed ledger row(s) (applied ${rec.applied}, ${rec.replayedOpens} open, ${rec.replayedCloses} close; ${rec.skippedDuplicates} duplicate-observation rows)`);
    // Every consumed row is now reflected in this checkpoint — record the
    // boundary BEFORE saving so the cursor advances atomically with it.
    state.ledgerCursor = ledger.length;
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
    state.closedCloses = r.state.closedCloses;
    state.ledgerCursor = r.state.ledgerCursor;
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
    // R4 §2: this checkpoint now reflects every parsed ledger row up to and
    // including the rows appended just now (each append is one clean line —
    // the append path terminates any dangling torn line first). A crash
    // BEFORE this save leaves the cursor behind the ledger; the next tick's
    // step-1 recovery replays exactly these rows.
    state.ledgerCursor = ledger.length + events.length;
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
