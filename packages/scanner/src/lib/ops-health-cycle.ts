/**
 * Work-cycle health recording — the runner-side half of operational health.
 * (EM-OPS-002-R3 §3.)
 *
 * R2 wired PROCESS-lifecycle health (worker child exit → run/<name>.cycles).
 * This module wires WORK-CYCLE health: the genuine repeated work boundary
 * INSIDE long-running runners (khype-timeseries collectOnce, limusd-monitor
 * collectOnce, all-runner tick, command-handler poll pass) and direct
 * data-source success/failure recorded where that information exists.
 *
 * Recording is observability-only and MUST never break a scan: every call is
 * best-effort and swallows its own errors (same policy as the runners'
 * appendObservation). The state path is EDGE_OPS_HEALTH_STATE or
 * data/ops-health.json.
 *
 * The ops-health-record CLI shares this exact implementation, so the operator
 * CLI and the wired runner call sites cannot drift apart.
 */
import { OpsHealthStore } from './ops-health.js';

export function healthStatePath(): string {
  return process.env.EDGE_OPS_HEALTH_STATE ?? 'data/ops-health.json';
}

/** Record one completed WORK cycle (scan/collect/poll boundary). Never throws. */
export function recordWorkCycle(serviceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
  try {
    const store = OpsHealthStore.load(healthStatePath());
    store.recordWorkCycle(serviceId, result);
    store.save();
  } catch {
    // observability must never break the scan
  }
}

/** Record direct data-source success/failure for a declared source. Never throws. */
export function recordSourceResult(serviceId: string, sourceId: string, result: { ok: boolean; error?: string; ts?: string }): void {
  try {
    const store = OpsHealthStore.load(healthStatePath());
    store.recordDataSource(serviceId, sourceId, result);
    store.save();
  } catch {
    // best-effort
  }
}

/** Mark an unexpected process termination observed by the runner. Never throws. */
export function recordUnexpectedTermination(serviceId: string, note: string, ts?: string): void {
  try {
    const store = OpsHealthStore.load(healthStatePath());
    store.markUnexpectedTermination(serviceId, note, ts);
    store.save();
  } catch {
    // best-effort
  }
}
