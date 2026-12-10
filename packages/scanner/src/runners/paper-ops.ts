/**
 * paper-ops.ts — Paper-operating service (EM-OPS-003).
 * ─────────────────────────────────────────────────────────────────────
 * Runs the FIRST paper-eligible strategy set through the dedicated
 * paper-only path:
 *
 *   - Reuses the EXISTING strategy implementation (`PerpFundingStrategy`)
 *     and its config from strategy-configs.ts — no strategy is
 *     reimplemented and no separate scanner exists. Market data is the
 *     same read-only Sharpe/VOOI transport all-runner already uses
 *     (EM-OPS-003 §4 permits exactly this; no new providers/venues/jobs).
 *   - Reuses paper-trader-accounting.ts (fees, slippage, funding carry,
 *     capital gates, opportunity cooldown) and the engine's scan caps via
 *     the paper-ops-bridge. NO passive-yield crediting exists in this
 *     service: the state's HLP/kHYPE yield sources are zero-capital and
 *     unverified, so unverified yield credits are structurally excluded
 *     from paper performance and the PR #19 kHYPE suppression stays intact.
 *   - Writes a dedicated paper ledger — `data/paper/decisions-v1.jsonl`
 *     (append-only decision events) + `data/paper/state-v1.json` (atomic
 *     snapshot). The PnlDb (live executed-trade accounting with risk
 *     guards) is deliberately NOT used as the paper ledger (EM-OPS-003 §2).
 *     All paths are repository-stable; nothing is written to legacy
 *     scratch locations.
 *   - Isolation (EM-OPS-003 §3): this file contains no order-placement,
 *     signing, wallet or on-chain code and imports no executor module.
 *     The strategy receives a read-only VOOI adapter (bridge) whose only
 *     own property is `scanArbitrage` — the live order methods of
 *     VooiClient (`placeArbitrageOrder`, `cancelArbitrageOrder`,
 *     `createBot`) are never referenced here and structurally unreachable
 *     from the strategy. The full VooiClient instance exists only inside
 *     `main()` as the backing transport of that adapter.
 *   - Duplicate protection: single-instance via the daemon-worker lifetime
 *     flock (launch path), exact-signal dedup via deterministic event IDs,
 *     per-opportunity cooldown via the reused opportunityHistory, and an
 *     open-position exposure cap. Restart recovery is fail-closed
 *     (validateState on load; corrupt/invalid state aborts with a
 *     diagnostic copy, never silently replaced).
 *   - Health: one ops-health work cycle per tick (+ data-source results),
 *     so `run/paper-ops.cycles` and `data/ops-health-events/` show the
 *     service is alive and working. The general fleet list does NOT
 *     contain this service — it starts ONLY through the dedicated paper
 *     launch path (scripts-explore/launch-paper.sh, EDGE_PAPER_LAUNCH=1).
 *
 * Env knobs (configuration only — NOT authorization):
 *   PAPER_SCAN_INTERVAL_MS  tick interval, default 60000 (min 15000)
 *   PAPER_STATE_PATH        default <repo>/data/paper/state-v1.json
 *   PAPER_LEDGER_PATH       default <repo>/data/paper/decisions-v1.jsonl
 *   PAPER_TICKS             run N ticks then exit (default: run forever;
 *                           PAPER_TICKS=1 is the smoke/single-tick mode)
 */

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, copyFileSync, appendFileSync,
} from 'node:fs';
import { loadConfig } from '@edge/config';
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
  createPaperOpsState,
  ingestStrategySignal,
  closeMaturePaperPositions,
  createVooiReadAdapter,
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
const MAX_TICKS = (() => {
  const raw = process.env.PAPER_TICKS;
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    console.error(`FATAL: invalid PAPER_TICKS "${raw}" (expected a positive integer, or unset to run forever)`);
    process.exit(2);
  }
  return n;
})();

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
  // Append-only: never read-modify-write the shared ledger (EM-OPS-002-R3 §3).
  const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  appendFileSync(LEDGER_PATH, lines);
}

// ─── Tick ─────────────────────────────────────────────────────────────
let tickCount = 0;

