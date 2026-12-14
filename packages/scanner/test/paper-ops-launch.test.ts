/**
 * paper-ops-launch.test.ts — EM-OPS-003-R1 §2 isolation validation:
 *  - the dedicated paper-only launch authorization (evaluatePaperLaunch) and
 *    its CLI profile are reachable ONLY through the dedicated launcher;
 *  - EVERY general launch/control path (daemonctl, launch-all, supervisor
 *    recovery, direct worker invocation) refuses paper-ops EVEN WHEN the
 *    caller supplies EDGE_PAPER_LAUNCH=1 (the gate ignores the variable);
 *  - the worker accepts the paper profile only on a FRESH paper-launch-auth
 *    artifact written by the dedicated launcher (never via env);
 *  - the paper runtime cannot be re-armed through configuration loading
 *    (fake .env with an order token + signer keys → rehydrated by loadConfig,
 *    then scrubbed; the VOOI client is constructed token-free);
 *  - the read-only adapter safeguard is preserved.
 *
 * Launch-path tests run SANDBOX COPIES of scripts-explore whose
 * MANIFEST_CHECK_EVAL assignment is substituted with the REAL evaluator
 * (repo tsx + repo checker) — the same substitution mechanism the
 * process-integrity suite uses, keeping the real policy so the paper-profile
 * verdicts are genuine. Nothing is spawned (gate-only mode); no network.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, cpSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePaperLaunch, evaluateLaunch } from '../src/lib/service-manifest.js';
import { createVooiReadAdapter } from '../src/lib/paper-ops-bridge.js';
import { preparePaperRuntime, MAX_TICKS } from '../src/runners/paper-ops.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const TSX = join(ROOT, 'node_modules/.bin/tsx');
const CHECKER_RUNNER = join(ROOT, 'packages/scanner/src/runners/service-manifest-check.ts');
const CANONICAL_PAPER_OPS = join(ROOT, 'packages/scanner/src/runners/paper-ops.ts');

// Importing the runner module must NOT start the service (isMain guard).
expect(MAX_TICKS).toBeDefined();

let tmp: string;
function setup(): string {
  if (!tmp) {
    tmp = mkdtempSync(join(tmpdir(), 'paper-ops-launch-'));
  }
  return tmp;
}

/** The real-gate env for the DEPLOYED scripts (offline policy CLI only). */
function realGateEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const t = setup();
  return { ...process.env, EDGE_RUN_DIR: join(t, 'run'), EDGE_LOG_DIR: join(t, 'logs'), ...extra };
}

describe('EM-OPS-003 §3 — the dedicated paper launch authorization (evaluatePaperLaunch)', () => {
  const auth = { scopes: [], hasEnv: () => true };

  it('authorizes the paperOps-marked paper-ops entry with its canonical script and no args', () => {
    const v = evaluatePaperLaunch('paper-ops', auth, CANONICAL_PAPER_OPS, []);
    expect(v.allowed).toBe(true);
  });

  it('refuses argument drift and script substitution even for the paperOps entry', () => {
    const args = evaluatePaperLaunch('paper-ops', auth, CANONICAL_PAPER_OPS, ['--loop']);
    expect(args.allowed).toBe(false);
    expect(args.reasons.join(' ')).toContain('argument vector not permitted');
    const script = evaluatePaperLaunch('paper-ops', auth, '/tmp/evil.ts');
    expect(script.allowed).toBe(false);
    expect(script.reasons.join(' ')).toContain('script binding mismatch');
  });

  it('refuses the legacy paper-trader scratch entry (not paperOps-marked)', () => {
    const v = evaluatePaperLaunch('paper-trader', auth);
    expect(v.allowed).toBe(false);
    expect(v.reasons.join(' ')).toContain('not authorized for paper operations');
  });

  it('refuses restricted-execution, live-executor and general services through the paper path', () => {
    for (const id of ['go-live', 'vooi-arb-executor', 'vooi-create-bot', 'euler-lending-executor', 'executor-evm', 'all-runner', 'command-handler', 'funding-combined-runner', 'totally-unknown-service']) {
      const v = evaluatePaperLaunch(id, auth);
      expect(v.allowed, `${id} must be refused through the paper path`).toBe(false);
    }
    expect(evaluatePaperLaunch('go-live', auth).reasons.join(' ')).toContain('paper-only services exclusively');
  });

  it('the GENERAL boundary refuses paper services — the two profiles are disjoint', () => {
    const v = evaluateLaunch('paper-ops', auth);
    expect(v.allowed).toBe(false);
    expect(v.reasons.join(' ')).toContain('paper-only service');
  });
});

