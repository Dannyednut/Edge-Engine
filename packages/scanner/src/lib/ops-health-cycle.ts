/**
 * Work-cycle health recording — the runner-side half of operational health.
 * (EM-OPS-002-R3 §3; concurrency-safe in R3-R2 §4.)
 *
 * R2 wired PROCESS-lifecycle health (worker child exit → run/<name>.cycles).
 * This module wires WORK-CYCLE health: the genuine repeated work boundary
 * INSIDE long-running runners (khype-timeseries collectOnce, limusd-monitor
 * collectOnce, all-runner tick, command-handler poll pass) and direct
 * data-source success/failure recorded where that information exists.
 *
 * Writers are APPEND-ONLY (EM-OPS-002-R3-R2 §4): every call appends one JSON
 * line to data/ops-health-events/<serviceId>.jsonl and never touches the
 * shared state file, so four concurrent runner processes (and the report)
 * cannot read-modify-write or clobber one another. ops-health-report is the
 * single writer of the state file and folds appended events in idempotently.
 *
 * Recording is observability-only and MUST never break a scan: every call is
 * best-effort and swallows its own errors (same policy as the runners'
 * appendObservation). The events dir is EDGE_OPS_HEALTH_EVENTS_DIR or
 * data/ops-health-events.
 *
 * The ops-health-record CLI shares this exact implementation, so the operator
 * CLI and the wired runner call sites cannot drift apart.
 */
import { appendHealthEvent } from './ops-health-events.js';

/** Record one completed WORK cycle (scan/collect/poll boundary). Never throws. */
export function recordWorkCycle(serviceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
  appendHealthEvent(serviceId, {
    kind: 'work-cycle',
    ok: result.ok,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.ts !== undefined ? { ts: result.ts } : {}),
  });
}

/** Record direct data-source success/failure for a declared source. Never throws. */
export function recordSourceResult(serviceId: string, sourceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
  appendHealthEvent(serviceId, {
    kind: 'data-source',
    sourceId,
    ok: result.ok,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.ts !== undefined ? { ts: result.ts } : {}),
  });
}

/** Mark an unexpected process termination observed by the runner. Never throws. */
export function recordUnexpectedTermination(serviceId: string, note: string, ts?: string): void {
  appendHealthEvent(serviceId, {
    kind: 'termination',
    note,
    ...(ts !== undefined ? { ts } : {}),
  });
}