async function tick(perpFunding: PerpFundingStrategy): Promise<{ ok: boolean; error?: string }> {
  tickCount++;
  const now = Date.now();
  const state = loadPaperOpsState() ?? createPaperOpsState();

  // 1. Scan the eligible strategy (read-only market data, existing providers).
  let alerts: PerpFundingAlert[];
  try {
    alerts = await perpFunding.scan();
  } catch (e) {
    const error = `perp_funding scan failed: ${e instanceof Error ? e.message : String(e)}`;
    recordWorkCycle('paper-ops', { ok: false, error, ts: new Date(now).toISOString() });
    recordSourceResult('paper-ops', 'sharpe', { ok: false, error, ts: new Date(now).toISOString() });
    // No ledger entry: a failed scan produced no signals. The failure is
    // visible in ops-health and the log, never silently "no opportunities".
    console.error(`[paper-ops tick ${tickCount}] ${error}`);
    return { ok: false, error };
  }

  // 2. Ingest every signal — fills, unfilled and rejected all produce
  //    decision events with provenance and reasons (idempotent per signal).
  const events: PaperDecisionEvent[] = [];
  for (const a of alerts) {
    // Allowlist gate + ingest: only paper-eligible strategies reach the
    // accounting; every outcome (fill/unfilled/rejected) becomes an event.
    const r = ingestStrategySignal(state, 'perp_funding', a, now);
    events.push(r.event);
    state.accounting = r.state.accounting;
    state.processedEventIds = r.state.processedEventIds;
    state.totals = r.state.totals;
  }

  // 3. Close mature funding positions (fees settled at close — reused model).
  const closes = closeMaturePaperPositions(state, now);
  events.push(...closes.events);

  // 4. Persist: snapshot (atomic) + decision ledger (append-only).
  state.lastTickTs = now;
  savePaperOpsState(state);
  appendDecisionEvents(events);

  // 5. Health records.
  recordWorkCycle('paper-ops', { ok: true, ts: new Date(now).toISOString() });
  recordSourceResult('paper-ops', 'vooi', { ok: true, ts: new Date(now).toISOString() });

  // 6. Per-tick summary line (operationally visible, like all-runner's).
  const s = paperSummary(state);
  const fills = events.filter((e) => e.decisionKind === 'funding_open').length;
  const unfilled = events.filter((e) => e.fillStatus === 'unfilled' && e.decisionKind === 'signal_only').length;
  const rejected = events.filter((e) => e.fillStatus === 'rejected').length;
  console.log(
    `[paper-ops tick ${tickCount}] signals=${alerts.length} fills=${fills} unfilled=${unfilled} rejected=${rejected} ` +
    `dup=${s.totals.duplicates} open=${s.accounting.openFundingPositions} ` +
    `pnl.arb=$${s.accounting.pnl.arb.toFixed(2)} pnl.funding=$${s.accounting.pnl.funding.toFixed(2)} ` +
    `fees=$${s.accounting.fees.toFixed(2)} totalPnl=$${s.accounting.pnl.total.toFixed(2)} ` +
    `| ledger=${LEDGER_PATH}`,
  );
  return { ok: true };
}

// ─── Main ─────────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════════');
  console.log('  Paper Operations service (EM-OPS-003) — PAPER ONLY');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  Strategy set:    perp_funding (paper-eligible; reused implementation)`);
  console.log(`  Tick interval:   ${SCAN_INTERVAL_MS}ms${MAX_TICKS > 0 ? ` (max ${MAX_TICKS} ticks)` : ''}`);
  console.log(`  State:           ${STATE_PATH}`);
  console.log(`  Ledger:          ${LEDGER_PATH}`);
  console.log(`  Isolation:       read-only VOOI adapter; no order/signing path; dedicated paper ledger only`);

  const cfg = loadConfig(REPO_ROOT);
  // Full clients back the read-only adapter; the strategy sees only the
  // narrowed read surface (see paper-ops-bridge.createVooiReadAdapter).
  const sharpe = new SharpeClient({ apiKey: cfg.apis.sharpe?.apiKey });
  const vooiFull = new VooiClient({ apiToken: cfg.apis.vooi?.apiToken });
  const vooiRead = createVooiReadAdapter(vooiFull);
  const sc = buildStrategyConfigs(cfg);
  const perpFunding = new PerpFundingStrategy(sharpe, vooiRead, sc.perpFunding);

  for (let i = 0; MAX_TICKS === 0 || i < MAX_TICKS; i++) {
    await tick(perpFunding);
    if (MAX_TICKS === 0 || i + 1 < MAX_TICKS) {
      await new Promise((r) => setTimeout(r, SCAN_INTERVAL_MS));
    }
  }
  console.log('[paper-ops] done');
}

main().catch((err) => {
  console.error('paper-ops fatal error:', err);
  process.exit(1);
});
