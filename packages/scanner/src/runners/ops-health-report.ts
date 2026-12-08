/**
 * ops-health-report.ts — one-shot operational health snapshot CLI.
 * (EM-OPS-002-R1 §5.)
 *
 * Loads data/ops-health.json (if present), ingests daemon-worker restart
 * files from run/*.restarts, evaluates the §5 rules and prints a health
 * digest that contains ONLY operational state — no strategy profitability,
 * no paper-trading ROI (see docs/pnl-db-semantics-audit.md for why).
 *
 * Flags:
 *   --state PATH   ops-health state file (default data/ops-health.json)
 *   --notify       send warning/critical findings via TelegramAlerter
 *                  using TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID. Default is
 *                  OFF; tests use a capturing mock, never live sends.
 *   --json         print the machine-readable snapshot + findings
 */
import { OpsHealthStore, crashLoopStatus, sourceFreshness, type ServiceHealth } from '../lib/ops-health.js';
import { evaluateHealthState, buildOpsAlert } from '../lib/ops-alerts.js';
import { SERVICE_MANIFEST, getManifestEntry } from '../lib/service-manifest.js';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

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
  lines.push(`  last success        : ${s.lastSuccessTs ?? 'never'}`);
  lines.push(`  last failure        : ${s.lastFailureTs ?? 'none'}${s.lastError ? ` — ${s.lastError}` : ''}`);
  lines.push(`  failures / total    : ${s.failureCount} / ${s.failureCount + s.successCount} (consecutive ${s.consecutiveFailures})`);
  const cl = crashLoopStatus(s, 10, 3, nowMs);
  lines.push(`  restarts            : ${s.restarts.length} recorded; in last 10min: ${cl.restartsInWindow}${cl.crashLoop ? ' — CRASH LOOP' : ''}`);
  lines.push(`  unexpected termination: ${s.unexpectedTermination.detected ? `YES (${s.unexpectedTermination.note ?? 'no detail'})` : 'none'}`);
  const sources = Object.entries(s.dataSources);
  if (sources.length === 0) {
    lines.push('  data sources        : (none recorded)');
  } else {
    for (const [id, ds] of sources) {
      const f = sourceFreshness(s, id, 30, nowMs);
      lines.push(`  source ${id.padEnd(18)}: ${f}${ds.consecutiveFailures > 0 ? ` (${ds.consecutiveFailures} consecutive failures)` : ''} last-ok ${ds.lastOkTs ?? 'never'}`);
    }
  }
  return lines;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const statePath = argValue('--state', args) ?? 'data/ops-health.json';
  const runDir = argValue('--run-dir', args) ?? 'run';
  const doNotify = args.includes('--notify');
  const asJson = args.includes('--json');

  const store = OpsHealthStore.load(statePath);
  const ingestedRestarts = ingestWorkerRestarts(store, runDir);
  const ingestedCycles = ingestWorkerCycles(store, runDir);
  // Persist the folded-in cycle/restart records so a later report (or a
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
    console.log(JSON.stringify({ snapshot, findings, suppressed: suppressed.map((s) => s.id), ingestedCycles: ingestedCycles, ingestedRestarts }, null, 2));
  } else {
    const lines: string[] = [];
    lines.push('=== Operational Health Digest (EM-OPS-002-R1 §5 / R2 §3) ===');
    const cycleLine = ingestedCycles.length ? `; cycles ingested for: ${ingestedCycles.join(', ')}` : '';
    lines.push(`state file: ${statePath}; worker restarts ingested for: ${ingestedRestarts.length ? ingestedRestarts.join(', ') : '(none)'}${cycleLine}`);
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
