const LinkifyIt = require('linkify-it');
const tlds = require('tlds');
const tickerData = require('../../data/ticker-data.json');

const linkify = new LinkifyIt({}, { fuzzyLink: true, fuzzyEmail: true, fuzzyIP: false });
linkify.tlds(tlds);
linkify.add('ftp:', null);
linkify.add('//', null);
linkify.add('@', { validate: /^[A-Za-z0-9_.-]+/ });
linkify.add('#', { validate: /^[A-Za-z0-9_.-]+/ });

const unambiguousSet = new Set(Array.isArray(tickerData.unambiguous) ? tickerData.unambiguous : []);
const contextualSet = new Set(Array.isArray(tickerData.contextual) ? tickerData.contextual : []);
const stopwordsSet = new Set(Array.isArray(tickerData.stopwords) ? tickerData.stopwords : []);

let lastSyncedDate = tickerData.updatedAt || '';

// Trading context indicators in Chinese or English messages for disambiguating contextual tickers
const TRADING_CONTEXT_RE =
  /(?:止盈|止损|建仓|加仓|减仓|清仓|开仓|平仓|做多|做空|看多|看空|看涨|看跌|仓位|底仓|满仓|空仓|重仓|轻仓|半仓|对冲|正股|期权|末日|行权|财报|季报|支撑|压力|阻力|突破|回调|回踩|抄底|追高|目标价|均价|成本|买入|卖出|入场|出场|持仓|大盘|盘前|盘后|多头|空头|涨幅|跌幅|大涨|大跌|暴涨|暴跌|估值|市值|割肉|踏空|套牢|卖飞|美股|纳指|标普|个股|跳空|放量|缩量|\d+\s*股|\bcalls?\b|\bputs?\b|\b(?:long|short)\s*[:：]|\b(?:bullish|bearish|shorted|shorting|earnings)\b)/i;

// Honorifics / suffixes that indicate a person's nickname rather than a ticker (e.g. "pike老师")
const HONORIFIC_AFTER_RE = /^(?:老师|总|哥|姐|大佬|神|叔|爷|博|群|频道)/u;

// Well-known non-Anthropic phrases starting with "Ant" (e.g. "Ant Design", "Ant Group")
const ANT_NON_TICKER_AFTER_RE = /^\s+(?:design|group|financial)\b/i;

// Adjacent price / percentage patterns (e.g. "coin 245", "spy 580", "ant +5%", "ant $130", "1050以下的mu")
const LOCAL_PRICE_AFTER_RE =
  /^\s+(?:[+-]\s*\d+(?:\.\d+)?\s*%|\$?\d+(?:\.\d+)?(?:\s*%|\s*刀|\s*块|\s*股|\b|$|[，,。.！!？?\s]))/u;
const LOCAL_PRICE_BEFORE_RE = /\d+(?:\.\d+)?(?:\s*(?:股|刀|块|以下|以上|附近|左右|的))*\s*$/u;

// Adjacent post-ticker trading direction (e.g. "ant short也走了", "ant long")
const LOCAL_TRADE_AFTER_RE =
  /^\s+(?:long|short)(?=\s*(?:$|[,，。.;；!！?？\n]|[\u4e00-\u9fff]))/iu;

// List separators between directly adjacent tickers (e.g. "cmg , ant", "nvda/ant", "cava + ant")
const TICKER_LIST_SEP_RE = /^\s*[,，、/+&]\s*$/;

