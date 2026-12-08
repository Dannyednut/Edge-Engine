/**
 * ops-health-record.ts — CLI hook to record operational-health events into
 * data/ops-health.json. (EM-OPS-002-R2 §3; wired for real in R3 §3.)
 *
 * This CLI and the wired runner call sites share ONE implementation
 * (lib/ops-health-cycle.ts), so the operator entry point cannot drift from
 * what the runners actually call:
 *   - khype-timeseries.ts collectOnce   → recordWorkCycle + defillama source
 *   - limusd-monitor.ts collectOnce     → recordWorkCycle + hyperevm-rpc / defillama sources
 *   - all-runner.ts tick                → recordWorkCycle (per scan; data-source dimension uninstrumented)
 *   - command-handler.ts poll pass      → recordWorkCycle (per pass; no external source)
 *   - daemon-worker.sh                  → run/<name>.cycles (process lifecycle, folded in by the report)
 *
 * Events:
 *   work-cycle    — runner work boundary (scan/collect/poll), the real
 *                   heartbeat; DISTINCT from process exit.
 *   cycle         — process-lifecycle cycle (worker child exit dimension).
 *   data-source   — direct source success/failure for a declared source.
 *   termination   — unexpected process termination note.
 *
 * Usage:
 *   tsx ops-health-record.ts --service ID --event work-cycle --status ok|error [--error MSG] [--state PATH] [--ts ISO]
 *   tsx ops-health-record.ts --service ID --event cycle --status ok|error [--error MSG] [--state PATH]
 *   tsx ops-health-record.ts --service ID --event data-source --source SRC --status ok|error [--error MSG] [--state PATH]
 *   tsx ops-health-record.ts --service ID --event termination --note "..." [--state PATH]
 *
 * No network, no daemon start. Atomic write (tmp+rename) via OpsHealthStore.save.
 */
import { recordWorkCycle, recordSourceResult, recordUnexpectedTermination } from '../lib/ops-health-cycle.js';
import { OpsHealthStore } from '../lib/ops-health.js';

function argValue(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help')) {
    console.error('Usage: ops-health-record --service ID --event {work-cycle|cycle|data-source|termination} ...');
    process.exit(args.includes('--help') ? 0 : 2);
  }
  const service = argValue('--service', args);
  const event = argValue('--event', args);
  const statePath = argValue('--state', args) ?? 'data/ops-health.json';
  if (!service || !event) {
    console.error('ERROR: --service and --event are required');
    process.exit(2);
  }

  // --state overrides the shared default (tests use it; runners use the env
  // default). Route the shared helpers to the same file for this invocation.
  if (statePath !== 'data/ops-health.json') process.env.EDGE_OPS_HEALTH_STATE = statePath;

  if (event === 'work-cycle' || event === 'cycle') {
    const status = argValue('--status', args);
    if (status !== 'ok' && status !== 'error') { console.error('ERROR: --status must be ok|error for cycle events'); process.exit(2); }
    const result = { ok: status === 'ok', error: status === 'error' ? (argValue('--error', args) ?? 'unknown error') : undefined, ts: argValue('--ts', args) };
    if (event === 'work-cycle') {
      recordWorkCycle(service, result);
    } else {
      const store = OpsHealthStore.load(statePath);
      store.recordCycle(service, result);
      store.save();
    }
  } else if (event === 'data-source') {
    const source = argValue('--source', args);
    const status = argValue('--status', args);
    if (!source || (status !== 'ok' && status !== 'error')) { console.error('ERROR: --source and --status ok|error are required for data-source'); process.exit(2); }
    recordSourceResult(service, source, { ok: status === 'ok', error: status === 'error' ? (argValue('--error', args) ?? 'unknown error') : undefined, ts: argValue('--ts', args) });
  } else if (event === 'termination') {
    const note = argValue('--note', args) ?? 'unexpected termination recorded by runner';
    recordUnexpectedTermination(service, note, argValue('--ts', args));
  } else {
    console.error(`ERROR: unknown --event ${event} (work-cycle|cycle|data-source|termination)`);
    process.exit(2);
  }

  console.log(`ops-health: recorded ${event} for ${service} → ${statePath}`);
}

main();
