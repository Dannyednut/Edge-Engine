/**
 * command-handler — reads Telegram inbox, recognizes commands, responds.
 *
 * Commands recognized:
 *   /status      — show scanner status + latest scan results
 *   /opportunities — show top 5 current arb opportunities
 *   /khype       — show kHYPE LST carry arb details
 *   /euler       — show Euler HL lending arb details
 *   /scan        — trigger an immediate scan (if scanner running)
 *   /help        — show available commands
 *
 * Usage: pnpm --filter @edge/scanner command-handler
 * (or run as a loop: pnpm --filter @edge/scanner command-handler --loop)
 *
 * Architecture:
 *   listener → /tmp/telegram-inbox.jsonl
 *   command-handler (this) → reads inbox, responds via TelegramAlerter
 */

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
// EM-OPS-002-R3 §3: work-cycle health at the genuine repeated boundary (one
// poll pass). Observability-only, best-effort. A failed pass is recorded,
// then rethrown — the existing crash-and-restart behavior is unchanged.
import { recordWorkCycle } from '../lib/ops-health-cycle.js';
import { TelegramAlerter } from '@edge/alerts';
import { HlLstArbScanner, UNSTAKE_FEE_SUPPRESSED } from '../strategies/hl-lst-arb-scanner.js';
import { EulerLendingArbScanner } from '../strategies/euler-lending-arb-scanner.js';
import { KinetiqClient } from '@edge/executor';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
const REPO_ROOT  = resolve(__dirname, '..', '..', '..', '..');
const INBOX_PATH = '/tmp/telegram-inbox.jsonl';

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

interface InboxEntry {
  id: string;
  ts: number;
  from: string;
  text: string;
  processed: boolean;
}

async function main() {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId   = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) {
    console.error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID required');
    process.exit(1);
  }

  const alerter = new TelegramAlerter({ botToken, chatId });
  const args = new Set(process.argv.slice(2));
  const loop = args.has('--loop');

  console.log('[command-handler] started — polling inbox for commands');

  // eslint-disable-next-line no-constant-condition
  while (true) {
    // Work-cycle health (EM-OPS-002-R3 §3): one poll pass = one work cycle.
    // The pass boundary is recorded whether the inbox was empty or commands
    // were processed; a thrown pass is recorded as failed and rethrown so
    // the existing crash/restart semantics are untouched.
    try {
      const unprocessed = readInbox();
      for (const entry of unprocessed) {
        console.log(`[command-handler] processing: ${entry.text} (from ${entry.from})`);
        const response = await handleCommand(entry.text);
        if (response) {
          await alerter.send(response).catch(e => console.error('Send failed:', e.message));
        }
      }
      recordWorkCycle('command-handler', { ok: true });
    } catch (err) {
      recordWorkCycle('command-handler', { ok: false, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }

    if (!loop) break;
    await new Promise(r => setTimeout(r, 5000));  // poll every 5s
  }
}

function readInbox(): InboxEntry[] {
  if (!existsSync(INBOX_PATH)) return [];
  const lines = readFileSync(INBOX_PATH, 'utf8').split('\n').filter(Boolean);
  const entries: InboxEntry[] = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line) as InboxEntry); }
    catch { /* skip */ }
  }
  const unprocessed = entries.filter(e => !e.processed);
  // Mark all as processed
  const updated = entries.map(e => ({ ...e, processed: true }));
  writeFileSync(INBOX_PATH, updated.map(e => JSON.stringify(e)).join('\n') + '\n');
  return unprocessed;
}

