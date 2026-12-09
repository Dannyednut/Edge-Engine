/**
 * Operational-health alerting semantics. (EM-OPS-002-R1 §5.)
 *
 * Rule zero: operational failures are NEVER 'opportunity' severity.
 * Opportunity alerts come from strategy scanners; operational alerts come
 * from this module and are 'warning' or 'critical' only. Health must be
 * distinguishable from profit at the severity level, not just in prose.
 *
 * Escalation ladder:
 *   - first/second consecutive failure, or a single degraded data source → warning
 *   - 3+ consecutive cycle failures → critical
 *   - crash-loop (>=3 restarts/10min, from lib/ops-health.ts) → critical
 *   - unexpected process termination → critical
 *
 * Notifications go through the EXISTING TelegramAlerter (packages/alerts)
 * with the standard Alert shape; tests inject a capturing mock and no
 * live Telegram message is ever sent from this module or its tests.
 */
import type { Alert } from '@edge/types';
import { crashLoopStatus, sourceFreshness, type OpsHealthState, type ServiceHealth } from './ops-health.js';

export interface OpsEvent {
  kind: 'cycle-failure' | 'data-source-degraded' | 'unexpected-termination' | 'crash-loop';
  serviceId: string;
  detail: string;
  consecutiveFailures?: number;
}

/** Map an operational event to warning/critical. Never 'opportunity', never 'info'. */
export function severityForEvent(event: OpsEvent): 'warning' | 'critical' {
  if (event.kind === 'unexpected-termination' || event.kind === 'crash-loop') return 'critical';
  if (event.kind === 'cycle-failure' && (event.consecutiveFailures ?? 1) >= 3) return 'critical';
  return 'warning';
}

const SEVERITY_PREFIX: Record<'warning' | 'critical', string> = {
  warning: '⚠️ OPS-WARNING',
  critical: '🛑 OPS-CRITICAL',
};

/** Build a standard Alert from an operational event (no network involved). */
export function buildOpsAlert(event: OpsEvent, severity?: 'warning' | 'critical'): Alert {
  const sev = severity ?? severityForEvent(event);
  return {
    id: `ops_${event.kind}_${event.serviceId}_${Date.now()}`,
    ts: Date.now(),
    severity: sev,
    title: `${SEVERITY_PREFIX[sev]} ${event.serviceId}`,
    body: `${event.kind.replace(/-/g, ' ').toUpperCase()}\n${event.detail}\n(severity rule: EM-OPS-002-R1 §5 — operational events are never 'opportunity')`,
    channels: ['telegram'],
  };
}

export interface HealthFinding {
  event: OpsEvent;
  severity: 'warning' | 'critical';
}

/** Evaluate one service snapshot against the §5 rules. Pure.
 *
 *  `declaredDataSources` (from the safe service manifest) lets the evaluator
 *  raise data-source-degraded findings in two ways (EM-OPS-002-R2 §3):
 *    1. Direct: a recorded source whose freshness is stale/never, or that has
 *       consecutive failures.
 *    2. Inferred: when a service has consecutive cycle failures (now wired
 *       from the actual daemon loop via run/<name>.cycles) but no direct
 *       freshness record for a declared source, that source is inferred
 *       degraded — cycle failures imply source trouble. One finding per
 *       service (not per source) to avoid alert spam.
 */
