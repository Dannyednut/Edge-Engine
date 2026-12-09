/**
 * Append-only operational-health event log — the concurrency-safe writer
 * path for runner-side health recording. (EM-OPS-002-R3-R2 §4.)
 *
 * R3 wired four independent long-running processes as health writers. Having
 * each of them load data/ops-health.json, mutate it and save() creates
 * read-modify-write races and tmp-file collisions between concurrent
 * processes. The fix is a single-writer architecture:
 *
 *   - Runners (and the ops-health-record CLI) only APPEND one JSON line per
 *     event to data/ops-health-events/<serviceId>.jsonl. Each append is one
 *     write() call, so concurrent appends are line-atomic and nothing is
 *     ever read-modify-written.
 *   - ops-health-report is the ONLY writer of data/ops-health.json. It folds
 *     appended events in IDEMPOTENTLY with a persisted per-service line
 *     cursor (same scheme as the worker .cycles/.restarts files), then saves
 *     atomically with a unique tmp name. A lost update between two
 *     concurrent report runs is re-derived from the event log on the next
 *     run — nothing is lost permanently.
 *
 * Original event timestamps are preserved verbatim; blank/malformed lines
 * are skipped safely and never re-read.
 */
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { OpsHealthStore } from './ops-health.js';

export type OpsHealthEventKind = 'work-cycle' | 'data-source' | 'termination';

export interface OpsHealthEvent {
  /** Original event time, preserved verbatim through ingestion. */
  ts?: string;
  kind: OpsHealthEventKind;
  ok?: boolean;
  error?: string;
  sourceId?: string;
  note?: string;
}

/** Events dir override follows the same relocation pattern as
 *  EDGE_RUN_DIR / EDGE_LOG_DIR (test isolation only — it moves WHERE events
 *  are written, never what is recorded). */
export function healthEventsDir(): string {
  return process.env.EDGE_OPS_HEALTH_EVENTS_DIR ?? 'data/ops-health-events';
}

function eventsFile(dir: string, serviceId: string): string {
  return join(dir, `${serviceId}.jsonl`);
}

/** Append one event for a service. ONE write() call per event; never throws
 *  (observability must not break a scan). */
export function appendHealthEvent(serviceId: string, event: OpsHealthEvent, dir = healthEventsDir()): void {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(eventsFile(dir, serviceId), JSON.stringify(event) + '\n', 'utf8');
  } catch {
    // best-effort
  }
}

/** Fold appended events into the store IDEMPOTENTLY, using the persisted
 *  per-service line cursor. Returns the number of folded events. */
export function ingestHealthEvents(store: OpsHealthStore, dir = healthEventsDir()): number {
  if (!existsSync(dir)) return 0;
  let folded = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    const serviceId = f.slice(0, -'.jsonl'.length);
    let content = '';
    try { content = readFileSync(join(dir, f), 'utf8'); } catch { continue; }
    folded += ingestEventsContent(store, serviceId, content);
  }
  return folded;
}

/** Ingest one service's event content with its persisted cursor. Exposed for
 *  deterministic store-level tests; the report uses ingestHealthEvents. */
export function ingestEventsContent(store: OpsHealthStore, serviceId: string, content: string): number {
  const lines = content.split('\n');
  // The cursor indexes REAL content: trim the phantom empty element a
  // trailing newline produces (same fix as the worker-file ingestion).
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  const start = Math.min(store.eventCursor(serviceId), end);
  let folded = 0;
  for (let i = start; i < end; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    let ev: OpsHealthEvent | null = null;
    try { ev = JSON.parse(t) as OpsHealthEvent; } catch { continue; }
    if (!ev || typeof ev.kind !== 'string') continue;
    applyEvent(store, serviceId, ev);
    folded++;
  }
  store.setEventCursor(serviceId, end);
  return folded;
}

function applyEvent(store: OpsHealthStore, serviceId: string, ev: OpsHealthEvent): void {
  if (ev.kind === 'work-cycle' && typeof ev.ok === 'boolean') {
    store.recordWorkCycle(serviceId, { ok: ev.ok, error: ev.error, ts: ev.ts });
  } else if (ev.kind === 'data-source' && typeof ev.sourceId === 'string' && typeof ev.ok === 'boolean') {
    store.recordDataSource(serviceId, ev.sourceId, { ok: ev.ok, error: ev.error, ts: ev.ts });
  } else if (ev.kind === 'termination') {
    store.markUnexpectedTermination(serviceId, ev.note ?? 'unexpected termination recorded by runner', ev.ts);
  }
  // Unknown kinds are folded nowhere but still consumed by the cursor —
  // forward-compatible with future event types.
}