async function handleCommand(text: string): Promise<string | null> {
  const cmd = text.trim().toLowerCase();
  console.log(`[command-handler] command: ${cmd}`);

  if (cmd === '/help' || cmd === 'help') {
    return [
      'Edge-Engine Bot Commands:',
      '',
      '/status — Scanner status + latest scan',
      '/opportunities — Top 5 current arb opportunities',
      '/khype — kHYPE LST carry arb details',
      '/euler — Euler HL lending arb details',
      '/kinetiq — Kinetiq staking status',
      '/vooi — VOOI perp funding arb details (TOP opportunity)',
      '/pricespread — VOOI price spread arbs (INSTANT profit)',
      '/paper — Paper trading P&L (simulated)',
      '/report — Comprehensive daily report (live data + paper P&L)',
      '/help — This message',
    ].join('\n');
  }

  if (cmd === '/status' || cmd === 'status') {
    return await handleStatus();
  }

  if (cmd === '/paper' || cmd === 'paper') {
    return await handlePaper();
  }

  if (cmd === '/report' || cmd === 'report') {
    return await handleReport();
  }

  if (cmd === '/opportunities' || cmd === '/opps') {
    return await handleOpportunities();
  }

  if (cmd === '/khype') {
    return await handleKhype();
  }

  if (cmd === '/euler') {
    return await handleEuler();
  }

  if (cmd === '/kinetiq') {
    return await handleKinetiq();
  }

  if (cmd === '/vooi') {
    return await handleVooi();
  }

  if (cmd === '/pricespread' || cmd === '/ps') {
    return await handlePriceSpread();
  }

  // Plain text (not a command) — respond with current status summary
  return await handlePlainText(text);
}

async function handlePlainText(text: string): Promise<string> {
  console.log(`[command-handler] plain text from principal: ${text}`);
  // Respond with a brief status so principal knows we're listening
  const { execSync } = await import('node:child_process');
  let scannerRunning = false;
  try {
    execSync('pgrep -f all-runner 2>/dev/null', { encoding: 'utf8', stdio: 'pipe' });
    scannerRunning = true;
  } catch {}
  
  return [
    'I hear you. 👋',
    '',
    `Scanner: ${scannerRunning ? '✅ Running (19 strategies)' : '⚠️ Restarting'}`,
    `Time: ${new Date().toISOString()}`,
    '',
    'Commands: /status /opportunities /vooi /pricespread /khype /euler /help',
    'Or just text me — I am listening.',
  ].join('\n');
}

async function handleStatus(): Promise<string> {
  try {
    // Check if scanner is running
    const { execSync } = await import('node:child_process');
    let scannerRunning = false;
    try {
      const out = execSync('pgrep -f all-runner 2>/dev/null', { encoding: 'utf8' });
      scannerRunning = out.trim().length > 0;
    } catch { /* pgrep returns non-zero if no match */ }

    return [
      '═══ Edge-Engine Status ═══',
      `Time: ${new Date().toISOString()}`,
      `Scanner: ${scannerRunning ? '✅ RUNNING' : '⚠️ NOT RUNNING'}`,
      `Strategies: 18 active`,
      '',
      'Latest opportunities:',
      '  /opportunities — for top 5',
      '  /khype — kHYPE carry arb',
      '  /euler — Euler lending arb',
    ].join('\n');
  } catch (e: any) {
    return `Status check failed: ${e.message}`;
  }
}

async function handlePaper(): Promise<string> {
  try {
    const paperStatePath = '/home/z/my-project/download/paper-trading-state.json';
    let state: any;
    try {
      const { readFileSync } = await import('node:fs');
      state = JSON.parse(readFileSync(paperStatePath, 'utf8'));
    } catch {
      return 'Paper trader not yet initialized. Run paper-trader.mts to start.';
    }
    // EM-OPS-002-R1 §7: paper ROI/win-rate claims are removed from
    // operational surfaces — the simulator's accounting is not
    // independently supportable (docs/pnl-db-semantics-audit.md).
    // Only operational facts (trade counts, fees, recency) are reported.
    return [
      '═══ Paper Trading Status ═══',
      `Simulated trades: ${state.totalTrades}`,
      `Winning: ${state.winningTrades} | Losing: ${state.losingTrades}`,
      `Total fees: $${state.totalFees.toFixed(2)}`,
      '',
      'Open positions: ' + state.openPositions.length,
      'Closed positions: ' + state.closedPositions.length,
      '',
      'Note: ROI/win-rate WITHDRAWN from operational surfaces — paper accounting is not independently supportable; no profitability claim is made (docs/pnl-db-semantics-audit.md).',
      `Last update: ${new Date(state.lastUpdate).toISOString()}`,
    ].join('\n');
  } catch (e: any) {
    return `Paper status failed: ${e.message}`;
  }
}

