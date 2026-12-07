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
import { crashLoopStatus, type OpsHealthState, type ServiceHealth } from './ops-health.js';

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

/** Evaluate one service snapshot against the §5 rules. Pure. */
export function evaluateServiceHealth(service: ServiceHealth, nowMs = Date.now()): HealthFinding[] {
  const findings: HealthFinding[] = [];
  if (service.consecutiveFailures > 0 && service.lastError) {
    const event: OpsEvent = {
      kind: 'cycle-failure',
      serviceId: service.serviceId,
      detail: `${service.consecutiveFailures} consecutive failed cycle(s); last error: ${service.lastError}`,
      consecutiveFailures: service.consecutiveFailures,
    };
    findings.push({ event, severity: severityForEvent(event) });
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

/** Evaluate a whole state snapshot. Pure. */
export function evaluateHealthState(state: OpsHealthState, nowMs = Date.now()): HealthFinding[] {
  return Object.values(state.services).flatMap((s) => evaluateServiceHealth(s, nowMs));
}
