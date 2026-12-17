const englishWords = require('an-array-of-english-words');

const NASDAQ_LISTED_URL = 'https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt';
const OTHER_LISTED_URL = 'https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt';
const NASDAQ_STOCKS_SCREENER_URL =
  'https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let cachedEnglishDictSet = null;

function buildEnglishDictSet() {
  if (cachedEnglishDictSet) return cachedEnglishDictSet;
  const set = new Set();
  for (const word of englishWords) {
    if (word.length >= 2 && word.length <= 5) {
      set.add(word.toUpperCase());
    }
  }
  cachedEnglishDictSet = set;
  return set;
}

function parseMarketCap(rawVal) {
  const num = Number(String(rawVal || '0').replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? num : 0;
}

/**
 * Parses pipe-delimited nasdaqlisted.txt from Nasdaq Trader.
 * Format: Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares
 */
function parseNasdaqListedText(text) {
  const rows = [];
  if (!text || typeof text !== 'string') return rows;
  const lines = text.trim().split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('File Creation Time')) continue;
    const parts = line.split('|');
    if (parts.length < 7) continue;
    const symbol = parts[0].trim().toUpperCase();
    const name = (parts[1] || '').trim();
    const isTestIssue = parts[3].trim().toUpperCase() === 'Y';
    const isEtf = parts[6].trim().toUpperCase() === 'Y';
    if (!symbol || isTestIssue) continue;
    rows.push({ symbol, name, isEtf, exchange: 'NASDAQ' });
  }
  return rows;
}

/**
 * Parses pipe-delimited otherlisted.txt from Nasdaq Trader.
 * Format: ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol
 */
function parseOtherListedText(text) {
  const rows = [];
  if (!text || typeof text !== 'string') return rows;
  const lines = text.trim().split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('File Creation Time')) continue;
    const parts = line.split('|');
    if (parts.length < 7) continue;
    const symbol = parts[0].trim().toUpperCase();
    const name = (parts[1] || '').trim();
    const exchange = (parts[2] || '').trim();
    const isEtf = parts[4].trim().toUpperCase() === 'Y';
    const isTestIssue = parts[6].trim().toUpperCase() === 'Y';
    if (!symbol || isTestIssue) continue;
    rows.push({ symbol, name, isEtf, exchange });
  }
  return rows;
}

/**
 * Fetches live US Stocks & ETFs from official Nasdaq Trader symbol directories,
 * enriched with market cap & IPO year from the NASDAQ Stock Screener API.
 */