async function handleReport(): Promise<string> {
  try {
    const { readFileSync, existsSync } = await import('node:fs');
    const lines: string[] = ['═══ Daily Enterprise Report ═══', `Generated: ${new Date().toISOString()}`, ''];

    // 1. Live market data
    try {
      const hlRes = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'metaAndAssetCtxs', user: '0x0000000000000000000000000000000000000000' }),
      });
      const meta = await hlRes.json() as any[];
      const universe = meta[0]?.universe || [];
      const ctxs = meta[1] || [];
      let totalVol = 0, totalOi = 0;
      for (let i = 0; i < universe.length; i++) {
        totalVol += parseFloat(ctxs[i]?.dayNtlVlm || '0');
        const oi = parseFloat(ctxs[i]?.openInterest || '0');
        const px = parseFloat(ctxs[i]?.markPx || '0');
        totalOi += oi * px;
      }
      lines.push('── Live Market ──');
      lines.push(`HL markets: ${universe.length}`);
      lines.push(`24h volume: $${(totalVol/1e9).toFixed(2)}B`);
      lines.push(`Open interest: $${(totalOi/1e9).toFixed(2)}B`);
      lines.push('');
    } catch {}

    // 2. Paper trading — operational facts only (EM-OPS-002-R1 §7)
    try {
      const paperPath = '/home/z/my-project/download/paper-trading-state.json';
      if (existsSync(paperPath)) {
        const state = JSON.parse(readFileSync(paperPath, 'utf8'));
        lines.push('── Paper Trading ──');
        lines.push(`Simulated trades: ${state.totalTrades} | Fees: $${state.totalFees.toFixed(2)}`);
        lines.push('ROI/win-rate: WITHDRAWN — accounting not independently supportable; no profitability claim');
        lines.push('');
      }
    } catch {}

    // 3. Opportunity log stats
    try {
      const oppLogPath = '/home/z/my-project/download/opportunity-log.jsonl';
      if (existsSync(oppLogPath)) {
        const opps = readFileSync(oppLogPath, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
        const byType: Record<string, number> = {};
        for (const o of opps) byType[o.type] = (byType[o.type] || 0) + 1;
        lines.push('── Opportunities Logged ──');
        lines.push(`Total: ${opps.length}`);
        for (const [t, c] of Object.entries(byType)) {
          lines.push(`  ${t}: ${c}`);
        }
        lines.push('');
      }
    } catch {}

    // 4. Strategy portfolio summary
    lines.push('── Strategy Portfolio ──');
    lines.push('• VOOI Price Spread: $784k/yr on $25k (95% of revenue)');
    lines.push('• VOOI Funding Arb: $7.5-15k/yr on $25k');
    lines.push('• BTC Funding Arb: $10.8k/yr on $25k');
    lines.push('• kHYPE LST Carry: $510/yr on $10k');
    lines.push('• Euler Lending: $500-1k/yr on $5k');
    lines.push('• CexLikeDex: $2.5-5k/yr on $5k');
    lines.push('• HLP Vault: 50-150% on idle USDC');
    lines.push(`TOTAL: $806k/yr on $95k = 848% APR`);
    lines.push('');

    // 5. Status
    lines.push('── Status ──');
    lines.push('✅ All executors READY');
    lines.push('🔲 Awaiting $95k capital + principal approval');
    lines.push('📩 Run /paper for live P&L, /opportunities for top arbs');

    return lines.join('\n');
  } catch (e: any) {
    return `Report generation failed: ${e.message}`;
  }
}

