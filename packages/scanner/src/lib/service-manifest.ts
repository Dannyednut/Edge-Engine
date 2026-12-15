/**
 * Safe service manifest — testable classification and launch authorization.
 * (EM-OPS-002-R1 §6.)
 *
 * Six classes per the work order:
 *   offline-only | external-read-only | messaging-command | paper-only
 *   | restricted-execution | disabled-suppressed
 *
 * The manifest ENFORCES explicit service-level authorization:
 * `assertLaunchAllowed` refuses to launch a service unless its own entry
 * authorizes it. A signer key being absent from the environment makes a
 * restricted service UNUSABLE, but it never makes it "safe to launch" —
 * class-5 services require their per-service authorization scopes
 * regardless of environment, and class-6 services are refused outright.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repo root, derived from THIS file's location (never from cwd or env):
 *  <root>/packages/scanner/src/lib/service-manifest.ts → five ups to root. */
function repoRoot(): string {
  return resolve(fileURLToPath(import.meta.url), '../../../../..');
}

/** Resolve a caller-supplied script argument to an absolute path. The fleet
 *  format is repo-root-relative; absolute paths pass through, and an
 *  existing cwd-relative path is honored as a convenience. */
function resolveScriptArg(p: string): string {
  if (isAbsolute(p)) return p;
  if (existsSync(resolve(p))) return resolve(p);
  return resolve(repoRoot(), p);
}

/** Canonical launched-script path for a manifest entry, if one is bound:
 *  the explicit `script` field, else the tsx target when startCommand names
 *  a script directly. pnpm-indirect commands without an explicit field bind
 *  nothing (such services are not worker-launchable — fail-closed). */
export function canonicalScriptFor(entry: ServiceEntry): string | undefined {
  if (entry.script) return entry.script;
  const sc = entry.startCommand;
  if (!sc) return undefined;
  if (sc.startsWith('tsx ')) {
    const token = sc.split(/\s+/)[1];
    return token ?? undefined;
  }
  return undefined;
}

export type ServiceClass =
  | 'offline-only'
  | 'external-read-only'
  | 'messaging-command'
  | 'paper-only'
  | 'restricted-execution'
  | 'disabled-suppressed';

export interface ServiceEntry {
  id: string;
  serviceClass: ServiceClass;
  /** Human-facing startup path (pnpm filter script or tsx target). */
  startCommand?: string;
  /** Canonical launched-script path (repo-relative), when a concrete script
   *  is derivable. EM-OPS-002-R3-R2 §3: the launch gate binds the SCRIPT the
   *  caller supplies to this canonical path — an allowed service ID paired
   *  with any other script is refused, so a blocked identity cannot be
   *  smuggled in under an allowed one. Derived from startCommand when it
   *  names a script directly (tsx target, or a pnpm filter script that is
   *  itself a tsx target); entries with no derivable script are not
   *  worker-launchable. */
  script?: string;
  /** Permitted argument vector for a worker/daemon launch of this entry
   *  (EM-OPS-002-R4 §2). Defaults to [] (no extra arguments) when absent.
   *  The launch gate binds the caller-supplied argument vector to this list
   *  by EXACT equality — any additional, missing or reordered argument is
   *  refused. This closes the execution-policy boundary: a capability that
   *  requires separate authorization (e.g. ops-health-report --notify, which
   *  enables outbound Telegram messaging on an offline-only service) cannot
   *  become available merely by adding a command-line argument, because it
   *  is not in any entry's allowedArgs and the general launch boundary
   *  grants no scopes. */
  allowedArgs?: string[];
  /** Environment variables the service needs to do its (allowed) work. */
  requiredEnv: string[];
  /** Per-service authorization scopes required for restricted-execution. */
  requiredAuthScopes?: string[];
  /** Sources this service reads, for freshness attribution. */
  dataSources?: string[];
  kind: 'daemon' | 'cli' | 'library';
  notes?: string;
  /** Must never appear in a fresh-start profile (e.g. EI-S008 instruction). */
  excludedFromFreshStart?: boolean;
  exclusionReason?: string;
  /** EM-OPS-003 §3: the entry is authorized for the DEDICATED paper-only
   *  launch profile (evaluatePaperLaunch / EDGE_PAPER_LAUNCH). Default
   *  false — only entries explicitly marked paperOps may start through
   *  the paper launch path, and the general launch boundary keeps
   *  refusing paper-only services (paper ops are never part of the
   *  general fresh-start profile). */
  paperOps?: boolean;
}

