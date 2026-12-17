const { ipcRenderer } = require('electron');
const normalizeUrl = require('normalize-url');
const { LRUCache } = require('lru-cache');
const { escapeHtml, cleanUrlTitleString } = require('./utils');
const {
  getTickerFgColor,
  getTickerBgColor,
  getTickerRemoteCache,
  saveTickerRemoteCache,
  getUrlTitlesCache,
  saveUrlTitlesCache
} = require('./storage');
const {
  splitUrlToken,
  isWebLinkToken,
  tokenizeText,
  analyzeTokensWithTickers,
  extractTickersFromText,
  extractTickersFromPost,
  addTickerSymbols,
  getUnambiguousSymbols,
  getUnambiguousCount,
  setLastSyncedDate,
  getTickerStats
} = require('./ticker-matcher');

const MAX_CACHED_URL_TITLES = 1000;
const TRACKING_QUERY_PATTERNS = [
  /^utm_\w+/i,
  /^mc_[a-z]+$/i,
  /^ref(_src|_url)?$/i,
  'fbclid',
  'gclid',
  'igshid',
  'r',
  'showWelcomeOnShare',
  's',
  't',
  'si',
  'feature'
];

const urlTitleMemoryCache = new LRUCache({ max: MAX_CACHED_URL_TITLES });
const inFlightUrlTitleRequests = new Map();
const failedUrlTitleSet = new Set();
let urlTitleCacheHydrated = false;

function normalizeUrlForTitleKey(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const { cleanUrl, href } = splitUrlToken(rawUrl.trim());
  if (!cleanUrl) return '';
  try {
    return normalizeUrl(href, {
      stripWWW: false,
      sortQueryParameters: false,
      removeTrailingSlash: false
    });
  } catch (_) {
    return href;
  }
}

function getCanonicalUrlForTitleKey(rawUrl) {
  const norm = normalizeUrlForTitleKey(rawUrl);
  if (!norm) return '';
  try {
    return normalizeUrl(norm, {
      stripWWW: false,
      stripHash: true,
      removeTrailingSlash: true,
      sortQueryParameters: true,
      removeQueryParameters: TRACKING_QUERY_PATTERNS
    });
  } catch (_) {
    return norm;
  }
}

function ensureUrlTitleCacheHydrated() {
  if (urlTitleCacheHydrated) return;
  urlTitleCacheHydrated = true;
  try {
    const stored = getUrlTitlesCache();
    if (stored && typeof stored === 'object') {
      let pruned = false;
      for (const [k, v] of Object.entries(stored)) {
        const cleaned = cleanUrlTitleString(v, k);
        if (k && cleaned) {
          urlTitleMemoryCache.set(k, cleaned);
        } else if (k) {
          pruned = true;
        }
      }
      if (pruned) {
        persistUrlTitleCacheToStorage();
      }
    }
  } catch (_) {}
}

function persistUrlTitleCacheToStorage() {
  try {
    saveUrlTitlesCache(Object.fromEntries(urlTitleMemoryCache.entries()));
  } catch (_) {}
}

function registerUrlTitle(rawUrl, rawTitle, { persist = true } = {}) {
  ensureUrlTitleCacheHydrated();
  const { cleanUrl } = splitUrlToken(String(rawUrl || '').trim());
  const title = cleanUrlTitleString(rawTitle, cleanUrl);
  if (!cleanUrl || !title) return false;

  const normKey = normalizeUrlForTitleKey(cleanUrl);
  const canonKey = getCanonicalUrlForTitleKey(cleanUrl);
  let changed = false;

  for (const key of [cleanUrl, normKey, canonKey]) {
    if (key && urlTitleMemoryCache.get(key) !== title) {
      urlTitleMemoryCache.set(key, title);
      failedUrlTitleSet.delete(key);
      changed = true;
    }
  }

  if (changed && persist) {
    persistUrlTitleCacheToStorage();
  }
  return changed;
}

function registerUrlTitlesMap(mapObj, { persist = true } = {}) {
  if (!mapObj || typeof mapObj !== 'object') return false;
  let anyChanged = false;
  for (const [url, title] of Object.entries(mapObj)) {
    if (registerUrlTitle(url, title, { persist: false })) {
      anyChanged = true;
    }
  }
  if (anyChanged && persist) {
    persistUrlTitleCacheToStorage();
  }
  return anyChanged;
}

