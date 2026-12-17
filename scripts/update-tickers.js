#!/usr/bin/env node
/**
 * Updates `data/ticker-data.json` from official Nasdaq Trader symbol directories
 * (`nasdaqlisted.txt` + `otherlisted.txt`) and the NASDAQ Stock Screener API, keeping
 * `unambiguous`, `contextual`, and `stopwords` mutually disjoint and reporting skipped
 * high-market-cap IPOs/symbols for manual `contextual` review.
 *
 * Usage:
 *   npm run update:tickers
 *   npm run update:tickers -- --dry-run [--min-cap=10] [--prune]
 */
const fs = require('fs');
const path = require('path');
const { fetchLiveUsSymbols, mergeTickerDictionary } = require('../src/core/ticker-sync');

const TICKER_DATA_PATH = path.join(__dirname, '..', 'data', 'ticker-data.json');

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    pruneStale: false,
    minCapBillions: 10,
    help: false
  };
  for (const arg of argv) {
    if (arg === '--dry-run' || arg === '-n') {
      opts.dryRun = true;
    } else if (arg === '--prune') {
      opts.pruneStale = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg.startsWith('--min-cap=')) {
      const parsed = Number(arg.slice('--min-cap='.length));
      if (Number.isFinite(parsed) && parsed >= 0) {
        opts.minCapBillions = parsed;
      }
    }
  }
  return opts;
}

function formatBillions(mc) {
  if (!mc || mc <= 0) return 'N/A';
  return `$${(mc / 1e9).toFixed(1)}B`;
}

function printHelp() {
  console.log(`Usage: node scripts/update-tickers.js [options]

Updates data/ticker-data.json from official Nasdaq Trader symbol directories
(nasdaqlisted.txt + otherlisted.txt) and the NASDAQ Stock Screener API.

Options:
  --dry-run, -n       Preview changes and skipped high-cap review candidates without writing
  --prune             Remove symbols no longer present in live feeds (keeps 2-letter curated tickers)
  --min-cap=<N>       Market-cap threshold in USD billions for skipped review list (default: 10)
  --help, -h          Show this help message`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const currentData = JSON.parse(fs.readFileSync(TICKER_DATA_PATH, 'utf8'));
  console.log('[update-tickers] Fetching live US stocks & ETFs from Nasdaq Trader & NASDAQ Screener...');

  const { entries, sources, warnings } = await fetchLiveUsSymbols();
  console.log(
    `[update-tickers] Sources: nasdaqlisted=${sources.nasdaqListed}, otherlisted=${sources.otherListed}, screener=${sources.screener} (merged=${entries.length})`
  );
  if (warnings.length > 0) {
    console.warn(`[update-tickers] Warnings: ${warnings.join('; ')}`);
  }

  const entryBySymbol = new Map(entries.map((e) => [e.symbol, e]));
  const { nextData, added, removed, reviewCandidates, stats } = mergeTickerDictionary(
    currentData,
    entries,
    {
      pruneStale: opts.pruneStale,
      reviewMinMarketCap: opts.minCapBillions * 1e9
    }
  );

  console.log('');
  console.log(`[update-tickers] unambiguous: ${stats.prevUnambiguous} -> ${stats.nextUnambiguous} (+${added.length} / -${removed.length})`);
  console.log(`[update-tickers] contextual : ${stats.contextual}`);
  console.log(`[update-tickers] stopwords  : ${stats.stopwords}`);
  console.log(`[update-tickers] total active tickers: ${stats.totalActive}`);

  if (added.length > 0) {
    const topAdded = added
      .map((sym) => entryBySymbol.get(sym) || { symbol: sym, marketCap: 0, isEtf: false, name: '' })
      .sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0))
      .slice(0, 20);
    console.log('\n[update-tickers] Top newly added unambiguous tickers (by market cap):');
    for (const item of topAdded) {
      const tag = item.isEtf ? '[ETF] ' : '';
      console.log(
        `  + ${item.symbol.padEnd(6)} ${formatBillions(item.marketCap).padEnd(9)} ${tag}${(item.name || '').slice(0, 60)}`
      );
    }
    if (added.length > topAdded.length) {
      console.log(`  ... and ${added.length - topAdded.length} more added`);
    }
  }

  if (removed.length > 0) {
    console.log(`\n[update-tickers] Removed from unambiguous (${removed.length}):`);
    console.log(`  ${removed.join(', ')}`);
  }

  if (reviewCandidates.length > 0) {
    const currentYear = new Date().getFullYear();
    const recentIpos = reviewCandidates.filter(
      (c) => c.ipoYear && Number(c.ipoYear) >= currentYear - 1
    );
    if (recentIpos.length > 0) {
      console.log(
        `\n[update-tickers] Skipped high-cap RECENT IPOs (>= $${opts.minCapBillions}B, ${currentYear - 1}-${currentYear}) — review for "contextual":`
      );
      for (const c of recentIpos.slice(0, 20)) {
        console.log(
          `  ! ${c.symbol.padEnd(6)} ${formatBillions(c.marketCap).padEnd(9)} (${c.reason.padEnd(21)}) [IPO ${c.ipoYear}] ${c.name.slice(0, 50)}`
        );
      }
    }

    const wordLengthCandidates = reviewCandidates.filter((c) => c.symbol.length >= 3);
    if (wordLengthCandidates.length > 0) {
      console.log(
        `\n[update-tickers] Skipped high-cap 3-5 letter symbols (>= $${opts.minCapBillions}B) for manual review:`
      );
      for (const c of wordLengthCandidates.slice(0, 25)) {
        const ipoTag = c.ipoYear ? `[IPO ${c.ipoYear}] ` : '';
        console.log(
          `  ? ${c.symbol.padEnd(6)} ${formatBillions(c.marketCap).padEnd(9)} (${c.reason.padEnd(21)}) ${ipoTag}${c.name.slice(0, 50)}`
        );
      }
      if (wordLengthCandidates.length > 25) {
        console.log(`  ... and ${wordLengthCandidates.length - 25} more`);
      }
    }
  }

  if (opts.dryRun) {
    console.log('\n[update-tickers] Dry run complete; data/ticker-data.json was not modified.');
    return;
  }

  fs.writeFileSync(TICKER_DATA_PATH, JSON.stringify(nextData, null, 2) + '\n', 'utf8');
  console.log(`\n[update-tickers] Wrote updated dictionary to ${path.relative(process.cwd(), TICKER_DATA_PATH)} (updatedAt: ${nextData.updatedAt}).`);
}

main().catch((err) => {
  console.error('[update-tickers] Failed:', err.message);
  process.exit(1);
});
