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
}

const S = (e: ServiceEntry): ServiceEntry => e;

export const SERVICE_MANIFEST: ServiceEntry[] = [
  // ── 1. offline-only ────────────────────────────────────────────────
  S({ id: 'position-monitor', serviceClass: 'offline-only', kind: 'daemon', requiredEnv: [], startCommand: 'pnpm --filter @edge/scanner start:position-monitor', notes: 'Reads local state files only; prints key-presence flag without using any key.' }),
  S({ id: 'risk-manager', serviceClass: 'offline-only', kind: 'daemon', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/risk-manager.ts', notes: 'Reads /tmp/risk-state.json.' }),
  S({ id: 'performance-tracker', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/performance-tracker.ts', notes: 'Reads data/performance-log.jsonl.' }),
  S({ id: 'alerts-read-inbox', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'pnpm --filter @edge/alerts read-inbox', notes: 'Reads /tmp/telegram-inbox.jsonl; must not run concurrently with command-handler.' }),
  S({ id: 'evidence-export', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/evidence-export.ts --source id=path', notes: 'EM-OPS-002-R1 §4: reads local evidence files, writes verified export. No network.' }),
  S({ id: 'ops-health-report', serviceClass: 'offline-only', kind: 'cli', requiredEnv: [], startCommand: 'tsx packages/scanner/src/runners/ops-health-report.ts', notes: 'EM-OPS-002-R1 §5: one-shot operational health digest; reads data/ops-health.json + run/*.restarts. --notify sends warning/critical via TelegramAlerter (operator-invoked; never opportunity-severity).' }),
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
  S({ id: 'telegram-listener', serviceClass: 'messaging-command', kind: 'daemon', requiredEnv: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'], dataSources: ['telegram'], startCommand: 'pnpm --filter @edge/alerts listen' }),
  S({ id: 'command-handler', serviceClass: 'messaging-command', kind: 'daemon', requiredEnv: [], dataSources: ['telegram', 'hyperliquid-info', 'hyperevm-rpc', 'vooi'], startCommand: 'pnpm --filter @edge/scanner start:commands -- --loop', notes: 'Consumes /tmp/telegram-inbox.jsonl written by telegram-listener; start listener first.' }),
  S({ id: 'alerts-test', serviceClass: 'messaging-command', kind: 'cli', requiredEnv: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'], startCommand: 'pnpm --filter @edge/alerts test', notes: 'Sends one test message; use with care outside test mocks.' }),

  // ── 4. paper-only ─────────────────────────────────────────────────
  S({ id: '(no shipped paper-trading service)', serviceClass: 'paper-only', kind: 'library', requiredEnv: [], notes: 'No paper-trading service ships in packages/. The scripts-explore/paper-trader.mts blob is research scratch; its accounting is NOT independently supportable (EM-OPS-002-R1 §7). Do not wire it into operational health surfaces.' }),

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
    !s.excludedFromFreshStart &&
    !s.id.startsWith('(no shipped'),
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
  const entry = getManifestEntry(id);
  if (!entry) throw new LaunchNotAuthorizedError(id, ['unknown service — not present in the safe service manifest']);
  const reasons: string[] = [];

  if (entry.serviceClass === 'disabled-suppressed') {
    reasons.push(`service class is disabled-suppressed${entry.exclusionReason ? ` (${entry.exclusionReason})` : ''}`);
  }
  if (entry.excludedFromFreshStart) {
    reasons.push(`excluded from fresh-start profile (${entry.exclusionReason ?? 'policy'})`);
  }
  if (entry.serviceClass === 'restricted-execution') {
    const missing = (entry.requiredAuthScopes ?? []).filter((sc) => !auth.scopes.includes(sc));
    if (missing.length > 0) {
      reasons.push(`missing explicit authorization scope(s): ${missing.join(', ')} — absence of signer keys does not authorize this service`);
    }
  }
  const missingEnv = entry.requiredEnv.filter((k) => !auth.hasEnv(k));
  if (missingEnv.length > 0) {
    reasons.push(`missing required env: ${missingEnv.join(', ')}`);
  }
  if (reasons.length > 0) throw new LaunchNotAuthorizedError(id, reasons);
}