function lookupTitleInObject(mapObj, cleanUrl, normKey, canonKey) {
  if (!mapObj || typeof mapObj !== 'object') return '';
  const direct = mapObj[cleanUrl] || mapObj[normKey] || mapObj[canonKey];
  if (direct) {
    const cleaned = cleanUrlTitleString(direct, cleanUrl);
    if (cleaned) return cleaned;
  }
  for (const [k, v] of Object.entries(mapObj)) {
    if (!v) continue;
    if (getCanonicalUrlForTitleKey(k) === canonKey || normalizeUrlForTitleKey(k) === normKey) {
      const cleaned = cleanUrlTitleString(v, cleanUrl);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function getCachedUrlTitle(rawUrl, extraTitlesMap = null) {
  const { cleanUrl } = splitUrlToken(String(rawUrl || '').trim());
  if (!cleanUrl || !isWebLinkToken(cleanUrl)) return '';

  const normKey = normalizeUrlForTitleKey(cleanUrl);
  const canonKey = getCanonicalUrlForTitleKey(cleanUrl);

  if (extraTitlesMap && typeof extraTitlesMap === 'object') {
    const fromExtra = lookupTitleInObject(extraTitlesMap, cleanUrl, normKey, canonKey);
    if (fromExtra) return fromExtra;
  }

  if (typeof window !== 'undefined' && window.__THEYSAY_MOCK_URL_TITLES) {
    if (typeof window.__THEYSAY_MOCK_URL_TITLES === 'function') {
      const res = cleanUrlTitleString(window.__THEYSAY_MOCK_URL_TITLES(cleanUrl), cleanUrl);
      if (res) return res;
    } else if (typeof window.__THEYSAY_MOCK_URL_TITLES === 'object') {
      const res = lookupTitleInObject(window.__THEYSAY_MOCK_URL_TITLES, cleanUrl, normKey, canonKey);
      if (res) return res;
    }
  }

  if (typeof localStorage !== 'undefined') {
    try {
      const rawMock = localStorage.getItem('theysay_mock_url_titles');
      if (rawMock) {
        const parsedMock = JSON.parse(rawMock);
        const res = lookupTitleInObject(parsedMock, cleanUrl, normKey, canonKey);
        if (res) return res;
      }
    } catch (_) {}
  }

  ensureUrlTitleCacheHydrated();
  return (
    urlTitleMemoryCache.get(cleanUrl) ||
    urlTitleMemoryCache.get(normKey) ||
    urlTitleMemoryCache.get(canonKey) ||
    ''
  );
}

function extractUrlsFromText(rawText) {
  const str = String(rawText || '');
  if (!str) return [];
  const urls = [];
  const seen = new Set();
  for (const token of tokenizeText(str)) {
    if (token.type === 'url' && !seen.has(token.cleanUrl)) {
      seen.add(token.cleanUrl);
      urls.push(token.cleanUrl);
    }
  }
  return urls;
}

function replaceUrlsWithTitles(rawText, extraTitlesMap = null) {
  const str = String(rawText || '');
  if (!str) return '';
  let result = '';
  let lastIndex = 0;

  for (const token of tokenizeText(str)) {
    if (token.index > lastIndex) {
      result += str.slice(lastIndex, token.index);
    }
    if (token.type === 'url') {
      const title = getCachedUrlTitle(token.cleanUrl, extraTitlesMap);
      result += title || token.cleanUrl;
    } else {
      result += token.raw;
    }
    lastIndex = token.lastIndex;
  }

  if (lastIndex < str.length) {
    result += str.slice(lastIndex);
  }

  return result;
}

function trimIncompletePlainToken(sliceStr, fullPlainStr) {
  if (sliceStr.length >= fullPlainStr.length) return sliceStr;
  const nextChar = fullPlainStr[sliceStr.length];
  if (!nextChar || /\s/.test(nextChar)) return sliceStr;
  const m = sliceStr.match(/([$@#]?[A-Za-z0-9_.-]+)$/);
  if (!m) return sliceStr;
  const partialToken = m[1];
  const beforeToken = sliceStr.slice(0, sliceStr.length - partialToken.length);
  const lastNewlineIdx = beforeToken.lastIndexOf('\n');
  const lineContentBefore = beforeToken.slice(lastNewlineIdx + 1).trim();
  if (lineContentBefore.length > 0 && partialToken.length <= 15) {
    return beforeToken.trimEnd();
  }
  return sliceStr;
}

/**
 * Slices `rawText` to at most `maxDisplayChars` visible characters, where each web URL
 * is counted by the character length of its resolved webpage title rather than its raw URL
 * string, and every URL token in `slicedText` remains intact so `formatTextWithTickers`
 * never receives a half-sliced URL.
 */
function sliceTextWithUrlTitles(rawText, maxDisplayChars, extraTitlesMap = null) {
  const str = String(rawText || '');
  if (!str || typeof maxDisplayChars !== 'number' || maxDisplayChars <= 0) {
    return { slicedText: '', linkTitles: extraTitlesMap || null };
  }

  let remaining = maxDisplayChars;
  let slicedText = '';
  let lastIndex = 0;
  let overrideTitles = null;
  let stoppedEarly = false;

  const appendPlainSlice = (plainSeg) => {
    if (!plainSeg || remaining <= 0) return;
    const chars = Array.from(plainSeg);
    if (chars.length <= remaining) {
      slicedText += plainSeg;
      remaining -= chars.length;
    } else {
      const partial = chars.slice(0, remaining).join('');
      slicedText += trimIncompletePlainToken(partial, plainSeg);
      remaining = 0;
      stoppedEarly = true;
    }
  };

  for (const token of tokenizeText(str)) {
    if (token.index > lastIndex) {
      appendPlainSlice(str.slice(lastIndex, token.index));
      if (stoppedEarly) break;
    }

    if (token.type === 'url') {
      if (remaining <= 0) {
        stoppedEarly = true;
        break;
      }
      const cleanUrl = token.cleanUrl;
      const resolvedTitle = getCachedUrlTitle(cleanUrl, extraTitlesMap);
      const displayLabel = resolvedTitle || cleanUrl;
      const labelChars = Array.from(displayLabel);

      if (labelChars.length <= remaining) {
        slicedText += cleanUrl;
        remaining -= labelChars.length;
      } else {
        const partialLabel = labelChars.slice(0, remaining).join('').trimEnd();
        if (partialLabel) {
          slicedText += cleanUrl;
          overrideTitles = Object.assign({}, extraTitlesMap || {}, {
            [cleanUrl]: partialLabel
          });
        }
        remaining = 0;
        stoppedEarly = true;
        break;
      }
      lastIndex = token.lastIndex;
      continue;
    }

    appendPlainSlice(token.raw);
    lastIndex = token.lastIndex;
    if (stoppedEarly) break;
  }

  if (!stoppedEarly && lastIndex < str.length && remaining > 0) {
    appendPlainSlice(str.slice(lastIndex));
  }

  return {
    slicedText: slicedText.trimEnd(),
    linkTitles: overrideTitles || extraTitlesMap || null
  };
}

async function fetchUrlTitle(rawUrl) {
  const { cleanUrl, href } = splitUrlToken(String(rawUrl || '').trim());
  if (!cleanUrl || !isWebLinkToken(cleanUrl)) return '';

  const existing = getCachedUrlTitle(cleanUrl);
  if (existing) {
    registerUrlTitle(cleanUrl, existing);
    return existing;
  }

  const canonKey = getCanonicalUrlForTitleKey(cleanUrl);
  if (failedUrlTitleSet.has(canonKey)) {
    return '';
  }

  if (inFlightUrlTitleRequests.has(canonKey)) {
    return inFlightUrlTitleRequests.get(canonKey);
  }

  const promise = (async () => {
    try {
      if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') {
        return '';
      }
      const res = await ipcRenderer.invoke('fetch-url-title', href);
      if (res && res.ok && res.title) {
        const cleaned = cleanUrlTitleString(res.title, cleanUrl);
        if (cleaned) {
          registerUrlTitle(cleanUrl, cleaned);
          if (res.finalUrl && res.finalUrl !== href) {
            registerUrlTitle(res.finalUrl, cleaned);
          }
          return cleaned;
        }
      }
      failedUrlTitleSet.add(canonKey);
      return '';
    } catch (_) {
      failedUrlTitleSet.add(canonKey);
      return '';
    } finally {
      inFlightUrlTitleRequests.delete(canonKey);
    }
  })();

  inFlightUrlTitleRequests.set(canonKey, promise);
  return promise;
}

function loadCachedRemoteSymbols() {
  const cached = getTickerRemoteCache();
  if (!cached || !Array.isArray(cached.symbols)) return 0;
  const added = addTickerSymbols(cached.symbols);
  if (cached.updatedAt) {
    try {
      setLastSyncedDate(new Date(cached.updatedAt).toISOString().slice(0, 10));
    } catch (e) {}
  }
  return added;
}

function applyTickerColors(customFg, customBg) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const fg = customFg || getTickerFgColor();
  const bg = customBg || getTickerBgColor();
  document.documentElement.style.setProperty('--ticker-fg-color', fg);
  document.documentElement.style.setProperty('--ticker-bg-color', bg);
}

/**
 * Safely HTML-escapes plain text while wrapping recognized stock/ETF/crypto tickers
 * (both uppercase and lowercase, with or without `$`) in `<span class="ticker-highlight">`,
 * and rendering URLs with their resolved webpage title instead of the raw URL string.
 */
function formatTextWithTickers(rawText, contextText, options = {}) {
  const str = String(rawText || '');
  if (!str) return '';
  const linkifyUrls = !!(options && options.linkifyUrls);
  const extraTitlesMap = (options && options.linkTitles) || null;

  const { tokens, isTickerFlags } = analyzeTokensWithTickers(str, contextText);

  let result = '';
  let lastIndex = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.index > lastIndex) {
      result += escapeHtml(str.slice(lastIndex, token.index));
    }

    const isTicker = isTickerFlags[i];

    if (token.type === 'url') {
      const { cleanUrl, href } = token;
      const resolvedTitle = getCachedUrlTitle(cleanUrl, extraTitlesMap);
      const displayLabel = resolvedTitle || cleanUrl;
      if (linkifyUrls) {
        result += `<a href="#" class="popup-inline-link" data-url="${escapeHtml(href)}" data-raw-url="${escapeHtml(cleanUrl)}" title="${escapeHtml(href)}">${escapeHtml(displayLabel)}</a>`;
      } else {
        result += `<span class="im-inline-link" data-url="${escapeHtml(href)}" data-raw-url="${escapeHtml(cleanUrl)}" title="${escapeHtml(href)}">${escapeHtml(displayLabel)}</span>`;
      }
    } else if (isTicker) {
      const needLeadingSpace =
        token.index > 0 && !/\s/.test(str[token.index - 1]) && !/\s$/.test(result);
      const needTrailingSpace =
        token.lastIndex < str.length && !/\s/.test(str[token.lastIndex]);
      result += `${needLeadingSpace ? ' ' : ''}<span class="ticker-highlight">${escapeHtml(token.raw)}</span>${needTrailingSpace ? ' ' : ''}`;
    } else {
      result += escapeHtml(token.raw);
    }

    lastIndex = token.lastIndex;
  }

  if (lastIndex < str.length) {
    result += escapeHtml(str.slice(lastIndex));
  }

  return result;
}

async function syncOnlineTickers({ force = false, onUpdated } = {}) {
  if (!ipcRenderer) return { ok: false, error: 'IPC unavailable' };

  if (!force && getUnambiguousCount() > 0) {
    const stats = getTickerStats();
    return {
      ok: true,
      cached: true,
      totalCount: stats.totalCount,
      updatedAt: stats.updatedAt
    };
  }

  try {
    const res = await ipcRenderer.invoke('fetch-online-tickers');
    if (res && res.ok && Array.isArray(res.symbols)) {
      const newlyAdded = addTickerSymbols(res.symbols);
      const now = Date.now();
      setLastSyncedDate(res.updatedAt || new Date(now).toISOString().slice(0, 10));
      saveTickerRemoteCache({
        updatedAt: now,
        symbols: getUnambiguousSymbols()
      });
      if (newlyAdded > 0 && typeof onUpdated === 'function') {
        onUpdated(newlyAdded);
      }
      const stats = getTickerStats();
      return {
        ok: true,
        newlyAdded,
        totalCount: stats.totalCount,
        updatedAt: stats.updatedAt
      };
    }
    return { ok: false, error: (res && res.error) || 'Failed to fetch online tickers' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function initTickers({ onUpdated } = {}) {
  applyTickerColors();
  loadCachedRemoteSymbols();
  ensureUrlTitleCacheHydrated();
  // Only fetch online automatically if the local ticker dictionary is empty;
  // all fetched tickers are persisted permanently in data/ticker-data.json.
  if (getUnambiguousCount() === 0) {
    setTimeout(() => {
      syncOnlineTickers({ force: true, onUpdated });
    }, 3000);
  }
}

module.exports = {
  initTickers,
  applyTickerColors,
  formatTextWithTickers,
  extractTickersFromText,
  extractTickersFromPost,
  syncOnlineTickers,
  getTickerStats,
  registerUrlTitle,
  registerUrlTitlesMap,
  cleanUrlTitleString,
  getCachedUrlTitle,
  extractUrlsFromText,
  replaceUrlsWithTitles,
  sliceTextWithUrlTitles,
  fetchUrlTitle
};
