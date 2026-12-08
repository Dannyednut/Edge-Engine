/**
 * EM-OPS-002-R1 §3 — Process integrity tests (EI-013).
 *
 * Exercises scripts-explore/lib/daemon-lock.sh, daemon-worker.sh,
 * daemonctl.sh, launch-all-daemons.sh and daemon-supervisor.sh against a
 * sandboxed run/log directory and a stub daemon script. All state is
 * isolated via EDGE_RUN_DIR / EDGE_LOG_DIR / EDGE_DAEMON_LIST; no real
 * service is started, no external call is made.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Repo root derived from this file's location (<root>/packages/scanner/test/) —
// never hardcoded, so the suite works locally and on CI checkout paths.
const ROOT = resolve(fileURLToPath(import.meta.url), '../../../..');
const LAUNCHER = join(ROOT, 'scripts-explore/launch-all-daemons.sh');
const SUPERVISOR = join(ROOT, 'scripts-explore/daemon-supervisor.sh');
const DAEMONCTL = join(ROOT, 'scripts-explore/daemonctl.sh');

let tmp: string;
let supervisors: ChildProcess[] = [];

function env(): NodeJS.ProcessEnv {
  // R3 §1: the production EDGE_MANIFEST_ENFORCE bypass is gone. These
  // process-integrity tests exercise LOCKING against stub services (t-conc,
  // t-rep, ...) that are intentionally NOT in the safe manifest, so they
  // INJECT a test checker via EDGE_MANIFEST_CHECK_BIN (replaces the checker
  // binary — it cannot turn the gate off, which still fails closed). The
  // manifest policy itself is tested against the REAL checker in the
  // B-series below, which injects nothing.
  return { ...process.env, EDGE_RUN_DIR: join(tmp, 'run'), EDGE_LOG_DIR: join(tmp, 'logs'), EDGE_MANIFEST_CHECK_BIN: STUB_CHECKER };
}

function setupTmp(fleetEntries: string[]) {
  tmp = mkdtempSync(join(tmpdir(), 'emops002-lock-'));
  const fleet = join(tmp, 'daemons.list');
  writeFileSync(fleet, fleetEntries.join('\n') + '\n');
  return { fleet };
}

function ctl(args: string[], fleet: string, expectFail = false) {
  const r = spawnSync('bash', [DAEMONCTL, ...args], {
    env: { ...env(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 15000,
  });
  if (!expectFail && r.status !== 0) throw new Error(`daemonctl ${args.join(' ')} failed: ${r.stderr}\n${r.stdout}`);
  return r;
}

function launcher(fleet: string) {
  return spawnSync('bash', [LAUNCHER], {
    env: { ...env(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 20000,
  });
}

function supervisorOnce(fleet: string) {
  return spawnSync('bash', [SUPERVISOR, '--once'], {
    env: { ...env(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 20000,
  });
}

/** Count live processes whose cmdline contains `daemon-worker.sh <name>`.
 *  Polls until two consecutive readings agree (transient duplicate workers
 *  that lose the ownership flock exit within milliseconds). */
function countWorkers(name: string): number {
  const read = (): number => {
    let n = 0;
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const cmd = readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmd.includes(`daemon-worker.sh ${name} `) || cmd.trimEnd().endsWith(`daemon-worker.sh ${name}`)) n++;
      } catch { /* exited meanwhile */ }
    }
    return n;
  };
  let prev = read();
  for (let i = 0; i < 20; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    const cur = read();
    if (cur === prev) return cur;
    prev = cur;
  }
  return prev;
}

