/**
 * ops-health-record.ts — CLI hook to record operational-health events.
 * (EM-OPS-002-R2 §3; wired for real in R3 §3; append-only in R3-R2 §4.)
 *
 * This CLI and the wired runner call sites share ONE implementation
 * (lib/ops-health-cycle.ts): every event is APPENDED as one JSON line to
 * data/ops-health-events/<serviceId>.jsonl — never a read-modify-write of
 * the shared state file, so concurrent writer processes cannot clobber one
 * another. ops-health-report is the single writer of data/ops-health.json
 * and folds appended events in idempotently.
 *
 * Wired runner call sites (same helpers):
 *   - khype-timeseries.ts collectOnce   → recordWorkCycle + defillama source
 *   - limusd-monitor.ts collectOnce     → recordWorkCycle + hyperevm-rpc / defillama sources
 *   - all-runner.ts tick                → recordWorkCycle (per scan; data-source dimension uninstrumented)
 *   - command-handler.ts poll pass      → recordWorkCycle (per pass; no external source)
 *   - daemon-worker.sh                  → run/<name>.cycles (process lifecycle, folded in by the report)
 *
 * Events:
 *   work-cycle    — runner work boundary (scan/collect/poll), the real
 *                   heartbeat; DISTINCT from process exit.
 *   data-source   — direct source success/failure for a declared source.
 *   termination   — unexpected process termination note.
 *   (Process-lifecycle cycles are NOT a CLI event — they are recorded by
 *   daemon-worker.sh into run/<name>.cycles and ingested by the report.)
 *
 * Usage:
 *   tsx ops-health-record.ts --service ID --event work-cycle --status ok|error [--error MSG] [--events-dir DIR] [--ts ISO]
 *   tsx ops-health-record.ts --service ID --event data-source --source SRC --status ok|error [--error MSG] [--events-dir DIR]
 *   tsx ops-health-record.ts --service ID --event termination --note "..." [--events-dir DIR]
 *
 * No network, no daemon start, no shared-state writes.
 */
import { recordWorkCycle, recordSourceResult, recordUnexpectedTermination } from '../lib/ops-health-cycle.js';

function argValue(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help')) {
    console.error('Usage: ops-health-record --service ID --event {work-cycle|data-source|termination} ...');
    process.exit(args.includes('--help') ? 0 : 2);
  }
  const service = argValue('--service', args);
  const event = argValue('--event', args);
  const eventsDir = argValue('--events-dir', args);
  if (!service || !event) {
    console.error('ERROR: --service and --event are required');
    process.exit(2);
  }
  // --events-dir relocates WHERE events are appended (test isolation only —
  // it moves the destination, never what is recorded). The shared helpers
  // read the same env default in-process.
  if (eventsDir) process.env.EDGE_OPS_HEALTH_EVENTS_DIR = eventsDir;

  const ts = argValue('--ts', args);
  if (event === 'work-cycle') {
    const status = argValue('--status', args);
    if (status !== 'ok' && status !== 'error') { console.error('ERROR: --status must be ok|error for work-cycle'); process.exit(2); }
    const ok = status === 'ok';
    const error = ok ? undefined : (argValue('--error', args) ?? 'unknown error');
    recordWorkCycle(service, { ok, error, ts });
  } else if (event === 'data-source') {
    const source = argValue('--source', args);
    const status = argValue('--status', args);
    if (!source || (status !== 'ok' && status !== 'error')) { console.error('ERROR: --source and --status ok|error are required for data-source'); process.exit(2); }
    recordSourceResult(service, source, { ok: status === 'ok', error: status === 'error' ? (argValue('--error', args) ?? 'unknown error') : undefined, ts });
  } else if (event === 'termination') {
    const note = argValue('--note', args) ?? 'unexpected termination recorded by runner';
    recordUnexpectedTermination(service, note, ts);
  } else {
    console.error(`ERROR: unknown --event ${event} (work-cycle|data-source|termination)`);
    process.exit(2);
  }

  console.log(`ops-health: appended ${event} event for ${service} → ${eventsDir ?? 'data/ops-health-events'}`);
}

main();
