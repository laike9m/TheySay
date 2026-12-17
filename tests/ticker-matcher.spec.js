const { test, expect } = require('@playwright/test');
const {
  extractTickersFromText,
  extractTickersFromPost
} = require('../src/core/ticker-matcher');

test.describe('src/core/ticker-matcher.js', () => {
  test('extracts cashtags, bare unambiguous tickers, and deduplicates in first-seen order', () => {
    const tickers = extractTickersFromText('加仓 $nvda 和 SMTC，顺便看看 $NVDA 与 $brk.b 走势');
    expect(tickers).toEqual(['NVDA', 'SMTC', 'BRK.B']);
  });

  test('disambiguates contextual tickers using trading context and adjacent separators', () => {
    expect(extractTickersFromText('I flipped a coin today')).toEqual([]);
    expect(extractTickersFromText('看多 coin，回踩支撑位加仓')).toEqual(['COIN']);
    expect(extractTickersFromText('cmg , ant 两个一起看')).toEqual(['CMG', 'ANT']);
    expect(extractTickersFromText('ant short也走了')).toEqual(['ANT']);
  });

  test('ignores URLs, handles, honorifics, and non-ticker phrases', () => {
    expect(extractTickersFromText('Visit https://example.com/nvda and @nvda #nvda')).toEqual([]);
    expect(extractTickersFromText('pike老师今天讲了 Ant Design 的架构')).toEqual([]);
    expect(
      extractTickersFromText('AI安全叙事增强ARR上涨动力，市场传12月ARR环比两位数增长，看多')
    ).toEqual([]);
    expect(extractTickersFromText('Watching $ARR dividend yield')).toEqual(['ARR']);
  });

  test('extractTickersFromPost scans body text, articleBlocks, quoteText, and replyText', () => {
    const tickers = extractTickersFromPost({
      text: '继续看好 $NVDA，同意楼上',
      articleBlocks: [
        { type: 'text', text: '长文分析 SMTC 业绩超预期' },
        { type: 'image', url: 'https://img.example.com/a.png' }
      ],
      quoteText: '引用了 $TSLA 财报',
      replyText: '怎么看 coin 245 这个位置'
    });
    expect(tickers).toEqual(['NVDA', 'SMTC', 'TSLA', 'COIN']);
  });
});
