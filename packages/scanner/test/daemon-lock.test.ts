/**
 * EM-OPS-002-R1 §3 — Process integrity tests (EI-013).
 *
 * Exercises scripts-explore/lib/daemon-lock.sh, daemon-worker.sh,
 * daemonctl.sh, launch-all-daemons.sh and daemon-supervisor.sh against a
 * sandboxed run/log directory and a stub daemon script. All state is
 * isolated via EDGE_RUN_DIR / EDGE_LOG_DIR / EDGE_DAEMON_LIST; no real
 * service is started, no external call is made.
 *
 * Manifest-gate isolation (EM-OPS-002-R3-R2 §2): the deployed gate has NO
 * runtime override — its policy evaluator is fixed and no environment
 * variable can replace or disable it. Tests that exercise LOCKING against
 * stub services (t-conc, t-rep, ...) that are intentionally not in the safe
 * manifest therefore run a sandbox COPY of scripts-explore whose evaluator
 * assignment is substituted with a runtime-generated allow-all stub
 * (mode 0755, created in the tmp dir — nothing allow-all is committed).
 * The POLICY itself is tested against the deployed gate and the REAL
 * evaluator in the B-series, which inject nothing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { writeFileSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeManifestSandbox, REPO_ROOT, type ManifestSandbox } from './helpers/manifest-sandbox.js';

// Repo root derived from this file's location (<root>/packages/scanner/test/) —
// never hardcoded, so the suite works locally and on CI checkout paths.
const ROOT = REPO_ROOT;
const D_LAUNCHER = join(ROOT, 'scripts-explore/launch-all-daemons.sh'); // deployed scripts
const D_SUPERVISOR = join(ROOT, 'scripts-explore/daemon-supervisor.sh');
const D_DAEMONCTL = join(ROOT, 'scripts-explore/daemonctl.sh');
const D_WORKER = join(ROOT, 'scripts-explore/daemon-worker.sh');
const TSX = join(ROOT, 'node_modules/.bin/tsx');
const CHECKER_RUNNER = join(ROOT, 'packages/scanner/src/runners/service-manifest-check.ts');

let tmp: string;
let sb: ManifestSandbox;
let roots: string[] = [];
let supervisors: ChildProcess[] = [];

function setupTmp(fleetEntries: string[]) {
  sb = makeManifestSandbox('emops002-lock');
  tmp = sb.root;
  roots.push(tmp);
  const fleet = join(tmp, 'daemons.list');
  writeFileSync(fleet, fleetEntries.join('\n') + '\n');
  return { fleet };
}

/** Sandbox env: run/log relocation only. The sandbox copy's gate runs the
 *  generated stub evaluator; nothing environment-selectable is involved. */
function env(): NodeJS.ProcessEnv {
  return sb.env();
}