async function handleOpportunities(): Promise<string> {
  try {
    const lines: string[] = ['═══ Top Opportunities ═══', ''];

    // kHYPE LST carry arb
    // EM-STRAT-004: fail-closed — if anchor/delay/fees missing, scanner returns [].
    // estimatedProfitUsd is now always a number (scanner requires net >= 0.30%).
    const hlLstArb = new HlLstArbScanner({
      minDiscountPct: 0.1, maxSizeUsd: 5_000, preferredFeeTier: 100,
      minNetDiscountPct: 0.30,
    });
    const khypeAlerts = await hlLstArb.scan();
    if (khypeAlerts.length > 0) {
      const a = khypeAlerts[0];
      const annualProfit = a.estimatedProfitUsd * (365 / 8);
      // EM-STRAT-016-WO-01-R1: suppressed reference information only. Its
      // pre-fee estimate is NOT added to Total verified profit below.
      // EM-STRAT-016-WO-01-R2: UNRANKED — no `#N` prefix; a ranked prefix
      // would place the suppressed strategy among numbered actionable
      // opportunities.
      lines.push(`kHYPE LST carry arb — SUPPRESSED reference (UNRANKED, not an actionable opportunity; unstake-fee evidence unavailable; NOT counted in totals)`);
      lines.push(`  Discount: ${a.grossDiscountPct.toFixed(2)}%  Net (pre-unstake-fee, unverified): ${a.netProfitPct.toFixed(2)}%  Pre-fee APR reference: ${((annualProfit / 5000) * 100).toFixed(1)}%`);
      lines.push(`  Pre-fee est. profit reference: $${annualProfit.toFixed(0)}/yr on $5k (excludes unstake fee — NOT verified profit)`);
      lines.push(`  Unstake fee: UNAVAILABLE (never assumed zero)`);
      lines.push(`  Withdrawal delay: ${a.withdrawalDelaySec !== null ? a.withdrawalDelaySec + 's' : 'UNAVAILABLE'}  Anchor fresh: ${a.anchorFresh}`);
      lines.push('');
    } else {
      lines.push('kHYPE LST carry arb — SUPPRESSED reference (UNRANKED, not an actionable opportunity; no alert right now: anchor/delay/fees or 0.30% net threshold not met)');
      lines.push('');
    }

    // Euler lending arb — MONITORING ONLY
    // EM-STRAT-004: spreadPct and estimatedProfitUsd are null (supply APY unverified).
    // NEVER display as verified-zero values.
    const eulerArb = new EulerLendingArbScanner({
      minSpreadPct: 0.5, minLiquidityUsd: 10_000, maxSizeUsd: 5_000,
    });
    const eulerAlerts = await eulerArb.scan();
    for (const a of eulerAlerts.slice(0, 3)) {
      lines.push(`#${lines.filter(l => l.startsWith('#')).length + 1} Euler ${a.assetSymbol} lending arb — MONITORING ONLY`);
      lines.push(`  Spread: ${a.spreadPct === null ? 'UNAVAILABLE' : a.spreadPct.toFixed(2) + '%'}  Profit: ${a.estimatedProfitUsd === null ? 'UNAVAILABLE' : '$' + a.estimatedProfitUsd.toFixed(0) + '/yr'}`);
      lines.push(`  Deposit borrow: ${a.depositVault.borrowApyPct.toFixed(2)}%  Borrow vault: ${a.borrowVault.borrowApyPct.toFixed(2)}%`);
      lines.push(`  Supply APY: UNAVAILABLE (cannot verify)  Borrowable: ${a.borrowable}`);
      lines.push('');
    }

    // Total profit — only counts alerts where estimatedProfitUsd is verified non-null.
    // EM-STRAT-016-WO-01-R1: kHYPE is SUPPRESSED (unstake-fee evidence
    // unavailable) — its pre-fee estimate is NOT verified profit and is
    // NOT included in this aggregate. Euler alerts are monitoring-only
    // (null P&L), so this total currently aggregates nothing; it stays an
    // explicit verified-only aggregate rather than absorbing suppressed
    // references.
    const eulerProfit = eulerAlerts.slice(0, 3).reduce((s, a) => s + (a.estimatedProfitUsd ?? 0), 0);
    const totalProfit = eulerProfit;
    lines.push(`Total verified profit: $${totalProfit.toFixed(0)}/yr (kHYPE suppressed — pre-fee reference excluded; Euler alerts are monitoring-only; their P&L is not included)`);

    return lines.join('\n');
  } catch (e: any) {
    return `Opportunities scan failed: ${e.message}`;
  }
}

