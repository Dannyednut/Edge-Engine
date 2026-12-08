/**
 * Operational health — last-success/failure, data-source freshness,
 * restarts and crash-loop tracking per managed service.
 * (EM-OPS-002-R1 §5.)
 *
 * Operational state only. Nothing in this module measures or implies
 * strategy profitability; health and profit are separate concerns.
 *
 * State file: JSON at data/ops-health.json (atomic tmp+rename writes).
 * Workers already append restart timestamps to run/<name>.restarts
 * (daemon-worker.sh, EM-OPS-002-R1 §3); ingestRestartsFile() folds that
 * record in so crash-loop status does not depend on log scraping.
 */

export const OPS_HEALTH_SCHEMA_VERSION = 'edge.ops-health.v1';

import { readFileSync, writeFileSync, renameSync } from 'node:fs';

export interface DataSourceHealth {
  lastOkTs: string | null;
  lastFailTs: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface ServiceHealth {
  serviceId: string;
  lastSuccessTs: string | null;
  lastFailureTs: string | null;
  lastError: string | null;
  failureCount: number;
  consecutiveFailures: number;
  successCount: number;
  restarts: string[];
  unexpectedTermination: { detected: boolean; lastTs: string | null; note: string | null };
  dataSources: Record<string, DataSourceHealth>;
}

export interface OpsHealthState {
  schemaVersion: string;
  updatedAt: string;
  services: Record<string, ServiceHealth>;
}

const MAX_RESTARTS_kept = 50;

function emptyService(serviceId: string): ServiceHealth {
  return {
    serviceId,
    lastSuccessTs: null,
    lastFailureTs: null,
    lastError: null,
    failureCount: 0,
    consecutiveFailures: 0,
    successCount: 0,
    restarts: [],
    unexpectedTermination: { detected: false, lastTs: null, note: null },
    dataSources: {},
  };
}

export class OpsHealthStore {
  private state: OpsHealthState;
  constructor(private readonly path: string) {
    this.state = { schemaVersion: OPS_HEALTH_SCHEMA_VERSION, updatedAt: new Date().toISOString(), services: {} };
  }

  static load(path: string): OpsHealthStore {
    const store = new OpsHealthStore(path);
    let text: string | null = null;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      text = null;
    }
    if (text) {
      const parsed = JSON.parse(text) as OpsHealthState;
      if (parsed.schemaVersion === OPS_HEALTH_SCHEMA_VERSION) store.state = parsed;
    }
    return store;
  }

  snapshot(): OpsHealthState {
    return JSON.parse(JSON.stringify(this.state)) as OpsHealthState;
  }

  service(serviceId: string): ServiceHealth {
    if (!this.state.services[serviceId]) this.state.services[serviceId] = emptyService(serviceId);
    return this.state.services[serviceId];
  }

  recordCycle(serviceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
    const s = this.service(serviceId);
    const ts = result.ts ?? new Date().toISOString();
    if (result.ok) {
      s.lastSuccessTs = ts;
      s.successCount++;
      s.consecutiveFailures = 0;
    } else {
      s.lastFailureTs = ts;
      s.lastError = result.error ?? 'unknown error';
      s.failureCount++;
      s.consecutiveFailures++;
    }
    this.touch();
  }

  recordDataSource(serviceId: string, sourceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
    const s = this.service(serviceId);
    const ds = s.dataSources[sourceId] ?? { lastOkTs: null, lastFailTs: null, consecutiveFailures: 0, lastError: null };
    const ts = result.ts ?? new Date().toISOString();
    if (result.ok) {
      ds.lastOkTs = ts;
      ds.consecutiveFailures = 0;
    } else {
      ds.lastFailTs = ts;
      ds.consecutiveFailures++;
      ds.lastError = result.error ?? 'unknown error';
    }
    s.dataSources[sourceId] = ds;
    this.touch();
  }

  recordRestart(serviceId: string, ts?: string): void {
    const s = this.service(serviceId);
    s.restarts.push(ts ?? new Date().toISOString());
    if (s.restarts.length > MAX_RESTARTS_kept) s.restarts = s.restarts.slice(-MAX_RESTARTS_kept);
    this.touch();
  }

  /** Ingest a daemon-worker.sh restarts file (one ISO timestamp per line). */
  ingestRestartsFile(serviceId: string, content: string): void {
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (!t || Number.isNaN(Date.parse(t))) continue;
      this.recordRestart(serviceId, t);
    }
  }

  /**
   * Ingest a daemon-worker.sh cycles file (one JSON object per cycle, written
   * at the actual daemon loop boundary after each child exit):
   *   {"ts":"<iso>","ok":true|false,"exit":<code>}
   * This is what connects operational health to RUNNING services — the worker
   * appends a record per cycle (EM-OPS-002-R2 §3) and the report folds it in.
   */
  ingestCyclesFile(serviceId: string, content: string): void {
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      let obj: { ts?: string; ok?: boolean; exit?: number } | null = null;
      try { obj = JSON.parse(t) as { ts?: string; ok?: boolean; exit?: number }; } catch { continue; }
      if (!obj || typeof obj.ok !== 'boolean') continue;
      this.recordCycle(serviceId, { ok: obj.ok, error: obj.ok ? undefined : `exit code ${obj.exit ?? '?'}`, ts: obj.ts });
    }
  }

  markUnexpectedTermination(serviceId: string, note: string, ts?: string): void {
    const s = this.service(serviceId);
    s.unexpectedTermination = { detected: true, lastTs: ts ?? new Date().toISOString(), note };
    this.touch();
  }

  save(): void {
    const tmp = `${this.path}.tmp`;
    this.touch();
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
    renameSync(tmp, this.path);
  }

  private touch(): void {
    this.state.updatedAt = new Date().toISOString();
  }
}

// ── Derived, pure health rules (unit-tested directly) ────────────────

export interface CrashLoopStatus {
  crashLoop: boolean;
  restartsInWindow: number;
  windowMinutes: number;
  threshold: number;
}

export function crashLoopStatus(service: ServiceHealth, windowMinutes = 10, threshold = 3, nowMs = Date.now()): CrashLoopStatus {
  const cutoff = nowMs - windowMinutes * 60_000;
  const inWindow = service.restarts.filter((r) => Date.parse(r) >= cutoff).length;
  return { crashLoop: inWindow >= threshold, restartsInWindow: inWindow, windowMinutes, threshold };
}

export type Freshness = 'fresh' | 'stale' | 'never';

export function sourceFreshness(service: ServiceHealth, sourceId: string, maxAgeMinutes: number, nowMs = Date.now()): Freshness {
  const ds = service.dataSources[sourceId];
  if (!ds || !ds.lastOkTs) return 'never';
  const age = nowMs - Date.parse(ds.lastOkTs);
  if (!Number.isFinite(age)) return 'never';
  return age <= maxAgeMinutes * 60_000 ? 'fresh' : 'stale';
}

export function dataSourceDegraded(service: ServiceHealth, sourceId: string, maxAgeMinutes: number, nowMs = Date.now()): boolean {
  const f = sourceFreshness(service, sourceId, maxAgeMinutes, nowMs);
  return f !== 'fresh';
}
