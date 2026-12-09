/**
 * EM-OPS-002-R1 §6 — Safe service manifest tests.
 * Coverage, classification sanity, fresh-start allowlist and explicit
 * authorization enforcement (absence of signer keys never authorizes).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  SERVICE_MANIFEST, getManifestEntry, freshStartProfile,
  assertLaunchAllowed, evaluateLaunch, LaunchNotAuthorizedError,
} from '../src/lib/service-manifest.js';

const CWD_ROOT = process.cwd().endsWith('/packages/scanner') ? join(process.cwd(), '../..') : process.cwd();
const runnersDir = join(CWD_ROOT, 'packages/scanner/src/runners');
const TSX = join(CWD_ROOT, 'node_modules/.bin/tsx');
const MANIFEST_CHECK = join(CWD_ROOT, 'packages/scanner/src/runners/service-manifest-check.ts');

function noEnv(): (k: string) => boolean {
  return () => false;
}

describe('EM-OPS-002-R1 §6 safe service manifest', () => {
  it('M1 every runner file is classified in the manifest (no unclassified surface)', () => {
    const files = readdirSync(runnersDir).filter((f) => f.endsWith('.ts'));
    // Manifest ids may bundle several files (e.g. executor libraries); assert each
    // runner file's stem appears in at least one entry id or note.
    const bundle = JSON.stringify(SERVICE_MANIFEST);
    for (const f of files) {
      const stem = f.replace(/\.ts$/, '');
      expect({ file: f, covered: bundle.includes(stem) }).toEqual({ file: f, covered: true });
    }
  });

  it('M2 the six work-order classes are all represented', () => {
    const classes = new Set(SERVICE_MANIFEST.map((s) => s.serviceClass));
    for (const c of ['offline-only', 'external-read-only', 'messaging-command', 'paper-only', 'restricted-execution', 'disabled-suppressed']) {
      expect({ class: c, present: classes.has(c) }).toEqual({ class: c, present: true });
    }
  });

  it('M3 fresh-start profile excludes restricted, suppressed and EI-S008 services', () => {
    const profile = freshStartProfile().map((s) => s.id);
    expect(profile).not.toContain('khype-cadence-sampler'); // EI-S008 exclusion
    expect(profile).not.toContain('khype-carry-executor');  // kHYPE suppression
    expect(profile).not.toContain('paper-trader');          // paper-only, removed from fleet (R2 §1)
    expect(profile).not.toContain('alerts-test');           // outbound messaging, not auto-started (R2 §1)
    for (const id of profile) {
      const e = getManifestEntry(id)!;
      expect(['offline-only', 'external-read-only', 'messaging-command']).toContain(e.serviceClass);
      expect(e.requiredAuthScopes ?? []).toEqual([]);
    }
    expect(profile.length).toBeGreaterThan(10);
  });

  it('M4 unknown services are refused (manifest is the gate, not convention)', () => {
    expect(() => assertLaunchAllowed('totally-unknown-service', { scopes: [], hasEnv: noEnv() }))
      .toThrow(LaunchNotAuthorizedError);
  });

  it('M5 restricted execution requires its OWN explicit scopes — missing signer keys is not authorization', () => {
    const auth = { scopes: [], hasEnv: noEnv() };
    for (const id of ['euler-lending-executor', 'vooi-arb-executor', 'vooi-create-bot', 'go-live']) {
      let err: LaunchNotAuthorizedError | null = null;
      try { assertLaunchAllowed(id, auth); } catch (e) { err = e as LaunchNotAuthorizedError; }
      expect(err).not.toBeNull();
      expect(err!.message).toContain('does not authorize');
      expect(err!.message).toMatch(/missing explicit authorization scope/);
    }
  });

  it('M6 a restricted service with signer env present but NO explicit scope is still refused', () => {
    const authWithKeys = { scopes: [], hasEnv: (k: string) => k === 'AGENT_HYPE_PRIVKEY' || k === 'VOOI_API_TOKEN' };
    let err: LaunchNotAuthorizedError | null = null;
    try { assertLaunchAllowed('euler-lending-executor', authWithKeys); } catch (e) { err = e as LaunchNotAuthorizedError; }
    expect(err).not.toBeNull();
    // The refusal reason is the missing scope, never "key absent" as a pass condition.
    expect(err!.message).toContain('missing explicit authorization scope(s): entrypoint:execute');
  });

  it('M7 restricted service launches ONLY with the exact per-service scopes', () => {
    const auth = {
      scopes: ['entrypoint:execute'],
      hasEnv: (k: string) => k === 'AGENT_HYPE_PRIVKEY',
    };
    expect(() => assertLaunchAllowed('euler-lending-executor', auth)).not.toThrow();
    // vooi scopes do not authorize the euler service (per-service authorization)
    const vooiAuth = { scopes: ['vooi:place-arbitrage-order'], hasEnv: (k: string) => k === 'AGENT_HYPE_PRIVKEY' };
    expect(() => assertLaunchAllowed('euler-lending-executor', vooiAuth)).toThrow(LaunchNotAuthorizedError);
  });

  it('M8 disabled-suppressed services are refused outright (kHYPE suppression + EI-S008)', () => {
    const anythingAuth = {
      scopes: ['entrypoint:execute', 'vooi:place-arbitrage-order', 'vooi:create-bot', 'evm-executor:send-transaction'],
      hasEnv: (k: string) => k === 'AGENT_HYPE_PRIVKEY' || k === 'VOOI_API_TOKEN',
    };
    for (const id of ['khype-carry-executor', 'khype-cadence-sampler']) {
      let err: LaunchNotAuthorizedError | null = null;
      try { assertLaunchAllowed(id, anythingAuth); } catch (e) { err = e as LaunchNotAuthorizedError; }
      expect(err).not.toBeNull();
      expect(err!.message).toContain('disabled-suppressed');
    }
    const khype = getManifestEntry('khype-carry-executor')!;
    expect(khype.notes).toContain('KHYPE_CARRY_EXECUTION_STOPPED');
    const eiS008 = getManifestEntry('khype-cadence-sampler')!;
    expect(eiS008.exclusionReason).toContain('EI-S008');
  });

  it('M9 offline/read-only services launch with the default (empty) authorization', () => {
    const auth = { scopes: [], hasEnv: noEnv() };
    for (const id of ['position-monitor', 'evidence-export', 'all-runner', 'daily-report', 'dashboard']) {
      expect(() => assertLaunchAllowed(id, auth)).not.toThrow();
    }
    // messaging services need their env, but no scopes
    expect(() => assertLaunchAllowed('telegram-listener', auth)).toThrow(/missing required env/);
    const tgAuth = { scopes: [], hasEnv: (k: string) => k === 'TELEGRAM_BOT_TOKEN' || k === 'TELEGRAM_CHAT_ID' };
    expect(() => assertLaunchAllowed('telegram-listener', tgAuth)).not.toThrow();
  });

  it('M10 funding-combined-runner is read-only only at DRY_RUN; AUTO_EXECUTE form is restricted', () => {
    expect(getManifestEntry('funding-combined-runner')!.requiredEnv).toContain('DRY_RUN');
    const restricted = getManifestEntry('funding-combined-runner@auto-execute')!;
    expect(restricted.serviceClass).toBe('restricted-execution');
    expect(restricted.requiredAuthScopes).toContain('vooi:place-arbitrage-order');
  });

  // ── EM-OPS-002-R2 §1 — launch-boundary enforcement ────────────────────

  it('M11 alerts-test: credentials alone do not authorize an outbound send (R2 §1)', () => {
    const entry = getManifestEntry('alerts-test')!;
    expect(entry.excludedFromFreshStart).toBe(true);
    expect(entry.requiredAuthScopes).toContain('messaging:test-send');
    // Credentials present, no explicit scope → refused.
    const credsOnly = { scopes: [], hasEnv: (k: string) => k === 'TELEGRAM_BOT_TOKEN' || k === 'TELEGRAM_CHAT_ID' };
    let err: LaunchNotAuthorizedError | null = null;
    try { assertLaunchAllowed('alerts-test', credsOnly); } catch (e) { err = e as LaunchNotAuthorizedError; }
    expect(err).not.toBeNull();
    expect(err!.message).toContain('messaging:test-send');
    expect(err!.message).toContain('does not authorize');
    // Even with the explicit scope AND creds, alerts-test is still refused by
    // the daemon launch gate: it is not a managed daemon (one-shot test send,
    // excluded from fresh-start). An operator uses the direct pnpm command.
    const scopeAndCreds = { scopes: ['messaging:test-send'], hasEnv: (k: string) => k === 'TELEGRAM_BOT_TOKEN' || k === 'TELEGRAM_CHAT_ID' };
    let err2: LaunchNotAuthorizedError | null = null;
    try { assertLaunchAllowed('alerts-test', scopeAndCreds); } catch (e) { err2 = e as LaunchNotAuthorizedError; }
    expect(err2).not.toBeNull();
    expect(err2!.message).toContain('excluded from fresh-start');
    expect(freshStartProfile().map((s) => s.id)).not.toContain('alerts-test');
  });

  it('M12 paper-trader is paper-only and refused by the launch gate (R2 §1)', () => {
    const entry = getManifestEntry('paper-trader')!;
    expect(entry.serviceClass).toBe('paper-only');
    expect(entry.excludedFromFreshStart).toBe(true);
    expect(() => assertLaunchAllowed('paper-trader', { scopes: [], hasEnv: noEnv() })).toThrow(LaunchNotAuthorizedError);
    let err: LaunchNotAuthorizedError | null = null;
    try { assertLaunchAllowed('paper-trader', { scopes: [], hasEnv: () => true }); } catch (e) { err = e as LaunchNotAuthorizedError; }
    expect(err!.message).toContain('paper-only');
    expect(freshStartProfile().map((s) => s.id)).not.toContain('paper-trader');
  });

  it('B1 service-manifest-check CLI enforces the gate at the launch boundary', () => {
    const check = (id: string, args: string[] = []): { status: number | null; stdout: string } => {
      const r = spawnSync(TSX, [MANIFEST_CHECK, id, ...args, '--json'], { encoding: 'utf8', timeout: 20000 });
      return { status: r.status, stdout: r.stdout.trim() };
    };
    const refused = (id: string, args: string[] = []) => {
      const r = check(id, args);
      expect(r.status).toBe(1);
      const v = JSON.parse(r.stdout);
      expect(v.allowed).toBe(false);
      return v;
    };
    // paper-trader: paper-only → refused
    expect(refused('paper-trader').serviceClass).toBe('paper-only');
    // alerts-test: creds present, no scope → refused for the messaging scope
    const at = refused('alerts-test', ['--has-env', 'TELEGRAM_BOT_TOKEN', '--has-env', 'TELEGRAM_CHAT_ID']);
    expect(JSON.stringify(at.reasons)).toContain('messaging:test-send');
    // alerts-test even WITH scope+creds → still refused (excluded from fresh-start)
    expect(refused('alerts-test', ['--scope', 'messaging:test-send', '--has-env', 'TELEGRAM_BOT_TOKEN', '--has-env', 'TELEGRAM_CHAT_ID']).reasons.join(' ')).toContain('fresh-start');
    // khype-carry-executor: disabled-suppressed → refused
    expect(refused('khype-carry-executor').serviceClass).toBe('disabled-suppressed');
    // euler-lending-executor: restricted, signer env present but no scope → refused
    expect(refused('euler-lending-executor', ['--has-env', 'AGENT_HYPE_PRIVKEY']).reasons.join(' ')).toContain('entrypoint:execute');
    // unknown service → refused (unclassified)
    expect(refused('totally-unknown-service').serviceClass).toBe('unclassified');
    // offline service with no env/scope → allowed
    const off = check('evidence-export');
    expect(off.status).toBe(0);
    expect(JSON.parse(off.stdout).allowed).toBe(true);
    // telegram-listener needs creds; without them → refused (missing env)
    expect(refused('telegram-listener').reasons.join(' ')).toContain('TELEGRAM');
  });

  it('B2 evaluateLaunch is a pure non-throwing verdict (used by the boundary CLI)', () => {
    const v = evaluateLaunch('evidence-export', { scopes: [], hasEnv: noEnv() });
    expect(v.allowed).toBe(true);
    expect(v.serviceClass).toBe('offline-only');
    expect(v.reasons).toEqual([]);
    const bad = evaluateLaunch('paper-trader', { scopes: [], hasEnv: () => true });
    expect(bad.allowed).toBe(false);
    expect(bad.reasons.some((r) => r.includes('paper-only'))).toBe(true);
  });
});
