/**
 * ops-health-report.ts — one-shot operational health snapshot CLI.
 * (EM-OPS-002-R1 §5; R2 §3 + R3 §2/§3; R3-R2 §4.)
 *
 * Loads data/ops-health.json (if present), IDEMPOTENTLY ingests
 * daemon-worker records from run/*.restarts and run/*.cycles (persisted
 * line cursors — re-running never re-counts historical records) and the
 * append-only runner event log data/ops-health-events/<id>.jsonl (the
 * report is the single writer of the state file), evaluates the §5 rules
 * across three separated dimensions — process lifecycle, work cycles
 * (runner-recorded), data sources (direct or inferred) — and prints a
 * digest that contains ONLY operational state. No strategy profitability,
 * no paper-trading ROI (see docs/pnl-db-semantics-audit.md for why).
 * Uninstrumented dimensions are marked UNINSTRUMENTED, never shown healthy.
 *
 * Flags:
 *   --state PATH       ops-health state file (default data/ops-health.json)
 *   --run-dir PATH     worker record directory (default run/)
 *   --events-dir PATH  runner event-log directory (default data/ops-health-events)
 *   --notify           send warning/critical findings via TelegramAlerter
 *                      using TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID. Default is
 *                      OFF; tests use a capturing mock, never live sends.
 *   --json             print the machine-readable snapshot + findings
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OpsHealthStore, crashLoopStatus, sourceFreshness, type ServiceHealth } from '../lib/ops-health.js';
import { ingestHealthEvents } from '../lib/ops-health-events.js';
import { evaluateHealthState, buildOpsAlert } from '../lib/ops-alerts.js';
import { getManifestEntry, SERVICE_MANIFEST } from '../lib/service-manifest.js';

function argValue(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function ingestWorkerRestarts(store: OpsHealthStore, runDir: string): string[] {
  const ingested: string[] = [];
  if (!existsSync(runDir)) return ingested;
  for (const f of readdirSync(runDir)) {
    if (!f.endsWith('.restarts')) continue;
    const serviceId = f.replace(/\.restarts$/, '');
    try {
      store.ingestRestartsFile(serviceId, readFileSync(join(runDir, f), 'utf8'));
      ingested.push(serviceId);
    } catch {
      // unreadable restarts file — leave the service as recorded
    }
  }
  return ingested;
}

/**
 * Ingest daemon-worker.sh cycle files (run/<name>.cycles, one JSON object per
 * cycle written at the real loop boundary). This is what connects operational
 * health to RUNNING services (EM-OPS-002-R2 §3): the worker appends a record
 * per child exit and the report folds it into last-success/last-error/failure
 * counts via OpsHealthStore.ingestCyclesFile.
 */
function ingestWorkerCycles(store: OpsHealthStore, runDir: string): string[] {
  const ingested: string[] = [];
  if (!existsSync(runDir)) return ingested;
  for (const f of readdirSync(runDir)) {
    if (!f.endsWith('.cycles')) continue;
    const serviceId = f.replace(/\.cycles$/, '');
    try {
      store.ingestCyclesFile(serviceId, readFileSync(join(runDir, f), 'utf8'));
      ingested.push(serviceId);
    } catch {
      // unreadable cycles file — leave the service as recorded
    }
  }
  return ingested;
}