// CJK characters & fullwidth punctuation treated as word/URL boundaries for linkify-it scanning
const CJK_BOUNDARY_RE = /[\u2018-\u201d\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/g;

// Explicit $TICKER cashtags (1-6 letters + optional .A/.B share class) and standalone 2-5 letter words
const CASHTAG_AND_WORD_RE =
  /((?<![A-Za-z0-9_])\$[A-Za-z]{1,6}(?:\.[A-Za-z](?![A-Za-z0-9_]))?(?![A-Za-z0-9_]))|((?<![A-Za-z0-9_$@#-])[A-Za-z]{2,5}(?:\.[ABab](?![A-Za-z0-9_-]))?(?![A-Za-z0-9_-]))/g;

function isValidLinkifyMatch(m) {
  if (!m.schema && !/^www\./i.test(m.raw) && !m.raw.includes('/')) {
    if (!/\.[a-z0-9-]+$/.test(m.raw)) return false;
  }
  return true;
}

function splitUrlToken(urlOrHandle) {
  const raw = String(urlOrHandle || '');
  if (!raw) return { cleanUrl: '', trailingPunct: '', href: '' };
  const scanStr = raw.replace(CJK_BOUNDARY_RE, ' ');
  const matches = linkify.match(scanStr);
  if (matches && matches.length > 0 && matches[0].index === 0) {
    const m = matches[0];
    if (m.schema !== '@' && m.schema !== '#' && m.schema !== 'mailto:' && isValidLinkifyMatch(m)) {
      const cleanUrl = raw.slice(0, m.lastIndex);
      const trailingPunct = raw.slice(m.lastIndex);
      const href = /^https?:\/\//i.test(cleanUrl) ? cleanUrl : `https://${cleanUrl}`;
      return { cleanUrl, trailingPunct, href };
    }
  }
  const trailingMatch = raw.match(/[.,;:!?]+$/);
  const cleanUrl = trailingMatch ? raw.slice(0, -trailingMatch[0].length) : raw;
  const trailingPunct = trailingMatch ? trailingMatch[0] : '';
  const href = /^https?:\/\//i.test(cleanUrl) ? cleanUrl : `https://${cleanUrl}`;
  return { cleanUrl, trailingPunct, href };
}

function isWebLinkToken(cleanUrl) {
  if (!cleanUrl || cleanUrl[0] === '@' || cleanUrl[0] === '#') return false;
  if (/^https?:\/\//i.test(cleanUrl) || /^www\./i.test(cleanUrl)) return true;
  return /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\/[^\s]+/i.test(cleanUrl);
}

function tokenizeText(str) {
  if (!str) return [];
  const tokens = [];
  const scanStr = str.replace(CJK_BOUNDARY_RE, ' ');
  const linkMatches = (linkify.match(scanStr) || []).filter(isValidLinkifyMatch);

  const scanPlainGap = (gapStart, gapEnd) => {
    if (gapEnd <= gapStart) return;
    const sub = str.slice(gapStart, gapEnd);
    const re = new RegExp(CASHTAG_AND_WORD_RE.source, 'g');
    let m;
    while ((m = re.exec(sub)) !== null) {
      const raw = m[0];
      const index = gapStart + m.index;
      const lastIndex = index + raw.length;
      if (m[1]) {
        tokens.push({ type: 'cashtag', raw, index, lastIndex });
      } else if (m[2]) {
        tokens.push({ type: 'word', raw, index, lastIndex });
      }
    }
  };

  let cursor = 0;
  for (const m of linkMatches) {
    if (m.index < cursor) continue;
    if (m.index > cursor) {
      scanPlainGap(cursor, m.index);
    }
    const raw = str.slice(m.index, m.lastIndex);
    if (m.schema === '@' || m.schema === '#' || m.schema === 'mailto:') {
      tokens.push({ type: 'passthrough', raw, index: m.index, lastIndex: m.lastIndex });
    } else if (isWebLinkToken(raw)) {
      const href = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      tokens.push({
        type: 'url',
        raw,
        cleanUrl: raw,
        href,
        index: m.index,
        lastIndex: m.lastIndex
      });
    } else {
      tokens.push({ type: 'passthrough', raw, index: m.index, lastIndex: m.lastIndex });
    }
    cursor = m.lastIndex;
  }

  if (cursor < str.length) {
    scanPlainGap(cursor, str.length);
  }

  return tokens;
}

function isDisallowedWordTicker(upper, afterStr) {
  if (HONORIFIC_AFTER_RE.test(afterStr)) return true;
  if (upper === 'ANT' && ANT_NON_TICKER_AFTER_RE.test(afterStr)) return true;
  return false;
}

function isWordTicker(word, rawText, offset, hasTradingContext) {
  const afterStr = rawText.slice(offset + word.length);
  const upper = word.toUpperCase();
  if (isDisallowedWordTicker(upper, afterStr)) return false;

  if (upper === 'BRK.A' || upper === 'BRK.B' || unambiguousSet.has(upper)) {
    return true;
  }

  if (contextualSet.has(upper)) {
    const beforeStr = rawText.slice(Math.max(0, offset - 20), offset);
    if (
      hasTradingContext ||
      LOCAL_PRICE_AFTER_RE.test(afterStr) ||
      LOCAL_PRICE_BEFORE_RE.test(beforeStr) ||
      LOCAL_TRADE_AFTER_RE.test(afterStr)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Tokenizes `rawText` and flags every token recognized as a stock/ETF/crypto ticker,
 * including adjacent contextual ticker promotion in comma/slash/plus-separated lists.
 */
function analyzeTokensWithTickers(rawText, contextText) {
  const str = String(rawText || '');
  if (!str) return { tokens: [], isTickerFlags: [] };

  const fullContext = contextText ? String(contextText) : str;
  const hasTradingContext = TRADING_CONTEXT_RE.test(fullContext);
  const tokens = tokenizeText(str);
  const isTickerFlags = tokens.map(
    (token) =>
      token.type === 'cashtag' ||
      (token.type === 'word' && isWordTicker(token.raw, str, token.index, hasTradingContext))
  );

  // Propagate ticker recognition to contextual symbols directly adjacent to confirmed tickers
  // in comma/slash/plus-separated ticker lists (e.g. "cmg , ant", "ant / nvda").
  const tryPromoteAdjacentContextual = (idx, neighborIdx) => {
    if (isTickerFlags[idx] || !isTickerFlags[neighborIdx]) return;
    const token = tokens[idx];
    if (token.type !== 'word') return;
    const upper = token.raw.toUpperCase();
    if (!contextualSet.has(upper)) return;
    if (isDisallowedWordTicker(upper, str.slice(token.lastIndex))) return;
    const leftToken = neighborIdx < idx ? tokens[neighborIdx] : token;
    const rightToken = neighborIdx < idx ? token : tokens[neighborIdx];
    const between = str.slice(leftToken.lastIndex, rightToken.index);
    if (TICKER_LIST_SEP_RE.test(between)) {
      isTickerFlags[idx] = true;
    }
  };
  for (let i = 1; i < tokens.length; i++) {
    tryPromoteAdjacentContextual(i, i - 1);
  }
  for (let i = tokens.length - 2; i >= 0; i--) {
    tryPromoteAdjacentContextual(i, i + 1);
  }

  return { tokens, isTickerFlags };
}

/**
 * Extracts unique, normalized uppercase ticker symbols (with leading `$` stripped)
 * from plain text, preserving first-seen order.
 */
function extractTickersFromText(rawText, contextText) {
  const str = String(rawText || '');
  if (!str) return [];

  const { tokens, isTickerFlags } = analyzeTokensWithTickers(str, contextText);
  const tickers = [];
  const seen = new Set();

  for (let i = 0; i < tokens.length; i++) {
    if (!isTickerFlags[i]) continue;
    const normalized = String(tokens[i].raw || '')
      .replace(/^\$/, '')
      .trim()
      .toUpperCase();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      tickers.push(normalized);
    }
  }

  return tickers;
}

/**
 * Extracts unique, normalized uppercase ticker symbols from a scraped post object
 * (covering body text, X Article blocks, Discord reply previews, and Threads quote text).
 */
function extractTickersFromPost(post) {
  if (!post || typeof post !== 'object') return [];

  const segments = [];
  if (typeof post.text === 'string' && post.text.trim()) {
    segments.push(post.text);
  }
  if (Array.isArray(post.articleBlocks)) {
    for (let i = 0; i < post.articleBlocks.length; i++) {
      const block = post.articleBlocks[i];
      if (block && typeof block.text === 'string' && block.text.trim()) {
        segments.push(block.text);
      }
    }
  }
  if (typeof post.quoteText === 'string' && post.quoteText.trim()) {
    segments.push(post.quoteText);
  }
  if (typeof post.replyText === 'string' && post.replyText.trim()) {
    segments.push(post.replyText);
  }

  if (segments.length === 0) return [];

  const fullContext = segments.join('\n');
  const tickers = [];
  const seen = new Set();

  for (let i = 0; i < segments.length; i++) {
    const found = extractTickersFromText(segments[i], fullContext);
    for (let j = 0; j < found.length; j++) {
      if (!seen.has(found[j])) {
        seen.add(found[j]);
        tickers.push(found[j]);
      }
    }
  }

  return tickers;
}

function addTickerSymbols(symbols) {
  if (!Array.isArray(symbols)) return 0;
  let added = 0;
  for (const sym of symbols) {
    const upper = String(sym || '').trim().toUpperCase();
    if (upper && !stopwordsSet.has(upper) && !contextualSet.has(upper) && !unambiguousSet.has(upper)) {
      unambiguousSet.add(upper);
      added++;
    }
  }
  return added;
}

function getUnambiguousSymbols() {
  return Array.from(unambiguousSet);
}

function getUnambiguousCount() {
  return unambiguousSet.size;
}

function setLastSyncedDate(dateStr) {
  if (dateStr) {
    lastSyncedDate = String(dateStr);
  }
}

function getTickerStats() {
  return {
    totalCount: unambiguousSet.size + contextualSet.size,
    updatedAt: lastSyncedDate
  };
}

module.exports = {
  splitUrlToken,
  isWebLinkToken,
  tokenizeText,
  isWordTicker,
  analyzeTokensWithTickers,
  extractTickersFromText,
  extractTickersFromPost,
  addTickerSymbols,
  getUnambiguousSymbols,
  getUnambiguousCount,
  setLastSyncedDate,
  getTickerStats
};