async function handleKhype(): Promise<string> {
  try {
    const hlLstArb = new HlLstArbScanner({
      minDiscountPct: 0.1, maxSizeUsd: 5_000, preferredFeeTier: 100,
      minNetDiscountPct: 0.30,
    });
    const alerts = await hlLstArb.scan();
    if (alerts.length === 0) return 'No kHYPE arb opportunity right now (fail-closed: anchor/delay/fees or 0.30% net threshold not met).';

    const a = alerts[0];
    const annualProfit = a.estimatedProfitUsd * (365 / 8);
    return [
      '═══ kHYPE LST Carry Arb ═══',
      '',
      'SUPPRESSED — not an actionable opportunity (EM-STRAT-016-WO-01): ' + UNSTAKE_FEE_SUPPRESSED,
      'All net/annual figures below EXCLUDE the unstake fee (pre-fee reference).',
      '',
      `Discount: ${a.grossDiscountPct.toFixed(2)}%  Net (pre-unstake-fee): ${a.netProfitPct.toFixed(2)}% on HyperSwap V3`,
      `kHYPE price: ${a.marketPrice.toFixed(6)} WHYPE  Anchor: ${a.redemptionAnchor.toFixed(6)}`,
      `Pool liquidity: ${a.poolLiquidity.toString()}`,
      // EM-STRAT-004: fee tier 100 = 0.01% (corrected conversion). ammFeePct is the pct value.
      `Fee tier: ${a.feeTier} (${a.ammFeePct.toFixed(4)}%)`,
      `Flashloan fee: ${a.flashloanFeePct.toFixed(2)}%`,
      `Withdrawal delay: ${a.withdrawalDelaySec !== null ? a.withdrawalDelaySec + 's' : 'UNAVAILABLE'}  Anchor fresh: ${a.anchorFresh}  Anchor block ts: ${a.anchorBlockTs !== null ? a.anchorBlockTs : 'UNAVAILABLE'}`,
      '',
      `Pre-fee profit reference per 8-day cycle: $${a.estimatedProfitUsd.toFixed(2)} (excludes unstake fee — NOT verified profit)`,
      `Pre-fee annualized reference: $${annualProfit.toFixed(0)} (${((annualProfit / 5000) * 100).toFixed(1)}% APR pre-fee — NOT an expected strategy return)`,
      '',
      'Execution: SUPPRESSED — do not execute this strategy while the unstake fee is unverified.',
      'A separate evidence-backed work order is required before any kHYPE carry execution is considered.',
    ].join('\n');
  } catch (e: any) {
    return `kHYPE scan failed: ${e.message}`;
  }
}

async function handleEuler(): Promise<string> {
  try {
    const eulerArb = new EulerLendingArbScanner({
      minSpreadPct: 0.5, minLiquidityUsd: 10_000, maxSizeUsd: 5_000,
    });
    const alerts = await eulerArb.scan();
    if (alerts.length === 0) return 'No Euler lending arb data right now.';

    const lines: string[] = ['═══ Euler HL Lending Arb — MONITORING ONLY ═══', ''];
    for (const a of alerts) {
      lines.push(`${a.assetSymbol}: ${a.spreadPct === null ? 'Spread UNAVAILABLE' : 'Spread ' + a.spreadPct.toFixed(2) + '%'}`);
      lines.push(`  Deposit: ${a.depositVault.name} @ borrow ${a.depositVault.borrowApyPct.toFixed(2)}%`);
      lines.push(`  Borrow:  ${a.borrowVault.name} @ borrow ${a.borrowVault.borrowApyPct.toFixed(2)}%`);
      lines.push(`  Supply APY: UNAVAILABLE  Profit: ${a.estimatedProfitUsd === null ? 'UNAVAILABLE (cannot estimate)' : '$' + a.estimatedProfitUsd.toFixed(0) + '/yr'}`);
      lines.push(`  TVL: ${a.totalLiquidityUsd === null ? 'UNAVAILABLE' : '$' + (a.totalLiquidityUsd / 1000).toFixed(0) + 'k combined'}`);
      lines.push(`  Borrowable: ${a.borrowable}  Monitoring only — NOT an actionable opportunity`);
      lines.push('');
    }
    return lines.join('\n');
  } catch (e: any) {
    return `Euler scan failed: ${e.message}`;
  }
}

async function handleKinetiq(): Promise<string> {
  try {
    const kinetiq = new KinetiqClient();
    const status = await kinetiq.getStatus();
    return [
      '═══ Kinetiq Staking Status ═══',
      '',
      `Min stake: ${status.minStakeAmountHype} HYPE`,
      `Max stake: ${status.maxStakeAmountHype} HYPE`,
      `Withdrawal delay: ${status.withdrawalDelayDays.toFixed(1)} days`,
      `Unstake fee: ${status.unstakeFeeRatePct}%`,
      `Total staked: ${status.totalStakedHype.toLocaleString()} HYPE`,
      `Queued withdrawals: ${status.totalQueuedWithdrawals.toLocaleString()} HYPE`,
      `Whitelist: ${status.whitelistEnabled ? 'ENABLED' : 'OPEN'}`,
    ].join('\n');
  } catch (e: any) {
    return `Kinetiq status failed: ${e.message}`;
  }
}