const S = (e: ServiceEntry): ServiceEntry => e;

export const SERVICE_MANIFEST: ServiceEntry[] = [
  // ── 1. offline-only ────────────────────────────────────────────────
  S({ id: 'position-monitor', serviceClass: 'offline-only', kind: 'daemon', requiredEnv: [], startCommand: 'pnpm --filter @edge/scanner start:position-monitor', notes: 'Reads local state files only; prints key-presence flag without using any key.' }),
  S({ id: 'risk-manager', serviceClass: 'offline-only', kind: 'daemon', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/risk-manager.ts', notes: 'Reads /tmp/risk-state.json.' }),
  S({ id: 'performance-tracker', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/performance-tracker.ts', notes: 'Reads data/performance-log.jsonl.' }),
  S({ id: 'alerts-read-inbox', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'pnpm --filter @edge/alerts read-inbox', notes: 'Reads /tmp/telegram-inbox.jsonl; must not run concurrently with command-handler.' }),
  S({ id: 'evidence-export', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/evidence-export.ts --source id=path', notes: 'EM-OPS-002-R1 §4: reads local evidence files, writes verified export. No network.' }),
  S({ id: 'ops-health-report', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/ops-health-report.ts', notes: 'EM-OPS-002-R1 §5 + R4 §2: one-shot operational health digest; reads data/ops-health.json + run/*.restarts + data/ops-health-events/. --notify sends warning/critical via TelegramAlerter (operator-invoked; never opportunity-severity). --notify is NOT in this entry allowedArgs (default []), so it is REFUSED by the general launch boundary (launch-all/daemonctl/supervisor/worker) — outbound messaging on an offline-only service requires separate explicit authorization not available through the gate; operators run the CLI with --notify directly (not via the daemon worker).' }),
  S({ id: 'service-manifest-check', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/service-manifest-check.ts <id>', allowedArgs: ['all-runner'], notes: 'EM-OPS-002-R2 §1 + R4 §2: launch-boundary policy CLI. Pure offline check (no network, no daemon start); invoked by manifest-gate.sh from daemonctl/launch-all/daemon-supervisor. The only worker-launchable invocation is the self-check with the literal id `all-runner`; operator queries run the CLI directly (not through the daemon worker, so the gate is not involved).' }),
  S({ id: 'ops-health-record', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/ops-health-record.ts --service ID --event ...', notes: 'EM-OPS-002-R2 §3 + R3 §3 + R3-R2 §4: operator CLI sharing ONE implementation (lib/ops-health-cycle.ts) with the wired runner call sites: khype-timeseries collectOnce, limusd-monitor collectOnce, all-runner tick, command-handler poll pass record work cycles; khype-timeseries/limusd-monitor also record direct data-source results. Writers are APPEND-ONLY (data/ops-health-events/<id>.jsonl) — ops-health-report is the single state writer. Offline. Process-lifecycle cycles come from run/<name>.cycles (daemon-worker.sh).' }),
  S({ id: 'strategy-configs', serviceClass: 'offline-only', kind: 'library', requiredEnv: [], notes: 'Library (strategy config loader), not launchable.' }),
  S({ id: 'execution-simulator', serviceClass: 'offline-only', kind: 'library', requiredEnv: [], notes: 'Library (offline simulator), not launchable.' }),

  // ── 2. external-read-only ─────────────────────────────────────────
  S({ id: 'all-runner', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['sharpe', 'vooi', 'pumpapi', 'backpack', 'defillama', 'hyperliquid-info', 'telegram'], startCommand: 'pnpm --filter @edge/scanner start:all', notes: 'Multi-strategy scanner; read-only market data + Telegram alerting.' }),
  S({ id: 'funding-runner', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['sharpe', 'vooi', 'telegram'], startCommand: 'pnpm --filter @edge/scanner start:funding' }),
  S({ id: 'funding-combined-runner', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: ['DRY_RUN'], dataSources: ['sharpe', 'vooi', 'telegram'], startCommand: 'pnpm --filter @edge/scanner start:funding-combined', notes: 'Safe ONLY at DRY_RUN=true (default). AUTO_EXECUTE=true promotes it to restricted-execution — see funding-combined-runner@auto-execute.' }),
  S({ id: 'opportunity-monitor', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['vooi', 'telegram'], startCommand: 'tsx packages/scanner/src/runners/opportunity-monitor.ts' }),
  S({ id: 'vooi-alert-scanner', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['vooi', 'telegram'], startCommand: 'tsx packages/scanner/src/runners/vooi-alert-scanner.ts' }),
  S({ id: 'khype-timeseries', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['defillama', 'hyperevm-rpc'], startCommand: 'tsx packages/scanner/src/runners/khype-timeseries.ts' }),
  S({ id: 'limusd-monitor', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['hyperevm-rpc', 'defillama'], startCommand: 'tsx packages/scanner/src/runners/limusd-monitor.ts' }),
  S({ id: 'realtime-pipeline', serviceClass: 'external-read-only', kind: 'daemon', requiredEnv: [], dataSources: ['hyperliquid-ws'], startCommand: 'pnpm --filter @edge/scanner start:realtime' }),
  S({ id: 'daily-report', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['sharpe', 'vooi', 'hyperliquid-info'], startCommand: 'pnpm --filter @edge/scanner start:daily-report' }),
  S({ id: 'dashboard', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['hyperliquid-info', 'hyperevm-rpc'], startCommand: 'pnpm --filter @edge/scanner start:dashboard' }),
  S({ id: 'master-view', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['hyperliquid-info', 'sharpe'], startCommand: 'pnpm --filter @edge/scanner start:master-view' }),
  S({ id: 'enterprise-dashboard', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['hyperliquid-info', 'vooi', 'defillama'], startCommand: 'tsx packages/scanner/src/runners/enterprise-dashboard.ts' }),
  S({ id: 'readiness-check', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['hyperevm-rpc', 'vooi'], startCommand: 'pnpm --filter @edge/scanner start:readiness' }),
  S({ id: 'discover-runner', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['vooi'], startCommand: 'pnpm --filter @edge/scanner start:discover' }),
  S({ id: 'telegram-summary', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'], dataSources: ['telegram'], startCommand: 'pnpm --filter @edge/scanner start:tg-summary', notes: 'kHYPE aggregates are WITHDRAWN (PR #19); operational status only.' }),
  S({ id: 'precompile-arb-poc', serviceClass: 'external-read-only', kind: 'cli', requiredEnv: [], dataSources: ['hyperevm-rpc'], startCommand: 'tsx packages/scanner/src/runners/precompile-arb-poc.ts', notes: 'Research POC; one-shot, read-only RPC.' }),

  // ── 3. messaging-command ──────────────────────────────────────────
  S({ id: 'telegram-listener', serviceClass: 'messaging-command', kind: 'daemon', requiredEnv: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'], dataSources: ['telegram'], startCommand: 'pnpm --filter @edge/alerts listen', script: 'packages/alerts/src/listener.ts' }),
  S({ id: 'command-handler', serviceClass: 'messaging-command', kind: 'daemon', requiredEnv: [], dataSources: ['telegram', 'hyperliquid-info', 'hyperevm-rpc', 'vooi'], startCommand: 'pnpm --filter @edge/scanner start:commands -- --loop', script: 'packages/scanner/src/runners/command-handler.ts', allowedArgs: ['--loop'], notes: 'Consumes /tmp/telegram-inbox.jsonl written by telegram-listener; start listener first. The general fleet launches this with --loop (the only permitted worker argument; EM-OPS-002-R4 §2).' }),
  S({ id: 'alerts-test', serviceClass: 'messaging-command', kind: 'cli', requiredEnv: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'], requiredAuthScopes: ['messaging:test-send'], excludedFromFreshStart: true, exclusionReason: 'Sends an outbound Telegram message; presence of Telegram credentials alone does NOT authorize an outbound send (EM-OPS-002-R2 §1). Requires explicit messaging:test-send scope; not in the fresh-start autorun profile.', startCommand: 'pnpm --filter @edge/alerts test', notes: 'Sends one test message; use with care outside test mocks. External messaging/write capability is separated from read-only operation: this service is never auto-started and is refused by the launch gate unless the messaging:test-send scope is explicitly granted.' }),

  // ── 4. paper-only ─────────────────────────────────────────────────
  // Paper operations are NOT part of the general fleet or the fresh-start
  // profile: they start ONLY through the dedicated paper launch path
  // (launch-paper.sh, EDGE_PAPER_LAUNCH=1 → the checker's `--profile paper`
  // verdict), which authorizes ONLY entries marked paperOps:true.
  S({ id: 'paper-ops', serviceClass: 'paper-only', kind: 'daemon', paperOps: true, requiredEnv: [], dataSources: ['sharpe', 'vooi'], script: 'packages/scanner/src/runners/paper-ops.ts', excludedFromFreshStart: true, exclusionReason: 'paper operations launch exclusively through the dedicated paper-only path (EM-OPS-003 §3); never in the general fleet or fresh-start profile', notes: 'EM-OPS-003: paper-operating service. Runs the FIRST paper-eligible strategy set (perp_funding — the only wired strategy with verified net economics, explicit source freshness, execution-aware venue flag and leg-OI depth) through the REUSED paper-trader accounting (fees/slippage/funding carry/capital gates) via paper-ops-bridge.ts. Every signal — simulated fill, unfilled or rejected — is recorded with provenance (decision ts, strategy source ts, freshness label, economics basis) and a concrete reason when not simulated. Dedicated ledger: data/paper/decisions-v1.jsonl (append-only) + data/paper/state-v1.json (atomic snapshot); PnlDb is NOT the paper ledger. No passive-yield crediting (HLP/kHYPE yield sources are zero-capital/unverified; PR #19 kHYPE suppression intact). Read-only VOOI adapter structurally excludes order placement; no signing/wallet/on-chain path. Health: run/paper-ops.cycles + data/ops-health-events/paper-ops.jsonl.' }),
  // The scripts-explore paper-trader.mts blob is research scratch; it is
  // classified explicitly (not left "unknown") so the launch gate refuses
  // it for a concrete reason, and it is excluded from the general fleet
  // (EM-OPS-002-R2 §1). It is NOT authorized for paper operations
  // (paperOps is deliberately unset): its V2 accounting predates the
  // EM-OPS-003 validation and it reads the legacy scratch paths.
  S({ id: 'paper-trader', serviceClass: 'paper-only', kind: 'daemon', requiredEnv: [], excludedFromFreshStart: true, exclusionReason: 'paper-only research scratch (scripts-explore/paper-trader.mts); accounting not independently supportable (EM-OPS-002-R1 §7). Removed from the general fleet (EM-OPS-002-R2 §1); not wired to operational health surfaces.', script: 'scripts-explore/paper-trader.mts' }),

  // ── 5. restricted-execution ───────────────────────────────────────
  S({ id: 'euler-lending-executor', serviceClass: 'restricted-execution', kind: 'daemon', requiredEnv: ['AGENT_HYPE_PRIVKEY'], requiredAuthScopes: ['entrypoint:execute'], startCommand: 'tsx packages/scanner/src/runners/euler-lending-executor.ts', notes: 'Submits Euler transactions. Requires explicit authorization scope; default dryRun.' }),
  S({ id: 'vooi-arb-executor', serviceClass: 'restricted-execution', kind: 'cli', requiredEnv: ['VOOI_API_TOKEN'], requiredAuthScopes: ['vooi:place-arbitrage-order'], startCommand: 'tsx packages/scanner/src/runners/vooi-arb-executor.ts' }),
  S({ id: 'vooi-price-spread-executor', serviceClass: 'restricted-execution', kind: 'cli', requiredEnv: ['VOOI_API_TOKEN'], requiredAuthScopes: ['vooi:place-arbitrage-order'], startCommand: 'tsx packages/scanner/src/runners/vooi-price-spread-executor.ts' }),
  S({ id: 'vooi-create-bot', serviceClass: 'restricted-execution', kind: 'cli', requiredEnv: ['VOOI_API_TOKEN'], requiredAuthScopes: ['vooi:create-bot'], startCommand: 'pnpm --filter @edge/scanner start:vooi-create-bot' }),
  S({ id: 'go-live', serviceClass: 'restricted-execution', kind: 'cli', requiredEnv: ['VOOI_API_TOKEN'], requiredAuthScopes: ['vooi:create-bot'], startCommand: 'tsx packages/scanner/src/runners/go-live.ts --approved', notes: 'kHYPE/Euler branches are cosmetic (see EM-OPS-001 B3); only VOOI bot-create executes.' }),
  S({ id: 'funding-combined-runner@auto-execute', serviceClass: 'restricted-execution', kind: 'daemon', requiredEnv: ['AUTO_EXECUTE', 'VOOI_API_TOKEN'], requiredAuthScopes: ['vooi:place-arbitrage-order'], notes: 'funding-combined-runner launched with AUTO_EXECUTE=true. Explicit scope required.' }),
  S({ id: 'executor-evm', serviceClass: 'restricted-execution', kind: 'library', requiredEnv: ['AGENT_HYPE_PRIVKEY'], requiredAuthScopes: ['evm-executor:construct-signer', 'evm-executor:send-transaction'], notes: 'Library (EvmExecutor): signs and broadcasts EVM transactions.' }),
  S({ id: 'executor-cex', serviceClass: 'restricted-execution', kind: 'library', requiredEnv: [], requiredAuthScopes: ['cex-executor:place-order'], notes: 'Library (CexExecutor): dormant on main; no production callers.' }),

  // ── 6. disabled-suppressed ────────────────────────────────────────
  S({ id: 'khype-carry-executor', serviceClass: 'disabled-suppressed', kind: 'daemon', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/khype-carry-executor.ts', notes: 'SUPPRESSED in committed source (KHYPE_CARRY_EXECUTION_STOPPED, PR #19 merged at d5e24b1). Unverified Kinetiq unstake fee. Must not be launched; suppression must not be bypassed.', excludedFromFreshStart: true, exclusionReason: 'kHYPE suppression (EM-STRAT-016-WO-01); unverified unstake-fee evidence' }),
  S({ id: 'khype-cadence-sampler', serviceClass: 'disabled-suppressed', kind: 'daemon', requiredEnv: [], dataSources: ['hyperevm-rpc'], startCommand: 'tsx packages/scanner/src/runners/khype-cadence-sampler.ts', notes: 'EI-S008. Principal instruction: do not restart or modify; excluded from fresh-start and supervisor recovery (also commented out of scripts-explore/daemons.list).', excludedFromFreshStart: true, exclusionReason: 'EI-S008 — do not restart or modify (Principal instruction)' }),
  S({ id: 'dexcex-runner', serviceClass: 'disabled-suppressed', kind: 'cli', requiredEnv: [], notes: 'Stub: exits immediately.' }),
  S({ id: 'prediction-runner', serviceClass: 'disabled-suppressed', kind: 'cli', requiredEnv: [], notes: 'Stub: exits immediately.' }),
];

export function getManifestEntry(id: string): ServiceEntry | undefined {
  return SERVICE_MANIFEST.find((s) => s.id === id);
}

/** Classes allowed in a fresh-start (no-execution) profile. */
const FRESH_START_CLASSES: ServiceClass[] = ['offline-only', 'external-read-only', 'messaging-command'];

/** Services allowed in a fresh-start profile: classes 1-3, minus exclusions. */
export function freshStartProfile(): ServiceEntry[] {
  return SERVICE_MANIFEST.filter((s) =>
    FRESH_START_CLASSES.includes(s.serviceClass) &&
    s.kind !== 'library' &&
    !s.excludedFromFreshStart,
  );
}

export interface LaunchAuthorization {
  /** Authorization scopes granted by the Supervisor, per service. */
  scopes: string[];
  /** Environment probe: is the named variable present? */
  hasEnv: (key: string) => boolean;
}

export class LaunchNotAuthorizedError extends Error {
  constructor(serviceId: string, reasons: string[]) {
    super(`Launch of '${serviceId}' not authorized:\n  - ${reasons.join('\n  - ')}`);
    this.name = 'LaunchNotAuthorizedError';
  }
}

/**
 * Decide whether `serviceId` may be launched under `authorization`.
 * Throws LaunchNotAuthorizedError with concrete reasons otherwise.
 *
 * Key rule: absence of signer keys does NOT authorize anything. A
 * restricted service is launchable only with its own explicit scopes,
 * and a disabled/suppressed or fresh-start-excluded service is never
 * launchable through this gate.
 */
export function assertLaunchAllowed(id: string, auth: LaunchAuthorization): void {
  const verdict = evaluateLaunch(id, auth);
  if (!verdict.allowed) throw new LaunchNotAuthorizedError(id, verdict.reasons);
}

/**
 * Non-throwing launch verdict. Used by the launch-boundary CLI
 * (runners/service-manifest-check.ts) so the shell launcher/control path can
 * enforce the service policy without wrapping node in try/catch.
 *
 * `allowed` is true ONLY when the service is classified AND every gate passes:
 * not disabled/suppressed, not excluded from the fresh-start profile, every
 * required authorization scope granted, and every required env present.
 */
export interface LaunchVerdict {
  allowed: boolean;
  serviceId: string;
  serviceClass: ServiceClass | 'unclassified';
  reasons: string[];
}

export function evaluateLaunch(id: string, auth: LaunchAuthorization, script?: string, args?: string[]): LaunchVerdict {
  const entry = getManifestEntry(id);
  if (!entry) return { allowed: false, serviceId: id, serviceClass: 'unclassified', reasons: ['unknown service — not present in the safe service manifest'] };
  const reasons: string[] = [];

  if (entry.serviceClass === 'disabled-suppressed') {
    reasons.push(`service class is disabled-suppressed${entry.exclusionReason ? ` (${entry.exclusionReason})` : ''}`);
  }
  if (entry.excludedFromFreshStart) {
    reasons.push(`excluded from fresh-start profile (${entry.exclusionReason ?? 'policy'})`);
  }
  if (entry.serviceClass === 'paper-only') {
    reasons.push('paper-only service — not authorized in the general launch profile');
  }
  if (entry.serviceClass === 'restricted-execution') {
    const missing = (entry.requiredAuthScopes ?? []).filter((sc) => !auth.scopes.includes(sc));
    if (missing.length > 0) {
      reasons.push(`missing explicit authorization scope(s): ${missing.join(', ')} — absence of signer keys does not authorize this service`);
    }
  }
  // messaging-command services that declare outbound-write scopes (e.g.
  // messaging:test-send) require those scopes even when their env is present.
  const missingMsgScopes = (entry.requiredAuthScopes ?? []).filter((sc) => !auth.scopes.includes(sc));
  if (entry.serviceClass !== 'restricted-execution' && missingMsgScopes.length > 0) {
    reasons.push(`missing explicit authorization scope(s): ${missingMsgScopes.join(', ')} — presence of credentials alone does not authorize this outbound capability`);
  }
  const missingEnv = entry.requiredEnv.filter((k) => !auth.hasEnv(k));
  if (missingEnv.length > 0) {
    reasons.push(`missing required env: ${missingEnv.join(', ')}`);
  }

  // Script binding (EM-OPS-002-R3-R2 §3): when the caller supplies the script
  // it intends to launch (every launch entry point does), it must match the
  // entry's canonical script. An allowed service ID paired with any other
  // script is refused, so a paper-only/restricted/suppressed identity cannot
  // be smuggled in under an allowed one. This is evaluated IN ADDITION to the
  // class checks above — a class refusal stands even when the script matches.
  if (script !== undefined) {
    const canonical = canonicalScriptFor(entry);
    if (!canonical) {
      reasons.push('entry binds no canonical script — not worker-launchable; run it via its documented startCommand instead');
    } else {
      const requested = resolveScriptArg(script);
      const canonicalAbs = resolve(repoRoot(), canonical);
      if (requested !== canonicalAbs) {
        let detail = `script binding mismatch: launch of ${id} is authorized only for its canonical script (${canonical}); provided ${script}`;
        const owner = SERVICE_MANIFEST.find((e) => {
          if (e === entry) return false;
          const own = canonicalScriptFor(e);
          return own !== undefined && resolve(repoRoot(), own) === requested;
        });
        if (owner) detail += ` — provided script belongs to ${owner.id} (${owner.serviceClass})`;
        reasons.push(detail);
      }
    }
  }

  // Argument-vector binding (EM-OPS-002-R4 §2): when the caller supplies the
  // argument vector it intends to pass to the child (every launch entry point
  // does), it must EXACTLY equal the entry's allowedArgs (default []). This
  // closes the execution-policy boundary: a capability requiring separate
  // authorization — e.g. ops-health-report --notify, which constructs
  // TelegramAlerter and sends outbound messages on an offline-only service —
  // cannot become available merely by adding a command-line argument, because
  // --notify is not in any entry's allowedArgs and the general launch
  // boundary grants no scopes. Evaluated IN ADDITION to the class/script
  // checks — a class or script refusal stands regardless of the arguments.
  if (args !== undefined) {
    const allowed = entry.allowedArgs ?? [];
    const provided = args;
    if (provided.length !== allowed.length || provided.some((a, i) => a !== allowed[i])) {
      let detail = `argument vector not permitted: launch of ${id} is authorized only for args [${allowed.join(', ')}]; provided [${provided.join(', ')}]`;
      if (provided.includes('--notify')) {
        detail += ' — --notify enables outbound messaging on an offline-only service; requires separate explicit authorization not available through the general launch boundary';
      }
      reasons.push(detail);
    }
  }

  return { allowed: reasons.length === 0, serviceId: id, serviceClass: entry.serviceClass, reasons };
}

/**
 * DEDICATED paper-only launch verdict (EM-OPS-003 §3). Used exclusively by
 * the paper launch path (launch-paper.sh / `--profile paper`), which is the
 * ONLY way paper operations may start. Strictly narrower than the general
 * boundary:
 *   - ONLY entries explicitly marked `paperOps: true` may pass (default
 *     false — the legacy paper-trader scratch entry is NOT authorized);
 *   - the entry must be classified `paper-only` and must not be
 *     disabled-suppressed;
 *   - required-env must be satisfied (fail-closed);
 *   - the SAME script binding (R3-R2 §3) and argument-vector binding
 *     (R4 §2) apply.
 * Everything else — external-read-only, messaging, restricted-execution,
 * live executors — is refused, so no live order-placement, signing, wallet
 * or on-chain service can be reached through the paper launch path.
 */
export function evaluatePaperLaunch(id: string, auth: LaunchAuthorization, script?: string, args?: string[]): LaunchVerdict {
  const entry = getManifestEntry(id);
  if (!entry) return { allowed: false, serviceId: id, serviceClass: 'unclassified', reasons: ['unknown service — not present in the safe service manifest'] };
  const reasons: string[] = [];

  if (!entry.paperOps) {
    reasons.push('paper launch path authorizes ONLY entries explicitly marked paperOps — this entry is not authorized for paper operations');
  }
  if (entry.serviceClass !== 'paper-only') {
    reasons.push(`service class is ${entry.serviceClass} — the paper launch path authorizes paper-only services exclusively (suppressed, restricted and live-execution classes are all refused)`);
  }
  const missingEnv = entry.requiredEnv.filter((k) => !auth.hasEnv(k));
  if (missingEnv.length > 0) {
    reasons.push(`missing required env: ${missingEnv.join(', ')}`);
  }

  // Script binding — identical policy to the general boundary (R3-R2 §3).
  if (script !== undefined) {
    const canonical = canonicalScriptFor(entry);
    if (!canonical) {
      reasons.push('entry binds no canonical script — not worker-launchable');
    } else {
      const requested = resolveScriptArg(script);
      const canonicalAbs = resolve(repoRoot(), canonical);
      if (requested !== canonicalAbs) {
        reasons.push(`script binding mismatch: paper launch of ${id} is authorized only for its canonical script (${canonical}); provided ${script}`);
      }
    }
  }

  // Argument-vector binding — identical policy to the general boundary (R4 §2).
  if (args !== undefined) {
    const allowed = entry.allowedArgs ?? [];
    if (args.length !== allowed.length || args.some((a, i) => a !== allowed[i])) {
      reasons.push(`argument vector not permitted: paper launch of ${id} is authorized only for args [${allowed.join(', ')}]; provided [${args.join(', ')}]`);
    }
  }

  return { allowed: reasons.length === 0, serviceId: id, serviceClass: entry.serviceClass, reasons };
}
