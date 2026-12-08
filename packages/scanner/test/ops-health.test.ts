/**
 * EM-OPS-002-R1 §5 — Operational health + alert semantics tests.
 * All notifications go through a capturing MOCK alerter; no network.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  OpsHealthStore, crashLoopStatus, sourceFreshness, dataSourceDegraded,
  type ServiceHealth,
} from '../src/lib/ops-health.js';
import { severityForEvent, buildOpsAlert, evaluateServiceHealth, evaluateHealthState } from '../src/lib/ops-alerts.js';
import { getManifestEntry } from '../src/lib/service-manifest.js';
import type { Alert } from '@edge/types';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../../..');
const TSX = join(ROOT, 'node_modules/.bin/tsx');
const OPS_HEALTH_REPORT = join(ROOT, 'packages/scanner/src/runners/ops-health-report.ts');
const OPS_HEALTH_RECORD = join(ROOT, 'packages/scanner/src/runners/ops-health-record.ts');
const DAEMON_WORKER = join(ROOT, 'scripts-explore/daemon-worker.sh');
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

  it('H12 ops-health-record CLI writes data-source and termination events (atomic, reloadable)', () => {
    const dir = newTmp();
    const statePath = join(dir, 'ops-health.json');
    const run = (a: string[]) => spawnSync(TSX, [OPS_HEALTH_RECORD, ...a], { encoding: 'utf8', timeout: 20000, env: { ...process.env } });
    expect(run(['--service', 'khype-timeseries', '--event', 'data-source', '--source', 'defillama', '--status', 'ok', '--state', statePath, '--ts', '2026-12-08T05:00:00Z']).status).toBe(0);
    expect(run(['--service', 'khype-timeseries', '--event', 'data-source', '--source', 'defillama', '--status', 'error', '--error', 'timeout', '--state', statePath, '--ts', '2026-12-08T05:01:00Z']).status).toBe(0);
    expect(run(['--service', 'command-handler', '--event', 'termination', '--note', 'sigkill observed', '--state', statePath]).status).toBe(0);
    const store = OpsHealthStore.load(statePath);
    const kh = store.snapshot().services['khype-timeseries'];
    expect(kh.dataSources['defillama'].consecutiveFailures).toBe(1);
    expect(kh.dataSources['defillama'].lastError).toBe('timeout');
    const ch = store.snapshot().services['command-handler'];
    expect(ch.unexpectedTermination.detected).toBe(true);
    expect(ch.unexpectedTermination.note).toBe('sigkill observed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('H13 daemon-worker.sh appends a real cycle record on each child exit (loop-boundary wiring)', () => {
    const dir = newTmp();
    const runDir = join(dir, 'run');
    const logDir = join(dir, 'logs');
    mkdirSync(runDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    const envv = { ...process.env, EDGE_RUN_DIR: runDir, EDGE_LOG_DIR: logDir, EDGE_MANIFEST_ENFORCE: '0' };
    // The stub exits 0 on its first cycle → the worker records one successful
    // cycle and stops (clean exit, no restart).
    const r = spawnSync('bash', [DAEMON_WORKER, 't-cycle', STUB_EXIT0], { env: envv, encoding: 'utf8', timeout: 20000 });
    expect(r.status, `worker failed: ${r.stderr}\n${r.stdout}`).toBe(0);
    const cyclesPath = join(runDir, 't-cycle.cycles');
    expect(existsSync(cyclesPath)).toBe(true);
    const rec = JSON.parse(readFileSync(cyclesPath, 'utf8').trim());
    expect(rec.ok).toBe(true);
    expect(rec.exit).toBe(0);
    expect(rec.ts).toBeTruthy();
    // The report folds the real cycle record into health state.
    const statePath = join(dir, 'ops-health.json');
    const rep = spawnSync(TSX, [OPS_HEALTH_REPORT, '--state', statePath, '--run-dir', runDir, '--json'], { encoding: 'utf8', timeout: 20000 });
    expect(rep.status).toBe(0);
    const out = JSON.parse(rep.stdout);
    expect(out.snapshot.services['t-cycle'].successCount).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });
});