function renderService(s: ServiceHealth, nowMs: number): string[] {
  const lines: string[] = [];
  const entry = getManifestEntry(s.serviceId);
  const cls = entry?.serviceClass ?? 'unclassified';
  lines.push(`${s.serviceId}  [${cls}]`);
  // Dimension 1 — process lifecycle (worker child exit + restarts).
  lines.push('  process lifecycle (worker child exit / restarts):');
  lines.push(`    last success        : ${s.lastSuccessTs ?? 'never'}`);
  lines.push(`    last failure        : ${s.lastFailureTs ?? 'none'}${s.lastError ? ` — ${s.lastError}` : ''}`);
  lines.push(`    failures / total    : ${s.failureCount} / ${s.failureCount + s.successCount} (consecutive ${s.consecutiveFailures})`);
  const cl = crashLoopStatus(s, 10, 3, nowMs);
  lines.push(`    restarts            : ${s.restarts.length} recorded; in last 10min: ${cl.restartsInWindow}${cl.crashLoop ? ' — CRASH LOOP' : ''}`);
  lines.push(`    unexpected termination: ${s.unexpectedTermination.detected ? `YES (${s.unexpectedTermination.note ?? 'no detail'})` : 'none'}`);
  // Dimension 2 — work cycles (runner-recorded scan/collect boundary, R3 §3).
  // A long-running process with healthy process counters and no work-cycle
  // records is NOT healthy evidence — it is uninstrumented.
  const w = s.workCycles;
  const wcTotal = (w?.successCount ?? 0) + (w?.failureCount ?? 0);
  if (wcTotal === 0) {
    lines.push('  work cycles (scan/collect boundary): UNINSTRUMENTED — no runner records; process exit is the only evidence');
  } else {
    lines.push('  work cycles (scan/collect boundary):');
    lines.push(`    last success        : ${w!.lastSuccessTs ?? 'never'}`);
    lines.push(`    last failure        : ${w!.lastFailureTs ?? 'none'}${w!.lastError ? ` — ${w!.lastError}` : ''}`);
    lines.push(`    failures / total    : ${w!.failureCount} / ${wcTotal} (consecutive ${w!.consecutiveFailures})`);
  }
  // Dimension 3 — data sources: direct records only. Declared-but-unrecorded
  // sources are marked uninstrumented, never presented as healthy.
  const declared = entry?.dataSources ?? [];
  const sources = Object.entries(s.dataSources);
  const unrecordedDeclared = declared.filter((d) => !s.dataSources[d]);
  if (sources.length === 0 && unrecordedDeclared.length === 0) {
    lines.push('  data sources        : (none declared, none recorded)');
  } else {
    lines.push('  data sources (direct records):');
    for (const [id, ds] of sources) {
      const f = sourceFreshness(s, id, 30, nowMs);
      lines.push(`    source ${id.padEnd(18)}: ${f}${ds.consecutiveFailures > 0 ? ` (${ds.consecutiveFailures} consecutive failures)` : ''} last-ok ${ds.lastOkTs ?? 'never'}`);
    }
    if (unrecordedDeclared.length > 0) {
      lines.push(`    UNINSTRUMENTED (declared, no direct record; only inferred from cycle failures): ${unrecordedDeclared.join(', ')}`);
    }
  }
  return lines;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const statePath = argValue('--state', args) ?? 'data/ops-health.json';
  const runDir = argValue('--run-dir', args) ?? 'run';
  const eventsDir = argValue('--events-dir', args) ?? 'data/ops-health-events';
  const doNotify = args.includes('--notify');
  const asJson = args.includes('--json');

  const store = OpsHealthStore.load(statePath);
  const ingestedRestarts = ingestWorkerRestarts(store, runDir);
  const ingestedCycles = ingestWorkerCycles(store, runDir);
  // Runner-side health events (EM-OPS-002-R3-R2 §4): runners APPEND to
  // data/ops-health-events/<id>.jsonl; this report is the single writer of
  // the state file and folds the appended events in idempotently.
  const ingestedEvents = ingestHealthEvents(store, eventsDir);
  // Persist the folded-in cycle/restart/event records so a later report (or a
  // Supervisor-side read of data/ops-health.json) sees real per-service
  // last-success/last-error state, not an empty file (EM-OPS-002-R2 §3).
  store.save();
  const snapshot = store.snapshot();
  const nowMs = Date.now();
  // Pass manifest-declared data sources so data-source-degraded findings can
  // be inferred from cycle failures even before a runner records direct
  // freshness.
  const dataSourceLookup = (serviceId: string): string[] => getManifestEntry(serviceId)?.dataSources ?? [];
  const findings = evaluateHealthState(snapshot, nowMs, dataSourceLookup);

  const suppressed = SERVICE_MANIFEST.filter((s) => s.serviceClass === 'disabled-suppressed');

  if (asJson) {
    console.log(JSON.stringify({ snapshot, findings, suppressed: suppressed.map((s) => s.id), ingestedCycles: ingestedCycles, ingestedRestarts, ingestedEvents }, null, 2));
  } else {
    const lines: string[] = [];
    lines.push('=== Operational Health Digest (EM-OPS-002-R1 §5 / R2 §3) ===');
    const cycleLine = ingestedCycles.length ? `; cycles ingested for: ${ingestedCycles.join(', ')}` : '';
    lines.push(`state file: ${statePath}; worker restarts ingested for: ${ingestedRestarts.length ? ingestedRestarts.join(', ') : '(none)'}${cycleLine}; runner events folded: ${ingestedEvents}`);
    lines.push('');
    const services = Object.values(snapshot.services);
    if (services.length === 0) {
      lines.push('(no service health recorded yet — daemon-worker.sh appends run/<name>.cycles per cycle)');
    } else {
      for (const s of services) lines.push(...renderService(s, nowMs), '');
    }
    lines.push('Suppressed / blocked (must not be started):');
    for (const s of suppressed) lines.push(`  - ${s.id}${s.exclusionReason ? ` — ${s.exclusionReason}` : ''}`);
    lines.push('');
    lines.push(`Findings: ${findings.length === 0 ? 'none' : ''}`);
    for (const f of findings) lines.push(`  [${f.severity.toUpperCase()}] ${f.event.kind} — ${f.event.serviceId}: ${f.event.detail}`);
    lines.push('');
    lines.push('NOTE: operational health only. Service health implies nothing about strategy profitability (docs/pnl-db-semantics-audit.md).');
    console.log(lines.join('\n'));
  }

  if (doNotify) {
    const { TelegramAlerter } = await import('@edge/alerts');
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!botToken || !chatId) {
      console.error('--notify requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID');
      process.exit(2);
    }
    // --notify-dry-run exercises the full notify path with ZERO network
    // sends (TelegramAlerter dryRun) — safe verification of semantics.
    const dryRun = args.includes('--notify-dry-run');
    const alerter = new TelegramAlerter({ botToken, chatId, dryRun });
    for (const f of findings) {
      await alerter.sendAlert(buildOpsAlert(f.event, f.severity));
    }
    console.log(`notify: ${dryRun ? 'DRY-RUN ' : ''}sent ${findings.length} operational alert(s) with warning/critical severity`);
  }

  const criticals = findings.filter((f) => f.severity === 'critical').length;
  process.exit(criticals > 0 ? 1 : 0);
}

const isMain = process.argv[1]?.includes('ops-health-report');
if (isMain) main().catch((e) => {
  console.error(`ops-health-report failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
