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

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface DataSourceHealth {
  lastOkTs: string | null;
  lastFailTs: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

/** Work-cycle health — the genuine repeated work boundary INSIDE a
 *  long-running runner (collectOnce / tick / poll pass), recorded by the
 *  runner itself. Distinct from process-lifecycle health (child exit +
 *  restarts): a live process with failing scans has healthy process
 *  counters and failing work cycles (EM-OPS-002-R3 §3). */
export interface WorkCycleHealth {
  lastSuccessTs: string | null;
  lastFailureTs: string | null;
  lastError: string | null;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
}

function emptyWorkCycles(): WorkCycleHealth {
  return { lastSuccessTs: null, lastFailureTs: null, lastError: null, successCount: 0, failureCount: 0, consecutiveFailures: 0 };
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
  /** Runner-recorded work cycles (scan/collect boundary). Absent in
   *  pre-R3 state files; migrated to an empty block on load, which the
   *  report renders as "uninstrumented" rather than healthy. */
  workCycles: WorkCycleHealth;
}

/** Per-service ingestion cursor, persisted with the state (EM-OPS-002-R3 §2).
 *  Counts the LEADING lines of run/<id>.cycles / run/<id>.restarts that have
 *  already been folded in, so re-running the report never re-counts
 *  historical records. Files are append-only, so a line index is a stable
 *  event identity; a truncated/rotated file simply re-ingests from its
 *  current length. */
export interface IngestionCursor {
  cyclesLines: number;
  restartsLines: number;
}

export interface OpsHealthState {
  schemaVersion: string;
  updatedAt: string;
  services: Record<string, ServiceHealth>;
  ingestion: Record<string, IngestionCursor>;
  /** Line cursors for the append-only runner event log
   *  (data/ops-health-events/<id>.jsonl), folded in by the report
   *  (EM-OPS-002-R3-R2 §4). Kept separate from `ingestion` so the
   *  worker-file cursor shape stays stable. */
  eventCursors: Record<string, number>;
}

const MAX_RESTARTS_kept = 50;

function emptyCursor(): IngestionCursor {
  return { cyclesLines: 0, restartsLines: 0 };
}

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
    workCycles: emptyWorkCycles(),
  };
}

/** Normalize a loaded (possibly pre-R3) service record: guarantee workCycles. */
function normalizeService(raw: ServiceHealth): ServiceHealth {
  return { ...raw, workCycles: raw.workCycles ?? emptyWorkCycles() };
}

export class OpsHealthStore {
  private state: OpsHealthState;
  constructor(private readonly path: string) {
    this.state = { schemaVersion: OPS_HEALTH_SCHEMA_VERSION, updatedAt: new Date().toISOString(), services: {}, ingestion: {}, eventCursors: {} };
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
      if (parsed.schemaVersion === OPS_HEALTH_SCHEMA_VERSION) {
        // Migrate pre-R3 state files that predate the ingestion cursors and
        // the work-cycle dimension.
        store.state = {
          ...parsed,
          ingestion: parsed.ingestion ?? {},
          eventCursors: parsed.eventCursors ?? {},
          services: Object.fromEntries(
            Object.entries(parsed.services ?? {}).map(([id, s]) => [id, normalizeService(s)]),
          ),
        };
      }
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

  private cursor(serviceId: string): IngestionCursor {
    if (!this.state.ingestion[serviceId]) this.state.ingestion[serviceId] = emptyCursor();
    return this.state.ingestion[serviceId];
  }

  /** Line cursor of the append-only runner event log for a service. */
  eventCursor(serviceId: string): number {
    return this.state.eventCursors[serviceId] ?? 0;
  }

  setEventCursor(serviceId: string, lines: number): void {
    this.state.eventCursors[serviceId] = lines;
    this.touch();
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

  /** Record one completed WORK cycle at the runner's genuine repeated work
   *  boundary (EM-OPS-002-R3 §3). Keeps process-lifecycle counters untouched. */
  recordWorkCycle(serviceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
    const s = this.service(serviceId);
    const w = s.workCycles ?? emptyWorkCycles();
    const ts = result.ts ?? new Date().toISOString();
    if (result.ok) {
      w.lastSuccessTs = ts;
      w.successCount++;
      w.consecutiveFailures = 0;
    } else {
      w.lastFailureTs = ts;
      w.lastError = result.error ?? 'unknown error';
      w.failureCount++;
      w.consecutiveFailures++;
    }
    s.workCycles = w;
    this.touch();
  }

  /** Ingest a daemon-worker.sh restarts file (one ISO timestamp per line),
   *  IDEMPOTENTLY (EM-OPS-002-R3 §2): only lines beyond the persisted cursor
   *  are folded in; blank/malformed lines are skipped safely and never
   *  re-read; the original event timestamps are preserved. The cursor indexes
   *  REAL content — the phantom empty element a trailing newline produces is
   *  trimmed, so the next appended record is never skipped. */
  ingestRestartsFile(serviceId: string, content: string): void {
    const cur = this.cursor(serviceId);
    const lines = content.split('\n');
    let end = lines.length;
    while (end > 0 && lines[end - 1].trim() === '') end--;
    const start = Math.min(cur.restartsLines, end);
    for (let i = start; i < end; i++) {
      const t = lines[i].trim();
      if (!t || Number.isNaN(Date.parse(t))) continue;
      this.recordRestart(serviceId, t);
    }
    cur.restartsLines = end;
    this.touch();
  }

  /**
   * Ingest a daemon-worker.sh cycles file (one JSON object per cycle, written
   * at the actual daemon loop boundary after each child exit):
   *   {"ts":"<iso>","ok":true|false,"exit":<code>}
   * IDEMPOTENT (EM-OPS-002-R3 §2): only lines beyond the persisted cursor are
   * folded in, so running the report repeatedly against unchanged files never
   * re-counts historical records. Malformed/partial lines are skipped safely
   * (counted nowhere, never re-read). The original event timestamp is used
   * verbatim — ingestion never rewrites when an event happened.
   */
  ingestCyclesFile(serviceId: string, content: string): void {
    const cur = this.cursor(serviceId);
    const lines = content.split('\n');
    // The cursor indexes REAL content: trim the phantom empty element a
    // trailing newline produces, otherwise the cursor overshoots by one and
    // the next appended record (inside the already-covered index range)
    // would never be ingested.
    let end = lines.length;
    while (end > 0 && lines[end - 1].trim() === '') end--;
    const start = Math.min(cur.cyclesLines, end);
    for (let i = start; i < end; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      let obj: { ts?: string; ok?: boolean; exit?: number } | null = null;
      try { obj = JSON.parse(t) as { ts?: string; ok?: boolean; exit?: number }; } catch { continue; }
      if (!obj || typeof obj.ok !== 'boolean') continue;
      this.recordCycle(serviceId, { ok: obj.ok, error: obj.ok ? undefined : `exit code ${obj.exit ?? '?'}`, ts: obj.ts });
    }
    cur.cyclesLines = end;
    this.touch();
  }

  markUnexpectedTermination(serviceId: string, note: string, ts?: string): void {
    const s = this.service(serviceId);
    s.unexpectedTermination = { detected: true, lastTs: ts ?? new Date().toISOString(), note };
    this.touch();
  }

  save(): void {
    this.touch();
    // Unique tmp name (R3-R2 §4): two concurrent writer processes must never
    // collide on the same temporary file; each writes its own tmp and the
    // final rename is atomic. The report is the only process that folds
    // events into this file, so a lost update between two concurrent REPORT
    // runs is re-derived from the append-only event log on the next run —
    // never lost permanently.
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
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