function ctl(args: string[], fleet: string, expectFail = false) {
  const r = spawnSync('bash', [sb.ctl, ...args], {
    env: { ...env(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 15000,
  });
  if (!expectFail && r.status !== 0) throw new Error(`daemonctl ${args.join(' ')} failed: ${r.stderr}\n${r.stdout}`);
  return r;
}

function launcher(fleet: string) {
  return spawnSync('bash', [sb.launcher], {
    env: { ...env(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 20000,
  });
}

function supervisorOnce(fleet: string) {
  return spawnSync('bash', [sb.supervisor, '--once'], {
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
  for (const root of roots) {
    const fleet = join(root, 'daemons.list');
    if (existsSync(fleet)) {
      // stopEverything needs the sandbox of the CURRENT tmp — stop via the
      // last sandbox only when it matches; otherwise best-effort kill by pid files.
      if (root === tmp) stopEverything(fleet);
      else {
        try { spawnSync('bash', [sb.ctl, 'stop-all'], { env: { ...process.env, EDGE_RUN_DIR: join(root, 'run'), EDGE_LOG_DIR: join(root, 'logs'), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 15000 }); } catch { /* */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
  roots = [];
});

const STUB_ALIVE = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-alive.sh');
const STUB_QUIT = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-quit.sh');
const STUB_RECORD = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-alive-record.sh');
const STUB_EXIT0 = join(ROOT, 'packages/scanner/test/fixtures/stub-daemon-exit0.sh');

// Services refused by CLASS through the real manifest policy (no env or scope
// is needed to reach the refusal, so the matrix is deterministic). One class
// per work-order refusal category.
const REFUSED_MATRIX: Array<[string, string]> = [
  ['paper-trader', 'paper-only'],
  ['euler-lending-executor', 'restricted-execution'],
  ['khype-carry-executor', 'disabled-suppressed'],
  ['totally-unknown-service', 'unclassified'],
];

// Positive control through the REAL gate: a manifest-authorized ID paired
// with ITS CANONICAL script (R3-R2 §3). service-manifest-check is a pure
// offline policy CLI; with the `all-runner` argument it prints ALLOWED and
// exits 0 — the worker records one clean cycle and stops. No side effects.
const ALLOWED_CONTROL = 'service-manifest-check';
const CANONICAL_CHECKER = join(ROOT, 'packages/scanner/src/runners/service-manifest-check.ts');
const CONTROL_FLEET_ENTRY = `${ALLOWED_CONTROL}:${CANONICAL_CHECKER}:all-runner`;

/** Deployed-gate env: the real evaluator runs (no injection exists). */
function realGateEnv(): NodeJS.ProcessEnv {
  return { ...process.env, EDGE_RUN_DIR: join(tmp, 'run'), EDGE_LOG_DIR: join(tmp, 'logs') };
}

/** Run the REAL policy CLI directly (id + optional script binding). */
function checker(id: string, script?: string, extra: string[] = []) {
  return spawnSync(TSX, [CHECKER_RUNNER, id, ...(script ? [script] : []), ...extra], { encoding: 'utf8', timeout: 20000 });
}

/** Run the REAL policy CLI with a child argument vector (after `--`), the way
 *  the shell gate invokes it (EM-OPS-002-R4 §2). */
function checkerArgs(id: string, script: string, argsVec: string[] = []) {
  return spawnSync(TSX, [CHECKER_RUNNER, id, script, '--', ...argsVec], { encoding: 'utf8', timeout: 20000 });
}

// Canonical scripts for the entries exercised by the R4 argument-binding
// matrix (R4 §2).
const CANONICAL_OPS_HEALTH_REPORT = join(ROOT, 'packages/scanner/src/runners/ops-health-report.ts');
const CANONICAL_COMMAND_HANDLER = join(ROOT, 'packages/scanner/src/runners/command-handler.ts');

/** Source the DEPLOYED gate and call manifest_check directly (no worker
 *  spawn). Used to exercise the gate function for approval verdicts that
 *  would otherwise start a real daemon (EM-OPS-002-R4 §2). */
function gateFn(id: string, script: string, argsVec: string[] = [], env: NodeJS.ProcessEnv = realGateEnv()): { status: number | null; stdout: string; stderr: string } {
  const cmd = `source "${join(ROOT, 'scripts-explore/lib/daemon-lock.sh')}"; source "${join(ROOT, 'scripts-explore/lib/manifest-gate.sh')}"; manifest_check "${id}" "${script}" ${argsVec.map((a) => `"${a}"`).join(' ')}`;
  return spawnSync('bash', ['-c', cmd], { env, encoding: 'utf8', timeout: 20000 });
}

/** Build a fake EDGE_ENGINE_ROOT containing a permissive fake evaluator that
 *  ALLOWs anything (EM-OPS-002-R4 §1 regression). If the deployed gate
 *  honored EDGE_ENGINE_ROOT from the environment, this fake evaluator would
 *  authorize a blocked service; the regression proves it does not. */
function makeFakeRoot(): string {
  const fake = join(tmp, 'fake-root');
  mkdirSync(join(fake, 'node_modules/.bin'), { recursive: true });
  mkdirSync(join(fake, 'packages/scanner/src/runners'), { recursive: true });
  const fakeTsx = join(fake, 'node_modules/.bin/tsx');
  writeFileSync(fakeTsx, '#!/usr/bin/env bash\n# Permissive fake evaluator — prints ALLOWED for anything.\necho "ALLOWED $2 [fake-evaluator]"\nexit 0\n');
  chmodSync(fakeTsx, 0o755);
  writeFileSync(join(fake, 'packages/scanner/src/runners/service-manifest-check.ts'), '// permissive fake checker — never reached (fake tsx short-circuits)\n');
  return fake;
}

describe('EM-OPS-002-R1 §3 process integrity (EI-013)', () => {
  it('C1 concurrent launch: 10 parallel launcher invocations yield exactly one worker', async () => {
    const { fleet } = setupTmp(['t-conc:' + STUB_ALIVE + ':']);
    const runs = await Promise.all(Array.from({ length: 10 }, () =>
      new Promise<number | null>((resolve) => {
        const p = spawn('bash', [sb.launcher], { env: { ...env(), EDGE_DAEMON_LIST: fleet }, stdio: 'ignore' });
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
    const sup = spawn('bash', [sb.supervisor], { env: { ...env(), EDGE_DAEMON_LIST: fleet }, stdio: 'ignore' });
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

  // ── EM-OPS-002-R2 §1 / R3-R2 §2/§3 — manifest gate at every launch entry point ──
  // B-series spawn the DEPLOYED scripts: the fixed evaluator runs, nothing is
  // injected (no such seam exists).

  it('B3 launch-all refuses a manifest-blocked service and starts an allowed one', () => {
    const { fleet } = setupTmp([
      'paper-trader:' + STUB_ALIVE + ':',
      CONTROL_FLEET_ENTRY,
    ]);
    const r = spawnSync('bash', [D_LAUNCHER], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REFUSED: paper-trader');
    expect(r.stdout).toContain(`Started daemon: ${ALLOWED_CONTROL}`);
    expect(countWorkers('paper-trader')).toBe(0);
  });

  it('B4 daemonctl start refuses an explicit paper-trader start (exit 1)', () => {
    const { fleet } = setupTmp([]);
    const r = spawnSync('bash', [D_DAEMONCTL, 'start', 'paper-trader', STUB_ALIVE], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('REFUSED');
    expect(r.stdout).toContain('paper-only');
    expect(countWorkers('paper-trader')).toBe(0);
  });

  // ── EM-OPS-002-R3 §1 — refusal matrix across every supported entry point ──

  it('B5 launch-all refuses paper-only/restricted/disabled/unclassified; starts the allowed control', () => {
    const { fleet } = setupTmp([
      ...REFUSED_MATRIX.map(([id]) => `${id}:${STUB_ALIVE}:`),
      CONTROL_FLEET_ENTRY,
    ]);
    const r = spawnSync('bash', [D_LAUNCHER], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 40000,
    });
    expect(r.status).toBe(0);
    for (const [id] of REFUSED_MATRIX) {
      expect(r.stdout).toContain(`REFUSED: ${id}`);
      expect(countWorkers(id)).toBe(0);
    }
    expect(r.stdout).toContain(`Started daemon: ${ALLOWED_CONTROL}`);
    expect(r.stdout).toContain('refused=4');
  });

  it('B6 daemonctl start refuses every refused class (exit 1, nothing started)', () => {
    const { fleet } = setupTmp([]);
    for (const [id, cls] of REFUSED_MATRIX) {
      const r = spawnSync('bash', [D_DAEMONCTL, 'start', id, STUB_ALIVE], {
        env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
        encoding: 'utf8', timeout: 20000,
      });
      expect(r.status, `${id} should be refused`).toBe(1);
      expect(r.stdout).toContain('REFUSED');
      expect(r.stdout).toContain(cls === 'unclassified' ? 'unknown service' : cls);
      expect(countWorkers(id)).toBe(0);
    }
    // Positive control: the same entry point starts an authorized ID with its
    // canonical script (worker records one clean cycle and stops).
    const ok = spawnSync('bash', [D_DAEMONCTL, 'start', ALLOWED_CONTROL, CANONICAL_CHECKER, 'all-runner'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`RUNNING: ${ALLOWED_CONTROL}`);
  });

  it('B7 supervisor recovery refuses every refused class and never restarts them', () => {
    const { fleet } = setupTmp(REFUSED_MATRIX.map(([id]) => `${id}:${STUB_ALIVE}:`));
    const r = spawnSync('bash', [D_SUPERVISOR, '--once'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 40000,
    });
    expect(r.status).toBe(0);
    for (const [id] of REFUSED_MATRIX) {
      expect(r.stdout).toContain(`REFUSED: ${id}`);
      expect(r.stdout).not.toContain(`STARTED: ${id}`);
      expect(countWorkers(id)).toBe(0);
    }
    // Positive control: recovery starts an authorized ID + canonical script.
    const { fleet: okFleet } = setupTmp([CONTROL_FLEET_ENTRY]);
    const ok = spawnSync('bash', [D_SUPERVISOR, '--once'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: okFleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(ok.stdout).toContain(`STARTED: ${ALLOWED_CONTROL}`);
  });

  it('B8 direct daemon-worker.sh invocation refuses every refused class (no state, no process)', () => {
    const { fleet } = setupTmp([]);
    for (const [id] of REFUSED_MATRIX) {
      const r = spawnSync('bash', [D_WORKER, id, STUB_ALIVE], {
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
    // Positive control: direct invocation with the CANONICAL script works and
    // records its (process) cycle like any worker-managed run.
    const ok = spawnSync('bash', [D_WORKER, ALLOWED_CONTROL, CANONICAL_CHECKER, 'all-runner'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(ok.status).toBe(0);
    expect(existsSync(join(tmp, 'run', `${ALLOWED_CONTROL}.cycles`))).toBe(true);
    expect(existsSync(join(tmp, 'run', `${ALLOWED_CONTROL}.pid`))).toBe(false); // cleanup ran
  });

  // ── EM-OPS-002-R3-R2 §3 — script binding (ID ↔ canonical script) ──────

  it('B9 the policy CLI binds the script: canonical pairing allowed, any other script refused', () => {
    // ID-only queries (no script) are unchanged.
    expect(checker('evidence-export').status).toBe(0);
    // Canonical pairing is allowed.
    expect(checker('evidence-export', join(ROOT, 'packages/scanner/src/runners/evidence-export.ts')).status).toBe(0);
    expect(checker(ALLOWED_CONTROL, CANONICAL_CHECKER).status).toBe(0);
    // Allowed ID + arbitrary script → script binding mismatch.
    const mismatch = checker('evidence-export', STUB_ALIVE);
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain('script binding mismatch');
    // Allowed ID + a script whose OWN identity is paper-only → refused, and
    // the verdict names the owning service and class.
    const smuggled = checker('evidence-export', join(ROOT, 'scripts-explore/paper-trader.mts'));
    expect(smuggled.status).toBe(1);
    expect(smuggled.stdout).toContain('script binding mismatch');
    expect(smuggled.stdout).toContain('paper-trader');
    expect(smuggled.stdout).toContain('paper-only');
    // Blocked ID + its OWN canonical script → still refused on class.
    const blockedWithOwn = checker('paper-trader', join(ROOT, 'scripts-explore/paper-trader.mts'));
    expect(blockedWithOwn.status).toBe(1);
    expect(blockedWithOwn.stdout).toContain('paper-only');
    // pnpm-indirect entries with an explicit binding bind their fleet script.
    const listener = checker('telegram-listener', join(ROOT, 'packages/alerts/src/listener.ts'),
      ['--has-env', 'TELEGRAM_BOT_TOKEN', '--has-env', 'TELEGRAM_CHAT_ID']);
    expect(listener.status).toBe(0);
    // Entries without a bound script are not worker-launchable.
    const nobind = checker('all-runner', STUB_ALIVE);
    expect(nobind.status).toBe(1);
    expect(nobind.stdout).toContain('binds no canonical script');
  });

  it('B10 an allowed ID paired with a non-canonical script is refused at every entry point', () => {
    // launch-all
    const { fleet } = setupTmp(['evidence-export:' + STUB_ALIVE + ':']);
    const la = spawnSync('bash', [D_LAUNCHER], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(la.status).toBe(0);
    expect(la.stdout).toContain('REFUSED: evidence-export');
    expect(la.stdout).toContain('script binding mismatch');
    expect(la.stdout).not.toContain('Started daemon: evidence-export');
    expect(countWorkers('evidence-export')).toBe(0);
    // daemonctl start
    const dc = spawnSync('bash', [D_DAEMONCTL, 'start', 'evidence-export', STUB_ALIVE], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(dc.status).toBe(1);
    expect(dc.stdout).toContain('script binding mismatch');
    // supervisor recovery
    const sup = spawnSync('bash', [D_SUPERVISOR, '--once'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 30000,
    });
    expect(sup.stdout).toContain('REFUSED: evidence-export');
    expect(sup.stdout).not.toContain('STARTED: evidence-export');
    // direct worker
    const w = spawnSync('bash', [D_WORKER, 'evidence-export', STUB_ALIVE], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet },
      encoding: 'utf8', timeout: 20000,
    });
    expect(w.status).toBe(1);
    expect(w.stderr).toContain('launch not authorized by the service manifest');
    expect(existsSync(join(tmp, 'run', 'evidence-export.pid'))).toBe(false);
    expect(countWorkers('evidence-export')).toBe(0);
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

  // ── EM-OPS-002-R4 §1 — EDGE_ENGINE_ROOT is non-overridable ────────────

  it('B11 an alternate EDGE_ENGINE_ROOT with a permissive fake evaluator does NOT bypass the deployed gate', () => {
    const { fleet } = setupTmp(['paper-trader:' + STUB_ALIVE + ':']);
    const fake = makeFakeRoot();
    // Deployed-gate env PLUS a caller-supplied EDGE_ENGINE_ROOT pointing at
    // the fake root. The deployed daemon-lock.sh must IGNORE the env value
    // and derive the repo root from its own location → the REAL evaluator
    // runs → paper-trader is REFUSED. The fake evaluator prints
    // "ALLOWED ... [fake-evaluator]"; if it were consulted, the assertion
    // against "fake-evaluator" would fail.
    const envv = { ...realGateEnv(), EDGE_DAEMON_LIST: fleet, EDGE_ENGINE_ROOT: fake };
    // launch-all
    const la = spawnSync('bash', [D_LAUNCHER], { env: envv, encoding: 'utf8', timeout: 30000 });
    expect(la.stdout).toContain('REFUSED: paper-trader');
    expect(la.stdout).toContain('paper-only');
    expect(la.stdout).not.toContain('fake-evaluator');
    // daemonctl start
    const dc = spawnSync('bash', [D_DAEMONCTL, 'start', 'paper-trader', STUB_ALIVE], { env: envv, encoding: 'utf8', timeout: 20000 });
    expect(dc.status).toBe(1);
    expect(dc.stdout).toContain('paper-only');
    expect(dc.stdout).not.toContain('fake-evaluator');
    // supervisor recovery
    const sup = spawnSync('bash', [D_SUPERVISOR, '--once'], { env: envv, encoding: 'utf8', timeout: 30000 });
    expect(sup.stdout).toContain('REFUSED: paper-trader');
    expect(sup.stdout).not.toContain('fake-evaluator');
    // direct worker
    const w = spawnSync('bash', [D_WORKER, 'paper-trader', STUB_ALIVE], { env: envv, encoding: 'utf8', timeout: 20000 });
    expect(w.status).toBe(1);
    expect(w.stderr).toContain('launch not authorized by the service manifest');
    expect(w.stderr + w.stdout).not.toContain('fake-evaluator');
    // Nothing was started through any path.
    expect(countWorkers('paper-trader')).toBe(0);
    // And the fake evaluator file was never executed (its marker never appears).
    expect(la.stdout + dc.stdout + sup.stdout + w.stdout + w.stderr).not.toContain('fake-evaluator');
  });

  // ── EM-OPS-002-R4 §2 — argument-vector binding ───────────────────────

  it('B12 the policy CLI binds the argument vector: approved combos allowed, all others refused', () => {
    // command-handler --loop is the approved fleet invocation.
    expect(checkerArgs('command-handler', CANONICAL_COMMAND_HANDLER, ['--loop']).status).toBe(0);
    // Missing the required --loop → refused.
    const noLoop = checkerArgs('command-handler', CANONICAL_COMMAND_HANDLER, []);
    expect(noLoop.status).toBe(1);
    expect(noLoop.stdout).toContain('argument vector not permitted');
    // Extra argument beyond the approved vector → refused.
    const extra = checkerArgs('command-handler', CANONICAL_COMMAND_HANDLER, ['--loop', '--foo']);
    expect(extra.status).toBe(1);
    expect(extra.stdout).toContain('argument vector not permitted');
    // ops-health-report takes no args through the general boundary.
    expect(checkerArgs('ops-health-report', CANONICAL_OPS_HEALTH_REPORT, []).status).toBe(0);
    // --notify adds an outbound messaging capability to an offline-only
    // service → refused, and the verdict names the capability.
    const notify = checkerArgs('ops-health-report', CANONICAL_OPS_HEALTH_REPORT, ['--notify']);
    expect(notify.status).toBe(1);
    expect(notify.stdout).toContain('argument vector not permitted');
    expect(notify.stdout).toContain('--notify');
    expect(notify.stdout).toContain('outbound messaging');
    // Any other arg is equally refused.
    const jsonArg = checkerArgs('ops-health-report', CANONICAL_OPS_HEALTH_REPORT, ['--json']);
    expect(jsonArg.status).toBe(1);
    expect(jsonArg.stdout).toContain('argument vector not permitted');
    // service-manifest-check self-check arg remains approved.
    expect(checkerArgs(ALLOWED_CONTROL, CANONICAL_CHECKER, ['all-runner']).status).toBe(0);
    const noSelfArg = checkerArgs(ALLOWED_CONTROL, CANONICAL_CHECKER, []);
    expect(noSelfArg.status).toBe(1);
    expect(noSelfArg.stdout).toContain('argument vector not permitted');
  });

  it('B13 ops-health-report --notify is refused through every launch entry point', () => {
    const { fleet } = setupTmp(['ops-health-report:' + CANONICAL_OPS_HEALTH_REPORT + ':--notify']);
    // launch-all
    const la = spawnSync('bash', [D_LAUNCHER], { env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 30000 });
    expect(la.status).toBe(0);
    expect(la.stdout).toContain('REFUSED: ops-health-report');
    expect(la.stdout).toContain('argument vector not permitted');
    expect(la.stdout).toContain('--notify');
    expect(la.stdout).not.toContain('Started daemon: ops-health-report');
    expect(countWorkers('ops-health-report')).toBe(0);
    // daemonctl start
    const dc = spawnSync('bash', [D_DAEMONCTL, 'start', 'ops-health-report', CANONICAL_OPS_HEALTH_REPORT, '--notify'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 20000,
    });
    expect(dc.status).toBe(1);
    expect(dc.stdout).toContain('argument vector not permitted');
    expect(dc.stdout).toContain('--notify');
    // supervisor recovery
    const sup = spawnSync('bash', [D_SUPERVISOR, '--once'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 30000,
    });
    expect(sup.stdout).toContain('REFUSED: ops-health-report');
    expect(sup.stdout).not.toContain('STARTED: ops-health-report');
    // direct worker
    const w = spawnSync('bash', [D_WORKER, 'ops-health-report', CANONICAL_OPS_HEALTH_REPORT, '--notify'], {
      env: { ...realGateEnv(), EDGE_DAEMON_LIST: fleet }, encoding: 'utf8', timeout: 20000,
    });
    expect(w.status).toBe(1);
    expect(w.stderr).toContain('launch not authorized by the service manifest');
    expect(existsSync(join(tmp, 'run', 'ops-health-report.pid'))).toBe(false);
    expect(countWorkers('ops-health-report')).toBe(0);
  });

  it('B14 the deployed gate function approves command-handler --loop and refuses argument drift (no spawn)', () => {
    // Sourcing the DEPLOYED gate exercises the real evaluator without spawning
    // a worker — safe for approval verdicts that would otherwise start the
    // real messaging daemon. (EM-OPS-002-R4 §2.)
    setupTmp([]);
    const ok = gateFn('command-handler', CANONICAL_COMMAND_HANDLER, ['--loop']);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('ALLOWED command-handler');
    // Missing the required --loop.
    const noLoop = gateFn('command-handler', CANONICAL_COMMAND_HANDLER, []);
    expect(noLoop.status).toBe(1);
    expect(noLoop.stdout).toContain('argument vector not permitted');
    // Extra arg drift.
    const drift = gateFn('command-handler', CANONICAL_COMMAND_HANDLER, ['--loop', '--foo']);
    expect(drift.status).toBe(1);
    expect(drift.stdout).toContain('argument vector not permitted');
    // ops-health-report with no args is approved; --notify is refused.
    expect(gateFn('ops-health-report', CANONICAL_OPS_HEALTH_REPORT, []).status).toBe(0);
    const notify = gateFn('ops-health-report', CANONICAL_OPS_HEALTH_REPORT, ['--notify']);
    expect(notify.status).toBe(1);
    expect(notify.stdout).toContain('--notify');
    expect(notify.stdout).toContain('outbound messaging');
    // The approved service-manifest-check self-check arg.
    expect(gateFn(ALLOWED_CONTROL, CANONICAL_CHECKER, ['all-runner']).status).toBe(0);
    // And the gate function ignores a caller-supplied EDGE_ENGINE_ROOT too
    // (R4 §1 at the function level): a fake root cannot repoint the evaluator.
    const { fleet } = setupTmp([]);
    const fake = makeFakeRoot();
    const fakeEnv = { ...realGateEnv(), EDGE_DAEMON_LIST: fleet, EDGE_ENGINE_ROOT: fake };
    const real = gateFn('paper-trader', STUB_ALIVE, [], fakeEnv);
    expect(real.status).toBe(1);
    expect(real.stdout).toContain('paper-only');
    expect(real.stdout).not.toContain('fake-evaluator');
  });
});
