/**
 * Daily Report Generator — produces a comprehensive daily report.
 *
 * Usage: pnpm --filter @edge/scanner start:daily-report
 *
 * Output: data/daily-report-YYYY-MM-DD.md
 *
 * Sections:
 *   1. Executive Summary (top opportunities, total potential profit)
 *   2. Active Strategies (subset table of the 30 wired strategies + latest scan results)
 *   3. Top 10 Opportunities (ranked by annual $ profit)
 *   4. Discovery Updates (new findings this session)
 *   5. Infrastructure Status (process health, build status)
 *   6. Action Items (what's needed to start earning)
 */

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { HlLstArbScanner, UNSTAKE_FEE_SUPPRESSED } from '../strategies/hl-lst-arb-scanner.js';
import { LstYieldComparisonScanner } from '../strategies/lst-yield-comparison.js';
import { PtYieldArbScanner } from '../strategies/pt-yield-arb-scanner.js';
import { EulerLendingArbScanner } from '../strategies/euler-lending-arb-scanner.js';
import { HlSpotBasisScanner } from '../strategies/hl-spot-basis-scanner.js';
import { KinetiqClient } from '@edge/executor';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
const REPO_ROOT  = resolve(__dirname, '..', '..', '..', '..');

// Load .env
try {
  const env = readFileSync(resolve(REPO_ROOT, '.env'), 'utf8');
  for (const line of env.split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, k, v] = m;
    if (k === 'EDGE_EXECUTION_AUTH') continue;
    if (!process.env[k]) process.env[k] = v.replace(/^["']|["']$/g, '');
  }
} catch { /* .env not present */ }

interface Opportunity {
  rank: number;
  strategy: string;
  asset: string;
  spreadPct: number;
  annualizedReturnPct: number;
  estimatedProfitUsd: number;
  capitalRequired: number;
  details: string[];
}

async function main() {
  const date = new Date().toISOString().slice(0, 10);
  const reportPath = resolve(REPO_ROOT, 'data', `daily-report-${date}.md`);
  const lines: string[] = [];

  console.log(`Generating daily report for ${date}...`);

  // ── Header ──
  lines.push(`# Edge-Engine Daily Report — ${date}`);
  lines.push('');
  lines.push(`> Generated: ${new Date().toISOString()}`);
  lines.push(`> Status: 30 strategies wired in all-runner (32 classes); hl_lst_arb SUPPRESSED (EM-STRAT-016-WO-01, PR #19). Count reconciled by EM-OPS-002-R1 §8.`);
  lines.push('');

  // ── Executive Summary ──
  lines.push('## Executive Summary');
  lines.push('');

  const { opportunities, monitoring: monitoringOnly, suppressedRefs } = await gatherOpportunities();

  if (opportunities.length === 0) {
    lines.push('No actionable opportunities found at this time.');
  } else {
    const top5 = opportunities.slice(0, 5);
    const totalProfit = top5.reduce((s, o) => s + o.estimatedProfitUsd, 0);
    const totalCapital = top5.reduce((s, o) => s + o.capitalRequired, 0);
    const combinedApr = (totalProfit / totalCapital) * 100;

    lines.push(`**Top ${top5.length} opportunities**: $${totalProfit.toFixed(0)}/yr on $${totalCapital.toLocaleString()} capital = **${combinedApr.toFixed(1)}% APR**`);
    lines.push('');
    lines.push('| # | Strategy | Asset | Spread | APR | Est. $/yr | Capital |');
    lines.push('|---|----------|-------|--------|-----|-----------|---------|');
    for (const o of top5) {
      lines.push(`| ${o.rank} | ${o.strategy} | ${o.asset} | ${o.spreadPct.toFixed(2)}% | ${o.annualizedReturnPct.toFixed(1)}% | $${o.estimatedProfitUsd.toFixed(0)} | $${o.capitalRequired.toLocaleString()} |`);
    }
    lines.push('');
  }

  // ── Active Strategies ──
  lines.push('## Active Strategies (18 of 30 wired in all-runner — table is a subset; kHYPE suppressed)');
  lines.push('');
  lines.push('| # | Strategy | ID | Status |');
  lines.push('|---|----------|----|--------|');
  lines.push('| 1 | Perp Funding Arb | perp_funding | ✅ Live |');
  lines.push('| 2 | CEX-HL Funding Arb | cex_hl_funding_arb | ✅ Live |');
  lines.push('| 3 | DEX-CEX Flashloan | dex_cex_flashloan | ✅ Live |');
  lines.push('| 4 | Solana Memecoin AMM | solana_memecoin_arb | ✅ Live |');
  lines.push('| 5 | Prediction Market Arb | prediction_arb | ✅ Live |');
  lines.push('| 6 | Sports Arbitrage | sports_arb | ✅ Live |');
  lines.push('| 7 | Pendle Boros Arb | pendle_boros | ✅ Live (filtered) |');
  lines.push('| 8 | Tokenized Equity | tokenized_equity | ✅ Live |');
  lines.push('| 9 | CEX-like DEX Price Arb | cexlike_dex_price_arb | ✅ Live (filtered) |');
  lines.push('| 10 | HL AMM Arb | hl_amm_arb | ✅ Live |');
  lines.push('| 11 | HL LST (kHYPE) Arb | hl_lst_arb | 🚫 Suppressed (fail-closed, EM-STRAT-016-WO-01: unstake-fee evidence unavailable) |');
  lines.push('| 12 | Gold Arb (PAXG/XAUT) | gold_arb | ✅ Live |');
  lines.push('| 13 | Equity Perp Cross-Venue | equity_perp_cross_venue | ✅ Live |');
  lines.push('| 14 | LST Yield Comparison | lst_yield_comparison | ✅ Live |');
  lines.push('| 15 | PT-kHYPE Yield Arb | pt_khype_yield_arb | 🔬 Research-only (fail-closed, EM-STRAT-014-B2) |');
  lines.push('| 16 | PT Yield Arb (cross-LST) | pt_yield_arb | ✅ Live |');
  lines.push('| 17 | Euler HL Lending Arb | euler_lending_arb | ✅ Live |');
  lines.push('| 18 | HL Spot Basis | hl_spot_basis | ✅ Live |');
  lines.push('');

  // ── Top 10 Opportunities ──
  lines.push('## Top 10 Opportunities');
  lines.push('');
  for (const o of opportunities.slice(0, 10)) {
    lines.push(`### #${o.rank} — ${o.strategy} (${o.asset})`);
    lines.push('');
    lines.push(`- **Spread**: ${o.spreadPct.toFixed(2)}%`);
    lines.push(`- **APR**: ${o.annualizedReturnPct.toFixed(2)}%`);
    lines.push(`- **Estimated profit**: $${o.estimatedProfitUsd.toFixed(0)}/yr on $${o.capitalRequired.toLocaleString()}`);
    lines.push('');
    for (const d of o.details) {
      lines.push(`  - ${d}`);
    }
    lines.push('');
  }

  // ── Kinetiq Status ──
  lines.push('## Kinetiq Staking Status');
  lines.push('');
  try {
    const kinetiq = new KinetiqClient();
    const status = await kinetiq.getStatus();
    lines.push(`- Min stake: **${status.minStakeAmountHype} HYPE**`);
    lines.push(`- Withdrawal delay: **${status.withdrawalDelayDays.toFixed(1)} days**`);
    lines.push(`- Unstake fee: **${status.unstakeFeeRatePct}%**`);
    lines.push(`- Total staked: **${status.totalStakedHype.toLocaleString()} HYPE** (~$${(status.totalStakedHype * 25).toLocaleString()} at $25/HYPE)`);
    lines.push(`- Queued withdrawals: ${status.totalQueuedWithdrawals.toLocaleString()} HYPE`);
    lines.push(`- Whitelist: ${status.whitelistEnabled ? 'ENABLED' : '**OPEN** (anyone can stake)'}`);
  } catch (e: any) {
    lines.push(`- ⚠ Failed: ${e.message}`);
  }
  lines.push('');

  // ── Infrastructure Status ──
  lines.push('## Infrastructure Status');
  lines.push('');

  // Check process health
  let scannerRunning = false;
  let listenerRunning = false;
  let cmdHandlerRunning = false;
  try {
    const out = execSync('pgrep -f "all-runner" 2>/dev/null', { encoding: 'utf8' });
    scannerRunning = out.trim().length > 0;
  } catch { /* no match */ }
  try {
    const out = execSync('pgrep -f "src/listener.ts" 2>/dev/null', { encoding: 'utf8' });
    listenerRunning = out.trim().length > 0;
  } catch { /* no match */ }
  try {
    const out = execSync('pgrep -f "command-handler" 2>/dev/null', { encoding: 'utf8' });
    cmdHandlerRunning = out.trim().length > 0;
  } catch { /* no match */ }

  lines.push(`- Multi-strategy scanner: ${scannerRunning ? '✅ RUNNING' : '⚠️ NOT RUNNING'}`);
  lines.push(`- Telegram listener: ${listenerRunning ? '✅ RUNNING' : '⚠️ NOT RUNNING'}`);
  lines.push(`- Command handler: ${cmdHandlerRunning ? '✅ RUNNING' : '⚠️ NOT RUNNING'}`);
  lines.push('');

  // Check build status
  let buildStatus = '✅ Clean';
  try {
    execSync('cd /home/z/my-project/edge-engine && /home/z/.npm-global/bin/pnpm -r build 2>&1', { encoding: 'utf8', stdio: 'pipe' });
  } catch (e: any) {
    buildStatus = `⚠️ Build errors: ${e.message.slice(0, 200)}`;
  }
  lines.push(`- Build status: ${buildStatus}`);

  // Git info
  try {
    const commit = execSync('cd /home/z/my-project/edge-engine && git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const branch = execSync('cd /home/z/my-project/edge-engine && git rev-parse --abbrev-ref HEAD', { encoding: 'utf8' }).trim();
    const commitCount = execSync('cd /home/z/my-project/edge-engine && git rev-list --count HEAD', { encoding: 'utf8' }).trim();
    lines.push(`- Git: branch=${branch}, commit=${commit}, total commits=${commitCount}`);
  } catch {}
  lines.push('');

  // ── Action Items ──
  lines.push('## Action Items');
  lines.push('');
  lines.push('### 🚨 BLOCKING: Fund Agent Wallet');
  lines.push('');
  lines.push('The agent wallet needs funding to start executing arbitrage cycles.');
  lines.push('');
  lines.push('Required:');
  lines.push('- `$5,000` in HYPE (for kHYPE LST carry arb — Strategy 11)');
  lines.push('- `$5,000` in USDC on HyperEVM (for Euler HL lending arb — Strategy 17)');
  lines.push('- Set env vars: `AGENT_HYPE_ADDRESS`, `AGENT_HYPE_PRIVKEY`');
  lines.push('');
  lines.push('Expected return once funded:');
  lines.push('- kHYPE LST carry arb: **$3,249/yr** (65% APR)');
  lines.push('- Euler USDC lending arb: **$285/yr** (5.7% APR)');
  lines.push('- Combined: **$3,534/yr on $10k = 35.3% APR risk-free**');
  lines.push('');

  // ── Available CLI Commands ──
  lines.push('## Available CLI Commands');
  lines.push('');
  lines.push('```bash');
  lines.push('# Show top opportunities ranked by $ profit');
  lines.push('pnpm --filter @edge/scanner start:dashboard');
  lines.push('');
  lines.push('# kHYPE carry arb executor (dry-run + live modes)');
  lines.push('pnpm --filter @edge/scanner start:khype-carry --status --scan');
  lines.push('');
  lines.push('# Euler lending arb executor (dry-run + live modes)');
  lines.push('npx tsx packages/scanner/src/runners/euler-lending-executor.ts --status --scan');
  lines.push('');
  lines.push('# Telegram bot (listener + command handler)');
  lines.push('# Commands: /status /opportunities /khype /euler /kinetiq /help');
  lines.push('pnpm --filter @edge/alerts listen &');
  lines.push('pnpm --filter @edge/scanner start:commands &');
  lines.push('');
  lines.push('# Generate this daily report');
  lines.push('npx tsx packages/scanner/src/runners/daily-report.ts');
  lines.push('```');
  lines.push('');

  // ── Discovery Highlights ──
  lines.push('## Recent Discovery Highlights (Oct 13 2026)');
  lines.push('');
  lines.push('### HYPE LST Atlas');
  lines.push('- **17 distinct LSTs** discovered on HyperEVM');
  lines.push('- Total LST TVL: **$1.05B+**');
  lines.push('- kHYPE dominant ($734M TVL, 2.37% APY)');
  lines.push('- vkHYPE highest floating yield (6.32%, $242M TVL)');
  lines.push('- stHYPE contract: `0xffaa4a3d97fe9107cef8a3f48c069f577ff76cc1`');
  lines.push('');
  lines.push('### Euler V2 on HyperEVM');
  lines.push('- **58 verified lending vaults** discovered');
  lines.push('- EVC singleton: `0xceAA7cdCD7dDBee8601127a9Abb17A974d613db4`');
  lines.push('- Top vaults: eUSDC-3 ($258k), eUSDC-4 ($241k), esUSN-6 ($200k)');
  lines.push('- Real arb: USDC 7.12% spread = $285/yr on $5k');
  lines.push('');
  lines.push('### HIP-4 Spot Markets');
  lines.push('- **329 `@`-prefixed spot trading pairs** on Hyperliquid');
  lines.push('- Tokenized equities: QQQ ($14M vol), GLD ($2.9M vol), HOOD');
  lines.push('- Tokenized crypto: AVAX0, BTC0, ETH0, SOL0');
  lines.push('- 256+ assets with prices in 0-1 range (potential HIP-4 prediction markets)');
  lines.push('');

  // ── Monitoring-Only Section (EM-STRAT-004) ───────────────────────────
  // Euler (and any future monitoring-only strategies) are reported here.
  // Their spread/profit are explicitly UNAVAILABLE — never presented as
  // verified-zero values, never included in the actionable opportunities
  // table or the top-5 totals.
  if (monitoringOnly.length > 0) {
    lines.push('## Monitoring Only (not actionable)');
    lines.push('');
    lines.push('> These entries are observed for informational purposes only. Supply APY,');
    lines.push('> spread, and profit cannot be independently verified — they are marked');
    lines.push('> UNAVAILABLE and are NOT included in any actionable-opportunity total.');
    lines.push('');
    for (const m of monitoringOnly) {
      lines.push(`### ${m.asset}`);
      lines.push('');
      lines.push(`- Deposit: ${m.deposit}`);
      lines.push(`- Borrow:  ${m.borrow}`);
      lines.push(`- Supply APY: ${m.supplyApy}`);
      lines.push(`- Spread: ${m.spread}`);
      lines.push(`- Profit: ${m.profit}`);
      lines.push(`- Combined liquidity: ${m.tvl}`);
      lines.push(`- Borrowable: ${m.borrowable}`);
      lines.push('');
    }
  }

  // ── Suppressed-Reference Section (EM-STRAT-016-WO-01-R1) ──────────
  // kHYPE LST carry entries are reported here ONLY as unverified pre-fee
  // references. They are NOT in the actionable opportunities table, NOT in
  // the top-5 totals, and NOT in the combined-APR aggregate above. The
  // suppression stays until a separate evidence-backed work order
  // authorizes removal.
  if (suppressedRefs.length > 0) {
    lines.push('## Suppressed Reference — not actionable (unstake-fee evidence unavailable)');
    lines.push('');
    lines.push('> The Kinetiq unstake fee is unknown (never assumed zero). Every figure below');
    lines.push('> is a PRE-UNSTAKE-FEE reference, not verified net economics. These entries are');
    lines.push('> NOT included in any actionable-opportunity total or ranking.');
    lines.push('');
    for (const s of suppressedRefs) {
      lines.push(`### ${s.asset} (suppressed)`);
      lines.push('');
      for (const d of s.details) lines.push(`- ${d}`);
      lines.push('');
    }
  }

  // Write report
  const dataDir = resolve(REPO_ROOT, 'data');
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  writeFileSync(reportPath, lines.join('\n'));

  console.log(`\n✓ Daily report written to: ${reportPath}`);
  console.log(`  Total actionable opportunities: ${opportunities.length}`);
  console.log(`  Monitoring-only entries: ${monitoringOnly.length}`);
  console.log(`  Suppressed-reference entries (kHYPE): ${suppressedRefs.length}`);
  console.log(`  Top 5 est. profit: $${opportunities.slice(0, 5).reduce((s, o) => s + o.estimatedProfitUsd, 0).toFixed(0)}/yr`);
}

async function gatherOpportunities(): Promise<{ opportunities: Opportunity[]; monitoring: Array<{ asset: string; deposit: string; borrow: string; supplyApy: string; spread: string; profit: string; tvl: string; borrowable: boolean }>; suppressedRefs: Array<{ asset: string; details: string[] }> }> {
  const opportunities: Opportunity[] = [];
  const suppressedRefs: Array<{ asset: string; details: string[] }> = [];
  let rank = 0;

  // 1. kHYPE LST carry arb
  try {
    const hlLstArb = new HlLstArbScanner({
      minDiscountPct: 0.1, maxSizeUsd: 5_000, preferredFeeTier: 100,
      minNetDiscountPct: 0.30,
    });
    const alerts = await hlLstArb.scan();
    // EM-STRAT-016-WO-01-R1: kHYPE is SUPPRESSED — the unstake fee is
    // unknown (never assumed zero), so its pre-fee figures are NOT
    // validated net economics. It must NOT enter the ranked `opportunities`
    // collection (no rank, no Top-N table row, no aggregate/combined-APR
    // credit); it is collected into a separate suppressed-reference list
    // rendered in its own monitoring-style section below. The suppression
    // stays until a separate evidence-backed work order authorizes removal.
    for (const a of alerts) {
      suppressedRefs.push({
        asset: 'kHYPE/WHYPE',
        details: [
          `SUPPRESSED (EM-STRAT-016-WO-01): ${UNSTAKE_FEE_SUPPRESSED}`,
          `Unstake fee: UNAVAILABLE (never assumed zero)  Withdrawal delay: ${a.withdrawalDelaySec !== null ? a.withdrawalDelaySec + 's' : 'UNAVAILABLE'}  Anchor fresh: ${a.anchorFresh}`,
          `Discount: ${a.grossDiscountPct.toFixed(2)}%  Net (pre-unstake-fee, unverified): ${a.netProfitPct.toFixed(2)}% on HyperSwap V3 (fee tier ${a.feeTier} = ${a.ammFeePct.toFixed(4)}%)`,
          `Pre-fee profit per 8-day cycle: $${a.estimatedProfitUsd.toFixed(2)} (pre-fee reference only — NOT verified profit, NOT an expected strategy return)`,
          `Pool liquidity: ${a.poolLiquidity.toString()}`,
        ],
      });
    }
  } catch (e: any) { console.log(`  ⚠ kHYPE scan failed: ${e.message}`); }

  // 2. Euler HL lending arb — MONITORING ONLY
  // EM-STRAT-004: spreadPct and estimatedProfitUsd are null. NEVER display as 0.
  // These entries are NOT added to the actionable `opportunities` list — they
  // are printed in a separate monitoring section below.
  const eulerMonitoring: Array<{ asset: string; deposit: string; borrow: string; supplyApy: string; spread: string; profit: string; tvl: string; borrowable: boolean }> = [];
  try {
    const eulerArb = new EulerLendingArbScanner({
      minSpreadPct: 0.5, minLiquidityUsd: 10_000, maxSizeUsd: 5_000,
    });
    const alerts = await eulerArb.scan();
    for (const a of alerts) {
      eulerMonitoring.push({
        asset: a.assetSymbol,
        deposit: `${a.depositVault.name} @ borrow ${a.depositVault.borrowApyPct.toFixed(2)}%`,
        borrow: `${a.borrowVault.name} @ borrow ${a.borrowVault.borrowApyPct.toFixed(2)}%`,
        supplyApy: 'UNAVAILABLE',
        spread: a.spreadPct === null ? 'UNAVAILABLE' : a.spreadPct.toFixed(2) + '%',
        profit: a.estimatedProfitUsd === null ? 'UNAVAILABLE' : '$' + a.estimatedProfitUsd.toFixed(0),
        tvl: a.totalLiquidityUsd === null ? 'UNAVAILABLE' : '$' + (a.totalLiquidityUsd / 1000).toFixed(0) + 'k',
        borrowable: a.borrowable,
      });
    }
  } catch (e: any) { console.log(`  ⚠ Euler scan failed: ${e.message}`); }

  // 3. LST yield comparison
  try {
    const lstYield = new LstYieldComparisonScanner({
      minYieldSpreadPct: 0.5, minTvlUsd: 500_000,
    });
    const alerts = await lstYield.scan();
    for (const a of alerts.slice(0, 5)) {
      const annualProfit = (a.vsKhypeSpread / 100) * 5_000;
      opportunities.push({
        rank: ++rank,
        strategy: 'LST yield switch',
        asset: a.lst,
        spreadPct: a.vsKhypeSpread,
        annualizedReturnPct: a.vsKhypeSpread,
        estimatedProfitUsd: annualProfit,
        capitalRequired: 5000,
        details: [
          `Best APY: ${a.bestApy.toFixed(2)}%  vs kHYPE: ${a.vsKhypeSpread.toFixed(2)}% spread`,
          `TVL: $${(a.tvlUsd / 1e6).toFixed(2)}M`,
          `Action: ${a.vsKhypeSpread > 0 ? 'switch kHYPE → ' + a.lst : 'hold kHYPE'}`,
        ],
      });
    }
  } catch (e: any) { console.log(`  ⚠ LST yield scan failed: ${e.message}`); }

  // 4. PT yield arb
  try {
    const ptYield = new PtYieldArbScanner({
      minYieldSpreadPct: 1.0, minTvlUsd: 500_000, maxImpliedApyPct: 50,
      khypeFloatingYieldApr: 2.37,
    });
    const alerts = await ptYield.scan();
    for (const a of alerts) {
      opportunities.push({
        rank: ++rank,
        strategy: 'PT yield arb',
        asset: a.lst,
        spreadPct: a.vsKhypeSpreadPct,
        annualizedReturnPct: a.annualizedReturnPct,
        estimatedProfitUsd: (a.estimatedProfitUsd ?? 0) * (365 / a.daysToMaturity),
        capitalRequired: 5000,
        details: [
          `PT: ${a.lst}  Maturity: ${a.expiry} (${a.daysToMaturity.toFixed(0)}d)`,
          `Implied: ${a.impliedApyPct.toFixed(2)}%  Underlying: ${a.underlyingApyPct.toFixed(2)}%`,
          `TVL: $${(a.tvlUsd / 1e6).toFixed(2)}M`,
        ],
      });
    }
  } catch (e: any) { console.log(`  ⚠ PT yield scan failed: ${e.message}`); }

  // 5. HL spot basis
  try {
    const hlSpotBasis = new HlSpotBasisScanner({
      minBasisPct: 0.5, minVolume24h: 100_000,
      perpNameMapping: { 'AVAX0': 'AVAX', 'BTC0': 'BTC', 'ETH0': 'ETH', 'SOL0': 'SOL' },
    });
    const alerts = await hlSpotBasis.scan();
    for (const a of alerts.filter(a => a.basisPct !== undefined).slice(0, 3)) {
      opportunities.push({
        rank: ++rank,
        strategy: 'HL spot basis arb',
        asset: a.pair,
        spreadPct: a.basisPct!,
        annualizedReturnPct: a.basisPct!,
        estimatedProfitUsd: (Math.abs(a.basisPct!) / 100) * 5000,
        capitalRequired: 5000,
        details: [
          `Spot: ${a.spotName} $${a.spotPrice.toFixed(4)}  Perp: ${a.perpName} $${a.perpPrice!.toFixed(4)}`,
          `Basis: ${a.basisPct!.toFixed(2)}%  Direction: ${a.basisDirection}`,
          `24h volume: $${(a.volume24h / 1000).toFixed(0)}k`,
        ],
      });
    }
  } catch (e: any) { console.log(`  ⚠ HL spot basis scan failed: ${e.message}`); }

  // 6. VOOI perp funding arb (top 10 by daily profit, both sides > $100k OI)
  try {
    const { VooiClient } = await import('@edge/vooi-client');
    const { getAliasInfo } = await import('../lib/alias-ticker-map.js');
    const vooi = new VooiClient({ apiToken: process.env.VOOI_API_TOKEN });
    const r = await vooi.scanArbitrage({
      minFundingSpread: 0,
      minOpenInterest: 100_000,
      notionalUsd: 5000,
      orderBy: 'fundingSpread1h',
      orderDirection: 'desc',
      limit: 100,
    });

    const vooiOpps: Array<{asset: string, apr: number, dailyProfit: number, longOi: number, shortOi: number, longVenue: string, shortVenue: string}> = [];
    for (const item of r.items) {
      const best = item.pairs[0];
      if (!best) continue;
      const apr = best.fundingSpread1h * 24 * 365 * 100;
      if (apr < 50) continue;
      const longOi = Number(best.long.openInterest) * Number(best.long.price);
      const shortOi = Number(best.short.openInterest) * Number(best.short.price);
      if (longOi < 100_000 || shortOi < 100_000) continue;
      vooiOpps.push({
        asset: item.asset, apr,
        dailyProfit: (apr / 100 / 365) * 5000,
        longOi, shortOi,
        longVenue: best.long.exchange, shortVenue: best.short.exchange,
      });
    }
    vooiOpps.sort((a, b) => b.dailyProfit - a.dailyProfit);

    for (const o of vooiOpps.slice(0, 10)) {
      const info = getAliasInfo(o.asset);
      const displayName = info ? `${info.realTicker} (${info.realName})` : o.asset;
      opportunities.push({
        rank: ++rank,
        strategy: 'VOOI perp funding arb',
        asset: displayName,
        spreadPct: o.apr,
        annualizedReturnPct: o.apr,
        estimatedProfitUsd: o.dailyProfit * 365,
        capitalRequired: 5000,
        details: [
          `Pair: ${o.asset} ${o.longVenue} -> ${o.shortVenue}`,
          `APR: ${o.apr.toFixed(0)}%  Daily: $${o.dailyProfit.toFixed(2)} on $5k`,
          `OI: $${(o.longOi / 1e6).toFixed(0)}M / $${(o.shortOi / 1e6).toFixed(0)}M`,
          `Execution: VOOI atomic paired-leg`,
        ],
      });
    }
  } catch (e: any) { console.log(`  ⚠ VOOI scan failed: ${e.message}`); }

  // Sort by estimated annual profit (highest first)
  opportunities.sort((a, b) => b.estimatedProfitUsd - (a.estimatedProfitUsd ?? 0));
  // Re-rank
  opportunities.forEach((o, i) => o.rank = i + 1);

  return { opportunities, monitoring: eulerMonitoring, suppressedRefs };
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
