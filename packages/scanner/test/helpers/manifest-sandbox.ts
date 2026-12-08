/**
 * Manifest sandbox — test isolation for the deterministic process tests
 * (EM-OPS-002-R3-R2 §2).
 *
 * The deployed launch gate has NO runtime override: its policy evaluator is
 * a fixed array (repo tsx + service-manifest-check.ts) that no environment
 * variable can replace, disable or repoint. The process-integrity tests
 * exercise LOCKING against stub services that are intentionally not in the
 * safe manifest, so they materialize a sandbox COPY of scripts-explore
 * (launcher, ctl, supervisor, worker, lib) into the test's tmp dir and
 * substitute the MANIFEST_CHECK_EVAL assignment inside the copy with a
 * runtime-generated allow-all stub checker (mode 0755, created in the tmp
 * dir — nothing allow-all is committed to the repository, so no fixture
 * exec-bit can regress in a fresh checkout).
 *
 * The deployed scripts themselves are exercised unchanged by the B-series
 * policy tests, which spawn the REAL gate with the REAL evaluator and
 * inject nothing.
 */
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../../../..');
const SCRIPTS = join(ROOT, 'scripts-explore');

const TOP_LEVEL_SCRIPTS = [
  'launch-all-daemons.sh',
  'daemonctl.sh',
  'daemon-supervisor.sh',
  'daemon-worker.sh',
] as const;

const LIB_SCRIPTS = [
  'daemon-lock.sh',
  'manifest-gate.sh',
] as const;

export interface ManifestSandbox {
  root: string;
  launcher: string;
  ctl: string;
  supervisor: string;
  worker: string;
  /** Allow-all checker generated at runtime (mode 0755), referenced ONLY by
   *  the patched copy — never selectable in the deployed gate. */
  stubChecker: string;
  /** Base env for spawning the sandbox scripts: run/log relocation only. */
  env(): NodeJS.ProcessEnv;
}

export function makeManifestSandbox(prefix: string): ManifestSandbox {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const sandboxScripts = join(root, 'scripts-explore');
  const sandboxLib = join(sandboxScripts, 'lib');
  mkdirSync(sandboxLib, { recursive: true });
  for (const f of TOP_LEVEL_SCRIPTS) copyFileSync(join(SCRIPTS, f), join(sandboxScripts, f));
  for (const f of LIB_SCRIPTS) copyFileSync(join(SCRIPTS, 'lib', f), join(sandboxLib, f));

  // Runtime-generated stub checker: same contract as the real evaluator
  // (exit 0 = allowed, verdict line on stdout). Mode 0755 so the gate's
  // fail-closed executability check passes.
  const stubChecker = join(root, 'stub-manifest-check.sh');
  writeFileSync(stubChecker, '#!/usr/bin/env bash\n# Runtime-generated test double for the sandbox COPY of the launch gate.\necho "ALLOWED $1 [test-stub]"\nexit 0\n');
  chmodSync(stubChecker, 0o755);

  // Substitute the evaluator assignment INSIDE the sandbox copy only.
  const gatePath = join(sandboxLib, 'manifest-gate.sh');
  const gate = readFileSync(gatePath, 'utf8');
  const patched = gate.replace(
    /^MANIFEST_CHECK_EVAL=\(.*$/m,
    `MANIFEST_CHECK_EVAL=( "${stubChecker}" )`,
  );
  if (patched === gate) throw new Error('sandbox patch failed: MANIFEST_CHECK_EVAL line not found');
  writeFileSync(gatePath, patched);

  const env = (): NodeJS.ProcessEnv => ({
    ...process.env,
    EDGE_RUN_DIR: join(root, 'run'),
    EDGE_LOG_DIR: join(root, 'logs'),
  });

  return {
    root,
    launcher: join(sandboxScripts, 'launch-all-daemons.sh'),
    ctl: join(sandboxScripts, 'daemonctl.sh'),
    supervisor: join(sandboxScripts, 'daemon-supervisor.sh'),
    worker: join(sandboxScripts, 'daemon-worker.sh'),
    stubChecker,
    env,
  };
}

export const REPO_ROOT = ROOT;