export function evaluateServiceHealth(
  service: ServiceHealth,
  nowMs = Date.now(),
  declaredDataSources: string[] = [],
  maxAgeMinutes = 30,
): HealthFinding[] {
  const findings: HealthFinding[] = [];
  // Dimension-aware cycle-failure finding (EM-OPS-002-R3 §3): when the runner
  // records WORK cycles, those are the real heartbeat and take precedence;
  // process-exit cycles remain the fallback for CLI/one-shot services. The
  // detail always names which dimension fired, so a work heartbeat is never
  // confused with a process exit.
  const w = service.workCycles;
  const hasWorkCycles = (w?.successCount ?? 0) + (w?.failureCount ?? 0) > 0;
  const workConsecutive = hasWorkCycles ? (w!.consecutiveFailures ?? 0) : 0;
  if (hasWorkCycles && workConsecutive > 0) {
    const event: OpsEvent = {
      kind: 'cycle-failure',
      serviceId: service.serviceId,
      detail: `work cycle: ${workConsecutive} consecutive failed scan(s); last error: ${w!.lastError ?? 'unknown'}`,
      consecutiveFailures: workConsecutive,
    };
    findings.push({ event, severity: severityForEvent(event) });
  } else if (!hasWorkCycles && service.consecutiveFailures > 0 && service.lastError) {
    const event: OpsEvent = {
      kind: 'cycle-failure',
      serviceId: service.serviceId,
      detail: `process exit: ${service.consecutiveFailures} consecutive failed cycle(s); last error: ${service.lastError}`,
      consecutiveFailures: service.consecutiveFailures,
    };
    findings.push({ event, severity: severityForEvent(event) });
  }
  // Direct data-source degradation: a recorded source that is stale/never or
  // has consecutive failures.
  for (const [id, ds] of Object.entries(service.dataSources)) {
    const fresh = sourceFreshness(service, id, maxAgeMinutes, nowMs);
    if (fresh !== 'fresh' || ds.consecutiveFailures > 0) {
      const event: OpsEvent = {
        kind: 'data-source-degraded',
        serviceId: service.serviceId,
        detail: `source ${id} ${fresh}${ds.consecutiveFailures > 0 ? ` (${ds.consecutiveFailures} consecutive failures)` : ''}${ds.lastError ? `: ${ds.lastError}` : ''}`,
      };
      findings.push({ event, severity: severityForEvent(event) });
    }
  }
  // Inferred data-source degradation: failures at the effective cycle
  // dimension (work cycles when instrumented, else process exit) imply
  // declared-but-unrecorded sources are degraded.
  const effectiveConsecutiveFailures = hasWorkCycles ? workConsecutive : service.consecutiveFailures;
  if (effectiveConsecutiveFailures > 0 && declaredDataSources.length > 0) {
    const unrecorded = declaredDataSources.filter((d) => !service.dataSources[d]);
    if (unrecorded.length > 0) {
      const event: OpsEvent = {
        kind: 'data-source-degraded',
        serviceId: service.serviceId,
        detail: `${unrecorded.length} declared source(s) [${unrecorded.join(', ')}] inferred degraded from ${effectiveConsecutiveFailures} consecutive failure(s) (no direct freshness record)`,
      };
      findings.push({ event, severity: severityForEvent(event) });
    }
  }
  const cl = crashLoopStatus(service, 10, 3, nowMs);
  if (cl.crashLoop) {
    const event: OpsEvent = {
      kind: 'crash-loop',
      serviceId: service.serviceId,
      detail: `${cl.restartsInWindow} restarts in ${cl.windowMinutes} minutes (threshold ${cl.threshold})`,
    };
    findings.push({ event, severity: severityForEvent(event) });
  }
  if (service.unexpectedTermination.detected) {
    const event: OpsEvent = {
      kind: 'unexpected-termination',
      serviceId: service.serviceId,
      detail: `unexpected termination${service.unexpectedTermination.lastTs ? ` at ${service.unexpectedTermination.lastTs}` : ''}${service.unexpectedTermination.note ? `: ${service.unexpectedTermination.note}` : ''}`,
    };
    findings.push({ event, severity: severityForEvent(event) });
  }
  return findings;
}

/** Evaluate a whole state snapshot. Pure.
 *
 *  `dataSourceLookup` (optional) returns the manifest-declared data sources
 *  for a service id, so data-source-degraded findings can be inferred from
 *  cycle failures even before a runner records direct freshness.
 */
export function evaluateHealthState(
  state: OpsHealthState,
  nowMs = Date.now(),
  dataSourceLookup?: (serviceId: string) => string[],
): HealthFinding[] {
  return Object.values(state.services).flatMap((s) =>
    evaluateServiceHealth(s, nowMs, dataSourceLookup?.(s.serviceId) ?? []),
  );
}