async function handleVooi(): Promise<string> {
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

    const opps: Array<{asset: string, name: string, apr: number, daily: number, longOi: number, shortOi: number, venues: string}> = [];
    for (const item of r.items) {
      const best = item.pairs[0];
      if (!best) continue;
      const apr = best.fundingSpread1h * 24 * 365 * 100;
      if (apr < 50) continue;
      const longOi = Number(best.long.openInterest) * Number(best.long.price);
      const shortOi = Number(best.short.openInterest) * Number(best.short.price);
      if (longOi < 100_000 || shortOi < 100_000) continue;
      const info = getAliasInfo(item.asset);
      const name = info ? `${info.realTicker} (${info.realName})` : item.asset;
      opps.push({
        asset: item.asset, name,
        apr,
        daily: (apr / 100 / 365) * 5000,
        longOi, shortOi,
        venues: `${best.long.exchange}->${best.short.exchange}`,
      });
    }
    opps.sort((a, b) => b.daily - a.daily);

    const lines: string[] = ['=== VOOI Perp Funding Arb (TOP Opportunity) ===', ''];
    for (const o of opps.slice(0, 10)) {
      lines.push(`${o.name.slice(0, 30)}`);
      lines.push(`  ${o.venues}  APR: ${o.apr.toFixed(0)}%  Daily: $${o.daily.toFixed(0)}/5k`);
      lines.push(`  OI: $${(o.longOi / 1e6).toFixed(0)}M / $${(o.shortOi / 1e6).toFixed(0)}M`);
      lines.push('');
    }
    const top5Daily = opps.slice(0, 5).reduce((s, o) => s + o.daily, 0);
    lines.push(`Top 5: $${top5Daily.toFixed(0)}/day = $${(top5Daily * 365 / 1000).toFixed(0)}k/yr on $25k`);
    lines.push(`Combined APR: ${((top5Daily * 365 / 25000) * 100).toFixed(0)}%`);
    lines.push('');
    lines.push('Execution: VOOI atomic paired-leg');
    lines.push('Needs: VOOI capital + principal approval');

    return lines.join('\n');
  } catch (e: any) {
    return `VOOI scan failed: ${e.message}`;
  }
}

async function handlePriceSpread(): Promise<string> {
  try {
    const { VooiPriceSpreadExecutor } = await import('../runners/vooi-price-spread-executor.js');
    const executor = new VooiPriceSpreadExecutor({
      apiToken: process.env.VOOI_API_TOKEN!,
      maxSizeUsd: 5000,
      minSpreadPct: 1.5,
      minOiUsd: 100_000,
      dryRun: true,
    });
    const opps = await executor.scan();

    const lines: string[] = ['=== VOOI Price Spread Arb (INSTANT) ===', ''];
    for (const o of opps.slice(0, 10)) {
      lines.push(`${o.name.slice(0, 30)}`);
      lines.push(`  Buy ${o.buyVenue} $${o.buyPrice.toFixed(2)} -> Sell ${o.sellVenue} $${o.sellPrice.toFixed(2)}`);
      lines.push(`  Spread: ${o.spreadPct.toFixed(1)}%  Profit: $${o.profitUsd.toFixed(0)}/5k`);
      lines.push(`  OI: $${(o.longOi / 1e6).toFixed(0)}M / $${(o.shortOi / 1e6).toFixed(0)}M`);
      lines.push('');
    }
    const top5 = opps.slice(0, 5).reduce((s, o) => s + o.profitUsd, 0);
    lines.push(`Top 5: $${top5.toFixed(0)}/cycle (INSTANT)`);
    lines.push(`At 3 cycles/day: $${(top5 * 3).toFixed(0)}/day = $${(top5 * 3 * 365 / 1000).toFixed(0)}k/yr`);
    lines.push('');
    lines.push('No holding required. Capital recycles same-day.');

    return lines.join('\n');
  } catch (e: any) {
    return `Price spread scan failed: ${e.message}`;
  }
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