describe('R1 §2 — general launch/control paths CANNOT reach the paper profile (env bypass dead)', () => {
  it('`EDGE_PAPER_LAUNCH=1 daemonctl start paper-ops` is REFUSED by the deployed control path', () => {
    const t = setup();
    const r = spawnSync('bash', [join(ROOT, 'scripts-explore/daemonctl.sh'), 'start', 'paper-ops', CANONICAL_PAPER_OPS], {
      env: realGateEnv({ EDGE_PAPER_LAUNCH: '1', EDGE_ENGINE_ROOT: ROOT }),
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('REFUSED: paper-ops');
    expect(r.stdout).toContain('paper-only service');
  });

  it('`EDGE_PAPER_LAUNCH=1 launch-all-daemons.sh` with paper-ops injected into the fleet is REFUSED', () => {
    const t = setup();
    const fleet = join(t, 'attack-fleet.list');
    writeFileSync(fleet, 'paper-ops:packages/scanner/src/runners/paper-ops.ts:\n');
    const r = spawnSync('bash', [join(ROOT, 'scripts-explore/launch-all-daemons.sh')], {
      env: realGateEnv({ EDGE_PAPER_LAUNCH: '1', EDGE_DAEMON_LIST: fleet, EDGE_ENGINE_ROOT: ROOT }),
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.stdout).toContain('REFUSED: paper-ops');
    expect(r.stdout).not.toContain('STARTED: paper-ops');
    expect(r.stdout).not.toContain('RUNNING: paper-ops');
  });

  it('`EDGE_PAPER_LAUNCH=1 daemon-supervisor.sh --once` recovery REFUSES paper-ops', () => {
    const t = setup();
    const fleet = join(t, 'recovery-fleet.list');
    writeFileSync(fleet, 'paper-ops:packages/scanner/src/runners/paper-ops.ts:\n');
    const r = spawnSync('bash', [join(ROOT, 'scripts-explore/daemon-supervisor.sh'), '--once'], {
      env: realGateEnv({ EDGE_PAPER_LAUNCH: '1', EDGE_DAEMON_LIST: fleet, EDGE_ENGINE_ROOT: ROOT }),
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.stdout).toContain('REFUSED: paper-ops');
    expect(r.stdout).not.toContain('STARTED: paper-ops');
  });

  it('direct worker invocation with EDGE_PAPER_LAUNCH=1 is REFUSED (no auth artifact)', () => {
    setup();
    const r = spawnSync('bash', [join(ROOT, 'scripts-explore/daemon-worker.sh'), 'paper-ops', CANONICAL_PAPER_OPS], {
      env: realGateEnv({ EDGE_PAPER_LAUNCH: '1', EDGE_ENGINE_ROOT: ROOT }),
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REFUSED: paper-ops');
    // No worker state was left behind by the refused worker (gate runs
    // before any lock or pid file is claimed).
    expect(existsSync(join(setup(), 'run', 'paper-ops.pid'))).toBe(false);
  });

  it('the worker accepts the paper profile ONLY on a FRESH paper-launch-auth artifact (revalidation, same code path as daemon-worker.sh)', () => {
    const t = setup();
    const runDir = join(t, 'run');
    mkdirSync(runDir, { recursive: true });
    const authFile = join(runDir, 'paper-launch-auth.paper-ops.json');
    writeFileSync(authFile, JSON.stringify({ service: 'paper-ops', launcherPid: process.pid, ts: new Date().toISOString() }));
    const snippet = [
      'set -u',
      `export EDGE_ENGINE_ROOT="${ROOT}"`,
      `export EDGE_RUN_DIR="${runDir}"`,
      `source "${join(ROOT, 'scripts-explore/lib/manifest-gate.sh')}"`,
      // Step 1 — the GENERAL verdict refuses paper-ops (env cannot help):
      'general_verdict="$(manifest_check paper-ops "$1")" && { echo "UNEXPECTED-ALLOWED"; exit 3; }',
      'echo "general: $general_verdict"',
      // Step 2 — the artifact check passes only while fresh:
      'if paper_launch_auth_valid paper-ops; then echo "artifact: valid"; else echo "artifact: invalid"; exit 4; fi',
      // Step 3 — the paper-profile verdict authorizes exactly the canonical launch:
      'paper_verdict="$(manifest_check_paper paper-ops "$1")" || { echo "paper: $paper_verdict"; exit 5; }',
      'echo "paper: $paper_verdict"',
    ].join('\n');
    const r = spawnSync('bash', ['-c', snippet, '--', CANONICAL_PAPER_OPS], {
      env: realGateEnv({ EDGE_PAPER_LAUNCH: '1' }), // even WITH the env var present, the gate ignores it
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('general: REFUSED paper-ops');
    expect(r.stdout).toContain('artifact: valid');
    expect(r.stdout).toContain('paper: ALLOWED paper-ops');
  });

  it('a STALE paper-launch-auth artifact does not re-arm the worker (TTL expiry)', () => {
    const t = setup();
    const runDir = join(t, 'run');
    mkdirSync(runDir, { recursive: true });
    const authFile = join(runDir, 'paper-launch-auth.paper-ops.json');
    writeFileSync(authFile, JSON.stringify({ service: 'paper-ops', ts: 'old' }));
    const old = new Date(Date.now() - 10 * 60 * 1000); // 10 min ago > 2 min TTL
    utimesSync(authFile, old, old);
    const snippet = [
      'set -u',
      `export EDGE_ENGINE_ROOT="${ROOT}"`,
      `export EDGE_RUN_DIR="${runDir}"`,
      `source "${join(ROOT, 'scripts-explore/lib/manifest-gate.sh')}"`,
      'manifest_check paper-ops "$1" >/dev/null 2>&1 && { echo "UNEXPECTED-ALLOWED"; exit 3; }',
      'if paper_launch_auth_valid paper-ops; then echo "artifact: valid"; exit 4; else echo "artifact: expired"; fi',
    ].join('\n');
    const r = spawnSync('bash', ['-c', snippet, '--', CANONICAL_PAPER_OPS], {
      env: realGateEnv({ EDGE_PAPER_LAUNCH: '1' }),
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('artifact: expired');
  });
});

describe('R1 §2 — the deployed checker enforces the paper profile (real CLI)', () => {
  function checker(extraArgs: string[]) {
    return spawnSync(TSX, [CHECKER_RUNNER, ...extraArgs], { encoding: 'utf8', timeout: 20000 });
  }

  it('`--profile paper` ALLOWS paper-ops with its canonical script and refuses everything else', () => {
    const ok = checker(['paper-ops', CANONICAL_PAPER_OPS, '--profile', 'paper', '--']);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('ALLOWED paper-ops');

    const legacy = checker(['paper-trader', '--profile', 'paper', '--']);
    expect(legacy.status).toBe(1);
    expect(legacy.stdout).toContain('not authorized for paper operations');

    const golive = checker(['go-live', '--profile', 'paper', '--']);
    expect(golive.status).toBe(1);
    expect(golive.stdout).toContain('paper-only services exclusively');

    const runner = checker(['all-runner', '--profile', 'paper', '--']);
    expect(runner.status).toBe(1);
  });

  it('the GENERAL profile still refuses paper-ops (paper never enters the general fleet)', () => {
    const v = checker(['paper-ops', CANONICAL_PAPER_OPS, '--']);
    expect(v.status).toBe(1);
    expect(v.stdout).toContain('paper-only');
  });

  it('`--profile paper` applies the argument binding (drift refused)', () => {
    const v = checker(['paper-ops', CANONICAL_PAPER_OPS, '--profile', 'paper', '--', '--loop']);
    expect(v.status).toBe(1);
    expect(v.stdout).toContain('argument vector not permitted');
  });
});

describe('R1 §2 — the dedicated launcher (sandbox copies, gate-only): sanitizer + paper gate', () => {
  /** Copy scripts-explore and point the copy's evaluator at the REAL repo checker. */
  function sandboxLauncher(): { sb: string; launcher: string } {
    const t = setup();
    const sb = join(t, `sb-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(sb, { recursive: true });
    cpSync(join(ROOT, 'scripts-explore'), join(sb, 'scripts-explore'), { recursive: true });
    const gatePath = join(sb, 'scripts-explore/lib/manifest-gate.sh');
    const gate = readFileSync(gatePath, 'utf8');
    const old = 'MANIFEST_CHECK_EVAL=( "$EDGE_ENGINE_ROOT/node_modules/.bin/tsx" "$EDGE_ENGINE_ROOT/packages/scanner/src/runners/service-manifest-check.ts" )';
    const patched = `MANIFEST_CHECK_EVAL=( "${TSX}" "${CHECKER_RUNNER}" )`;
    expect(gate.includes(old)).toBe(true);
    writeFileSync(gatePath, gate.replace(old, patched));
    return { sb, launcher: join(sb, 'scripts-explore/launch-paper.sh') };
  }

  it('sanitizes live-execution env vars and authorizes the paper fleet without spawning (gate-only)', () => {
    const { launcher } = sandboxLauncher();
    const r = spawnSync('bash', [launcher], {
      env: realGateEnv({
        PAPER_LAUNCH_GATE_ONLY: '1',
        // Live-execution credentials/flags present in the caller env — the
        // launcher must strip them before any gate verdict or spawn.
        AGENT_HYPE_PRIVKEY: 'deadbeef',
        VOOI_API_TOKEN: 'tok',
        AUTO_EXECUTE: 'true',
        DRY_RUN: 'true',
        SOLANA_PRIVATE_KEY: 'k',
      }),
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const v of ['AGENT_HYPE_PRIVKEY', 'VOOI_API_TOKEN', 'AUTO_EXECUTE', 'DRY_RUN', 'SOLANA_PRIVATE_KEY']) {
      expect(r.stdout).toContain(`sanitized live-execution env: unset ${v}`);
    }
    expect(r.stdout).toContain('paper profile is selected HERE only');
    expect(r.stdout).toContain('ALLOWED paper-ops');
    expect(r.stdout).toContain('GATE-ONLY verdict: paper-ops');
    expect(r.stdout).toContain('gate-only preview: 1 paper fleet entry(ies) authorized (nothing started)');
    expect(r.stdout).not.toContain('RUNNING:');
  });

  it('a non-paperOps entry injected into the paper fleet is REFUSED (fail-closed, nothing started)', () => {
    const { sb, launcher } = sandboxLauncher();
    const fleetPath = join(sb, 'scripts-explore/paper-fleet.list');
    writeFileSync(fleetPath, [
      'paper-ops:packages/scanner/src/runners/paper-ops.ts:',
      'go-live:packages/scanner/src/runners/go-live.ts:',
      'euler-lending-executor:packages/scanner/src/runners/euler-lending-executor.ts:',
    ].join('\n') + '\n');
    const r = spawnSync('bash', [launcher], {
      env: realGateEnv({ PAPER_LAUNCH_GATE_ONLY: '1' }),
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('REFUSED: go-live');
    expect(r.stdout).toContain('REFUSED: euler-lending-executor');
    expect(r.stdout).toContain('authorizes ONLY paperOps-marked manifest entries');
    expect(r.stdout).toContain('nothing unverified was started');
    expect(r.stdout).toContain('ALLOWED paper-ops'); // the legitimate entry passed its verdict
    expect(r.stdout).not.toContain('RUNNING:');
  });

  it('the paper fleet list always comes from the launcher location (caller cannot repoint it)', () => {
    const { launcher } = sandboxLauncher();
    const r = spawnSync('bash', [launcher], {
      env: realGateEnv({
        PAPER_LAUNCH_GATE_ONLY: '1',
        EDGE_DAEMON_LIST: '/tmp/attacker-fleet.list',
        EDGE_ENGINE_ROOT: '/tmp/attacker-root',
      }),
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    // The verdict came from the sandbox copy's OWN paper-fleet.list, and the
    // caller-supplied EDGE_ENGINE_ROOT was ignored (real evaluator ran).
    expect(r.stdout).toContain('ALLOWED paper-ops');
    expect(r.stdout).not.toContain('gate-error');
    expect(r.stdout).not.toContain('/tmp/attacker-fleet.list');
  });
});

describe('R1 §2 — fake .env: config rehydration cannot re-arm the paper runtime', () => {
  it('loadConfig rehydrates an order token + signer keys from a fake .env, and preparePaperRuntime scrubs them from process.env', () => {
    const t = setup();
    const fakeRoot = join(t, 'fake-repo');
    mkdirSync(join(fakeRoot, 'config'), { recursive: true });
    cpSync(join(ROOT, 'config/chains.toml'), join(fakeRoot, 'config/chains.toml'));
    cpSync(join(ROOT, 'config/strategies.toml'), join(fakeRoot, 'config/strategies.toml'));
    writeFileSync(join(fakeRoot, '.env'), [
      'VOOI_API_TOKEN=rehydrated-order-token',
      'AGENT_HYPE_PRIVKEY=rehydrated-signer',
      'POLYMARKET_WALLET_PK=rehydrated-polymarket-wallet',
      'EDGE_EXECUTION_AUTH=rehydrated-scope',
      'PAPER_FILLS_ENABLED=1',
      'KEEP_ME=config-only-var',
    ].join('\n'));

    // Start clean: the test process env must not already carry these.
    delete process.env.VOOI_API_TOKEN;
    delete process.env.AGENT_HYPE_PRIVKEY;
    delete process.env.POLYMARKET_WALLET_PK;
    delete process.env.EDGE_EXECUTION_AUTH;
    delete process.env.PAPER_FILLS_ENABLED;
    delete process.env.KEEP_ME;

    const cfg = preparePaperRuntime(fakeRoot);

    // loadConfig DID rehydrate the secrets (proving the vector exists):
    expect(cfg.apis.vooi.apiToken).toBe('rehydrated-order-token');
    // R2 §4: the loader also rehydrated the Polymarket wallet key into the
    // config object — preparePaperRuntime strips it from the returned cfg:
    expect(process.env.POLYMARKET_WALLET_PK).toBeUndefined();
    expect(cfg.apis.polymarket.walletPrivateKey).toBeUndefined();
    // ...and the runtime preparation scrubbed everything from the env —
    // the paper runtime carries no order token, no signer capability, and
    // R2 §3: an inherited PAPER_FILLS_ENABLED=1 is scrubbed too (fills are
    // hard-disabled by the bridge constant regardless).
    expect(process.env.VOOI_API_TOKEN).toBeUndefined();
    expect(process.env.AGENT_HYPE_PRIVKEY).toBeUndefined();
    expect(process.env.EDGE_EXECUTION_AUTH).toBeUndefined();
    expect(process.env.PAPER_FILLS_ENABLED).toBeUndefined();
    // Non-execution configuration survives the scrub.
    expect(process.env.KEEP_ME).toBe('config-only-var');
    // Cleanup: do not leak the rehydrated vars into other tests.
    delete process.env.KEEP_ME;
  });

  it('the runner source never passes an order token into the VOOI client, never reads cfg.apis.vooi, and has NO fills env knob', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const code = strip(readFileSync(join(ROOT, 'packages/scanner/src/runners/paper-ops.ts'), 'utf8'));
    expect(code.includes('apiToken')).toBe(false);
    expect(code.includes('cfg.apis.vooi')).toBe(false);
    expect(code.includes('new VooiClient({})')).toBe(true);
    expect(code.includes('preparePaperRuntime')).toBe(true);
    // R2 §3: no fills env knob — an inherited PAPER_FILLS_ENABLED=1 has no
    // code path to reach.
    expect(code.includes('PAPER_FILLS_ENABLED')).toBe(false);
    expect(code.includes('parseFillsEnabled')).toBe(false);
    expect(code.includes('fillsEnabled: PAPER_FILLS_AUTHORIZED')).toBe(true);
    // R2 §2: outcomes are reset before every scan.
    expect(code.includes("handle.outcomes.sharpe = 'skipped'")).toBe(true);
    expect(code.includes("handle.outcomes.vooi = 'skipped'")).toBe(true);
    // R2 §4: the returned config's unused wallet key is stripped.
    expect(code.includes('walletPrivateKey = undefined')).toBe(true);
  });

  it('the read-only VOOI adapter safeguard is preserved (one own property, no order methods)', () => {
    const adapter = createVooiReadAdapter({ scanArbitrage: async () => ({ items: [], total: 0 }) });
    expect(Object.keys(adapter)).toEqual(['scanArbitrage']);
    expect((adapter as unknown as Record<string, unknown>)['placeArbitrageOrder']).toBeUndefined();
  });
});

// Cleanup: remove the temp roots when the process exits.
process.on('exit', () => {
  if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } }
});
