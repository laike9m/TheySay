function getPostId(post) {
  if (!post) return '';
  if (post.id) return String(post.id);
  if (post.url) {
    const m = String(post.url).match(/\/status\/(\d+)/);
    if (m) return m[1];
    const tm = String(post.url).match(/\/post\/([A-Za-z0-9_-]+)/);
    if (tm) return tm[1];
  }
  return '';
}

// Snowflake epochs: Twitter counts from 2010-11-04, Discord from 2015-01-01.
const TWITTER_EPOCH = 1288834974657n;
const DISCORD_EPOCH = 1420070400000n;

function getPostTimestamp(post) {
  if (typeof post.timestamp === 'number' && post.timestamp > 0) {
    return post.timestamp;
  }
  if (post.datetime) {
    const parsed = Date.parse(post.datetime);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  const id = getPostId(post);
  if (id && /^\d+$/.test(id)) {
    try {
      const epoch = post.source === 'discord' ? DISCORD_EPOCH : TWITTER_EPOCH;
      return Number((BigInt(id) >> 22n) + epoch);
    } catch (e) {}
  }
  return 0;
}

function getPostKey(post) {
  if (!post) return '';
  const prefix = post.source === 'discord'
    ? 'discord_'
    : (post.source === 'threads' ? 'threads_' : '');
  const id = getPostId(post);
  if (id) return `${prefix}id_${id}`;
  if (post.url) return `${prefix}url_${post.url}`;
  return `${prefix}txt_${(post.text || '').slice(0, 40)}_${post.datetime || post.time || ''}`;
}

function cleanInlineEntityNewlines(text) {
  if (typeof text !== 'string' || !text.includes('\n')) return text;
  let cleaned = text;
  let prev;
  do {
    prev = cleaned;
    // 1. Entity ($TICKER, #hashtag, @handle) on its own line between inline text segments
    //    where the line after starts with horizontal space or inline punctuation:
    //    e.g. "Long term\n$QQQ\n model" -> "Long term $QQQ model"
    cleaned = cleaned.replace(
      /([^\r\n])[ \t]*\r?\n([$@#][A-Za-z0-9_.]+)\r?\n(?:[ \t]+([^\r\n])|([,.;:!?)}\]]))/g,
      (_, beforeChar, entity, afterSpaceChar, afterPunct) => {
        const prefix = /[([{'"“‘]/.test(beforeChar) ? `${beforeChar}${entity}` : `${beforeChar} ${entity}`;
        return afterPunct ? `${prefix}${afterPunct}` : `${prefix} ${afterSpaceChar}`;
      }
    );
    // 2. Entity followed by "\n <text>" (single newline + leading horizontal space) or "\n<punct>":
    //    e.g. "$QQQ\n model continues" -> "$QQQ model continues"
    cleaned = cleaned.replace(
      /([$@#][A-Za-z0-9_.]+)\r?\n(?:[ \t]+([^\r\n])|([,.;:!?)}\]]))/g,
      (_, entity, afterSpaceChar, afterPunct) => {
        return afterPunct ? `${entity}${afterPunct}` : `${entity} ${afterSpaceChar}`;
      }
    );
    // 3. Inline text ending with explicit horizontal space or opening bracket before "\n$ENTITY":
    cleaned = cleaned.replace(
      /([^\r\n\s])([ \t]+)\r?\n([$@#][A-Za-z0-9_.]+)/g,
      '$1 $3'
    );
    cleaned = cleaned.replace(
      /([([{'"“‘])[ \t]*\r?\n([$@#][A-Za-z0-9_.]+)/g,
      '$1$2'
    );
  } while (cleaned !== prev);
  return cleaned;
}

function stripEmptyLines(text) {
  if (typeof text !== 'string') return '';
  let cleaned = text;
  if (cleaned.includes('\n') || cleaned.includes('\r')) {
    let prev;
    do {
      prev = cleaned;
      // Remove newlines immediately before a $TICKER cashtag
      cleaned = cleaned.replace(
        /([^\r\n])[ \t]*[\r\n]+[ \t]*(\$[A-Za-z]{1,6}(?:\.[A-Za-z])?(?![A-Za-z0-9_]))/g,
        (_, beforeChar, ticker) =>
          /[([{'"“‘]/.test(beforeChar) ? `${beforeChar}${ticker}` : `${beforeChar} ${ticker}`
      );
      // Remove newlines immediately after a $TICKER cashtag
      cleaned = cleaned.replace(
        /((?<![A-Za-z0-9_])\$[A-Za-z]{1,6}(?:\.[A-Za-z])?)[ \t]*[\r\n]+[ \t]*([^\r\n])/g,
        (_, ticker, afterChar) =>
          /[,.;:!?)}\]'"”’]/.test(afterChar) ? `${ticker}${afterChar}` : `${ticker} ${afterChar}`
      );
    } while (cleaned !== prev);
  }
  return cleaned
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.replace(/[\u200B-\u200D\uFEFF]/g, '').length > 0)
    .join('\n');
}

function processAndSortPosts(posts) {
  if (!Array.isArray(posts) || posts.length === 0) return [];

  // 1. Ensure id, timestamp, cleaned text, and isMemberOnly are calculated
  const normalized = posts.map(p => ({
    ...p,
    id: getPostId(p),
    text: typeof p.text === 'string' ? cleanInlineEntityNewlines(p.text) : p.text,
    timestamp: getPostTimestamp(p),
    isMemberOnly: isMemberOnlyPost(p)
  }));

  // 2. Deduplicate by unique key (preserving isUnread: false and backfilled fields)
  const uniqueMap = new Map();
  for (const p of normalized) {
    const key = getPostKey(p);
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, p);
    } else {
      const prev = uniqueMap.get(key);
      if (prev.isUnread === false || p.isUnread === false) {
        prev.isUnread = false;
      }
      if (!prev.avatarUrl && p.avatarUrl) prev.avatarUrl = p.avatarUrl;
      if (p.isMemberOnly && !prev.isMemberOnly) prev.isMemberOnly = true;
      if (p.isArticle && !prev.isArticle) prev.isArticle = true;
      if (p.hasFullArticleBody && !prev.hasFullArticleBody) prev.hasFullArticleBody = true;
      if (p.authDetailFetched && !prev.authDetailFetched) prev.authDetailFetched = true;
      if (
        Array.isArray(p.articleBlocks) &&
        p.articleBlocks.length > (Array.isArray(prev.articleBlocks) ? prev.articleBlocks.length : 0)
      ) {
        prev.articleBlocks = p.articleBlocks;
      }
      if (
        p.text &&
        p.text !== MEDIA_ONLY_FALLBACK_ZH &&
        p.text !== MEDIA_ONLY_FALLBACK_EN &&
        p.text !== MEMBER_ONLY_NOTICE_ZH &&
        p.text !== MEMBER_ONLY_NOTICE_EN &&
        (!prev.text ||
          prev.text === MEDIA_ONLY_FALLBACK_ZH ||
          prev.text === MEDIA_ONLY_FALLBACK_EN ||
          prev.text === MEMBER_ONLY_NOTICE_ZH ||
          prev.text === MEMBER_ONLY_NOTICE_EN ||
          p.text.length > prev.text.length)
      ) {
        prev.text = p.text;
      }
      if (p.hasQuote && !prev.hasQuote) prev.hasQuote = true;
      if (p.quoteUrl && !prev.quoteUrl) prev.quoteUrl = p.quoteUrl;
      if (p.quoteAuthor && !prev.quoteAuthor) prev.quoteAuthor = p.quoteAuthor;
      if (p.quoteText && !prev.quoteText) prev.quoteText = p.quoteText;
      if (
        Array.isArray(p.images) &&
        p.images.length > (Array.isArray(prev.images) ? prev.images.length : 0)
      ) {
        prev.images = p.images;
      }
      if (p.imagesBackfilled && !prev.imagesBackfilled) {
        prev.imagesBackfilled = true;
      }
      if (p.memberBackfilled && !prev.memberBackfilled) {
        prev.memberBackfilled = true;
      }
      if (Array.isArray(p.attachments) && p.attachments.length > 0 && (!Array.isArray(prev.attachments) || prev.attachments.length === 0)) {
        prev.attachments = p.attachments;
      }
      if (p.linkTitles && typeof p.linkTitles === 'object') {
        prev.linkTitles = Object.assign({}, p.linkTitles, prev.linkTitles || {});
      }
    }
  }
  const uniquePosts = Array.from(uniqueMap.values());

  // 3. Separate non-pinned and pinned posts
  const nonPinned = uniquePosts.filter(p => !p.isPinned);
  const pinned = uniquePosts.filter(p => p.isPinned);

  // 4. "如果置顶的帖子比最老的帖子还老，那就不显示它"
  let validPinned = [];
  if (nonPinned.length > 0) {
    let oldestNonPinnedTime = Infinity;
    for (const p of nonPinned) {
      if (p.timestamp > 0 && p.timestamp < oldestNonPinnedTime) {
        oldestNonPinnedTime = p.timestamp;
      }
    }

    validPinned = pinned.filter(p => {
      // If pinned post is older than the oldest non-pinned post, drop it!
      if (oldestNonPinnedTime !== Infinity && p.timestamp > 0) {
        return p.timestamp >= oldestNonPinnedTime;
      }
      return true;
    });
  } else {
    validPinned = pinned;
  }

  // 5. "从上到下是从旧到新（升序排序，最新帖子在最下面）"
  const combined = [...validPinned, ...nonPinned];
  combined.sort((a, b) => {
    const timeA = a.timestamp || 0;
    const timeB = b.timestamp || 0;
    if (timeA !== timeB) {
      return timeA - timeB; // 升序：时间早的在前(上)，时间晚(新)的在后(下)
    }
    // Fallback: compare Snowflake IDs or string IDs
    if (a.id && b.id) {
      if (/^\d+$/.test(a.id) && /^\d+$/.test(b.id)) {
        try {
          const diff = BigInt(a.id) - BigInt(b.id);
          return diff > 0n ? 1 : (diff < 0n ? -1 : 0);
        } catch (e) {}
      }
      return String(a.id).localeCompare(String(b.id));
    }
    return 0;
  });

  return combined;
}

function getPostDateObj(post) {
  if (post.datetime) {
    try {
      const d = new Date(post.datetime);
      if (!isNaN(d.getTime())) return d;
    } catch (e) {}
  }
  if (typeof post.timestamp === 'number' && post.timestamp > 0) {
    const d = new Date(post.timestamp);
    if (!isNaN(d.getTime())) return d;
  }
  const ts = getPostTimestamp(post);
  if (ts && ts > 0) {
    const d = new Date(ts);
    if (!isNaN(d.getTime())) return d;
  }
  if (post.time) {
    const parsed = Date.parse(post.time);
    if (!isNaN(parsed) && parsed > 0) {
      return new Date(parsed);
    }
  }
  return null;
}

function getPostDateKey(post) {
  const d = getPostDateObj(post);
  if (!d) return '';
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getPostDateLabel(post) {
  const d = getPostDateObj(post);
  if (!d) return '';
  return d.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  });
}

function formatTelegramTime(post) {
  const d = getPostDateObj(post);
  if (d) {
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  }
  return post.time || '';
}

function getPostMinuteKey(post) {
  if (!post) return '';
  const d = getPostDateObj(post);
  if (d) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    return `${year}-${month}-${day} ${hours}:${minutes}`;
  }
  return post.time ? String(post.time).trim() : '';
}

const CJK_TEXT_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

function hasChineseText(str) {
  return CJK_TEXT_RE.test(String(str || ''));
}

function joinSameMinuteTexts(segments, options = {}) {
  if (!Array.isArray(segments)) return '';
  const cleaned = segments
    .map(s => String(s || '').trim())
    .filter(Boolean);
  if (cleaned.length === 0) return '';
  if (cleaned.length === 1) return cleaned[0];

  const anyChinese = Boolean(options && options.forceChinese) || cleaned.some(s => hasChineseText(s));
  let result = cleaned[0];

  for (let i = 1; i < cleaned.length; i++) {
    const nextSeg = cleaned[i];
    const useChinese = anyChinese || hasChineseText(result) || hasChineseText(nextSeg);

    if (useChinese) {
      const trimmedPrev = result.replace(/[\s,，;；.。]+$/u, '');
      if (/[!！?？…:：]$/u.test(trimmedPrev)) {
        result = `${trimmedPrev}${nextSeg}`;
      } else {
        result = `${trimmedPrev}。${nextSeg}`;
      }
    } else {
      const trimmedPrev = result.replace(/[\s,;。]+$/u, '');
      if (/[.!?…:]$/u.test(trimmedPrev)) {
        result = `${trimmedPrev} ${nextSeg}`;
      } else {
        result = `${trimmedPrev}. ${nextSeg}`;
      }
    }
  }

  return result;
}

function isPostTruncated(post) {
  if (!post) return false;
  const rawText = (post.text || '').trim();
  const chars = Array.from(rawText);
  if (chars.length > 100) return true;
  if (post.isTruncated) return true;
  if (rawText.endsWith('…') || rawText.endsWith('...')) return true;
  return false;
}

function isPostWithQuote(post) {
  if (!post) return false;
  if (post.hasQuote) return true;
  if (post.quoteUrl) return true;
  if (post.isQuote) return true;
  const postId = getPostId(post);
  if (post.text) {
    const m = post.text.match(/(?:twitter|x)\.com\/[^/]+\/status\/(\d+)/);
    if (m && m[1]) {
      if (postId && m[1] !== postId) return true;
    }
  }
  return false;
}

function shouldShowPostPopup(post) {
  if (!post) return false;
  return !!(post.url || post.id);
}

const MEDIA_ONLY_FALLBACK_ZH = '(该推文为纯媒体/卡片内容，无文本)';
const MEDIA_ONLY_FALLBACK_EN = '(Media or card post with no text)';
const MEMBER_ONLY_NOTICE_ZH = '此推文为创作者会员 / 订阅专享内容';
const MEMBER_ONLY_NOTICE_EN = 'This post is exclusive to subscribers';

function isMemberOnlyPost(post) {
  if (!post) return false;
  return Boolean(post.isMemberOnly === true || post.isSubscriberOnly === true);
}

function normalizeFilterKeywordItem(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

function parseFilterKeywordsInput(input) {
  if (!input) return [];
  const items = (Array.isArray(input) ? input : [input])
    .flatMap(v => (typeof v === 'string' ? v.split(/[,，;；\r\n]+/) : []))
    .map(normalizeFilterKeywordItem)
    .filter(Boolean);
  const seen = new Set();
  return items.filter(item => {
    const lower = item.toLowerCase();
    if (seen.has(lower)) return false;
    seen.add(lower);
    return true;
  });
}

let cachedKeywordsKey = '';
let cachedKeywordsRegex = null;

function getFilterKeywordsRegex(keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return null;
  const key = keywords.join('\u0000');
  if (key === cachedKeywordsKey) return cachedKeywordsRegex;
  const patterns = parseFilterKeywordsInput(keywords).map(kw =>
    kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  );
  cachedKeywordsKey = key;
  cachedKeywordsRegex = patterns.length > 0 ? new RegExp(patterns.join('|'), 'i') : null;
  return cachedKeywordsRegex;
}

function doesPostMatchFilterKeywords(post, keywords) {
  const regex = getFilterKeywordsRegex(keywords);
  if (!post || !regex) return false;
  const texts = [
    post.text,
    post.quoteText,
    post.replyText,
    ...(post.linkTitles && typeof post.linkTitles === 'object' ? Object.values(post.linkTitles) : []),
    ...(Array.isArray(post.mergedPosts)
      ? post.mergedPosts.flatMap(mp => (mp ? [mp.text, mp.quoteText, mp.replyText] : []))
      : [])
  ];
  return texts.some(
    t =>
      typeof t === 'string' &&
      t !== MEDIA_ONLY_FALLBACK_ZH &&
      t !== MEDIA_ONLY_FALLBACK_EN &&
      t !== MEMBER_ONLY_NOTICE_ZH &&
      t !== MEMBER_ONLY_NOTICE_EN &&
      regex.test(t)
  );
}

function filterPostsByKeywords(posts, keywords) {
  if (!Array.isArray(posts) || posts.length === 0) return [];
  if (!Array.isArray(keywords) || keywords.length === 0) return posts;
  return posts.filter(p => !doesPostMatchFilterKeywords(p, keywords));
}

function getPostAllKeys(post) {
  if (!post) return [];
  const keys = [];
  const mainKey = getPostKey(post);
  if (mainKey) keys.push(mainKey);
  if (Array.isArray(post.mergedPosts)) {
    for (const mp of post.mergedPosts) {
      const k = getPostKey(mp);
      if (k && !keys.includes(k)) {
        keys.push(k);
      }
    }
  }
  return keys;
}

function isPostUserPinned(slot, post) {
  if (!slot || !post || !(slot.pinnedKeys instanceof Set) || slot.pinnedKeys.size === 0) {
    return false;
  }
  const keys = getPostAllKeys(post);
  return keys.some(k => slot.pinnedKeys.has(k));
}

function isPostDeleted(slot, post, sourceHint = '') {
  if (!slot || !post || !(slot.deletedKeys instanceof Set) || slot.deletedKeys.size === 0) {
    return false;
  }
  const keys = getPostAllKeys(post);
  if (keys.some(k => slot.deletedKeys.has(k))) {
    return true;
  }
  const effectiveSource = sourceHint || slot.source || '';
  if (!post.source && (effectiveSource === 'discord' || effectiveSource === 'threads')) {
    const altKey = getPostKey({ ...post, source: effectiveSource });
    if (altKey && slot.deletedKeys.has(altKey)) {
      return true;
    }
  }
  return false;
}

function filterDeletedPosts(posts, deletedKeys, sourceHint = '') {
  if (!Array.isArray(posts) || posts.length === 0) return [];
  const deletedSet = deletedKeys instanceof Set
    ? deletedKeys
    : (Array.isArray(deletedKeys) && deletedKeys.length > 0 ? new Set(deletedKeys) : null);
  if (!deletedSet || deletedSet.size === 0) return posts;
  const fakeSlot = { deletedKeys: deletedSet, source: sourceHint };
  return posts.filter(p => !isPostDeleted(fakeSlot, p, sourceHint));
}

function ensureSlotReadTracking(slot, cachedEntry = null) {
  if (!slot) return;
  if (!(slot.readKeys instanceof Set)) {
    slot.readKeys = new Set(Array.isArray(slot.readKeys) ? slot.readKeys : []);
  }
  if (!(slot.knownKeys instanceof Set)) {
    slot.knownKeys = new Set(Array.isArray(slot.knownKeys) ? slot.knownKeys : []);
  }
  if (typeof slot.maxReadTimestamp !== 'number' || isNaN(slot.maxReadTimestamp)) {
    slot.maxReadTimestamp = 0;
  }
  if (!(slot.pinnedKeys instanceof Set)) {
    slot.pinnedKeys = new Set(Array.isArray(slot.pinnedKeys) ? slot.pinnedKeys : []);
  }
  if (!(slot.deletedKeys instanceof Set)) {
    slot.deletedKeys = new Set(Array.isArray(slot.deletedKeys) ? slot.deletedKeys : []);
  }
  if (!Array.isArray(slot.pinnedPosts)) {
    slot.pinnedPosts = [];
  }
  if (typeof slot.pinnedCollapsed !== 'boolean') {
    slot.pinnedCollapsed = false;
  }
  if (cachedEntry && typeof cachedEntry === 'object') {
    if (Array.isArray(cachedEntry.readKeys)) {
      cachedEntry.readKeys.forEach(k => {
        if (k) slot.readKeys.add(k);
      });
    }
    if (Array.isArray(cachedEntry.knownKeys)) {
      cachedEntry.knownKeys.forEach(k => {
        if (k) slot.knownKeys.add(k);
      });
    }
    if (Array.isArray(cachedEntry.deletedKeys)) {
      cachedEntry.deletedKeys.forEach(k => {
        if (k) {
          slot.deletedKeys.add(k);
          slot.knownKeys.add(k);
          slot.readKeys.add(k);
        }
      });
    }
    if (typeof cachedEntry.maxReadTimestamp === 'number' && cachedEntry.maxReadTimestamp > slot.maxReadTimestamp) {
      slot.maxReadTimestamp = cachedEntry.maxReadTimestamp;
    }
    if (
      !slot._pinStateInitializedFromCache &&
      (Array.isArray(cachedEntry.pinnedKeys) || Array.isArray(cachedEntry.pinnedPosts))
    ) {
      slot.pinnedKeys = new Set(
        Array.isArray(cachedEntry.pinnedKeys) ? cachedEntry.pinnedKeys.filter(Boolean) : []
      );
      slot.pinnedPosts = Array.isArray(cachedEntry.pinnedPosts)
        ? cachedEntry.pinnedPosts.filter(Boolean)
        : [];
      slot.pinnedPosts.forEach(pp => {
        getPostAllKeys(pp).forEach(k => slot.pinnedKeys.add(k));
      });
      slot.pinnedCollapsed = Boolean(cachedEntry.pinnedCollapsed);
      slot._pinStateInitializedFromCache = true;
    }
    const cachedPosts = Array.isArray(cachedEntry.posts)
      ? cachedEntry.posts
      : (Array.isArray(cachedEntry.tweets) ? cachedEntry.tweets : []);
    if (cachedPosts.length > 0) {
      cachedPosts.forEach(p => {
        if (!p) return;
        const k = getPostKey(p);
        if (k) slot.knownKeys.add(k);
        if (!p.isUnread) {
          if (k) slot.readKeys.add(k);
          const ts = getPostTimestamp(p);
          if (!p.isPinned && ts > slot.maxReadTimestamp) {
            slot.maxReadTimestamp = ts;
          }
        }
      });
    }
  }
}

function recordSlotReadPosts(slot, posts = null) {
  if (!slot) return;
  ensureSlotReadTracking(slot);
  const list = Array.isArray(posts) ? posts : (Array.isArray(slot.loadedPosts) ? slot.loadedPosts : []);
  for (const p of list) {
    if (!p) continue;
    const key = getPostKey(p);
    const ts = getPostTimestamp(p);
    if (key) {
      slot.knownKeys.add(key);
    }
    if (key && slot.readKeys.has(key)) {
      p.isUnread = false;
    }
    if (!p.isUnread) {
      if (key) slot.readKeys.add(key);
      if (!p.isPinned && ts > slot.maxReadTimestamp) {
        slot.maxReadTimestamp = ts;
      }
    }
  }
}

function shouldMarkScrapedItemUnread(slot, item) {
  if (!item) return false;
  if (!slot) return true;
  ensureSlotReadTracking(slot);
  const key = getPostKey(item);
  if (key && (slot.readKeys.has(key) || slot.knownKeys.has(key) || slot.deletedKeys.has(key))) {
    return false;
  }
  const ts = getPostTimestamp(item);
  if (ts > 0 && slot.maxReadTimestamp > 0 && ts <= slot.maxReadTimestamp) {
    return false;
  }
  return true;
}

function serializeSlotReadTracking(slot) {
  if (!slot) {
    return {
      readKeys: [],
      knownKeys: [],
      deletedKeys: [],
      maxReadTimestamp: 0,
      pinnedKeys: [],
      pinnedPosts: [],
      pinnedCollapsed: false
    };
  }
  ensureSlotReadTracking(slot);
  return {
    readKeys: Array.from(slot.readKeys),
    knownKeys: Array.from(slot.knownKeys),
    deletedKeys: Array.from(slot.deletedKeys),
    maxReadTimestamp: slot.maxReadTimestamp || 0,
    pinnedKeys: Array.from(slot.pinnedKeys),
    pinnedPosts: Array.isArray(slot.pinnedPosts) ? slot.pinnedPosts : [],
    pinnedCollapsed: Boolean(slot.pinnedCollapsed)
  };
}

function resetSlotReadTracking(slot) {
  if (!slot) return;
  slot.readKeys = new Set();
  slot.knownKeys = new Set();
  slot.deletedKeys = new Set();
  slot.maxReadTimestamp = 0;
  slot.pinnedKeys = new Set();
  slot.pinnedPosts = [];
  slot.pinnedCollapsed = false;
  slot._pinStateInitializedFromCache = false;
}

module.exports = {
  getPostId,
  getPostTimestamp,
  getPostKey,
  getPostAllKeys,
  isPostUserPinned,
  isPostDeleted,
  filterDeletedPosts,
  cleanInlineEntityNewlines,
  stripEmptyLines,
  processAndSortPosts,
  getPostDateObj,
  getPostDateKey,
  getPostDateLabel,
  formatTelegramTime,
  getPostMinuteKey,
  hasChineseText,
  joinSameMinuteTexts,
  isPostTruncated,
  isPostWithQuote,
  shouldShowPostPopup,
  isMemberOnlyPost,
  normalizeFilterKeywordItem,
  parseFilterKeywordsInput,
  doesPostMatchFilterKeywords,
  filterPostsByKeywords,
  ensureSlotReadTracking,
  recordSlotReadPosts,
  shouldMarkScrapedItemUnread,
  serializeSlotReadTracking,
  resetSlotReadTracking
};


