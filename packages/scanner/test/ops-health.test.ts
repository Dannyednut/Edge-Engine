/**
 * EM-OPS-002-R1 §5 — Operational health + alert semantics tests.
 * All notifications go through a capturing MOCK alerter; no network.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  OpsHealthStore, crashLoopStatus, sourceFreshness, dataSourceDegraded,
  type ServiceHealth,
} from '../src/lib/ops-health.js';
import { appendHealthEvent, ingestEventsContent } from '../src/lib/ops-health-events.js';
import { recordWorkCycle, recordSourceResult } from '../src/lib/ops-health-cycle.js';
import { severityForEvent, buildOpsAlert, evaluateServiceHealth, evaluateHealthState } from '../src/lib/ops-alerts.js';
import { getManifestEntry } from '../src/lib/service-manifest.js';
import { makeManifestSandbox } from './helpers/manifest-sandbox.js';
import type { Alert } from '@edge/types';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../../..');
const TSX = join(ROOT, 'node_modules/.bin/tsx');
const OPS_HEALTH_REPORT = join(ROOT, 'packages/scanner/src/runners/ops-health-report.ts');
const OPS_HEALTH_RECORD = join(ROOT, 'packages/scanner/src/runners/ops-health-record.ts');
const STUB_EXIT0 = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-exit0.sh');

let tmp: string;
function newTmp(): string {
  tmp = mkdtempSync(join(tmpdir(), 'emops002-ops-'));
  return tmp;
}

const H = (serviceId: string): ServiceHealth => ({
  serviceId, lastSuccessTs: null, lastFailureTs: null, lastError: null,
  failureCount: 0, consecutiveFailures: 0, successCount: 0, restarts: [],
  unexpectedTermination: { detected: false, lastTs: null, note: null },
  dataSources: {},
});

function minAgo(min: number): string {
  return new Date(Date.now() - min * 60_000).toISOString();
}

describe('EM-OPS-002-R1 §5 operational health', () => {
  it('H1 recordCycle tracks last success, last error and consecutive failures', () => {
    const dir = newTmp();
    const store = new OpsHealthStore(join(dir, 'ops-health.json'));
    store.recordCycle('all-runner', { ok: true, ts: '2026-12-07T10:00:00Z' });
    store.recordCycle('all-runner', { ok: false, error: 'VOOI fetch failed', ts: '2026-12-07T10:01:00Z' });
    store.recordCycle('all-runner', { ok: false, error: 'VOOI fetch failed', ts: '2026-12-07T10:02:00Z' });
    const s = store.snapshot().services['all-runner'];
    expect(s.lastSuccessTs).toBe('2026-12-07T10:00:00Z');
    expect(s.lastFailureTs).toBe('2026-12-07T10:02:00Z');
    expect(s.lastError).toBe('VOOI fetch failed');
    expect(s.failureCount).toBe(2);
    expect(s.consecutiveFailures).toBe(2);
    expect(s.successCount).toBe(1);
    store.save();
    expect(existsSync(join(dir, 'ops-health.json'))).toBe(true);
    // roundtrip
    const store2 = OpsHealthStore.load(join(dir, 'ops-health.json'));
    expect(store2.snapshot().services['all-runner'].consecutiveFailures).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('H2 data-source freshness: fresh / stale / never + degraded flag', () => {
    const s = H('khype-timeseries');
    s.dataSources['defillama'] = { lastOkTs: minAgo(5), lastFailTs: null, consecutiveFailures: 0, lastError: null };
    s.dataSources['hyperevm-rpc'] = { lastOkTs: minAgo(120), lastFailTs: minAgo(2), consecutiveFailures: 4, lastError: 'ECONNRESET' };
    expect(sourceFreshness(s, 'defillama', 30)).toBe('fresh');
    expect(sourceFreshness(s, 'hyperevm-rpc', 30)).toBe('stale');
    expect(sourceFreshness(s, 'vooi', 30)).toBe('never');
    expect(dataSourceDegraded(s, 'defillama', 30)).toBe(false);
    expect(dataSourceDegraded(s, 'hyperevm-rpc', 30)).toBe(true);
    expect(dataSourceDegraded(s, 'vooi', 30)).toBe(true);
  });

  it('H3 crash-loop: 3+ restarts inside the 10-minute window', () => {
    const s = H('paper-trader');
    s.restarts = [minAgo(9), minAgo(6), minAgo(2)];
    expect(crashLoopStatus(s).crashLoop).toBe(true);
    expect(crashLoopStatus(s).restartsInWindow).toBe(3);
    // 2 in window, 1 older → not a crash loop
    const s2 = H('paper-trader');
    s2.restarts = [minAgo(45), minAgo(6), minAgo(2)];
    expect(crashLoopStatus(s2).crashLoop).toBe(false);
  });

  it('H4 worker restarts files are ingestible (daemon-worker.sh run/*.restarts)', () => {
    const dir = newTmp();
    const store = new OpsHealthStore(join(dir, 'ops-health.json'));
    store.ingestRestartsFile('limusd-monitor', `${minAgo(3)}\n${minAgo(1)}\nnot-a-timestamp\n\n`);
    expect(store.snapshot().services['limusd-monitor'].restarts).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('H5 severity rules: operational events NEVER map to opportunity or info', () => {
    const events = [
      { kind: 'cycle-failure' as const, serviceId: 'all-runner', detail: 'x', consecutiveFailures: 1 },
      { kind: 'cycle-failure' as const, serviceId: 'all-runner', detail: 'x', consecutiveFailures: 2 },
      { kind: 'cycle-failure' as const, serviceId: 'all-runner', detail: 'x', consecutiveFailures: 3 },
      { kind: 'cycle-failure' as const, serviceId: 'all-runner', detail: 'x', consecutiveFailures: 7 },
      { kind: 'data-source-degraded' as const, serviceId: 'all-runner', detail: 'VOOI stale' },
      { kind: 'unexpected-termination' as const, serviceId: 'command-handler', detail: 'sigkill observed' },
      { kind: 'crash-loop' as const, serviceId: 'paper-trader', detail: '4 restarts/10min' },
    ];
    for (const e of events) {
      const sev = severityForEvent(e);
      expect(['warning', 'critical']).toContain(sev);
      expect(sev).not.toBe('opportunity');
      expect(sev).not.toBe('info');
      const alert = buildOpsAlert(e);
      expect(alert.severity).toBe(sev);
      expect(alert.channels).toEqual(['telegram']);
    }
    // escalation ladder boundaries
    expect(severityForEvent(events[0])).toBe('warning');
    expect(severityForEvent(events[2])).toBe('critical');
    expect(severityForEvent(events[5])).toBe('critical');
    expect(severityForEvent(events[6])).toBe('critical');
  });

  it('H6 evaluateServiceHealth emits findings for failures, crash-loops and terminations', () => {
    const s = H('command-handler');
    s.consecutiveFailures = 3;
    s.lastError = 'inbox parse error';
    s.restarts = [minAgo(5), minAgo(4), minAgo(3)];
    s.unexpectedTermination = { detected: true, lastTs: minAgo(2), note: 'exit code 137' };
    const findings = evaluateServiceHealth(s);
    const kinds = findings.map((f) => f.event.kind);
    expect(kinds).toContain('cycle-failure');
    expect(kinds).toContain('crash-loop');
    expect(kinds).toContain('unexpected-termination');
    expect(findings.filter((f) => f.severity === 'critical').length).toBe(3);
  });

  it('H7 mock alerter captures operational sends; live sends never attempted', async () => {
    // Capturing stand-in for TelegramAlerter (same sendAlert contract).
    const sent: Alert[] = [];
    const mockAlerter = { sendAlert: async (a: Alert) => { sent.push(a); return 12345; } };
    const state = { schemaVersion: 'edge.ops-health.v1', updatedAt: new Date().toISOString(), services: {} };
    const store = new OpsHealthStore(join(newTmp(), 'unused.json'));
    store.recordCycle('funding-runner', { ok: false, error: 'Sharpe timeout' });
    store.recordCycle('funding-runner', { ok: false, error: 'Sharpe timeout' });
    const snap = store.snapshot();
    for (const f of evaluateHealthState(snap)) {
      await mockAlerter.sendAlert(buildOpsAlert(f.event, f.severity));
    }
    expect(sent).toHaveLength(1);
    expect(sent[0].severity).toBe('warning');
    expect(sent[0].title).toContain('OPS-WARNING');
    expect(sent[0].title).toContain('funding-runner');
    // severity-level separation: no operational alert is ever an opportunity/info alert
    expect(sent.every((a) => a.severity !== 'opportunity' && a.severity !== 'info')).toBe(true);
    rmSync(tmp, { recursive: true, force: true });
  });

  it('H8 health snapshot contains no profitability fields by construction', () => {
    const dir = newTmp();
    const store = new OpsHealthStore(join(dir, 'ops-health.json'));
    store.recordCycle('all-runner', { ok: true });
    store.recordDataSource('all-runner', 'vooi', { ok: false, error: '503' });
    store.recordRestart('all-runner');
    store.markUnexpectedTermination('all-runner', 'test', undefined);
    const serialized = JSON.stringify(store.snapshot());
    for (const banned of ['realizedPnl', 'winRate', 'roi', 'ROI', 'realized_usd', 'startingCapital']) {
      expect(serialized.includes(banned)).toBe(false);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // ── EM-OPS-002-R2 §3 — health wired to real daemon cycles ─────────────

  it('H9 ingestCyclesFile folds daemon-worker.sh cycle records into last-success/last-error', () => {
    const dir = newTmp();
    const store = new OpsHealthStore(join(dir, 'ops-health.json'));
    store.ingestCyclesFile('all-runner', [
      '{"ts":"2026-12-08T05:00:00Z","ok":true,"exit":0}',
      '{"ts":"2026-12-08T05:01:00Z","ok":false,"exit":7}',
      'not-json',
      '{"ts":"2026-12-08T05:02:00Z","ok":false,"exit":1}',
    ].join('\n'));
    const s = store.snapshot().services['all-runner'];
    expect(s.successCount).toBe(1);
    expect(s.failureCount).toBe(2);
    expect(s.consecutiveFailures).toBe(2);
    expect(s.lastSuccessTs).toBe('2026-12-08T05:00:00Z');
    expect(s.lastFailureTs).toBe('2026-12-08T05:02:00Z');
    expect(s.lastError).toContain('exit code 1');
    rmSync(dir, { recursive: true, force: true });
  });

  it('H10 evaluateServiceHealth raises data-source-degraded (direct + inferred from cycle failures)', () => {
    // Direct: a recorded source that is stale.
    const s = H('all-runner');
    s.consecutiveFailures = 2;
    s.lastError = 'VOOI 503';
    s.dataSources['vooi'] = { lastOkTs: minAgo(120), lastFailTs: minAgo(2), consecutiveFailures: 3, lastError: '503' };
    const declared = getManifestEntry('all-runner')?.dataSources ?? [];
    expect(declared).toContain('sharpe');
    const findings = evaluateServiceHealth(s, Date.now(), declared, 30);
    const kinds = findings.map((f) => f.event.kind);
    expect(kinds).toContain('cycle-failure');
    expect(kinds).toContain('data-source-degraded');
    // Direct finding names the recorded stale source.
    expect(findings.some((f) => f.event.kind === 'data-source-degraded' && f.event.detail.includes('vooi'))).toBe(true);
    // Inferred finding names the declared-but-unrecorded sources (sharpe etc.).
    expect(findings.some((f) => f.event.kind === 'data-source-degraded' && f.event.detail.includes('inferred') && f.event.detail.includes('sharpe'))).toBe(true);
    // Operational findings are never opportunity/info.
    expect(findings.every((f) => f.severity === 'warning' || f.severity === 'critical')).toBe(true);
  });

  it('H11 ops-health-report ingests run/<name>.cycles, persists state, and raises a data-source-degraded finding', () => {
    const dir = newTmp();
    const runDir = join(dir, 'run');
    mkdirSync(runDir, { recursive: true });
    // A real cycle record as daemon-worker.sh would append it.
    writeFileSync(join(runDir, 'all-runner.cycles'), '{"ts":"2026-12-08T05:00:00Z","ok":false,"exit":1}\n');
    const statePath = join(dir, 'ops-health.json');
    const r = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--run-dir', runDir, '--json'], { encoding: 'utf8', timeout: 20000 });
    expect(r.status, `report failed: ${r.stderr}`).toBe(0);
    const out = JSON.parse(r.stdout);
    const svc = out.snapshot.services['all-runner'];
    expect(svc.failureCount).toBe(1);
    expect(svc.lastError).toContain('exit code 1');
    // State file was persisted (not just an in-memory snapshot).
    expect(existsSync(statePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(persisted.services['all-runner'].failureCount).toBe(1);
    // A data-source-degraded finding was raised (inferred from the cycle
    // failure + all-runner's manifest-declared sources).
    expect(out.findings.some((f: { event: { kind: string } }) => f.event.kind === 'data-source-degraded')).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('H12 ops-health-record CLI APPENDS data-source and termination events (single-writer safe, foldable)', () => {
    const dir = newTmp();
    const eventsDir = join(dir, 'ops-health-events');
    const run = (a: string[]) => spawnSync(TSX, [OPS_HEALTH_RECORD, ...a], { encoding: 'utf8', timeout: 20000, env: { ...process.env } });
    expect(run(['--service', 'khype-timeseries', '--event', 'data-source', '--source', 'defillama', '--status', 'ok', '--events-dir', eventsDir, '--ts', '2026-12-08T05:00:00Z']).status).toBe(0);
    expect(run(['--service', 'khype-timeseries', '--event', 'data-source', '--source', 'defillama', '--status', 'error', '--error', 'timeout', '--events-dir', eventsDir, '--ts', '2026-12-08T05:01:00Z']).status).toBe(0);
    expect(run(['--service', 'command-handler', '--event', 'termination', '--note', 'sigkill observed', '--events-dir', eventsDir]).status).toBe(0);
    // Events were APPENDED (no shared-state write): the state path was never created.
    const statePath = join(dir, 'ops-health.json');
    expect(existsSync(statePath)).toBe(false);
    // The report (single state writer) folds the appended events in. Its
    // exit code reflects findings (the recorded termination is a critical),
    // so accept the finding-driven exit codes here — the fold itself is
    // what this test asserts.
    const rep = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--events-dir', eventsDir, '--json'], { encoding: 'utf8', timeout: 20000 });
    expect([0, 1]).toContain(rep.status);
    const out = JSON.parse(rep.stdout);
    const kh = out.snapshot.services['khype-timeseries'];
    expect(kh.dataSources['defillama'].consecutiveFailures).toBe(1);
    expect(kh.dataSources['defillama'].lastError).toBe('timeout');
    expect(kh.dataSources['defillama'].lastOkTs).toBe('2026-12-08T05:00:00Z');
    const ch = out.snapshot.services['command-handler'];
    expect(ch.unexpectedTermination.detected).toBe(true);
    expect(ch.unexpectedTermination.note).toBe('sigkill observed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('H13 daemon-worker.sh appends a real cycle record on each child exit (loop-boundary wiring)', () => {
    // R3-R2 §2: the deployed gate has no runtime override, so this test runs
    // the sandbox COPY of the worker (its evaluator is the generated allow-all
    // stub — t-cycle is intentionally not in the real manifest).
    const sb = makeManifestSandbox('emops002-ops-');
    const runDir = join(sb.root, 'run');
    const r = spawnSync('bash', [sb.worker, 't-cycle', STUB_EXIT0], { env: sb.env(), encoding: 'utf8', timeout: 20000 });
    expect(r.status, `worker failed: ${r.stderr}\n${r.stdout}`).toBe(0);
    const cyclesPath = join(runDir, 't-cycle.cycles');
    expect(existsSync(cyclesPath)).toBe(true);
    const rec = JSON.parse(readFileSync(cyclesPath, 'utf8').trim());
    expect(rec.ok).toBe(true);
    expect(rec.exit).toBe(0);
    expect(rec.ts).toBeTruthy();
    // The report folds the real cycle record into health state.
    const statePath = join(sb.root, 'ops-health.json');
    const rep = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--run-dir', runDir, '--json'], { encoding: 'utf8', timeout: 20000 });
    expect(rep.status).toBe(0);
    const out = JSON.parse(rep.stdout);
    expect(out.snapshot.services['t-cycle'].successCount).toBe(1);
    rmSync(sb.root, { recursive: true, force: true });
  });

  // ── EM-OPS-002-R3 §2 — idempotent ingestion ───────────────────────────

  it('H14 ingesting the same files repeatedly never re-counts records (cursors persist)', () => {
    const dir = newTmp();
    const statePath = join(dir, 'ops-health.json');
    const cycles = [
      '{"ts":"2026-12-08T05:00:00Z","ok":true,"exit":0}',
      '{"ts":"2026-12-08T05:01:00Z","ok":false,"exit":7}',
      '{"ts":"2026-12-08T05:02:00Z","ok":false,"exit":7}',
    ].join('\n') + '\n';
    const restarts = ['2026-12-08T05:01:30Z', '2026-12-08T05:02:30Z'].join('\n') + '\n';
    // Three ingestion passes over UNCHANGED content (as three report runs
    // would do through OpsHealthStore.load → ingest → save → load …).
    for (let i = 0; i < 3; i++) {
      const store = OpsHealthStore.load(statePath);
      store.ingestCyclesFile('all-runner', cycles);
      store.ingestRestartsFile('all-runner', restarts);
      store.save();
    }
    const s = OpsHealthStore.load(statePath).snapshot().services['all-runner'];
    expect(s.failureCount).toBe(2);
    expect(s.successCount).toBe(1);
    expect(s.consecutiveFailures).toBe(2);
    expect(s.restarts).toHaveLength(2);
    expect(s.lastFailureTs).toBe('2026-12-08T05:02:00Z');
    expect(s.restarts[1]).toBe('2026-12-08T05:02:30Z');
    // Cursors are persisted with the state, indexing real content lines
    // (the phantom empty element of a trailing newline is trimmed, so the
    // next appended record lands inside the not-yet-ingested range).
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(raw.ingestion['all-runner']).toEqual({ cyclesLines: 3, restartsLines: 2 });
    // New records appended AFTER the cursor are picked up exactly once.
    const store2 = OpsHealthStore.load(statePath);
    store2.ingestCyclesFile('all-runner', cycles + '{"ts":"2026-12-08T05:03:00Z","ok":true,"exit":0}\n');
    const s2 = store2.snapshot().services['all-runner'];
    expect(s2.successCount).toBe(2);
    expect(s2.failureCount).toBe(2);
    expect(s2.consecutiveFailures).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('H15 partial/malformed cycle lines are skipped safely and never re-read', () => {
    const dir = newTmp();
    const statePath = join(dir, 'ops-health.json');
    const store = OpsHealthStore.load(statePath);
    store.ingestCyclesFile('all-runner', [
      '{"ts":"2026-12-08T06:00:00Z","ok":true,"exit":0}',
      '{"ts":"2026-12-08T06:01:0', // partial write (truncated mid-line)
      'not-json',
      '{"ok":false,"exit":1}', // valid JSON but no ts — ok flag still honored
      '{"ts":"2026-12-08T06:02:00Z","ok":false,"exit":1}',
    ].join('\n'));
    store.save();
    const s1 = OpsHealthStore.load(statePath).snapshot().services['all-runner'];
    expect(s1.successCount).toBe(1);
    expect(s1.failureCount).toBe(2);
    // Original timestamps preserved where present; record without ts got
    // an ingestion-time timestamp (not fabricated from other lines).
    expect(s1.lastFailureTs).toBe('2026-12-08T06:02:00Z');
    // Re-ingest the same content → nothing changes.
    const store2 = OpsHealthStore.load(statePath);
    store2.ingestCyclesFile('all-runner', [
      '{"ts":"2026-12-08T06:00:00Z","ok":true,"exit":0}',
      '{"ts":"2026-12-08T06:01:0',
      'not-json',
      '{"ok":false,"exit":1}',
      '{"ts":"2026-12-08T06:02:00Z","ok":false,"exit":1}',
    ].join('\n'));
    const s2 = store2.snapshot().services['all-runner'];
    expect(s2.successCount).toBe(1);
    expect(s2.failureCount).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('H16 report run twice against unchanged files: counters, timestamps and findings are stable', () => {
    const dir = newTmp();
    const runDir = join(dir, 'run');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'all-runner.cycles'), '{"ts":"2026-12-08T05:00:00Z","ok":true,"exit":0}\n{"ts":"2026-12-08T05:01:00Z","ok":false,"exit":1}\n');
    writeFileSync(join(runDir, 'all-runner.restarts'), '2026-12-08T05:01:10Z\n');
    const statePath = join(dir, 'ops-health.json');
    const runReport = () => {
      const r = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--run-dir', runDir, '--json'], { encoding: 'utf8', timeout: 20000 });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout);
      return { svc: out.snapshot.services['all-runner'], findings: out.findings };
    };
    const run1 = runReport();
    const run2 = runReport();
    const run3 = runReport();
    for (const later of [run2, run3]) {
      expect(later.svc.failureCount).toBe(run1.svc.failureCount);
      expect(later.svc.successCount).toBe(run1.svc.successCount);
      expect(later.svc.consecutiveFailures).toBe(run1.svc.consecutiveFailures);
      expect(later.svc.restarts).toEqual(run1.svc.restarts);
      expect(later.svc.lastFailureTs).toBe(run1.svc.lastFailureTs);
      expect(later.findings).toEqual(run1.findings);
    }
    expect(run1.svc.failureCount).toBe(1); // one historical failure, not three
    expect(run1.svc.restarts).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  // ── EM-OPS-002-R3 §3 — work-cycle dimension (real heartbeat) ──────────

  it('H17 recordWorkCycle is a distinct dimension from process lifecycle; findings prefer it', () => {
    const dir = newTmp();
    const statePath = join(dir, 'ops-health.json');
    const store = OpsHealthStore.load(statePath);
    // Process exited cleanly 3× (healthy process counters), while the scans
    // inside the live process failed 3× (unhealthy work cycles).
    store.recordCycle('all-runner', { ok: true, ts: '2026-12-08T06:00:00Z' });
    store.recordWorkCycle('all-runner', { ok: false, error: 'sub-scan timeout', ts: '2026-12-08T06:01:00Z' });
    store.recordWorkCycle('all-runner', { ok: false, error: 'sub-scan timeout', ts: '2026-12-08T06:02:00Z' });
    store.recordWorkCycle('all-runner', { ok: false, error: 'sub-scan timeout', ts: '2026-12-08T06:03:00Z' });
    const snap = store.snapshot();
    expect(snap.services['all-runner'].failureCount).toBe(0); // process dimension untouched
    expect(snap.services['all-runner'].workCycles.failureCount).toBe(3);
    const findings = evaluateServiceHealth(snap.services['all-runner'], Date.now(), getManifestEntry('all-runner')?.dataSources ?? []);
    const cf = findings.find((f) => f.event.kind === 'cycle-failure');
    expect(cf).toBeTruthy();
    expect(cf!.event.detail).toContain('work cycle');      // dimension named
    expect(cf!.event.detail).not.toContain('process exit');
    expect(cf!.severity).toBe('critical');                  // 3+ consecutive → critical
    // Inferred data-source degradation keys off the WORK dimension now.
    expect(findings.some((f) => f.event.kind === 'data-source-degraded' && f.event.detail.includes('inferred'))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('H18 the selected runners call the work-cycle recorder at their real boundaries', () => {
    // Static wiring assertions: each named runner imports the shared recorder
    // and calls it inside its genuine repeated-work function (collectOnce /
    // tick / poll pass). Runners cannot be executed offline (network), so the
    // integration path is pinned by these assertions plus H13/H17/H19
    // behavioral coverage of the shared implementation.
    const read = (f: string) => readFileSync(join(ROOT, 'packages/scanner/src/runners', f), 'utf8');
    const khype = read('khype-timeseries.ts');
    expect(khype).toContain("from '../lib/ops-health-cycle.js'");
    expect(khype).toContain("recordWorkCycle('khype-timeseries'");
    expect(khype).toContain("recordSourceResult('khype-timeseries', 'defillama'");
    const limusd = read('limusd-monitor.ts');
    expect(limusd).toContain("recordWorkCycle('limusd-monitor'");
    expect(limusd).toContain("recordSourceResult('limusd-monitor', 'hyperevm-rpc'");
    expect(limusd).toContain("recordSourceResult('limusd-monitor', 'defillama'");
    const allRunner = read('all-runner.ts');
    expect(allRunner).toContain("recordWorkCycle('all-runner'");
    const handler = read('command-handler.ts');
    expect(handler).toContain("recordWorkCycle('command-handler'");
    // All four call sites sit INSIDE the repeated-work path (between the
    // boundary function declaration and its setInterval/loop registration),
    // not after it.
    const between = (src: string, from: string, to: string) => {
      const a = src.indexOf(from);
      const b = src.indexOf(to, a);
      return src.slice(a, b === -1 ? undefined : b);
    };
    expect(between(khype, 'async function collectOnce', 'setInterval(collectOnce')).toContain("recordWorkCycle('khype-timeseries'");
    expect(between(limusd, 'async function collectOnce', 'setInterval(collectOnce')).toContain("recordWorkCycle('limusd-monitor'");
    expect(between(allRunner, 'async function tick', 'setInterval(tick,')).toContain("recordWorkCycle('all-runner'");
    expect(between(handler, 'async function main', 'main().catch')).toContain("recordWorkCycle('command-handler'");
  });

  it('H19 CLI work-cycle event appends to the event log; the report folds it into the work dimension', () => {
    const dir = newTmp();
    const eventsDir = join(dir, 'ops-health-events');
    const run = (a: string[]) => spawnSync(TSX, [OPS_HEALTH_RECORD, ...a], { encoding: 'utf8', timeout: 20000, env: { ...process.env } });
    expect(run(['--service', 'all-runner', '--event', 'work-cycle', '--status', 'ok', '--events-dir', eventsDir, '--ts', '2026-12-08T06:00:00Z']).status).toBe(0);
    expect(run(['--service', 'all-runner', '--event', 'work-cycle', '--status', 'error', '--error', 'sub-scan timeout', '--events-dir', eventsDir, '--ts', '2026-12-08T06:01:00Z']).status).toBe(0);
    // The CLI appended events only — the state file did not exist beforehand;
    // the report (single state writer) folds them in.
    const statePath = join(dir, 'ops-health.json');
    expect(existsSync(statePath)).toBe(false);
    const rep = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--events-dir', eventsDir, '--json'], { encoding: 'utf8', timeout: 20000 });
    expect(rep.status).toBe(0);
    const s = JSON.parse(rep.stdout).snapshot.services['all-runner'];
    expect(s.workCycles.successCount).toBe(1);
    expect(s.workCycles.failureCount).toBe(1);
    expect(s.workCycles.lastError).toBe('sub-scan timeout');
    expect(s.failureCount).toBe(0); // process dimension untouched
    rmSync(dir, { recursive: true, force: true });
  });

  it('H21 event ingestion is cursor-idempotent and preserves original timestamps', () => {
    const dir = newTmp();
    const statePath = join(dir, 'ops-health.json');
    const eventsDir = join(dir, 'ops-health-events');
    const eventsFile = join(eventsDir, 'all-runner.jsonl');
    mkdirSync(eventsDir, { recursive: true });
    writeFileSync(eventsFile, [
      '{"ts":"2026-12-08T07:00:00Z","kind":"work-cycle","ok":true}',
      '{"kind":"data-source","sourceId":"defillama","ok":false,"error":"timeout"}', // no ts → ingestion-time
      'partial-line',
      '{"ts":"2026-12-08T07:02:00Z","kind":"work-cycle","ok":false,"error":"boom"}',
    ].join('\n') + '\n');
    const store = OpsHealthStore.load(statePath);
    expect(ingestEventsContent(store, 'all-runner', readFileSync(eventsFile, 'utf8'))).toBe(3);
    store.save();
    // Re-ingest the same content → nothing changes.
    const store2 = OpsHealthStore.load(statePath);
    expect(ingestEventsContent(store2, 'all-runner', readFileSync(eventsFile, 'utf8'))).toBe(0);
    const s = store2.snapshot().services['all-runner'];
    expect(s.workCycles.successCount).toBe(1);
    expect(s.workCycles.failureCount).toBe(1);
    expect(s.workCycles.lastFailureTs).toBe('2026-12-08T07:02:00Z'); // original ts preserved
    expect(s.dataSources['defillama'].lastError).toBe('timeout');
    // New events appended after the cursor are picked up exactly once.
    appendHealthEvent('all-runner', { ts: '2026-12-08T07:03:00Z', kind: 'work-cycle', ok: true }, eventsDir);
    const store3 = OpsHealthStore.load(statePath);
    expect(ingestEventsContent(store3, 'all-runner', readFileSync(eventsFile, 'utf8'))).toBe(1);
    expect(store3.snapshot().services['all-runner'].workCycles.successCount).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  // ── EM-OPS-002-R3-R2 §4 — deterministic concurrent-writer regression ──

  it('H20 concurrent runner writers and concurrent reports: exact counts, no losses, no duplicates', async () => {
    const dir = newTmp();
    const eventsDir = join(dir, 'ops-health-events');
    const statePath = join(dir, 'ops-health.json');
    // Four concurrent CLI writer processes, each appending a distinct event.
    const writers: Array<Promise<number | null>> = [];
    const spawnWriter = (a: string[]) => new Promise<number | null>((res) => {
      const p = spawn(TSX, [OPS_HEALTH_RECORD, ...a, '--events-dir', eventsDir], { stdio: 'ignore' });
      p.on('exit', (c) => res(c));
      p.on('error', () => res(null));
    });
    writers.push(spawnWriter(['--service', 'all-runner', '--event', 'work-cycle', '--status', 'ok', '--ts', '2026-12-08T08:00:01Z']));
    writers.push(spawnWriter(['--service', 'all-runner', '--event', 'work-cycle', '--status', 'error', '--error', 'w2', '--ts', '2026-12-08T08:00:02Z']));
    writers.push(spawnWriter(['--service', 'all-runner', '--event', 'data-source', '--source', 'defillama', '--status', 'error', '--error', 'w3', '--ts', '2026-12-08T08:00:03Z']));
    writers.push(spawnWriter(['--service', 'all-runner', '--event', 'work-cycle', '--status', 'ok', '--ts', '2026-12-08T08:00:04Z']));
    // …and two CONCURRENT report runs racing the writers (each loads, ingests
    // and saves with its own unique tmp file).
    const reports: Array<Promise<number | null>> = [];
    for (let i = 0; i < 2; i++) {
      reports.push(new Promise<number | null>((res) => {
        const p = spawn(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--events-dir', eventsDir, '--run-dir', join(dir, 'run'), '--json'], { stdio: 'ignore' });
        p.on('exit', (c) => res(c));
        p.on('error', () => res(null));
      }));
    }
    const codes = await Promise.all([...writers, ...reports]);
    // Writers must succeed; the racing reports may exit 0 or 1 (their
    // findings-driven exit code), but never crash.
    expect(codes.slice(0, 4).every((c) => c === 0)).toBe(true);
    expect(codes.slice(4).every((c) => c === 0 || c === 1)).toBe(true);
    // The event file has exactly the four appended events, every line valid
    // (no interleaving corruption from concurrent appends).
    const lines = readFileSync(join(eventsDir, 'all-runner.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
    // A final report folds everything in exactly once.
    const fin = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--events-dir', eventsDir, '--run-dir', join(dir, 'run'), '--json'], { encoding: 'utf8', timeout: 30000 });
    expect(fin.status).toBe(0);
    const svc = JSON.parse(fin.stdout).snapshot.services['all-runner'];
    expect(svc.workCycles.successCount).toBe(2);
    expect(svc.workCycles.failureCount).toBe(1);
    expect(svc.dataSources['defillama'].lastError).toBe('w3');
    // And the idempotency guarantee holds after the concurrent storm.
    const again = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--events-dir', eventsDir, '--run-dir', join(dir, 'run'), '--json'], { encoding: 'utf8', timeout: 30000 });
    const svc2 = JSON.parse(again.stdout).snapshot.services['all-runner'];
    expect(svc2.workCycles).toEqual(svc.workCycles);
    expect(svc2.dataSources).toEqual(svc.dataSources);
    rmSync(dir, { recursive: true, force: true });
  });
});
