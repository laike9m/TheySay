const { test, expect } = require('@playwright/test');
const tickerData = require('../data/ticker-data.json');
const {
  parseNasdaqListedText,
  parseOtherListedText,
  mergeTickerDictionary
} = require('../src/core/ticker-sync');

test.describe('src/core/ticker-sync.js & data/ticker-data.json', () => {
  test('parseNasdaqListedText parses stocks/ETFs and ignores test issues and footer', () => {
    const sample = [
      'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares',
      'NVDA|NVIDIA Corporation - Common Stock|Q|N|N|100|N|N',
      'QQQ|Invesco QQQ Trust, Series 1|G|N|N|100|Y|N',
      'ZVZZT|NASDAQ TEST STOCK|G|Y|N|100|N|N',
      'File Creation Time: 1216202621:31|||||||'
    ].join('\n');

    expect(parseNasdaqListedText(sample)).toEqual([
      { symbol: 'NVDA', name: 'NVIDIA Corporation - Common Stock', isEtf: false, exchange: 'NASDAQ' },
      { symbol: 'QQQ', name: 'Invesco QQQ Trust, Series 1', isEtf: true, exchange: 'NASDAQ' }
    ]);
  });

  test('parseOtherListedText parses NYSE/Arca symbols and ignores test issues and footer', () => {
    const sample = [
      'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol',
      'IBM|International Business Machines Corporation Common Stock|N|IBM|N|100|N|IBM',
      'IVV|iShares Core S&P 500 ETF|P|IVV|Y|100|N|IVV',
      'ZTST|Test Security|N|ZTST|N|100|Y|ZTST',
      'File Creation Time: 1216202621:31||||||'
    ].join('\n');

    expect(parseOtherListedText(sample)).toEqual([
      {
        symbol: 'IBM',
        name: 'International Business Machines Corporation Common Stock',
        isEtf: false,
        exchange: 'N'
      },
      { symbol: 'IVV', name: 'iShares Core S&P 500 ETF', isEtf: true, exchange: 'P' }
    ]);
  });

  test('mergeTickerDictionary keeps sets disjoint and surfaces high-cap skipped review candidates', () => {
    const current = {
      updatedAt: '2026-10-19',
      unambiguous: ['AAPL', 'ARR', 'JD'],
      contextual: ['ARM', 'META'],
      stopwords: ['ARR', 'ARM', 'API']
    };
    const live = [
      { symbol: 'IBM', name: 'IBM Corp', isEtf: false, marketCap: 250e9, ipoYear: '' },
      { symbol: 'ANT', name: 'Anthropic PBC', isEtf: false, marketCap: 1700e9, ipoYear: '2026' },
      { symbol: 'ARR', name: 'ARMOUR Residential REIT', isEtf: false, marketCap: 1e9, ipoYear: '' },
      { symbol: 'API', name: 'Agora Inc', isEtf: false, marketCap: 15e9, ipoYear: '2020' },
      { symbol: 'ARM', name: 'Arm Holdings', isEtf: false, marketCap: 150e9, ipoYear: '2023' }
    ];

    const res = mergeTickerDictionary(current, live, {
      updatedAt: '2026-12-17',
      reviewMinMarketCap: 10e9
    });

    expect(res.nextData.unambiguous).toEqual(['AAPL', 'IBM', 'JD']);
    expect(res.nextData.contextual).toEqual(['ARM', 'META']);
    // ARM is in contextual so it must not be duplicated in stopwords
    expect(res.nextData.stopwords).toEqual(['API', 'ARR']);
    expect(res.added).toEqual(['IBM']);
    expect(res.removed).toEqual(['ARR']);
    expect(res.reviewCandidates.map((c) => [c.symbol, c.reason])).toEqual([
      ['ANT', 'english-word'],
      ['API', 'stopword']
    ]);
  });

  test('data/ticker-data.json has mutually disjoint sets and clean curated coverage', () => {
    const unamb = new Set(tickerData.unambiguous);
    const ctx = new Set(tickerData.contextual);
    const stop = new Set(tickerData.stopwords);

    // All three lists must be strictly mutually disjoint
    expect(tickerData.unambiguous.filter((s) => ctx.has(s))).toEqual([]);
    expect(tickerData.unambiguous.filter((s) => stop.has(s))).toEqual([]);
    expect(tickerData.contextual.filter((s) => stop.has(s))).toEqual([]);

    // Previously accidentally-blocked major stocks & ETFs are restored in unambiguous
    for (const sym of ['IBM', 'STX', 'WDC', 'CRM', 'GLW', 'PWR', 'TGT', 'ETN', 'MDT', 'NOK', 'IVV', 'EEM', 'VGT']) {
      expect(unamb.has(sym)).toBe(true);
    }

    // Well-known contextual tickers are present in contextual
    for (const sym of ['ANT', 'ARM', 'CAT', 'CAVA', 'META', 'SPY', 'IOT', 'PAAS']) {
      expect(ctx.has(sym)).toBe(true);
    }

    // Non-ticker acronyms and noisy names are excluded via stopwords
    for (const sym of ['ARR', 'ASIC', 'HBM', 'API', 'LLM', 'GPU', 'DTE', 'IMO', 'PSA', 'USB', 'ADAM']) {
      expect(stop.has(sym)).toBe(true);
      expect(unamb.has(sym)).toBe(false);
    }
  });
});
