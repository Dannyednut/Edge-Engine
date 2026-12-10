/**
 * paper-ops-launch.test.ts — EM-OPS-003 §6 isolation validation:
 * no live-order/signing path reachable from paper mode; the dedicated
 * paper-only launch authorization; the general/paper profile disjointness.
 *
 * The launch-path tests run SANDBOX COPIES of scripts-explore whose
 * MANIFEST_CHECK_EVAL assignment is substituted with the REAL evaluator
 * (repo tsx + repo checker) — the same substitution mechanism the
 * process-integrity suite uses, but keeping the real policy so the paper
 * profile verdicts are genuine. Nothing is spawned (gate-only preview mode);
 * no network, no daemons.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePaperLaunch, evaluateLaunch } from '../src/lib/service-manifest.js';
import { createVooiReadAdapter } from '../src/lib/paper-ops-bridge.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const TSX = join(ROOT, 'node_modules/.bin/tsx');
const CHECKER_RUNNER = join(ROOT, 'packages/scanner/src/runners/service-manifest-check.ts');
const CANONICAL_PAPER_OPS = join(ROOT, 'packages/scanner/src/runners/paper-ops.ts');

let tmp: string;
function setup(): string {
  if (!tmp) {
    tmp = mkdtempSync(join(tmpdir(), 'paper-ops-launch-'));
    process.env.__PAPER_TMP = tmp; // for afterAll-less cleanup visibility
  }
  return tmp;
}

/** The real-gate env for the DEPLOYED checker (offline policy CLI only). */
function realGateEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const t = setup();
  return { ...process.env, EDGE_RUN_DIR: join(t, 'run'), EDGE_LOG_DIR: join(t, 'logs'), ...extra };
}

describe('EM-OPS-003 §3/§6 — no live-order or signing path is reachable from paper mode', () => {
  it('the read-only VOOI adapter carries exactly one own property and no order methods', () => {
    const adapter = createVooiReadAdapter({ scanArbitrage: async () => ({ items: [] }) });
    const keys = Object.keys(adapter);
    expect(keys).toEqual(['scanArbitrage']);
    for (const tok of ['placeArbitrageOrder', 'cancelArbitrageOrder', 'createBot']) {
      expect(keys.includes(tok), `adapter must not expose ${tok}`).toBe(false);
      expect(adapter.name === undefined || typeof adapter.name === 'string').toBe(true);
      expect((adapter as unknown as Record<string, unknown>)[tok]).toBeUndefined();
    }
  });

  it('paper strategy wiring accepts the narrowed slice (order methods structurally unnecessary)', () => {
    // The narrowing is enforced by the TYPE system (Pick<…> in
    // PerpFundingStrategy's constructor); this runtime check asserts the
    // object the strategy receives is the adapter (one own property).
    const adapter = createVooiReadAdapter({ scanArbitrage: async () => ({ items: [] }) });
    const vooi: Pick<typeof adapter, 'scanArbitrage'> = adapter;
    expect(Object.keys(vooi)).toEqual(['scanArbitrage']);
  });
});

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

describe('EM-OPS-003 §6 — the deployed checker enforces the paper profile (real CLI)', () => {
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

describe('EM-OPS-003 §3/§6 — the dedicated launcher: env sanitization + paper-profile gate (sandbox copies, gate-only)', () => {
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
    expect(r.stdout).toContain('EDGE_PAPER_LAUNCH=1');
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

// Cleanup: remove the temp roots when the process exits.
process.on('exit', () => {
  if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } }
});