function recordedPid(name: string): number {
  const raw = readFileSync(join(tmp, 'run', `${name}.pid`), 'utf8').trim();
  return Number(raw);
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function stopEverything(fleet: string) {
  try { ctl(['stop-all'], fleet, true); } catch { /* best effort */ }
  for (const s of supervisors) { try { s.kill('SIGKILL'); } catch { /* */ } }
  supervisors = [];
}

afterEach(() => {
  if (tmp) {
    const fleet = join(tmp, 'daemons.list');
    if (existsSync(fleet)) stopEverything(fleet);
    rmSync(tmp, { recursive: true, force: true });
  }
});

const STUB_ALIVE = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-alive.sh');
const STUB_QUIT = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-quit.sh');
const STUB_RECORD = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-alive-record.sh');
const STUB_EXIT0 = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-exit0.sh');
const STUB_CHECKER = join(ROOT, 'packages/scanner/test/fixtures/stub-manifest-check-allow-all.sh');
const WORKER = join(ROOT, 'scripts-explore/daemon-worker.sh');

// Services refused by CLASS through the real manifest policy (no env or scope
// is needed to reach the refusal, so the matrix is deterministic). One class
// per work-order refusal category.
const REFUSED_MATRIX: Array<[string, string]> = [
  ['paper-trader', 'paper-only'],
  ['euler-lending-executor', 'restricted-execution'],
  ['khype-carry-executor', 'disabled-suppressed'],
  ['totally-unknown-service', 'unclassified'],
];
// A manifest-known service with no env/scope requirements — the positive
// control proving the gate enforces policy, not everything.
const ALLOWED_CONTROL = 'evidence-export';

/** Real-checker env: no EDGE_MANIFEST_CHECK_BIN injection — the deployed
 *  gate runs the actual tsx policy runner. */
function realGateEnv(): NodeJS.ProcessEnv {
  return { ...process.env, EDGE_RUN_DIR: join(tmp, 'run'), EDGE_LOG_DIR: join(tmp, 'logs') };
}

describe('EM-OPS-002-R1 §3 process integrity (EI-013)', () => {
  it('C1 concurrent launch: 10 parallel launcher invocations yield exactly one worker', async () => {
    const { fleet } = setupTmp(['t-conc:' + STUB_ALIVE + ':']);
    const runs = await Promise.all(Array.from({ length: 10 }, () =>
      new Promise<number | null>((resolve) => {
        const p = spawn('bash', [LAUNCHER], { env: { ...env(), EDGE_DAEMON_LIST: fleet }, stdio: 'ignore' });
        p.on('exit', (code) => resolve(code));
        p.on('error', () => resolve(null));
      })));
    expect(runs.every((c) => c === 0)).toBe(true);
    expect(countWorkers('t-conc')).toBe(1);
    expect(pidAlive(recordedPid('t-conc'))).toBe(true);
  });

  it('C2 repeated launch is idempotent (same PID, SKIP on re-run)', () => {
    const { fleet } = setupTmp(['t-rep:' + STUB_ALIVE + ':']);
    const r1 = launcher(fleet);
    expect(r1.stdout).toContain('Started daemon: t-rep');
    const pid1 = recordedPid('t-rep');
    const r2 = launcher(fleet);
    const r3 = launcher(fleet);
    expect(r2.stdout).toContain('SKIP: t-rep already running');
    expect(r3.stdout).toContain('SKIP: t-rep already running');
    expect(recordedPid('t-rep')).toBe(pid1);
    expect(countWorkers('t-rep')).toBe(1);
  });

  it('C3 stale PID record (dead PID) is cleared, service starts fresh', () => {
    const { fleet } = setupTmp(['t-stale:' + STUB_ALIVE + ':']);
    mkdirSync(join(tmp, 'run'), { recursive: true });
    writeFileSync(join(tmp, 'run', 't-stale.pid'), '999999\n');
    writeFileSync(join(tmp, 'run', 't-stale.meta'), 'name=t-stale\nrestarts=0\n');
    const r = launcher(fleet);
    expect(r.stdout).toContain('Started daemon: t-stale');
    const pid = recordedPid('t-stale');
    expect(pid).not.toBe(999999);
    expect(countWorkers('t-stale')).toBe(1);
  });

  it('C4 recycled PID with foreign identity is treated stale; foreign process untouched', () => {
    const { fleet } = setupTmp(['t-rec:' + STUB_ALIVE + ':']);
    const foreign = spawn('sleep', ['120'], { stdio: 'ignore' });
    try {
      mkdirSync(join(tmp, 'run'), { recursive: true });
      writeFileSync(join(tmp, 'run', 't-rec.pid'), `${foreign.pid}\n`);
      const before = ctl(['status', 't-rec'], fleet).stdout;
      expect(before).toContain('NOT-RUNNING: t-rec');
      const r = launcher(fleet);
      expect(r.stdout).toContain('Started daemon: t-rec');
      expect(recordedPid('t-rec')).not.toBe(foreign.pid);
      expect(pidAlive(foreign.pid)).toBe(true); // untouched — targeted identity only
      expect(countWorkers('t-rec')).toBe(1);
    } finally {
      try { foreign.kill('SIGKILL'); } catch { /* */ }
    }
  });

  it('C5 crash/restart: supervisor --once starts exactly one replacement with a new PID', () => {
    const { fleet } = setupTmp(['t-crash:' + STUB_ALIVE + ':']);
    ctl(['start', 't-crash', STUB_ALIVE], fleet);
    const oldPid = recordedPid('t-crash');
    // Simulate crash: kill the worker's process group (as an external event would).
    process.kill(-oldPid, 'SIGKILL');
    // Wait until liveness check agrees it is gone.
    let dead = false;
    for (let i = 0; i < 50 && !dead; i++) { dead = !pidAlive(oldPid); if (!dead) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
    expect(dead).toBe(true);
    const r = supervisorOnce(fleet);
    expect(r.stdout).toContain('RESTARTING: t-crash');
    expect(r.stdout).toContain('STARTED: t-crash');
    const newPid = recordedPid('t-crash');
    expect(newPid).not.toBe(oldPid);
    expect(countWorkers('t-crash')).toBe(1);
    expect(pidAlive(newPid)).toBe(true);
  });

  it('C6 temporary restart interval: no second worker while worker sleeps between restarts', () => {
    const { fleet } = setupTmp(['t-restart:' + STUB_QUIT + ':']);
    ctl(['start', 't-restart', STUB_QUIT], fleet);
    // Stub exits nonzero immediately → worker enters its 5s restart sleep.
    // Wait until the first restart is recorded (worker alive, child failing).
    let restartsSeen = false;
    for (let i = 0; i < 40 && !restartsSeen; i++) {
      restartsSeen = existsSync(join(tmp, 'run', 't-restart.restarts'));
      if (!restartsSeen) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    expect(restartsSeen).toBe(true);
    expect(countWorkers('t-restart')).toBe(1);
    // Recovery pass during the restart interval must NOT spawn a second worker.
    const r = supervisorOnce(fleet);
    expect(r.stdout).not.toContain('RESTARTING: t-restart');
    expect(countWorkers('t-restart')).toBe(1);
  });

  it('C7 targeted stop kills worker and its children; unrelated sentinel survives', () => {
    const { fleet } = setupTmp(['t-stop:' + STUB_ALIVE + ':']);
    ctl(['start', 't-stop', STUB_ALIVE], fleet);
    const workerPid = recordedPid('t-stop');
    const sentinel = spawn('sleep', ['120'], { stdio: 'ignore' });
    try {
      ctl(['stop', 't-stop'], fleet);
      expect(pidAlive(workerPid)).toBe(false);
      expect(countWorkers('t-stop')).toBe(0);
      expect(pidAlive(sentinel.pid)).toBe(true); // no collateral kill
      expect(ctl(['status', 't-stop'], fleet).stdout).toContain('NOT-RUNNING: t-stop');
    } finally {
      try { sentinel.kill('SIGKILL'); } catch { /* */ }
    }
  });

  it('C8 supervisor single-instance guard: second supervisor refuses to run', () => {
    const { fleet } = setupTmp(['# empty fleet for guard test']);
    const sup = spawn('bash', [SUPERVISOR], { env: { ...env(), EDGE_DAEMON_LIST: fleet }, stdio: 'ignore' });
    supervisors.push(sup);
    // Give the first supervisor time to claim run/supervisor.lock.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
    const r = supervisorOnce(fleet);
    expect(r.stdout).toContain('already running');
    expect(countWorkers('t-none')).toBe(0);
  });

  it('C9 fresh-start profile excludes EI-S008 (khype-cadence-sampler) by fleet policy', () => {
    const { fleet } = setupTmp(['t-ok:' + STUB_ALIVE + ':']);
    const defaultFleet = readFileSync(join(ROOT, 'scripts-explore/daemons.list'), 'utf8');
    expect(defaultFleet).toMatch(/^\s*#\s*EI-S008/m);
    expect(defaultFleet).not.toMatch(/^khype-cadence-sampler:/m); // commented out
    // And the launcher truly starts nothing for a commented entry.
    const r = launcher(fleet); // unrelated fleet starts only t-ok
    expect(r.stdout).toContain('Started daemon: t-ok');
    expect(countWorkers('t-ok')).toBe(1);
  });

  // ── EM-OPS-002-R2 §1 / R3 §1 — manifest gate at every launch entry point ──

  it('B3 launch-all refuses a manifest-blocked service and starts an allowed one', () => {
    // Fleet maps manifest-known ids to the stub script. The gate is always on
    // (R3 removed the env bypass); no checker injection → the REAL policy runs.
    const { fleet } = setupTmp([
      'paper-trader:' + STUB_ALIVE + ':',
      'evidence-export:' + STUB_ALIVE + ':',
    ]);
    const r = spawnSync('bash', [LAUNCHER], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REFUSED: paper-trader');
    expect(r.stdout).toContain('Started daemon: evidence-export');
    // paper-trader was NOT started; evidence-export was.
    expect(countWorkers('paper-trader')).toBe(0);
    expect(countWorkers('evidence-export')).toBe(1);
  });

  it('B4 daemonctl start refuses an explicit paper-trader start (exit 1)', () => {
    const { fleet } = setupTmp([]);
    const r = spawnSync('bash', [DAEMONCTL, 'start', 'paper-trader', STUB_ALIVE], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('REFUSED');
    expect(countWorkers('paper-trader')).toBe(0);
  });

  // ── EM-OPS-002-R3 §1 — refusal matrix across every supported entry point ──

  it('B5 launch-all refuses paper-only/restricted/disabled/unclassified; starts the allowed control', () => {
    const { fleet } = setupTmp([
      ...REFUSED_MATRIX.map(([id]) => `${id}:${STUB_ALIVE}:`),
      `${ALLOWED_CONTROL}:${STUB_ALIVE}:`,
    ]);
    const r = spawnSync('bash', [LAUNCHER], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(r.status).toBe(0);
    for (const [id] of REFUSED_MATRIX) {
      expect(r.stdout).toContain(`REFUSED: ${id}`);
      expect(countWorkers(id)).toBe(0);
    }
    expect(r.stdout).toContain(`Started daemon: ${ALLOWED_CONTROL}`);
    expect(countWorkers(ALLOWED_CONTROL)).toBe(1);
    expect(r.stdout).toContain('refused=4');
  });

  it('B6 daemonctl start refuses every refused class (exit 1, nothing started)', () => {
    const { fleet } = setupTmp([]);
    for (const [id, cls] of REFUSED_MATRIX) {
      const r = spawnSync('bash', [DAEMONCTL, 'start', id, STUB_ALIVE], {
        env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
        encoding: 'utf8', timeout: 20000,
      });
      expect(r.status, `${id} should be refused`).toBe(1);
      expect(r.stdout).toContain('REFUSED');
      expect(r.stdout).toContain(cls === 'unclassified' ? 'unknown service' : cls);
      expect(countWorkers(id)).toBe(0);
    }
    // Positive control: the same entry point starts an authorized service.
    const ok = spawnSync('bash', [DAEMONCTL, 'start', ALLOWED_CONTROL, STUB_ALIVE], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`RUNNING: ${ALLOWED_CONTROL}`);
  });

  it('B7 supervisor recovery refuses every refused class and never restarts them', () => {
    const { fleet } = setupTmp(REFUSED_MATRIX.map(([id]) => `${id}:${STUB_ALIVE}:`));
    const r = spawnSync('bash', [SUPERVISOR, '--once'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(r.status).toBe(0);
    for (const [id] of REFUSED_MATRIX) {
      expect(r.stdout).toContain(`REFUSED: ${id}`);
      expect(r.stdout).not.toContain(`STARTED: ${id}`);
      expect(countWorkers(id)).toBe(0);
    }
    // Positive control: recovery starts an authorized service.
    const { fleet: okFleet } = setupTmp([`${ALLOWED_CONTROL}:${STUB_ALIVE}:`]);
    const ok = spawnSync('bash', [SUPERVISOR, '--once'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: okFleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(ok.stdout).toContain(`STARTED: ${ALLOWED_CONTROL}`);
    expect(countWorkers(ALLOWED_CONTROL)).toBe(1);
  });

  it('B8 direct daemon-worker.sh invocation refuses every refused class (no state, no process)', () => {
    const { fleet } = setupTmp([]);
    for (const [id] of REFUSED_MATRIX) {
      const r = spawnSync('bash', [WORKER, id, STUB_ALIVE], {
        env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
        encoding: 'utf8', timeout: 20000,
      });
      expect(r.status, `${id} worker must refuse`).toBe(1);
      expect(r.stderr).toContain('launch not authorized by the service manifest');
      // No state was claimed and nothing is running.
      expect(existsSync(join(tmp, 'run', `${id}.pid`))).toBe(false);
      expect(existsSync(join(tmp, 'run', `${id}.cycles`))).toBe(false);
      expect(countWorkers(id)).toBe(0);
    }
    // Positive control: direct invocation of an authorized service works and
    // records its (process) cycle like any worker-managed run.
    const ok = spawnSync('bash', [WORKER, ALLOWED_CONTROL, STUB_EXIT0], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(ok.status).toBe(0);
    expect(existsSync(join(tmp, 'run', `${ALLOWED_CONTROL}.cycles`))).toBe(true);
    expect(existsSync(join(tmp, 'run', `${ALLOWED_CONTROL}.pid`))).toBe(false); // cleanup ran
  });

  // ── EM-OPS-002-R2 §2 — file-descriptor inheritance regressions ────────

  it('C10 supervisor fd 8 is not inherited by the worker (a later supervisor can start)', () => {
    const { fleet } = setupTmp(['t-fd8:' + STUB_ALIVE + ':']);
    // First --once supervisor acquires fd 8, starts the worker, exits.
    const first = supervisorOnce(fleet);
    expect(first.stdout).toContain('STARTED: t-fd8');
    const workerPid = recordedPid('t-fd8');
    expect(pidAlive(workerPid)).toBe(true);
    // The worker keeps running. A second --once supervisor must be able to
    // acquire the supervisor lock (fd 8): the worker did NOT inherit it.
    // Before the 8>&- fix the worker held fd 8 and the second supervisor
    // would print "already running" and fail to enter recovery.
    const second = supervisorOnce(fleet);
    expect(second.stdout).not.toContain('already running');
    expect(second.stdout).toContain('Daemon supervisor started');
    // Recovery sees the worker alive → no duplicate, no restart.
    expect(second.stdout).not.toContain('RESTARTING: t-fd8');
    expect(countWorkers('t-fd8')).toBe(1);
  });

  it('C11 worker fd 9 is not inherited by the child; recovery succeeds after wrapper kill', () => {
    const { fleet } = setupTmp(['t-fd9:' + STUB_RECORD + ':']);
    ctl(['start', 't-fd9', STUB_RECORD], fleet);
    const workerPid = recordedPid('t-fd9');
    // Wait for the stub to record its (soon-to-be-orphaned) pid.
    let childPid = 0;
    for (let i = 0; i < 50 && !childPid; i++) {
      const p = join(tmp, 'run', 'stub-recorded.pid');
      if (existsSync(p)) childPid = Number(readFileSync(p, 'utf8').trim());
      if (!childPid) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    expect(childPid).toBeGreaterThan(0);
    expect(pidAlive(childPid)).toBe(true);
    // Kill ONLY the wrapper (SIGKILL, not the group). The child survives,
    // orphaned. Before the 9>&- fix the orphan child retained the per-service
    // lock and supervisor recovery printed "lock busy"; after the fix the lock
    // is released and recovery restarts the worker.
    process.kill(workerPid, 'SIGKILL');
    let dead = false;
    for (let i = 0; i < 50 && !dead; i++) { dead = !pidAlive(workerPid); if (!dead) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
    expect(dead).toBe(true);
    // The orphan child is still alive (it must NOT hold fd 9 after the fix).
    expect(pidAlive(childPid)).toBe(true);
    const rec = supervisorOnce(fleet);
    expect(rec.stdout).toContain('RESTARTING: t-fd9');
    expect(rec.stdout).toContain('STARTED: t-fd9');
    expect(rec.stdout).not.toContain('lock busy');
    const newPid = recordedPid('t-fd9');
    expect(newPid).not.toBe(workerPid);
    expect(countWorkers('t-fd9')).toBe(1);
    // Cleanup the orphaned child explicitly (it is not in the new worker's group).
    try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
  });
});
