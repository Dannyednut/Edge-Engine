/**
 * ops-health-record.ts — CLI hook to record operational-health events into
 * data/ops-health.json. (EM-OPS-002-R2 §3.)
 *
 * daemon-worker.sh already appends per-cycle records to run/<name>.cycles
 * (folded in by ops-health-report), so cycle health is wired universally
 * without any runner change. This CLI is the SECONDARY hook for events only
 * the runner itself knows:
 *   - data-source freshness: a runner that fetches from a declared source
 *     records ok/error so freshness is direct, not inferred.
 *   - termination: a runner detecting its own imminent exit can leave a note.
 *
 * Usage:
 *   tsx ops-health-record.ts --service ID --event data-source --source SRC \
 *       --status ok|error [--error MSG] [--state PATH] [--ts ISO]
 *   tsx ops-health-record.ts --service ID --event cycle --status ok|error [--error MSG] [--state PATH]
 *   tsx ops-health-record.ts --service ID --event termination --note "..." [--state PATH]
 *
 * No network, no daemon start. Atomic write (tmp+rename) via OpsHealthStore.save.
 */
import { OpsHealthStore } from '../lib/ops-health.js';

function argValue(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help')) {
    console.error('Usage: ops-health-record --service ID --event {cycle|data-source|termination} ...');
    process.exit(args.includes('--help') ? 0 : 2);
  }
  const service = argValue('--service', args);
  const event = argValue('--event', args);
  const statePath = argValue('--state', args) ?? 'data/ops-health.json';
  if (!service || !event) {
    console.error('ERROR: --service and --event are required');
    process.exit(2);
  }

  const store = OpsHealthStore.load(statePath);

  if (event === 'cycle') {
    const status = argValue('--status', args);
    if (status !== 'ok' && status !== 'error') { console.error('ERROR: --status must be ok|error for cycle'); process.exit(2); }
    store.recordCycle(service, { ok: status === 'ok', error: status === 'error' ? (argValue('--error', args) ?? 'unknown error') : undefined, ts: argValue('--ts', args) });
  } else if (event === 'data-source') {
    const source = argValue('--source', args);
    const status = argValue('--status', args);
    if (!source || (status !== 'ok' && status !== 'error')) { console.error('ERROR: --source and --status ok|error are required for data-source'); process.exit(2); }
    store.recordDataSource(service, source, { ok: status === 'ok', error: status === 'error' ? (argValue('--error', args) ?? 'unknown error') : undefined, ts: argValue('--ts', args) });
  } else if (event === 'termination') {
    const note = argValue('--note', args) ?? 'unexpected termination recorded by runner';
    store.markUnexpectedTermination(service, note, argValue('--ts', args));
  } else {
    console.error(`ERROR: unknown --event ${event} (cycle|data-source|termination)`);
    process.exit(2);
  }

  store.save();
  console.log(`ops-health: recorded ${event} for ${service} → ${statePath}`);
}

main();