async function fetchLiveUsSymbols({
  timeoutMs = 15000,
  userAgent = DEFAULT_USER_AGENT,
  fetchImpl = global.fetch
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available in this runtime');
  }

  const headers = {
    'User-Agent': userAgent,
    Accept: 'application/json, text/plain, */*'
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let results;
  try {
    results = await Promise.allSettled([
      fetchImpl(NASDAQ_LISTED_URL, { headers, signal: controller.signal }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} from nasdaqlisted.txt`);
        return parseNasdaqListedText(await res.text());
      }),
      fetchImpl(OTHER_LISTED_URL, { headers, signal: controller.signal }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} from otherlisted.txt`);
        return parseOtherListedText(await res.text());
      }),
      fetchImpl(NASDAQ_STOCKS_SCREENER_URL, { headers, signal: controller.signal }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} from NASDAQ screener`);
        const json = await res.json();
        return json?.data?.rows || json?.data?.table?.rows || [];
      })
    ]);
  } finally {
    clearTimeout(timer);
  }

  const nasdaqRows = results[0].status === 'fulfilled' ? results[0].value : [];
  const otherRows = results[1].status === 'fulfilled' ? results[1].value : [];
  const screenerRows = results[2].status === 'fulfilled' ? results[2].value : [];

  const warnings = [];
  if (results[0].status === 'rejected') warnings.push(`nasdaqlisted: ${results[0].reason.message}`);
  if (results[1].status === 'rejected') warnings.push(`otherlisted: ${results[1].reason.message}`);
  if (results[2].status === 'rejected') warnings.push(`screener: ${results[2].reason.message}`);

  const mergedMap = new Map();

  for (const row of [...nasdaqRows, ...otherRows]) {
    if (!mergedMap.has(row.symbol)) {
      mergedMap.set(row.symbol, {
        symbol: row.symbol,
        name: row.name,
        isEtf: !!row.isEtf,
        marketCap: 0,
        ipoYear: ''
      });
    }
  }

  for (const row of screenerRows) {
    const symbol = String(row.symbol || '').trim().toUpperCase();
    if (!symbol) continue;
    const marketCap = parseMarketCap(row.marketCap);
    const ipoYear = String(row.ipoyear || '').trim();
    const name = String(row.name || '').trim();
    const existing = mergedMap.get(symbol);
    if (existing) {
      if (marketCap > existing.marketCap) existing.marketCap = marketCap;
      if (ipoYear && !existing.ipoYear) existing.ipoYear = ipoYear;
      if (name && !existing.name) existing.name = name;
    } else {
      mergedMap.set(symbol, {
        symbol,
        name,
        isEtf: false,
        marketCap,
        ipoYear
      });
    }
  }

  const entries = Array.from(mergedMap.values());
  if (entries.length === 0) {
    throw new Error(`Failed to fetch US symbols (${warnings.join('; ') || 'empty response'})`);
  }

  return {
    entries,
    sources: {
      nasdaqListed: nasdaqRows.length,
      otherListed: otherRows.length,
      screener: screenerRows.length
    },
    warnings
  };
}

/**
 * Merges live US symbol entries into ticker-data.json while keeping
 * `unambiguous`, `contextual`, and `stopwords` strictly mutually disjoint.
 *
 * Returns the updated dictionary, added/removed diffs, and a review list of
 * high-market-cap stocks skipped due to English dictionary or stopword collisions.
 */
function mergeTickerDictionary(
  currentData,
  liveEntries,
  {
    pruneStale = false,
    reviewMinMarketCap = 10e9,
    updatedAt = new Date().toISOString().slice(0, 10),
    englishDictSet = buildEnglishDictSet()
  } = {}
) {
  const contextualSet = new Set(
    (Array.isArray(currentData?.contextual) ? currentData.contextual : [])
      .map((s) => String(s || '').trim().toUpperCase())
      .filter(Boolean)
  );

  // Stopwords must never duplicate contextual tickers
  const stopwordsSet = new Set(
    (Array.isArray(currentData?.stopwords) ? currentData.stopwords : [])
      .map((s) => String(s || '').trim().toUpperCase())
      .filter((s) => s && !contextualSet.has(s))
  );

  const prevUnambiguousSet = new Set(
    (Array.isArray(currentData?.unambiguous) ? currentData.unambiguous : [])
      .map((s) => String(s || '').trim().toUpperCase())
      .filter(Boolean)
  );

  const nextUnambiguousSet = new Set();

  if (pruneStale) {
    // Preserve curated 2-letter unambiguous symbols (e.g. JD, MU, ZM) when pruning
    for (const sym of prevUnambiguousSet) {
      if (sym.length === 2 && !stopwordsSet.has(sym) && !contextualSet.has(sym)) {
        nextUnambiguousSet.add(sym);
      }
    }
  } else {
    for (const sym of prevUnambiguousSet) {
      if (!stopwordsSet.has(sym) && !contextualSet.has(sym)) {
        nextUnambiguousSet.add(sym);
      }
    }
  }

  const reviewCandidates = [];
  const seenReview = new Set();

  for (const entry of liveEntries) {
    const sym = String(entry?.symbol || '').trim().toUpperCase();
    if (!sym) continue;

    const isEligibleShape = /^[A-Z]{3,5}$/.test(sym);
    const inStopwords = stopwordsSet.has(sym);
    const inContextual = contextualSet.has(sym);
    const inEnglishDict = englishDictSet.has(sym);

    if (isEligibleShape && !inStopwords && !inContextual && !inEnglishDict) {
      nextUnambiguousSet.add(sym);
      continue;
    }

    // Surface high-market-cap stocks skipped from unambiguous/contextual for human review
    const mc = Number(entry?.marketCap) || 0;
    if (
      !inContextual &&
      !nextUnambiguousSet.has(sym) &&
      mc >= reviewMinMarketCap &&
      !seenReview.has(sym) &&
      /^[A-Z]{2,5}$/.test(sym)
    ) {
      seenReview.add(sym);
      let reason = 'short-symbol';
      if (inStopwords && inEnglishDict) reason = 'english-word+stopword';
      else if (inStopwords) reason = 'stopword';
      else if (inEnglishDict) reason = 'english-word';
      reviewCandidates.push({
        symbol: sym,
        name: entry.name || '',
        marketCap: mc,
        ipoYear: entry.ipoYear || '',
        reason
      });
    }
  }

  reviewCandidates.sort((a, b) => b.marketCap - a.marketCap);

  const nextUnambiguous = Array.from(nextUnambiguousSet).sort();
  const nextContextual = Array.from(contextualSet).sort();
  const nextStopwords = Array.from(stopwordsSet).sort();

  const added = nextUnambiguous.filter((sym) => !prevUnambiguousSet.has(sym));
  const removed = Array.from(prevUnambiguousSet)
    .filter((sym) => !nextUnambiguousSet.has(sym))
    .sort();

  const nextData = {
    updatedAt,
    unambiguous: nextUnambiguous,
    contextual: nextContextual,
    stopwords: nextStopwords
  };

  return {
    nextData,
    added,
    removed,
    reviewCandidates,
    stats: {
      prevUnambiguous: prevUnambiguousSet.size,
      nextUnambiguous: nextUnambiguous.length,
      contextual: nextContextual.length,
      stopwords: nextStopwords.length,
      totalActive: nextUnambiguous.length + nextContextual.length
    }
  };
}

module.exports = {
  NASDAQ_LISTED_URL,
  OTHER_LISTED_URL,
  NASDAQ_STOCKS_SCREENER_URL,
  buildEnglishDictSet,
  parseNasdaqListedText,
  parseOtherListedText,
  fetchLiveUsSymbols,
  mergeTickerDictionary
};
